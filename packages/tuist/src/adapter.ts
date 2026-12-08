import type {
  AdapterSandbox,
  Capability,
  CreateConfig,
  ExecOptions,
  ExecResult,
  ListFilter,
  SandboxAdapter,
  SandboxInfo,
  SandboxState,
} from '@sandbank.dev/core'
import { CapabilityNotSupportedError, ProviderError, SandboxNotFoundError } from '@sandbank.dev/core'
import { createTuistClient, TuistApiError, TuistEndpointUnavailableError, type TuistClient } from './client.js'
import type {
  TuistAdapterConfig,
  TuistCommandStatus,
  TuistCreateSandboxParams,
  TuistPlatform,
  TuistSandbox,
  TuistSandboxState,
} from './types.js'

const PROVIDER = 'tuist'
const DEFAULT_EXEC_TIMEOUT_MS = 120_000
/**
 * Execs with a longer timeout (including the 120 s default) run as detached commands whose logs
 * stream back: a buffered `/exec` request must answer within the gateways' ~100 s, keeps only
 * 1 MiB per stream, and is cancelled when the sandbox's node reconnects.
 */
const BUFFERED_EXEC_MAX_TIMEOUT_MS = 90_000
/** The command reaches the guest as one `bash -lc` argument, which Linux caps at 128 KiB. */
const MAX_COMMAND_BYTES = 120 * 1024
/** Files up to this size travel base64-encoded inside an exec; larger ones through a presigned upload. */
const INLINE_WRITE_BYTES = 64 * 1024
/** `exec` keeps 1 MiB of stdout; 700,000 bytes encode to ~945 KB of wrapped base64. */
const INLINE_READ_BYTES = 700_000
const TRANSFER_TIMEOUT_MS = 15 * 60_000
/** `PUT .../files` takes bodies up to the ingress limit; larger writes go through presigned uploads. */
const FILES_ENDPOINT_MAX_BYTES = 50 * 1024 * 1024
const LINUX_SHAPES = [
  { vcpus: 2, memory: 4096 },
  { vcpus: 4, memory: 8192 },
  { vcpus: 8, memory: 16384 },
]
const MACOS_MEMORY_MB = [8192, 16384, 24576]

/**
 * Scheduler capabilities Tuist sandboxes meet out of the box, for
 * `SandboxProviderCandidate.capabilities` in the `sandbank` harness. Both
 * images ship `python3` (no `python` alias, so pass `python: 'python3'` to
 * Python tasks) and Node.js; macOS sandboxes also ship Xcode.
 */
export const TUIST_SCHEDULER_CAPABILITIES = {
  linux: ['runtime.python', 'runtime.node'],
  darwin: ['runtime.python', 'runtime.node', 'runtime.xcode'],
} as const satisfies Record<TuistPlatform, readonly string[]>

function mapState(state: TuistSandboxState): SandboxState {
  switch (state) {
    case 'creating':
    case 'resuming':
      return 'creating'
    case 'running':
      return 'running'
    case 'paused':
    case 'archived':
      return 'stopped'
    case 'deleted':
      return 'terminated'
    default:
      return 'error'
  }
}

function exitCodeFor(status: TuistCommandStatus, exitCode: number | null): number {
  if (exitCode !== null) return exitCode
  if (status === 'timed_out') return 124
  if (status === 'cancelled') return 130
  return -1
}

/** Network failures and 5xx answers (such as `node_disconnected`) are worth retrying; the rest are not. */
function isTransient(err: unknown): boolean {
  if (!(err instanceof ProviderError)) return err instanceof TypeError
  const cause = err.cause
  return cause instanceof TuistApiError ? cause.status >= 500 : !(cause instanceof Error) || (cause as Error).name === 'TypeError'
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === 'string' ? new TextEncoder().encode(content) : content
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(binary)
}

function fromBase64(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s/g, ''))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function collect(archive: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (archive instanceof Uint8Array) return archive
  return new Uint8Array(await new Response(archive).arrayBuffer())
}

function dirname(path: string): string {
  const index = path.lastIndexOf('/')
  return index > 0 ? path.slice(0, index) : index === 0 ? '/' : '.'
}

/** A relative path starting with `-` reads as an option to the guest's tools (curl, mkdir); anchor it. */
function safePath(path: string): string {
  return path.startsWith('-') ? `./${path}` : path
}

function tmpPath(): string {
  return `/tmp/.sandbank-${crypto.randomUUID()}`
}

/**
 * Resolves `CreateConfig.image` to a Tuist platform and template. Tuist boots
 * VMs from templates, not container images:
 * - `macos` or `darwin`: a macOS sandbox with the adapter's (or default) Xcode
 * - `xcode:<version>`: a macOS sandbox with that exact Xcode, such as `xcode:26.1.1`
 * - `linux`, `ubuntu` or `ubuntu:24.04`: the default Linux template (Ubuntu 24.04)
 * - any other bare name: one of the account's own Linux templates
 */
