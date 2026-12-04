import { WorkerEntrypoint } from 'cloudflare:workers'
import {
  authorizeHarnessRequest,
  createDbNativeAgentHarnessHandler,
  type DbNativeAgentHarnessDeps,
  type DbNativeAgentHarnessEnv,
  type HarnessExecutionCapsule,
  type HarnessExecutionEvent,
  type HarnessToolUseBinding,
} from './harness-api.js'
import { AgentSupervisor } from './agent-supervisor.js'
import {
  ToolUseRegistry,
  createSearchCodeRunTool,
  type SearchCodeRunToolOutput,
} from './tool-use.js'
import {
  DynamicWorkerExecutionCapsule,
  createDynamicWorkerRuntimeBinding,
  createDynamicWorkerWorkspaceBinding,
  type DynamicWorkerLoader,
} from '@sandbank.dev/cloudflare/dynamic-worker-capsule'
import { MemoryWorkspaceAdapter } from '@sandbank.dev/workspace'
import type {
  ListOptions,
  QueryResult,
  ReadOptions,
  WorkspaceAdapter,
  WorkspaceData,
  WorkspaceEntry,
  WorkspaceQuery,
  WriteOptions,
} from '@sandbank.dev/workspace'

export interface DbNativeAgentHarnessWorkerEnv extends DbNativeAgentHarnessEnv {
  LOADER?: DynamicWorkerLoader
  SANDBANK_DYNAMIC_WORKER_LOADER?: DynamicWorkerLoader
}

type CapsuleWorkspaceScope = {
  readablePaths: string[]
  writablePaths: string[]
  allowList: boolean
  allowQuery: boolean
  artifactRoot: string
}

type CapsuleBindingProps = {
  invocationId: string
}

type CapsuleBindingEntry = {
  workspace: WorkspaceAdapter
  workspaceScope: CapsuleWorkspaceScope
  search?: SearchCodeBinding
  tools?: HarnessToolUseBinding
  events: HarnessExecutionEvent[]
}

type CloudflareExecutionContextWithExports = ExecutionContext & {
  exports?: Record<string, (options?: { props?: CapsuleBindingProps }) => unknown>
}

type SearchCodeBinding = {
  provider?: unknown
  allowedHosts?: string[]
  search(query: string): Promise<unknown>
  fetchJson(url: string, init?: RequestInit): Promise<unknown>
  fetchText(url: string, init?: RequestInit): Promise<string>
}

const bindingRegistry = new Map<string, CapsuleBindingEntry>()
const fallbackExecutionContext: ExecutionContext = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
}

function bindingEntry(invocationId: string): CapsuleBindingEntry {
  const entry = bindingRegistry.get(invocationId)
  if (!entry) throw new Error(`Dynamic Worker binding context not found: ${invocationId}`)
  return entry
}

export class SandbankWorkspaceBinding extends WorkerEntrypoint<DbNativeAgentHarnessWorkerEnv, CapsuleBindingProps> {
  async list(path: string, opts?: ListOptions): Promise<WorkspaceEntry[]> {
    const entry = bindingEntry(this.ctx.props.invocationId)
    return createDynamicWorkerWorkspaceBinding(entry.workspace, entry.workspaceScope).list(path, opts)
  }

  async read(path: string, opts?: ReadOptions): Promise<WorkspaceData> {
    const entry = bindingEntry(this.ctx.props.invocationId)
    return createDynamicWorkerWorkspaceBinding(entry.workspace, entry.workspaceScope).read(path, opts)
  }

  async write(path: string, data: WorkspaceData, opts?: WriteOptions): Promise<WorkspaceEntry> {
    const entry = bindingEntry(this.ctx.props.invocationId)
    return createDynamicWorkerWorkspaceBinding(entry.workspace, entry.workspaceScope).write(path, data, opts)
  }

