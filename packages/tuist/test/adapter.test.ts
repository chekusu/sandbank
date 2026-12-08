import { describe, it, expect, vi } from 'vitest'
import {
  createProvider,
  withPortExpose,
  withSleep,
  ProviderError,
  RateLimitError,
  SandboxNotFoundError,
} from '@sandbank.dev/core'
import { TuistAdapter, type TuistAdapterConfig } from '../src/index.js'

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>

function sandboxJSON(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sbx-1',
    state: 'running',
    platform: 'linux',
    template: 'default',
    vcpus: 16,
    memory_mb: 4096,
    workspace_gb: 10,
    inserted_at: '2026-12-07T15:30:45Z',
    ...overrides,
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function setup(handler: Handler, config: Partial<TuistAdapterConfig> = {}) {
  const calls: Array<{ method: string; path: string; body: unknown }> = []
  const fetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const body = init.body instanceof Uint8Array ? init.body : init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method: init.method ?? 'GET', path: url.pathname + url.search, body })
    return handler(url, init)
  })
  const adapter = new TuistAdapter({ token: 't', account: 'acme', baseUrl: 'https://tuist.test/', fetch: fetch as typeof globalThis.fetch, ...config })
  return { adapter, provider: createProvider(adapter), calls }
}

describe('TuistAdapter.createSandbox', () => {
  it.each([
    [undefined, {}, { platform: 'linux' }],
    ['ubuntu:24.04', {}, { platform: 'linux' }],
    ['my-template', {}, { platform: 'linux', template: 'my-template' }],
    [undefined, { platform: 'darwin', xcodeVersion: '26.1.1' } as const, { platform: 'darwin', xcode_version: '26.1.1' }],
    ['macos', { osVersion: 'macos-27' }, { platform: 'darwin', os_version: 'macos-27' }],
    ['xcode:26.6', { xcodeVersion: '26.1.1' }, { platform: 'darwin', xcode_version: '26.6' }],
  ])('maps image %s with config %j to %j', async (image, config, expected) => {
    const { adapter, calls } = setup(() => json(sandboxJSON(), 201), config)
    await adapter.createSandbox({ image })
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/accounts/acme/sandboxes' })
    expect(JSON.parse(JSON.stringify(calls[0]!.body))).toEqual(expected)
  })

  it('rejects container images Tuist cannot boot, without calling the API', async () => {
    const { adapter, calls } = setup(() => json(sandboxJSON(), 201))
    await expect(adapter.createSandbox({ image: 'node:22-slim' })).rejects.toThrow(/templates, not container images/)
    expect(calls).toHaveLength(0)
  })

  it('maps resources to the smallest Tuist shape that fits and lifetime to autoDestroyMinutes', async () => {
    const { adapter, calls } = setup(() => json(sandboxJSON(), 201))
    await adapter.createSandbox({ resources: { cpu: 3, memory: 2048, disk: 20 }, autoDestroyMinutes: 1 })
    await adapter.createSandbox({ image: 'macos', resources: { memory: 12_000 } })
    expect(calls[0]!.body).toEqual({ platform: 'linux', vcpus: 4, workspace_gb: 20, lifetime_seconds: 300 })
    expect(calls[1]!.body).toMatchObject({ platform: 'darwin', vcpus: 8, memory_mb: 16384 })
  })
})