function resolveImage(image: string | undefined, config: TuistAdapterConfig): TuistCreateSandboxParams {
  const darwinDefaults: TuistCreateSandboxParams = {
    platform: 'darwin',
    xcode_version: config.xcodeVersion,
    os_version: config.osVersion,
    repository: config.repository,
  }
  const defaultPlatform: TuistPlatform =
    config.platform ?? (config.xcodeVersion || config.osVersion ? 'darwin' : 'linux')

  if (image === undefined) {
    return defaultPlatform === 'darwin' ? darwinDefaults : { platform: 'linux' }
  }
  if (image === 'macos' || image === 'darwin') return darwinDefaults
  if (image.startsWith('xcode:')) return { ...darwinDefaults, xcode_version: image.slice('xcode:'.length) }
  if (image === 'linux' || image === 'ubuntu' || image === 'ubuntu:24.04') return { platform: 'linux' }
  if (/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(image)) return { platform: 'linux', template: image }
  throw new ProviderError(
    PROVIDER,
    new Error(`Tuist sandboxes boot templates, not container images: '${image}' is not one. Use 'linux', 'macos', 'xcode:<version>' or a template of the account.`),
  )
}

function resolveShape(platform: TuistPlatform, resources: CreateConfig['resources']): Pick<TuistCreateSandboxParams, 'vcpus' | 'memory_mb' | 'workspace_gb'> {
  const shape: Pick<TuistCreateSandboxParams, 'vcpus' | 'memory_mb' | 'workspace_gb'> = {}
  if (resources?.disk) shape.workspace_gb = Math.min(100, Math.max(1, Math.ceil(resources.disk)))
  if (platform === 'linux' && (resources?.cpu || resources?.memory)) {
    // The shape picks the memory; take the smallest that fits both requests.
    const fit = LINUX_SHAPES.find(s => (resources.cpu ?? 0) <= s.vcpus && (resources.memory ?? 0) <= s.memory)
    shape.vcpus = (fit ?? LINUX_SHAPES[LINUX_SHAPES.length - 1]!).vcpus
  }
  if (platform === 'darwin' && resources?.memory) {
    shape.vcpus = 8
    shape.memory_mb = MACOS_MEMORY_MB.find(m => resources.memory! <= m) ?? MACOS_MEMORY_MB[MACOS_MEMORY_MB.length - 1]
  }
  return shape
}

/** Writes `env` into the login profile `bash -l` reads, so every exec and command sees it. */
function persistEnvScript(platform: TuistPlatform, env: Record<string, string>): string {
  const lines = Object.entries(env).map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new ProviderError(PROVIDER, new Error(`Invalid environment variable name '${key}'`))
    }
    return `export ${key}=${shellQuote(value)}`
  })
  const content = shellQuote(`${lines.join('\n')}\n`)
  if (platform === 'linux') {
    // Ubuntu's /etc/profile sources /etc/profile.d/*.sh.
    return `printf '%s' ${content} > /etc/profile.d/zz-sandbank-env.sh`
  }
  // macOS's /etc/profile reads no profile.d; the runner has no ~/.bash_profile of its own.
  return `mkdir -p ~/.sandbank && printf '%s' ${content} > ~/.sandbank/env.sh`
    + ` && (grep -qs 'sandbank/env.sh' ~/.bash_profile || echo '[ -f ~/.sandbank/env.sh ] && . ~/.sandbank/env.sh' >> ~/.bash_profile)`
}

/** Whether the server has the files endpoints; learned from the first call, per adapter. */
interface FilesSupport { available?: boolean }

