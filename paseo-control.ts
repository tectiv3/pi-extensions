/**
 * Wire contract for Paseo's control channels over the shared pi.events EventBus.
 *
 * Constants and types only: jiti loads extension modules with moduleCache:false,
 * so this module must not hold runtime state.
 *
 * Every request and event payload carries `version: 1`. Handlers validate it
 * before anything else and answer a mismatched or missing version with an
 * explicit `unsupported_version` refusal instead of going silent.
 *
 * Control request/reply channels:
 * - `paseo:subagent:control` -> `paseo:subagent:control:reply`
 * - `paseo:bg-run:control` -> `paseo:bg-run:control:reply`
 * - `paseo:bg-run:control:changed` (push event `{ version: 1, runs }`)
 *
 * Availability:
 * - `paseo:control:describe` -> `paseo:control:describe:reply`: a correlated
 *   ping. Send `{ version: 1, requestId, target }`; the installed extension for
 *   `target` answers `{ version: 1, requestId, target, available }`. No reply
 *   means that extension is not installed, so the caller can fail fast without
 *   waiting out a control-request timeout. Because each extension answers for
 *   itself, load order between extensions does not matter.
 * - `paseo:control:availability`: pushed as `{ version: 1, target, available }`
 *   when a session starts (true) or shuts down (false). A caller that may have
 *   missed an event can always ask describe instead of relying on ordering.
 *
 * A loaded extension keeps its control and describe listeners registered for
 * the bus lifetime. After session_shutdown it answers every control request
 * immediately with `{ ok: false, id, code: 'no_control_channel', reason }` and
 * describe with `available: false`. Only transport-level refusals (shutdown /
 * missing channel / unsupported version) carry a `code`; refusals from a live
 * service stay codeless.
 */

export const CONTROL_PROTOCOL_VERSION = 1

export const CONTROL_DESCRIBE_REQUEST_CHANNEL = 'paseo:control:describe'
export const CONTROL_DESCRIBE_REPLY_CHANNEL = 'paseo:control:describe:reply'
export const CONTROL_AVAILABILITY_CHANNEL = 'paseo:control:availability'

export const SUBAGENT_CONTROL_REQUEST_CHANNEL = 'paseo:subagent:control'
export const SUBAGENT_CONTROL_REPLY_CHANNEL = 'paseo:subagent:control:reply'
export const BG_RUN_CONTROL_REQUEST_CHANNEL = 'paseo:bg-run:control'
export const BG_RUN_CONTROL_REPLY_CHANNEL = 'paseo:bg-run:control:reply'
export const BG_RUN_CONTROL_CHANGE_CHANNEL = 'paseo:bg-run:control:changed'

export type ControlTarget = 'subagent' | 'bg-run'

export type ControlFailureCode = 'no_control_channel' | 'unsupported_version'

export interface ControlDescribeRequest {
    requestId: string
    version: 1
    target: ControlTarget
}

export type ControlDescribeReply =
    | {
          requestId: string
          version: 1
          target: ControlTarget
          available: boolean
      }
    | {
          requestId: string
          version: 1
          target: ControlTarget
          available: false
          code: 'unsupported_version'
          reason: string
      }

export interface ControlAvailabilityEvent {
    version: 1
    target: ControlTarget
    available: boolean
}

export type SubagentCapability = 'stop' | 'background'

export type SubagentControlStatus = 'running' | 'completed' | 'failed' | 'canceled'

export interface SubagentControlInfo {
    id: string
    agent?: string
    status: SubagentControlStatus
    /** Running detached from its spawner (spawn-time or runtime background). */
    background: boolean
    capabilities: SubagentCapability[]
    /** The run's transcript, when one exists on disk. */
    sessionFile?: string
    title?: string
}

export type SubagentControlResult =
    | { ok: true; id: string; status: SubagentControlStatus }
    | { ok: false; id: string; reason: string }

export type SubagentControlRequest =
    | { version: 1; requestId: string; action: 'list' }
    | { version: 1; requestId: string; action: 'stop' | 'background'; id: string }

export type SubagentControlReply =
    | { version: 1; requestId: string; ok: true; runs: SubagentControlInfo[] }
    | { version: 1; requestId: string; ok: true; id: string; status: SubagentControlStatus }
    | {
          version: 1
          requestId: string
          ok: false
          id: string
          reason: string
          code?: ControlFailureCode
      }

export type BgRunCapability = 'stop'

export type BgRunStatus = 'running' | 'completed' | 'failed' | 'killed'

export interface BgRunControlInfo {
    id: string
    label: string
    command: string
    status: BgRunStatus
    /** Epoch milliseconds. */
    startedAt: number
    capabilities: BgRunCapability[]
}

export type BgRunControlResult =
    { ok: true; id: string; status: BgRunStatus } | { ok: false; id: string; reason: string }

export type BgRunControlRequest =
    | { version: 1; requestId: string; action: 'list' }
    | { version: 1; requestId: string; action: 'stop'; id: string }

export type BgRunControlReply =
    | { version: 1; requestId: string; ok: true; runs: BgRunControlInfo[] }
    | { version: 1; requestId: string; ok: true; id: string; status: BgRunStatus }
    | {
          version: 1
          requestId: string
          ok: false
          id: string
          reason: string
          code?: ControlFailureCode
      }

export interface BgRunControlChange {
    version: 1
    runs: BgRunControlInfo[]
}