  async append(path: string, data: WorkspaceData): Promise<WorkspaceEntry> {
    const entry = bindingEntry(this.ctx.props.invocationId)
    return createDynamicWorkerWorkspaceBinding(entry.workspace, entry.workspaceScope).append(path, data)
  }

  async query(query: WorkspaceQuery): Promise<QueryResult> {
    const entry = bindingEntry(this.ctx.props.invocationId)
    return createDynamicWorkerWorkspaceBinding(entry.workspace, entry.workspaceScope).query(query)
  }
}

export class SandbankRuntimeBinding extends WorkerEntrypoint<DbNativeAgentHarnessWorkerEnv, CapsuleBindingProps> {
  async log(
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    const entry = bindingEntry(this.ctx.props.invocationId)
    entry.events.push({ type: 'log', level, message, metadata })
  }

  async artifact(
    name: string,
    data: WorkspaceData,
    metadata?: { mediaType?: string; [key: string]: unknown },
  ): Promise<{ path: string }> {
    const entry = bindingEntry(this.ctx.props.invocationId)
    const artifact = await createDynamicWorkerRuntimeBinding(entry.workspace, entry.workspaceScope).artifact(name, data, metadata)
    entry.events.push({
      type: 'artifact',
      name: artifact.name,
      path: artifact.path,
      mediaType: artifact.mediaType,
      size: artifact.size,
      metadata,
    })
    return artifact
  }
}

export class SandbankSearchBinding extends WorkerEntrypoint<DbNativeAgentHarnessWorkerEnv, CapsuleBindingProps> {
  private binding(): SearchCodeBinding {
    const entry = bindingEntry(this.ctx.props.invocationId)
    if (!entry.search) throw new Error('Dynamic Worker search binding is not configured for this invocation')
    return entry.search
  }

  async info(): Promise<{ provider?: unknown; allowedHosts: string[] }> {
    const binding = this.binding()
    return {
      provider: binding.provider,
      allowedHosts: binding.allowedHosts ?? [],
    }
  }

  async search(query: string): Promise<unknown> {
    return this.binding().search(query)
  }

  async fetchJson(url: string, init?: RequestInit): Promise<unknown> {
    return this.binding().fetchJson(url, init)
  }

  async fetchText(url: string, init?: RequestInit): Promise<string> {
    return this.binding().fetchText(url, init)
  }
}

export class SandbankToolUseBinding extends WorkerEntrypoint<DbNativeAgentHarnessWorkerEnv, CapsuleBindingProps> {
  async list(): Promise<Array<{ name: string; description?: string }>> {
    const entry = bindingEntry(this.ctx.props.invocationId)
    return entry.tools?.list() ?? []
  }

  async use(request: Parameters<HarnessToolUseBinding['use']>[0]): Promise<unknown> {
    const entry = bindingEntry(this.ctx.props.invocationId)
    if (!entry.tools) throw new Error('Dynamic Worker Tool Use binding is not configured for this invocation')
    return entry.tools.use(request)
  }
}

