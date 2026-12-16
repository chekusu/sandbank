import { ProviderError, RateLimitError, SandboxNotFoundError } from '@sandbank.dev/core'
import type {
  TuistAdapterConfig,
  TuistCommand,
  TuistCreateSandboxParams,
  TuistExecResult,
  TuistListResponse,
  TuistLogLine,
  TuistSandbox,
  TuistUpload,
} from './types.js'

const PROVIDER = 'tuist'

/** An error response of the Tuist API. Every one carries a stable `code`. */
export class TuistApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(`Tuist API ${status}${code ? ` ${code}` : ''}: ${message}`)
    this.name = 'TuistApiError'
  }
}

/** Thrown when the server predates an endpoint: its router answers 404 without an API error `code`. */
export class TuistEndpointUnavailableError extends Error {
  constructor(path: string) {
    super(`The Tuist server has no ${path} endpoint`)
    this.name = 'TuistEndpointUnavailableError'
  }
}

export function createTuistClient(config: TuistAdapterConfig) {
  const baseUrl = (config.baseUrl ?? 'https://tuist.dev').replace(/\/+$/, '')
  const root = `${baseUrl}/api/accounts/${encodeURIComponent(config.account)}/sandboxes`
  const doFetch = config.fetch ?? globalThis.fetch.bind(globalThis)

  async function send(
    method: string,
    path: string,
    body?: unknown,
    sandboxId?: string,
    raw?: { body?: Uint8Array; newEndpoint?: string },
  ): Promise<Response> {
    let response: Response
    try {
      const headers: Record<string, string> = { authorization: `Bearer ${config.token}` }
      let requestBody: BodyInit | undefined
      if (raw?.body) {
        headers['content-type'] = 'application/octet-stream'
        requestBody = raw.body as BodyInit
      } else if (body !== undefined) {
        headers['content-type'] = 'application/json'
        requestBody = JSON.stringify(body)
      }
      response = await doFetch(`${root}${path}`, { method, headers, body: requestBody })
    } catch (err) {
      throw new ProviderError(PROVIDER, err, sandboxId)
    }
    if (response.ok) return response

    const text = await response.text()
    let code: string | undefined
    let message = text.slice(0, 500)
    try {
      const parsed = JSON.parse(text) as { code?: string; message?: string }
      code = parsed.code
      message = parsed.message ?? message
    } catch { /* gateway errors are HTML */ }

    if (response.status === 404 && raw?.newEndpoint && code === undefined) throw new TuistEndpointUnavailableError(raw.newEndpoint)
    if (response.status === 404 && sandboxId && (code === undefined || code === 'not_found')) {
      throw new SandboxNotFoundError(PROVIDER, sandboxId)
    }
    if (response.status === 429 && code !== 'account_limit' && code !== 'member_limit') {
      const retryAfter = Number(response.headers.get('retry-after'))
      throw new RateLimitError(PROVIDER, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined)
    }
    throw new ProviderError(PROVIDER, new TuistApiError(response.status, code, message), sandboxId)
  }

  async function json<T>(method: string, path: string, body?: unknown, sandboxId?: string): Promise<T> {
    const response = await send(method, path, body, sandboxId)
    const text = await response.text()
    return (text ? JSON.parse(text) : {}) as T
  }

  const sandboxPath = (id: string) => `/${encodeURIComponent(id)}`

  return {
    createSandbox: (params: TuistCreateSandboxParams) =>
      json<TuistSandbox>('POST', '', params),

    getSandbox: (id: string) =>
      json<TuistSandbox>('GET', sandboxPath(id), undefined, id),

    listSandboxes: (page: number, pageSize: number) =>
      json<TuistListResponse>('GET', `?page=${page}&page_size=${pageSize}`),

    async deleteSandbox(id: string): Promise<void> {
      await send('DELETE', sandboxPath(id), undefined, id)
    },

    exec: (id: string, command: string, timeoutMs: number) =>
      json<TuistExecResult>('POST', `${sandboxPath(id)}/exec`, { command, timeout_ms: timeoutMs }, id),

    startCommand: (id: string, params: { id: string; command: string; cwd?: string; timeout_ms?: number }) =>
      json<TuistCommand>('POST', `${sandboxPath(id)}/commands`, params, id),

    getCommand: (id: string, commandId: string, waitSeconds = 0) =>
      json<TuistCommand>('GET', `${sandboxPath(id)}/commands/${encodeURIComponent(commandId)}?wait_seconds=${waitSeconds}`, undefined, id),

    /** Yields log lines from the given offsets until the server ends the stream. */
    async *commandLogs(id: string, commandId: string, offsets: { stdout: number; stderr: number }): AsyncGenerator<TuistLogLine> {
      const query = `stdout_offset=${offsets.stdout}&stderr_offset=${offsets.stderr}`
      const response = await send('GET', `${sandboxPath(id)}/commands/${encodeURIComponent(commandId)}/logs?${query}`, undefined, id)
      if (!response.body) return
      const decoder = new TextDecoder()
      let buffer = ''
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true })
        let newline: number
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (line) yield JSON.parse(line) as TuistLogLine
        }
      }
      if (buffer.trim()) yield JSON.parse(buffer) as TuistLogLine
    },

    /** `PUT .../files?path=`: writes up to 50 MiB in one call. */
    async writeFile(id: string, path: string, bytes: Uint8Array): Promise<void> {
      await send('PUT', `${sandboxPath(id)}/files?path=${encodeURIComponent(path)}`, undefined, id, { body: bytes, newEndpoint: 'files' })
    },

    /** `GET .../files?path=`: streams a file of any size; checks `x-tuist-file-size` to catch a cut transfer. */
    async readFile(id: string, path: string): Promise<Uint8Array> {
      const response = await send('GET', `${sandboxPath(id)}/files?path=${encodeURIComponent(path)}`, undefined, id, { newEndpoint: 'files' })
      const bytes = new Uint8Array(await response.arrayBuffer())
      const expected = response.headers.get('x-tuist-file-size')
      if (expected !== null && Number(expected) !== bytes.byteLength) {
        throw new ProviderError(PROVIDER, new Error(`readFile received ${bytes.byteLength} of ${expected} bytes`), id)
      }
      return bytes
    },

    createUpload: (id: string) =>
      json<TuistUpload>('POST', `${sandboxPath(id)}/uploads`, undefined, id),

    pause: (id: string) => json<TuistSandbox>('POST', `${sandboxPath(id)}/pause`, undefined, id),

    resume: (id: string) => json<TuistSandbox>('POST', `${sandboxPath(id)}/resume`, undefined, id),

    exposePort: (id: string, port: number) =>
      json<{ url: string }>('PUT', `${sandboxPath(id)}/ports/${port}`, undefined, id),

    /** PUT bytes to a presigned object-storage URL. */
    async putObject(url: string, bytes: Uint8Array): Promise<void> {
      const response = await doFetch(url, { method: 'PUT', body: bytes as BodyInit })
      if (!response.ok) {
        throw new ProviderError(PROVIDER, new Error(`upload failed: HTTP ${response.status}`))
      }
    },

    /** GET bytes from a presigned object-storage URL. */
    async getObject(url: string): Promise<Uint8Array> {
      const response = await doFetch(url)
      if (!response.ok) {
        throw new ProviderError(PROVIDER, new Error(`download failed: HTTP ${response.status}`))
      }
      return new Uint8Array(await response.arrayBuffer())
    },
  }
}

export type TuistClient = ReturnType<typeof createTuistClient>
