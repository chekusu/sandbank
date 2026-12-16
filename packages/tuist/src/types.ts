/** Tuist sandboxes REST API types (`/api/accounts/:account_handle/sandboxes`). */

export type TuistPlatform = 'linux' | 'darwin'

export type TuistSandboxState =
  | 'creating'
  | 'running'
  | 'resuming'
  | 'paused'
  | 'archived'
  | 'error'
  | 'deleted'

export interface TuistSandbox {
  id: string
  state: TuistSandboxState
  status?: string
  platform: TuistPlatform
  template: string
  template_tag?: string | null
  vcpus: number
  memory_mb: number
  workspace_gb: number
  inserted_at: string
  expires_at?: string | null
  error_message?: string | null
}

export interface TuistCreateSandboxParams {
  platform?: TuistPlatform
  template?: string
  vcpus?: number
  memory_mb?: number
  workspace_gb?: number
  lifetime_seconds?: number
  xcode_version?: string
  os_version?: string
  repository?: string
}

export interface TuistExecResult {
  stdout: string
  stderr: string
  exit_code: number | null
}

export type TuistCommandStatus = 'running' | 'exited' | 'timed_out' | 'cancelled' | 'lost'

export interface TuistCommand {
  id: string
  status: TuistCommandStatus
  exit_code: number | null
}

/** One line of `GET .../commands/:id/logs` (newline-delimited JSON). */
export type TuistLogLine =
  | { type: 'stdout'; data: string; offset: number }
  | { type: 'stderr'; data: string; offset: number }
  | { type: 'exit'; status: TuistCommandStatus; exit_code: number | null }
  | { type: 'error'; code?: string; message?: string }

export interface TuistUpload {
  upload_url: string
  download_url: string
  expires_at: string
}

export interface TuistListResponse {
  sandboxes: TuistSandbox[]
  pagination_metadata: { has_next_page: boolean }
}

/** Adapter configuration */
export interface TuistAdapterConfig {
  /** Account token with the `account:sandboxes:write` scope (`tuist account tokens create`). */
  token: string
  /** Handle of the Tuist account (organization or user) that owns the sandboxes. */
  account: string
  /** Tuist server URL. Default: https://tuist.dev */
  baseUrl?: string
  /**
   * Platform for sandboxes created without an `image` that names one.
   * `darwin` boots a macOS VM with Xcode; `linux` (default) an Ubuntu 24.04 microVM.
   */
  platform?: TuistPlatform
  /** macOS only: exact Xcode version, such as `26.1.1`. Implies `darwin`. */
  xcodeVersion?: string
  /** macOS only: macOS release, such as `macos-27`. Implies `darwin`. */
  osVersion?: string
  /** macOS only: github.com `owner/name` whose prepared snapshot the sandbox boots from. */
  repository?: string
  /** Custom fetch, for tests or runtimes without a global one. */
  fetch?: typeof fetch
}