describe('TuistAdapter sandboxes', () => {
  it('offers exposePort only on macOS sandboxes', async () => {
    const linux = setup(() => json(sandboxJSON()))
    expect(withPortExpose(await linux.provider.get('sbx-1'))).toBeNull()

    const mac = setup((url, init) => init.method === 'PUT'
      ? json({ id: 'p', port: 3000, url: 'https://p.tuist.test', visibility: 'members' })
      : json(sandboxJSON({ platform: 'darwin' })))
    const exposed = await withPortExpose(await mac.provider.get('sbx-1'))!.exposePort(3000)
    expect(exposed).toEqual({ url: 'https://p.tuist.test' })
    expect(mac.calls[1]).toMatchObject({ method: 'PUT', path: '/api/accounts/acme/sandboxes/sbx-1/ports/3000' })
  })

  it('runs execs with a timeout above the gateway limit as detached commands and resumes their logs from the offsets', async () => {
    let logRequests = 0
    const { provider, calls } = setup((url) => {
      if (url.pathname.endsWith('/commands')) return json({ id: 'cmd-1', status: 'running', exit_code: null }, 202)
      if (url.pathname.endsWith('/logs')) {
        logRequests++
        // The first stream fails mid-read with an in-band error record, as when the node reconnects.
        const lines = logRequests === 1
          ? [{ type: 'stdout', data: 'one\n', offset: 4 }, { type: 'error', code: 'node_unavailable', message: 'reconnecting' }]
          : [{ type: 'stdout', data: 'two\n', offset: 8 }, { type: 'stderr', data: 'e\n', offset: 2 }, { type: 'exit', status: 'exited', exit_code: 5 }]
        return new Response(lines.map(l => JSON.stringify(l)).join('\n') + '\n')
      }
      return json(sandboxJSON())
    })
    const sandbox = await provider.get('sbx-1')
    const result = await sandbox.exec('make', { timeout: 600_000, cwd: '/work' })
    expect(result).toEqual({ stdout: 'one\ntwo\n', stderr: 'e\n', exitCode: 5 })
    expect(calls[1]!.body).toMatchObject({ command: 'make', cwd: '/work', timeout_ms: 600_000 })
    expect(calls[3]!.path).toContain('stdout_offset=4&stderr_offset=0')
  })

  it('reports the state pause and resume return', async () => {
    const { provider } = setup((url) => json(sandboxJSON({ state: url.pathname.endsWith('/pause') ? 'paused' : 'running' })))
    const sandbox = withSleep(await provider.get('sbx-1'))!
    await sandbox.sleep()
    expect(sandbox.state).toBe('stopped')
    await sandbox.wake()
    expect(sandbox.state).toBe('running')
  })

  it('maps API errors to Sandbank errors', async () => {
    const notFound = setup(() => json({ code: 'not_found', message: 'Sandbox not found.' }, 404))
    await expect(notFound.provider.get('gone')).rejects.toBeInstanceOf(SandboxNotFoundError)
    await expect(notFound.provider.destroy('gone')).resolves.toBeUndefined()

    const limited = setup(() => json({ code: 'rate_limited', message: 'slow down' }, 429, { 'retry-after': '7' }))
    await expect(limited.provider.create({})).rejects.toMatchObject({ name: 'RateLimitError', retryAfter: 7 })

    // Exhausted account limits do not clear by waiting, so they are not rate limits.
    const capped = setup(() => json({ code: 'account_limit', message: 'limit' }, 429))
    const error = await capped.provider.create({}).catch(e => e)
    expect(error).toBeInstanceOf(ProviderError)
    expect(error).not.toBeInstanceOf(RateLimitError)
    expect(error.message).toContain('account_limit')
  })
})

describe('TuistAdapter files', () => {
  const html404 = () => new Response('<!DOCTYPE html><html></html>', { status: 404, headers: { 'content-type': 'text/html' } })

  it('writes and reads through the files endpoints in one call each', async () => {
    const bytes = new Uint8Array([0, 1, 255])
    const { provider, calls } = setup((url, init) => {
      if (url.pathname.endsWith('/files') && init.method === 'PUT') return json({ path: '/tmp/a b', size: 3 })
      if (url.pathname.endsWith('/files')) return new Response(bytes, { headers: { 'x-tuist-file-size': '3' } })
      return json(sandboxJSON())
    })
    const sandbox = await provider.get('sbx-1')
    await sandbox.writeFile('/tmp/a b', bytes)
    expect(await sandbox.readFile('/tmp/a b')).toEqual(bytes)
    expect(calls.slice(1).map(c => `${c.method} ${c.path}`)).toEqual([
      'PUT /api/accounts/acme/sandboxes/sbx-1/files?path=%2Ftmp%2Fa%20b',
      'GET /api/accounts/acme/sandboxes/sbx-1/files?path=%2Ftmp%2Fa%20b',
    ])
    expect(calls[1]!.body).toEqual(bytes)

    await sandbox.readFile('-n')
    expect(calls.at(-1)!.path).toBe('/api/accounts/acme/sandboxes/sbx-1/files?path=.%2F-n')
  })

  it('detects a read cut short against x-tuist-file-size', async () => {
    const { provider } = setup((url) => url.pathname.endsWith('/files')
      ? new Response(new Uint8Array(2), { headers: { 'x-tuist-file-size': '5' } })
      : json(sandboxJSON()))
    await expect((await provider.get('sbx-1')).readFile('/f')).rejects.toThrow(/received 2 of 5 bytes/)
  })

  it('reports a missing file without treating the sandbox as gone', async () => {
    const { provider } = setup((url) => url.pathname.endsWith('/files')
      ? json({ code: 'file_not_found', message: 'No file at /f.' }, 404)
      : json(sandboxJSON()))
    const error = await (await provider.get('sbx-1')).readFile('/f').catch(e => e)
    expect(error).not.toBeInstanceOf(SandboxNotFoundError)
    expect(error.message).toContain('file_not_found')
  })

  it('falls back to exec on servers without the files endpoints and stops asking them', async () => {
    const { provider, calls } = setup((url) => {
      if (url.pathname.endsWith('/files')) return html404()
      if (url.pathname.endsWith('/exec')) return json({ stdout: 'inline\naGk=\n', stderr: '', exit_code: 0 })
      return json(sandboxJSON())
    })
    const sandbox = await provider.get('sbx-1')
    expect(new TextDecoder().decode(await sandbox.readFile('/f'))).toBe('hi')
    await sandbox.writeFile('/g', 'x')
    const fileCalls = calls.filter(c => c.path.includes('/files'))
    expect(fileCalls).toHaveLength(1)
    expect(calls.filter(c => c.path.endsWith('/exec'))).toHaveLength(2)
  })
})
