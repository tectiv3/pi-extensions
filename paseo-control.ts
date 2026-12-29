/**
 * Wire contract for Paseo's control channels over the shared pi.events EventBus.
 *
 * Constants and types only: jiti loads extension modules with moduleCache:false,
 * so this module must not hold runtime state.
 */

export const SUBAGENT_CONTROL_REQUEST_CHANNEL = 'paseo:subagent:control'
export const SUBAGENT_CONTROL_REPLY_CHANNEL = 'paseo:subagent:control:reply'
export const BG_RUN_CONTROL_REQUEST_CHANNEL = 'paseo:bg-run:control'
export const BG_RUN_CONTROL_REPLY_CHANNEL = 'paseo:bg-run:control:reply'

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
    | { requestId: string; action: 'list' }
    | { requestId: string; action: 'stop' | 'background'; id: string }

export type SubagentControlReply =
    | { requestId: string; ok: true; runs: SubagentControlInfo[] }
    | { requestId: string; ok: true; id: string; status: SubagentControlStatus }
    | { requestId: string; ok: false; id: string; reason: string }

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

export type BgRunControlRequest = {
    requestId: string
    action: 'stop'
    id: string
}

export type BgRunControlReply =
    | { requestId: string; ok: true; id: string; status: BgRunStatus }
    | { requestId: string; ok: false; id: string; reason: string }
