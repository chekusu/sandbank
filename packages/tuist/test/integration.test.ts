/**
 * TuistAdapter integration tests against a real Tuist server.
 *
 *   TUIST_TOKEN    account token with `account:sandboxes:write`
 *   TUIST_ACCOUNT  account handle that owns the sandboxes
 *   TUIST_URL      server URL (default https://tuist.dev)
 *   TUIST_MACOS    set to 1 to also run the suite on a macOS sandbox
 *
 * Skipped without TUIST_TOKEN and TUIST_ACCOUNT. Each run creates real sandboxes.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import {
  createProvider,
  withPortExpose,
  withSleep,
  withStreaming,
  SandboxNotFoundError,
  type Sandbox,
} from '@sandbank.dev/core'
import { TuistAdapter, type TuistPlatform } from '../src/index.js'

const TOKEN = process.env['TUIST_TOKEN'] ?? ''
const ACCOUNT = process.env['TUIST_ACCOUNT'] ?? ''
const BASE_URL = process.env['TUIST_URL']
const skip = !TOKEN || !ACCOUNT
const platforms: TuistPlatform[] = process.env['TUIST_MACOS'] === '1' ? ['linux', 'darwin'] : ['linux']

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  for (let i = 0; i < length; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(length, i + 65536)))
  return bytes
}

for (const platform of platforms) {
  describe.skipIf(skip)(`TuistAdapter integration (${platform})`, { timeout: 180_000 }, () => {
    const provider = createProvider(new TuistAdapter({ token: TOKEN, account: ACCOUNT, baseUrl: BASE_URL, platform }))
    let sandbox: Sandbox

    beforeAll(async () => {
      sandbox = await provider.create({ env: { SANDBANK_GREETING: "it's a 'quoted' $value" }, autoDestroyMinutes: 30 })
    }, 180_000)

    afterAll(async () => {
      if (sandbox) await provider.destroy(sandbox.id)
    })

    it('creates a running sandbox on the requested platform', async () => {
      expect(sandbox.state).toBe('running')
      const result = await sandbox.exec('uname -s')
      expect(result.stdout.trim()).toBe(platform === 'darwin' ? 'Darwin' : 'Linux')
    })

    it('exec returns stdout, stderr and the exit code, honours cwd and env', async () => {
      const result = await sandbox.exec('pwd; echo "$SANDBANK_GREETING"; echo oops >&2; exit 3', { cwd: '/tmp' })
      expect(result.exitCode).toBe(3)
      expect(result.stdout).toBe(`/tmp\nit's a 'quoted' $value\n`)
      expect(result.stderr).toBe('oops\n')
    })

    it('exec with a long timeout runs as a detached command with the same result', async () => {
      const result = await sandbox.exec('echo out; echo err >&2; exit 4', { timeout: 300_000, cwd: '/tmp' })
      expect(result).toEqual({ stdout: 'out\n', stderr: 'err\n', exitCode: 4 })
    })

    it('exec reports a timeout as exit code 124', async () => {
      const result = await sandbox.exec('sleep 10', { timeout: 1_000 })
      expect(result.exitCode).toBe(124)
    })

    it('round-trips small text and binary files', async () => {
      await sandbox.writeFile('/tmp/sandbank/nested/text.txt', 'héllo\n')
      expect(new TextDecoder().decode(await sandbox.readFile('/tmp/sandbank/nested/text.txt'))).toBe('héllo\n')
      const binary = new Uint8Array([0, 1, 2, 127, 128, 255])
      await sandbox.writeFile('/tmp/sandbank/binary.bin', binary)
      expect(await sandbox.readFile('/tmp/sandbank/binary.bin')).toEqual(binary)
    })

    it('round-trips files larger than an exec can carry through presigned uploads', async () => {
      const big = randomBytes(3 * 1024 * 1024 + 17)
      await sandbox.writeFile('/tmp/sandbank/big.bin', big)
      const size = await sandbox.exec('wc -c < /tmp/sandbank/big.bin')
      expect(Number(size.stdout.trim())).toBe(big.byteLength)
      const read = await sandbox.readFile('/tmp/sandbank/big.bin')
      expect(read.byteLength).toBe(big.byteLength)
      expect(read).toEqual(big)
    })

    it('readFile of a missing file fails', async () => {
      await expect(sandbox.readFile('/tmp/sandbank/missing.txt')).rejects.toThrow(/no such file|file_not_found/)
    })

    it('uploadArchive and downloadArchive round-trip a directory', async () => {
      await sandbox.exec('mkdir -p /tmp/arc/src/sub && echo one > /tmp/arc/src/a.txt && echo two > /tmp/arc/src/sub/b.txt')
      const archive = new Uint8Array(await new Response(await sandbox.downloadArchive('/tmp/arc/src')).arrayBuffer())
      expect(archive[0]).toBe(0x1f) // gzip magic
      await sandbox.uploadArchive(archive, '/tmp/arc/dest')
      const result = await sandbox.exec('cat /tmp/arc/dest/a.txt /tmp/arc/dest/sub/b.txt')
      expect(result.stdout).toBe('one\ntwo\n')
    })

    it('execStream streams output as the command produces it', async () => {
      const streaming = withStreaming(sandbox)
      expect(streaming).not.toBeNull()
      const stream = await streaming!.execStream('for i in 1 2 3; do echo tick-$i; sleep 1; done')
      const reader = stream.getReader()
      const arrivals: number[] = []
      let output = ''
      const started = Date.now()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        arrivals.push(Date.now() - started)
        output += new TextDecoder().decode(value)
      }
      expect(output).toBe('tick-1\ntick-2\ntick-3\n')
      // The first tick arrives well before the command ends.
      expect(arrivals.length).toBeGreaterThan(1)
      expect(arrivals[arrivals.length - 1]! - arrivals[0]!).toBeGreaterThan(1_000)
    })

    it('sleep pauses the sandbox, wake resumes it with its files', async () => {
      await sandbox.writeFile('/tmp/sandbank/persist.txt', 'kept')
      const sleepable = withSleep(sandbox)!
      await sleepable.sleep()
      expect((await provider.get(sandbox.id)).state).toBe('stopped')
      await sleepable.wake()
      expect((await provider.get(sandbox.id)).state).toBe('running')
      expect(new TextDecoder().decode(await sandbox.readFile('/tmp/sandbank/persist.txt'))).toBe('kept')
    })

    it(platform === 'darwin' ? 'exposes a port at an HTTPS URL' : 'offers no port exposure on Linux', async () => {
      const exposable = withPortExpose(sandbox)
      if (platform === 'linux') {
        expect(exposable).toBeNull()
        return
      }
      const { url } = await exposable!.exposePort(8080)
      expect(url).toMatch(/^https:\/\//)
    })

    it('lists the sandbox', async () => {
      const infos = await provider.list({ limit: 200 })
      expect(infos.map(info => info.id)).toContain(sandbox.id)
    })

    // Last, on the shared sandbox: staging-sized fleets may not fit a second one at once.
    it('destroy is idempotent and get then fails with SandboxNotFoundError', async () => {
      await provider.destroy(sandbox.id)
      await expect(provider.destroy(sandbox.id)).resolves.toBeUndefined()
      await expect(provider.get(sandbox.id)).rejects.toBeInstanceOf(SandboxNotFoundError)
    })
  })
}