function wrapSandbox(sandbox: TuistSandbox, client: TuistClient, files: FilesSupport): AdapterSandbox {
  const id = sandbox.id

  /** Calls a files endpoint unless the server is known to lack it; `undefined` means fall back. */
  async function viaFilesEndpoint<T>(call: () => Promise<T>): Promise<T | undefined> {
    if (files.available === false) return undefined
    try {
      const result = await call()
      files.available = true
      return result
    } catch (err) {
      if (!(err instanceof TuistEndpointUnavailableError)) throw err
      files.available = false
      return undefined
    }
  }

  /** Runs a detached command and calls `onOutput` as its output streams in; resolves with its exit code. */
  async function runDetached(
    command: string,
    options: ExecOptions | undefined,
    onOutput: (stream: 'stdout' | 'stderr', data: string) => void,
  ): Promise<number> {
    const started = await client.startCommand(id, {
      id: crypto.randomUUID(),
      command,
      cwd: options?.cwd,
      timeout_ms: options?.timeout,
    })
    const offsets = { stdout: 0, stderr: 0 }
    // The server ends a log stream after ~50 minutes, and a dropped connection ends it early:
    // reconnect from the offsets received so far until the `exit` line arrives.
    for (let attempt = 0; attempt < 30; attempt++) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, Math.min(5_000, 500 * attempt)))
      try {
        for await (const line of client.commandLogs(id, started.id, offsets)) {
          if (line.type === 'stdout' || line.type === 'stderr') {
            offsets[line.type] = line.offset
            onOutput(line.type, line.data)
          } else if (line.type === 'exit') {
            return exitCodeFor(line.status, line.exit_code)
          } else {
            // The server hit a read failure mid-stream; reconnecting from the offsets either resumes
            // or answers with the HTTP error (such as 404) that makes the failure permanent.
            throw new ProviderError(PROVIDER, new TuistApiError(503, line.code, line.message ?? 'log stream error'), id)
          }
        }
      } catch (err) {
        if (!isTransient(err)) throw err instanceof TuistApiError ? new ProviderError(PROVIDER, err, id) : err
      }
    }
    throw new ProviderError(PROVIDER, new Error(`lost the output stream of command ${started.id}`), id)
  }

  async function exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    const timeout = options?.timeout ?? DEFAULT_EXEC_TIMEOUT_MS
    if (timeout > BUFFERED_EXEC_MAX_TIMEOUT_MS) {
      let stdout = ''
      let stderr = ''
      const exitCode = await runDetached(command, { ...options, timeout }, (stream, data) => {
        if (stream === 'stdout') stdout += data
        else stderr += data
      })
      return { stdout, stderr, exitCode }
    }

    const script = options?.cwd ? `cd ${shellQuote(options.cwd)} && ${command}` : command
    if (new TextEncoder().encode(script).byteLength > MAX_COMMAND_BYTES) {
      throw new ProviderError(PROVIDER, new Error(`command is longer than ${MAX_COMMAND_BYTES} bytes; write it to a file first`), id)
    }
    const result = await client.exec(id, script, timeout)
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exit_code ?? -1,
    }
  }

  /** Runs a helper command that must succeed; `timeout` above 90 s moves it to a detached command. */
  async function check(command: string, what: string, timeout = BUFFERED_EXEC_MAX_TIMEOUT_MS): Promise<ExecResult> {
    const result = await exec(command, { timeout })
    if (result.exitCode !== 0) {
      throw new ProviderError(PROVIDER, new Error(`${what} failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`), id)
    }
    return result
  }

  async function writeFile(rawPath: string, content: string | Uint8Array): Promise<void> {
    const path = safePath(rawPath)
    const bytes = toBytes(content)
    if (bytes.byteLength <= FILES_ENDPOINT_MAX_BYTES) {
      const written = await viaFilesEndpoint(() => client.writeFile(id, path, bytes).then(() => true))
      if (written) return
    }
    const mkdir = `mkdir -p ${shellQuote(dirname(path))}`
    if (bytes.byteLength <= INLINE_WRITE_BYTES) {
      await check(`${mkdir} && printf '%s' ${shellQuote(toBase64(bytes))} | base64 -d > ${shellQuote(path)}`, 'writeFile')
      return
    }
    const upload = await client.createUpload(id)
    await client.putObject(upload.upload_url, bytes)
    await check(`${mkdir} && curl -fsSL --globoff ${shellQuote(upload.download_url)} -o ${shellQuote(path)}`, 'writeFile', TRANSFER_TIMEOUT_MS)
  }

  async function readFile(rawPath: string): Promise<Uint8Array> {
    const path = safePath(rawPath)
    const read = await viaFilesEndpoint(() => client.readFile(id, path))
    if (read) return read
    const result = await check(
      `f=${shellQuote(path)}; [ -f "$f" ] || { echo "no such file: $f" >&2; exit 1; }; `
      + `if [ "$(wc -c < "$f")" -le ${INLINE_READ_BYTES} ]; then echo inline; base64 < "$f"; else echo upload; fi`,
      'readFile',
    )
    const newline = result.stdout.indexOf('\n')
    if (result.stdout.slice(0, newline) === 'inline') return fromBase64(result.stdout.slice(newline + 1))

    // Large files: the guest PUTs the file to a presigned URL and we GET it.
    const upload = await client.createUpload(id)
    await check(`curl -fsS --globoff -X PUT -T ${shellQuote(path)} ${shellQuote(upload.upload_url)}`, 'readFile', TRANSFER_TIMEOUT_MS)
    return client.getObject(upload.download_url)
  }

  const raw: AdapterSandbox = {
    id,
    state: mapState(sandbox.state),
    createdAt: sandbox.inserted_at,
    exec,
    writeFile,
    readFile,

    async uploadArchive(archive: Uint8Array | ReadableStream, destDir?: string): Promise<void> {
      const upload = await client.createUpload(id)
      await client.putObject(upload.upload_url, await collect(archive))
      const target = shellQuote(destDir ?? '/')
      await check(`mkdir -p ${target} && curl -fsSL --globoff ${shellQuote(upload.download_url)} | tar xzf - -C ${target}`, 'uploadArchive', TRANSFER_TIMEOUT_MS)
    },

    async downloadArchive(srcDir?: string): Promise<ReadableStream> {
      const tmp = tmpPath()
      await check(`tar czf ${tmp} -C ${shellQuote(srcDir ?? '/')} .`, 'downloadArchive', TRANSFER_TIMEOUT_MS)
      try {
        const bytes = await readFile(tmp)
        return new Response(bytes as BodyInit).body!
      } finally {
        await exec(`rm -f ${tmp}`, { timeout: BUFFERED_EXEC_MAX_TIMEOUT_MS }).catch(() => undefined)
      }
    },

    async execStream(command: string, options?: ExecOptions): Promise<ReadableStream<Uint8Array>> {
      const encoder = new TextEncoder()
      return new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            await runDetached(command, options, (_stream, data) => controller.enqueue(encoder.encode(data)))
            controller.close()
          } catch (err) {
            controller.error(err)
          }
        },
      })
    },

    async sleep(): Promise<void> {
      raw.state = mapState((await client.pause(id)).state)
    },

    async wake(): Promise<void> {
      raw.state = mapState((await client.resume(id)).state)
    },
  }

  // Only macOS sandboxes forward ports; Linux ones answer `ports_unsupported`.
  if (sandbox.platform === 'darwin') {
    raw.exposePort = async (port: number) => {
      const { url } = await client.exposePort(id, port)
      return { url }
    }
  }

  return raw
}