function createCloudflareExecutionCapsule(
  loader: DynamicWorkerLoader,
  ctx: ExecutionContext,
): HarnessExecutionCapsule {
  const loopback = (ctx as CloudflareExecutionContextWithExports).exports
  const createWorkspaceBinding = loopback?.SandbankWorkspaceBinding
  const createRuntimeBinding = loopback?.SandbankRuntimeBinding
  const createSearchBinding = loopback?.SandbankSearchBinding
  const createToolUseBinding = loopback?.SandbankToolUseBinding
  if (!createWorkspaceBinding || !createRuntimeBinding) {
    return {
      async invoke(options) {
        const bindingAllowlist = dynamicWorkerBindingAllowlist(Boolean(options.tools), options.bindingAllowlist)
        return new DynamicWorkerExecutionCapsule({
          loader,
          bindingAllowlist,
        }).invoke({
          ...options,
          bindings: {
            ...(options.bindings ?? {}),
            ...(options.tools ? { SANDBANK_TOOLS: options.tools } : {}),
          },
          bindingAllowlist,
        })
      },
    }
  }

  return {
    async invoke(options) {
      const invocationId = `dw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`
      const events: HarnessExecutionEvent[] = []
      const searchBinding = getSearchCodeBinding(options.bindings?.['SANDBANK_SEARCH'])
      bindingRegistry.set(invocationId, {
        workspace: options.workspace,
        workspaceScope: options.workspaceScope,
        search: searchBinding,
        tools: options.tools,
        events,
      })
      const bindingAllowlist = dynamicWorkerBindingAllowlist(Boolean(options.tools), options.bindingAllowlist)
      const toolBinding = options.tools
        ? (createToolUseBinding?.({ props: { invocationId } }) ?? options.tools)
        : undefined
      try {
        const result = await new DynamicWorkerExecutionCapsule({
          loader,
          bindingAllowlist,
        }).invoke({
          id: options.id,
          code: options.code,
          request: options.request,
          bindings: {
            ...(options.bindings ?? {}),
            SANDBANK_WORKSPACE: createWorkspaceBinding({ props: { invocationId } }),
            SANDBANK_RUNTIME: createRuntimeBinding({ props: { invocationId } }),
            ...(searchBinding && createSearchBinding
              ? { SANDBANK_SEARCH: createSearchBinding({ props: { invocationId } }) }
              : {}),
            ...(toolBinding ? { SANDBANK_TOOLS: toolBinding } : {}),
          },
          bindingAllowlist,
          egress: options.egress,
          timeoutMs: options.timeoutMs,
          limits: options.limits,
          onEvent: event => {
            events.push(event as HarnessExecutionEvent)
          },
        })
        for (const event of events) await options.onEvent?.(event)
        return result
      } catch (err) {
        for (const event of events) await options.onEvent?.(event)
        throw err
      } finally {
        bindingRegistry.delete(invocationId)
      }
    },
  }
}

function getSearchCodeBinding(value: unknown): SearchCodeBinding | undefined {
  if (!value || typeof value !== 'object') return undefined
  const candidate = value as Partial<SearchCodeBinding>
  if (
    typeof candidate.search !== 'function'
    || typeof candidate.fetchJson !== 'function'
    || typeof candidate.fetchText !== 'function'
  ) {
    return undefined
  }
  return candidate as SearchCodeBinding
}

function dynamicWorkerBindingAllowlist(includeTools: boolean, extra: string[] = []): string[] {
  return [...new Set([
    ...extra,
    'SANDBANK_WORKSPACE',
    'SANDBANK_RUNTIME',
    ...(includeTools ? ['SANDBANK_TOOLS'] : []),
  ])]
}

export default {
  fetch(
    request: Request,
    env: DbNativeAgentHarnessWorkerEnv,
    ctx: ExecutionContext = fallbackExecutionContext,
    deps: DbNativeAgentHarnessDeps = {},
  ): Promise<Response> {
    const loader = env.SANDBANK_DYNAMIC_WORKER_LOADER ?? env.LOADER
    const url = new URL(request.url)
    if (request.method === 'POST' && url.pathname.endsWith('/__sandbank/e2e/search-code')) {
      const auth = authorizeHarnessRequest(request, env)
      if (auth) return Promise.resolve(auth)
      return runSearchCodeModeE2e(request, env, ctx, loader)
    }
    return createDbNativeAgentHarnessHandler(env, loader
      ? {
        ...deps,
        createExecutionCapsule: () => createCloudflareExecutionCapsule(loader, ctx),
      }
      : deps).fetch(request)
  },
}

