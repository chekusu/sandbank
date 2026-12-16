# @sandbank.dev/tuist

> [Tuist Sandboxes](https://tuist.dev) adapter for [Sandbank](../../README.md): Linux microVMs and **macOS VMs with Xcode**.

Zero external SDK dependencies — uses the Tuist REST API (`/api/accounts/:account/sandboxes`) via `fetch`.

## Install

```bash
pnpm add @sandbank.dev/core @sandbank.dev/tuist
```

## Usage

```typescript
import { createProvider } from '@sandbank.dev/core'
import { TuistAdapter } from '@sandbank.dev/tuist'

// Token: `tuist account tokens create <account> --scopes account:sandboxes:write`
const linux = createProvider(new TuistAdapter({ token: process.env.TUIST_TOKEN!, account: 'acme' }))
const mac = createProvider(new TuistAdapter({ token: process.env.TUIST_TOKEN!, account: 'acme', platform: 'darwin', xcodeVersion: '26.1.1' }))

const sandbox = await mac.create({ resources: { memory: 16384 } })
const result = await sandbox.exec('xcodebuild -version')
```

`image` names a Tuist template, not a container image: `linux` / `ubuntu:24.04` (default Ubuntu 24.04), `macos`,
`xcode:<version>`, or one of the account's own Linux templates. Other images are rejected.

## Capabilities

| Capability | Linux | macOS | Notes |
|---|---|---|---|
| exec, read/write files, archives | ✅ | ✅ | Files use `PUT`/`GET .../files` (writes up to 50 MiB; reads any size, checked against `x-tuist-file-size`). On servers without those endpoints, and for larger writes, files go inline through exec up to 64 KiB and through presigned uploads above that |
| `exec.stream` | ✅ | ✅ | Detached commands with streamed ND-JSON logs, resumed from offsets on reconnect |
| `sleep` | ✅ | ✅ | `sleep` = pause (VM snapshot), `wake` = resume |
| `port.expose` | ❌ | ✅ | HTTPS URL viewers sign in to (members only), not a public link |
| `snapshot`, `volumes`, `terminal`, `services` | ❌ | ❌ | No user-facing Tuist API |

Scheduler capabilities (`TUIST_SCHEDULER_CAPABILITIES`): `runtime.python`, `runtime.node` on both;
`runtime.xcode` on macOS. The images ship `python3` but no `python` alias, so give Python tasks `python: 'python3'`.

Notes:
- `exec` timeouts above 90 s (including Sandbank's 120 s default) run as detached commands, because buffered `/exec`
  requests are cut by gateways at ~100 s and keep only 1 MiB per stream.
- `env` is written to the login profile `bash -l` reads, so every exec sees it.
- `autoDestroyMinutes` sets the sandbox lifetime (5 min–24 h); Tuist then pauses and archives it rather than deleting it.
- Account limits (`account_limit`, `member_limit`) surface as `ProviderError`, not `RateLimitError`: waiting does not clear them.

## Tests

```bash
TUIST_TOKEN=... TUIST_ACCOUNT=acme [TUIST_URL=https://staging.tuist.dev] [TUIST_MACOS=1] \
  npx vitest run packages/tuist/test/integration.test.ts
```