export class TuistAdapter implements SandboxAdapter {
  readonly name = PROVIDER
  readonly capabilities: ReadonlySet<Capability>

  private readonly client: TuistClient
  private readonly files: FilesSupport = {}

  constructor(private readonly config: TuistAdapterConfig) {
    this.client = createTuistClient(config)
    const darwin = (config.platform ?? (config.xcodeVersion || config.osVersion ? 'darwin' : 'linux')) === 'darwin'
    this.capabilities = new Set<Capability>(['exec.stream', 'sleep', ...(darwin ? ['port.expose' as const] : [])])
  }

  async createSandbox(config: CreateConfig): Promise<AdapterSandbox> {
    if (config.volumes?.length) throw new CapabilityNotSupportedError(PROVIDER, 'volumes')
    const params = resolveImage(config.image, this.config)
    const platform = params.platform!
    Object.assign(params, resolveShape(platform, config.resources))
    if (config.autoDestroyMinutes) {
      // Tuist pauses and archives a sandbox when its lifetime ends instead of deleting it.
      params.lifetime_seconds = Math.min(86_400, Math.max(300, Math.round(config.autoDestroyMinutes * 60)))
    }

    const created = await this.client.createSandbox(params)
    const sandbox = wrapSandbox(created, this.client, this.files)
    if (config.env && Object.keys(config.env).length > 0) {
      try {
        const result = await sandbox.exec(persistEnvScript(platform, config.env), { timeout: BUFFERED_EXEC_MAX_TIMEOUT_MS })
        if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `exit ${result.exitCode}`)
      } catch (err) {
        await this.destroySandbox(created.id).catch(() => undefined)
        throw err instanceof ProviderError ? err : new ProviderError(PROVIDER, err, created.id)
      }
    }
    return sandbox
  }

  async getSandbox(id: string): Promise<AdapterSandbox> {
    const sandbox = await this.client.getSandbox(id)
    if (sandbox.state === 'deleted') throw new SandboxNotFoundError(PROVIDER, id)
    return wrapSandbox(sandbox, this.client, this.files)
  }

  async listSandboxes(filter?: ListFilter): Promise<SandboxInfo[]> {
    const states = filter?.state ? (Array.isArray(filter.state) ? filter.state : [filter.state]) : undefined
    const infos: SandboxInfo[] = []
    for (let page = 1; ; page++) {
      const response = await this.client.listSandboxes(page, 100)
      for (const sandbox of response.sandboxes) {
        const state = mapState(sandbox.state)
        if (states && !states.includes(state)) continue
        infos.push({ id: sandbox.id, state, createdAt: sandbox.inserted_at, image: sandbox.platform === 'darwin' ? 'macos' : sandbox.template })
        if (filter?.limit && infos.length >= filter.limit) return infos
      }
      if (!response.pagination_metadata.has_next_page) return infos
    }
  }

  async destroySandbox(id: string): Promise<void> {
    try {
      await this.client.deleteSandbox(id)
    } catch (err) {
      if (err instanceof SandboxNotFoundError) return
      throw err
    }
  }
}