async function runSearchCodeModeE2e(
  request: Request,
  env: DbNativeAgentHarnessWorkerEnv,
  ctx: ExecutionContext,
  loader: DynamicWorkerLoader | undefined,
): Promise<Response> {
  if (!loader) {
    return workerJson({ ok: false, error: 'dynamic_worker_loader_unavailable' }, 501)
  }

  try {
    const body = await request.json().catch(() => ({})) as { query?: unknown }
    const query = typeof body.query === 'string' && body.query.trim()
      ? body.query.trim()
      : 'tokyo french restaurants'
    const runId = `code_mode_e2e_${Date.now().toString(36)}`
    const workspace = new MemoryWorkspaceAdapter(undefined, { id: `memory:${runId}` })
    const artifactRoot = `/runs/${runId}/artifacts/code-mode`
    const registry = new ToolUseRegistry()
      .register(createSearchCodeRunTool({
        search: {
          provider: 'static-search',
          search: async searchQuery => ({
            provider: 'static-search',
            query: searchQuery,
            results: staticRestaurantSearchResults(searchQuery),
          }),
        },
      }))
    const supervisor = new AgentSupervisor({
      agentId: 'code-mode-e2e',
      workspace,
      modelId: env.SANDBANK_DEEPSEEK_MODEL ?? env.DEEPSEEK_MODEL ?? 'deepseek-v4-pro',
      id: () => runId,
      now: () => new Date(),
      checkpointBeforeRun: false,
      policy: { allowedOps: ['tool.use'] },
      toolUse: {
        registry,
        dynamicWorker: createCloudflareExecutionCapsule(loader, ctx),
        policy: {
          allowedTools: ['search.code.run'],
          resources: [
            { kind: 'dynamic_worker.execution', actions: ['execute'] },
            { kind: 'runtime.javascript', actions: ['execute'] },
            { kind: 'external.search', id: 'static-search', actions: ['query'] },
            { kind: 'workspace.path', scope: artifactRoot, actions: ['write'] },
          ],
        },
      },
    })

    let tool: SearchCodeRunToolOutput | undefined
    await supervisor.run({
      input: { message: 'run search code mode e2e', query },
      modelLoop: async context => {
        tool = await context.executeOp({
          action: 'tool.use',
          request: {
            tool: 'search.code.run',
            input: {
              code: [
                'const response = await ctx.search.search(ctx.input.queries[0]);',
                'const ranked = response.results.map((item, index) => ({ rank: index + 1, title: item.title, url: item.url, area: item.area }));',
                'await ctx.runtime.artifact("restaurants.json", { query: response.query, ranked }, { mediaType: "application/json" });',
                'return { query: response.query, count: ranked.length, top: ranked[0]?.title ?? null };',
              ].join('\n'),
              queries: [query],
              artifactRoot,
              resultArtifactName: 'summary.json',
            },
          },
        }) as SearchCodeRunToolOutput
        return { text: 'code mode e2e complete' }
      },
    })

    const artifacts = await readCodeModeArtifacts(workspace, tool?.artifacts ?? [])
    return workerJson({
      ok: true,
      service: 'sandbank-code-mode-e2e',
      runId,
      workspaceId: workspace.id,
      query,
      tool,
      artifacts,
    })
  } catch (err) {
    return workerJson({
      ok: false,
      error: err instanceof Error ? err.message : 'code mode e2e failed',
    }, 500)
  }
}

function staticRestaurantSearchResults(query: string): Array<Record<string, string>> {
  return [
    { title: 'Lature', url: 'https://example.test/tokyo/lature', area: 'Shibuya', query },
    { title: 'GINZA Le Signe', url: 'https://example.test/tokyo/le-signe', area: 'Ginza', query },
    { title: 'GINZA L\'ARGENT', url: 'https://example.test/tokyo/largent', area: 'Ginza', query },
  ]
}

async function readCodeModeArtifacts(
  workspace: WorkspaceAdapter,
  artifacts: SearchCodeRunToolOutput['artifacts'],
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  for (const artifact of artifacts) {
    const data = await workspace.read(artifact.path)
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data)
    out[artifact.name] = parseArtifactJson(text)
  }
  return out
}

function parseArtifactJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

function workerJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Content-Type': 'application/json; charset=utf-8',
    },
  })
}
