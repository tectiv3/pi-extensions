/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Invoked as { agent: "name", task: "..." }.
 *
 * Runs children in RPC mode: stdout streams structured events while stdin
 * accepts JSON-line commands (initial task, steer, abort).
 */

import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AgentToolResult, ThinkingLevel } from '@earendil-works/pi-agent-core'
import type { Message } from '@earendil-works/pi-ai'
import { StringEnum, uuidv7 } from '@earendil-works/pi-ai'
import {
    CONFIG_DIR_NAME,
    type EventBus,
    type ExtensionAPI,
    type ExtensionContext,
    getAgentDir,
    getMarkdownTheme,
    withFileMutationQueue,
} from '@earendil-works/pi-coding-agent'
import {
    type Component,
    Container,
    CURSOR_MARKER,
    decodeKittyPrintable,
    Key,
    Markdown,
    matchesKey,
    renderFakeCursor,
    Spacer,
    Text,
    truncateToWidth,
    visibleWidth,
    wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { Type } from 'typebox'
import { type AgentConfig, type AgentScope, discoverAgents } from './agents.ts'
import {
    asyncRunToken,
    buildTerminalNotice,
    buildTerminalNoticeMessage,
    createTerminalNoticeRenderer,
    emitTerminalNotice,
    SUBAGENT_NOTIFY_CUSTOM_TYPE,
    type SubagentTerminalNoticeData,
    type TerminalNoticeSink,
    type TerminalRunStatus,
} from './async-notice.ts'
import {
    ASYNC_DIR_SUFFIX,
    asyncRunDir,
    asyncRunTranscriptPath,
    findRunTranscriptPath,
    legacyRunTranscriptPath,
    resolveRunTranscriptPath,
    sweepExpiredAsyncDirs,
} from './run-storage.ts'
import { spawnChild } from './child-env.ts'
import {
    advanceSessionEpoch,
    currentSessionEpoch,
    isCurrentSessionRun,
} from './session-epoch.ts'
import {
    CONTROL_AVAILABILITY_CHANNEL,
    CONTROL_DESCRIBE_REPLY_CHANNEL,
    CONTROL_DESCRIBE_REQUEST_CHANNEL,
    CONTROL_PROTOCOL_VERSION,
    SUBAGENT_CONTROL_REPLY_CHANNEL,
    SUBAGENT_CONTROL_REQUEST_CHANNEL,
    type ControlAvailabilityEvent,
    type ControlDescribeReply,
    type ControlTarget,
    type SubagentCapability,
    type SubagentControlInfo,
    type SubagentControlReply,
    type SubagentControlResult,
    type SubagentControlStatus,
} from './paseo-control.ts'

// A child turn is stdio-silent until the model emits its first token. Local
// LLM providers can take >120s to reach that token on a large context or a
// contended server, so the default is generous rather than "fast kill". Tune
// via PI_SUBAGENT_STALL_TIMEOUT_MS (ms).
const STALL_TIMEOUT_MS = Number(process.env.PI_SUBAGENT_STALL_TIMEOUT_MS ?? 300_000)
const STALL_CHECK_INTERVAL_MS = 10_000
// A child stuck inside a long tool call ignores SIGTERM until that call returns, so
// every kill path escalates. Same 5s window the abort signal has always used.
const CHILD_KILL_ESCALATION_MS = 5000
const COLLAPSED_ITEM_COUNT = 10
const PER_TASK_OUTPUT_CAP = 50 * 1024
const SUBAGENTS_DIR_MODE = 0o700
const INSPECT_DEFAULT_LIMIT = 20
const INSPECT_TASK_PREVIEW_CHARS = 200
const INSPECT_ENTRY_PREVIEW_CHARS = 100
const INSPECT_FINAL_OUTPUT_CAP = 2000
const SHORT_ID_CHARS = 8
const LIST_TASK_PREVIEW_CHARS = 60
// Unparsable stdout frames are the one failure a grandchild can drive at
// arbitrary rate through the inherited pipe, and each log line is a sync write.
const FRAME_PARSE_LOG_LIMIT = 3
// UUIDv7 ids lead with a millisecond timestamp; the distinguishing random part is at the tail.
function shortSubagentId(id: string): string {
    return id.slice(-SHORT_ID_CHARS)
}
function idMatches(requested: string, candidate: string): boolean {
    return candidate.endsWith(requested)
}
// Children inherit the parent's extensions, so this tool set is present in every
// child regardless of its `tools:` frontmatter. Denying it unconditionally keeps
// nesting hard-blocked at one level; `--exclude-tools` applies after `--tools`.
const SUBAGENT_TOOL_NAMES = [
    'subagent',
    'subagent_inspect',
    'subagent_collect',
    'subagent_steer',
] as const
// /subagents resume: instruction sent when the user provides none, and how
// long the command waits for the spawned child to appear in the registry
// before reporting failure (covers pre-spawn exits inside runSingleAgent).
const RESUME_DEFAULT_INSTRUCTION = 'Continue from where you stopped.'
const RESUME_SPAWN_TIMEOUT_MS = 15_000

// Retention sweep for settled run directories: one shot per extension load,
// delayed so the sweep never competes with the spawns of the first minute.
const ASYNC_RETENTION_SWEEP_DELAY_MS = 60_000

// Footer status line: refresh cadence (same as the stall check) and cap on
// per-agent segments before extras collapse to "+N".
const SUBAGENT_STATUS_INTERVAL_MS = 10_000
const SUBAGENT_STATUS_MAX_ITEMS = 3
const SUBAGENT_STATUS_TASK_PREVIEW_CHARS = 40

// /subagents attach live-view sizing and preview caps. While attached, the
// view is de-facto fullscreen: it occupies nearly all terminal rows, its own
// header and steer chrome included (spec §7 "takes over the TUI"). The
// reserved rows only guarantee the surrounding dock — status line and
// footer — survives.
const ATTACH_TASK_PREVIEW_CHARS = 60
const ATTACH_THINKING_PREVIEW_CHARS = 200
const ATTACH_TOOL_OUTPUT_PREVIEW_CHARS = 200
const ATTACH_STEER_PREVIEW_CHARS = 200
const ATTACH_RESERVED_TERMINAL_ROWS = 6
const ATTACH_MIN_VIEWPORT_LINES = 3
// The attach view's own chrome (3 header lines, a blank separator above the
// transcript, the pending-steer lines, a blank separator below them, and the
// steer input row) is deliberately NOT mirrored as a constant: the component
// derives its transcript window from the lines render() actually emits, so the
// window and the output cannot disagree. A duplicate count here is how the
// steer row previously got cropped by the dock.

// Registry of live subagent children, keyed by subagent id. Populated on
// spawn, consumed by /subagents attach (live view + ring-buffer replay).
const RING_BUFFER_MAX_EVENTS = 500

// Streaming frames and transient queue state the attach view never renders.
// Excluded from the ring so late-attach replay history stays renderable and
// never replays stale queue state; live consumers still receive them via
// the emitter/eventBus.
const NON_RENDERABLE_EVENT_TYPES = new Set([
    'message_update',
    'tool_execution_update',
    'tool_execution_start',
    'queue_update',
])

// Remote-control access (see pi-extensions/rc). The structural type keeps the
// two extensions decoupled: rc is looked up on globalThis and checked, never imported.
interface RcRemote {
    askAvailable(): boolean
    ask(opts: { kind: 'ask_user_question'; params: unknown; signal?: AbortSignal }): Promise<
        | {
              id: string
              value: string
              label: string
              wasCustom: boolean
              index?: number
          }[]
        | 'dismissed'
        | null
    >
}

const RC_KEY = Symbol.for('pi-rc')

function rcRemote(): RcRemote | undefined {
    const rc = (globalThis as unknown as Record<symbol, unknown>)[RC_KEY]
    if (!rc) return undefined
    if (
        typeof (rc as RcRemote).ask !== 'function' ||
        typeof (rc as RcRemote).askAvailable !== 'function'
    )
        return undefined
    return rc as RcRemote
}

// FIFO mutex serializing concurrent relay calls — the user can only answer
// one relayed question at a time (TUI or phone).
const relayMutexQueue: (() => void)[] = []
let relayMutexHeld = false

async function acquireRelayMutex(): Promise<() => void> {
    if (!relayMutexHeld) {
        relayMutexHeld = true
        return () => {
            const next = relayMutexQueue.shift()
            if (next) next()
            else relayMutexHeld = false
        }
    }
    return new Promise(resolve => {
        relayMutexQueue.push(() => {
            resolve(() => {
                const next = relayMutexQueue.shift()
                if (next) next()
                else relayMutexHeld = false
            })
        })
    })
}

type RelayUiRequest = (
    event: { method: string; id: string; [key: string]: unknown },
    agentName: string,
    signal: AbortSignal
) => Promise<Record<string, unknown> | null>

function buildRelayUiRequest(ctx: ExtensionContext): RelayUiRequest {
    return async (event, agentName, relaySignal) => {
        const method = event.method
        const title = String(event.title ?? '')
        const rc = rcRemote()

        if (rc?.askAvailable()) {
            if (method === 'select') {
                const options = Array.isArray(event.options) ? event.options : []
                const answer = await rc.ask({
                    kind: 'ask_user_question',
                    params: {
                        questions: [
                            {
                                id: 'Q1',
                                label: agentName,
                                prompt: `[${agentName}] ${title}`,
                                options: options.map((o: string) => ({ label: o, value: o })),
                                allowOther: false,
                            },
                        ],
                    },
                    signal: relaySignal,
                })
                if (!answer || answer === 'dismissed') return null
                return { value: answer[0].value }
            }
            if (method === 'confirm') {
                const message = String(event.message ?? '')
                const answer = await rc.ask({
                    kind: 'ask_user_question',
                    params: {
                        questions: [
                            {
                                id: 'Q1',
                                label: agentName,
                                prompt: `[${agentName}] ${title}: ${message}`,
                                options: [
                                    { label: 'Yes', value: 'yes' },
                                    { label: 'No', value: 'no' },
                                ],
                                allowOther: false,
                            },
                        ],
                    },
                    signal: relaySignal,
                })
                if (!answer || answer === 'dismissed') return null
                return { confirmed: answer[0].value === 'yes' }
            }
            if (method === 'input') {
                const answer = await rc.ask({
                    kind: 'ask_user_question',
                    params: {
                        questions: [
                            {
                                id: 'Q1',
                                label: agentName,
                                prompt: `[${agentName}] ${title}`,
                                options: [],
                                allowOther: true,
                            },
                        ],
                    },
                    signal: relaySignal,
                })
                if (!answer || answer === 'dismissed') return null
                return { value: answer[0].label }
            }
            return null
        }

        // TUI fallback — select/input/confirm with signal support exist at runtime
        // (rpc-mode.ts) but are absent from the local type stubs.
        const ui = ctx.ui as unknown as {
            select(
                title: string,
                options: string[],
                opts?: { signal?: AbortSignal }
            ): Promise<string | undefined>
            confirm(
                title: string,
                message: string,
                opts?: { signal?: AbortSignal }
            ): Promise<boolean>
            input(
                title: string,
                defaultValue?: string,
                opts?: { signal?: AbortSignal }
            ): Promise<string | undefined>
        }

        if (method === 'select') {
            const options = Array.isArray(event.options) ? event.options : []
            const result = await ui.select(`[${agentName}] ${title}`, options as string[], {
                signal: relaySignal,
            })
            return result !== undefined ? { value: result } : null
        }
        if (method === 'confirm') {
            const message = String(event.message ?? '')
            const result = await ui.confirm(`[${agentName}] ${title}`, message, {
                signal: relaySignal,
            })
            return { confirmed: result }
        }
        if (method === 'input') {
            const placeholder = String(event.placeholder ?? '')
            const result = await ui.input(`[${agentName}] ${title}`, placeholder, {
                signal: relaySignal,
            })
            return result !== undefined ? { value: result } : null
        }

        return null
    }
}

type SubagentStreamEvent = { type: string; [key: string]: unknown }

interface ActiveSubagent {
    id: string
    agent: string
    task: string
    cwd: string
    proc: ChildProcess
    // Spawn time (epoch ms) — drives the elapsed column in the manager view.
    startedAt: number
    // Live per-run counters for the footer status line: the authoritative
    // accumulation lives in runSingleAgent's closure, so these are mirrored
    // from assistant message_end frames for the registry's readers.
    turns: number
    outputTokens: number
    eventEmitter: EventEmitter
    settled: boolean
    events: SubagentStreamEvent[]
    // Latest still-queued steer texts, replaced wholesale on every
    // queue_update frame; seeded empty at spawn, read by the attach view.
    pendingSteers: string[]
    // Steer handle for a new LLM turn; wired at spawn so the attach view and
    // subagent_steer can reach it later. Reports a failed stdin write instead
    // of swallowing it.
    steer: (message: string) => SteerOutcome
    // The run's own abort source. Background runs have no parent signal, so
    // without this their only kill path was a bare SIGTERM with no escalation.
    abort: () => void
    // Spawn-time background (the tool's default): detached from the
    // tool call from the first frame, so there is nothing to convert later.
    spawnBackground: boolean
    // Runtime backgrounding (docs/plans/subagent-runtime-background.md): the
    // manager view's `b` key converts a foreground single-mode tool-call run
    // mid-flight. Wired only for backgroundable runs.
    backgroundize?: () => boolean
    // Set once backgroundize succeeds; the manager's bg badge and the tool's
    // "sent to background" result read it.
    runtimeBackgrounded?: boolean
}

// A steer is a queued message, not a redirect: the write is accepted here, the
// child's acceptance and its effect are both asynchronous and unobserved.
// `undefined` means the stdin write was accepted; a string is its failure reason.
type SteerOutcome = string | undefined

const activeSubagents = new Map<string, ActiveSubagent>()

// Terminal outcomes of runs this process settled. A foreground success deletes
// its meta, and a resumed run's meta carries no status until it exits, so this
// is what lets the control listing report those outcomes. Keyed by run id,
// scoped by the session that spawned it.
interface SettledRunOutcome {
    status: 'succeeded' | 'failed' | 'aborted'
    agent: string
    task: string
    startedAt: string
    parentSessionId?: string
    /** The store the run lived in; a row is only listed against the same store. */
    subagentsDir: string
}

const settledRunOutcomes = new Map<string, SettledRunOutcome>()

// Outcomes of other sessions are never listed (list() filters by session), so
// this is memory hygiene for long-lived processes that switch sessions.
function pruneSettledRunOutcomes(sessionId: string | undefined): void {
    for (const [id, outcome] of settledRunOutcomes) {
        if (outcome.parentSessionId !== sessionId) settledRunOutcomes.delete(id)
    }
}

// Global cross-extension bus, handed over by the extension host in the
// default export; processLine runs in child callbacks that can only reach it
// through module scope.
let eventBus: EventBus | undefined

// Id of the pi session this extension instance serves. One pi process serves
// one session, so module scope is the single source of truth; every entry
// point that can spawn or list refreshes it from its ExtensionContext
// (mirroring the rc extension's defensive getSessionId cast). Undefined when
// the host does not expose one — spawns then omit parentSessionId and scoped
// listings hide everything rather than leak other sessions' runs.
let currentPiSessionId: string | undefined

function sessionIdFromContext(ctx: ExtensionContext): string | undefined {
    return (
        ctx?.sessionManager as { getSessionId?: () => string } | undefined
    )?.getSessionId?.()
}

function capturePiSessionId(ctx: ExtensionContext): void {
    currentPiSessionId = sessionIdFromContext(ctx)
    // Footer status needs an ExtensionContext to reach ctx.ui; every entry
    // point that can spawn or settle a subagent passes through here, so this
    // is the single capture point for the latest one.
    latestExtensionCtx = ctx
}

function registerActiveSubagent(entry: ActiveSubagent): void {
    // A resume reuses the id; the previous run's outcome is no longer its state.
    settledRunOutcomes.delete(entry.id)
    activeSubagents.set(entry.id, entry)
}

function unregisterActiveSubagent(id: string): void {
    activeSubagents.delete(id)
}

// Latest ExtensionContext seen at any entry point — the footer status runs
// from child callbacks (spawn/close) that have no ctx of their own.
let latestExtensionCtx: ExtensionContext | undefined

// pi caches the extension factory per cwd, so this module is evaluated once per
// process and survives session replacement. Session-scoped state is therefore
// advanced explicitly via sessionEpoch: a run captures the epoch at spawn and is
// suppressed when it no longer matches the current session (see
// settleBackgroundRun/isCurrentSessionRun).

// Single 10s timer driving the footer clock while any subagent runs; started and
// stopped inside refreshSubagentStatus so callers never manage it.
let subagentStatusTimer: ReturnType<typeof setInterval> | undefined

// Settled background runs awaiting subagent_collect (slice 4). Kept OUT of
// activeSubagents: that entry unregisters at process close and has a proc.
const backgroundResults = new Map<string, SingleResult>()

// Latest ExtensionAPI handed over by the host — the coalesced notification
// drain fires from a timer callback that has no other pi reference.
let latestPi: ExtensionAPI | undefined

// The ExtensionAPI the settlement entry renderer was registered on. Identity,
// not a boolean: a session reload hands over a fresh API that needs its own
// registration, while a reload of the same instance must not double-register.
let entryRendererPi: ExtensionAPI | undefined

// Coalesced completion notifications (spec 1.2.3): settlements enqueue a
// per-id block; the drain clears the queue BEFORE sending so a block
// enqueued mid-drain arms a fresh timer instead of merging late or dropping.
let notifyQueue: SingleResult[] = []
let notifyDrainTimer: ReturnType<typeof setTimeout> | undefined

function subagentStatusText(): string {
    const entries = [...activeSubagents.values()]
    const pairs = entries.slice(0, SUBAGENT_STATUS_MAX_ITEMS).map(entry => {
        const counters = [
            entry.turns > 0 ? `${entry.turns}t` : '',
            entry.outputTokens > 0 ? `↓${formatTokens(entry.outputTokens)}` : '',
        ]
            .filter(Boolean)
            .join(' ')
        return (
            `${entry.agent} ${shortSubagentId(entry.id).slice(-4)} ` +
            `${formatElapsedMs(Date.now() - entry.startedAt)}` +
            (counters ? ` ${counters}` : '')
        )
    })
    const extras = entries.length - pairs.length
    if (extras > 0) pairs.push(`+${extras}`)
    // A task preview only fits once there is a single agent; with two or more
    // it would crowd out the counters the line exists to show.
    const suffix =
        entries.length === 1
            ? ` — ${previewText(entries[0].task, SUBAGENT_STATUS_TASK_PREVIEW_CHARS)}`
            : ''
    return `⏳ ${entries.length}: ${pairs.join(', ')}${suffix}`
}

// Idempotent recompute of the running-only footer line. The timer and the
// line stop/clear as soon as the running count reaches 0; a ready-only state
// no longer keeps the line or the 10s tick (settled runs live solely in
// backgroundResults for subagent_collect).
function refreshSubagentStatus(): void {
    const ctx = latestExtensionCtx
    if (!ctx) return
    const running = activeSubagents.size
    if (running === 0) {
        if (subagentStatusTimer) {
            clearInterval(subagentStatusTimer)
            subagentStatusTimer = undefined
        }
    } else if (!subagentStatusTimer) {
        subagentStatusTimer = setInterval(
            () => refreshSubagentStatus(),
            SUBAGENT_STATUS_INTERVAL_MS
        )
        subagentStatusTimer.unref()
    }
    // Print mode and no-UI hosts never want the footer line; do not assume
    // the host no-ops setStatus for them.
    if (ctx.hasUI === false || ctx.mode === 'print') return
    try {
        ctx.ui.setStatus?.('subagent', running === 0 ? undefined : subagentStatusText())
    } catch {
        // Footer status is best-effort; never propagate into spawn/close paths.
    }
}

// Background settlement sink (spec 1.2.2): defensive unregister FIRST (the
// exit-fallback path can settle without the close handler having unregistered,
// which would otherwise leave the id in both maps), then store, coalesced
// notify enqueue, footer refresh. Every step is independently guarded — the
// store-before-notify ordering IS the shutdown containment.
function settleBackgroundRun(id: string, result: SingleResult, runEpoch: number): void {
    // A run from a torn-down session must not store or notify into the new one.
    if (!isCurrentSessionRun(runEpoch)) return
    try {
        unregisterActiveSubagent(id)
    } catch {
        // Idempotent defensive step; must never block settlement.
    }
    try {
        backgroundResults.set(id, result)
    } catch {
        // Store is the critical step; if it throws nothing else is meaningful.
    }
    try {
        enqueueBackgroundNotification(result)
    } catch {
        // Notify must not lose the store.
    }
    try {
        refreshSubagentStatus()
    } catch {
        // Refresh must not lose the notify.
    }
}

// The async token a background run's spawn details report as `asyncDir`.
function backgroundRunAsyncToken(subagentId: string): string {
    return asyncRunToken(getSubagentsDir(), subagentId)
}

// One shot per extension load. Retention is housekeeping for directories nothing
// in this process references any more, so a single delayed pass is enough; the
// timer must not keep the process alive.
let asyncRetentionSweepScheduled = false
function scheduleAsyncRetentionSweep(): void {
    if (asyncRetentionSweepScheduled) return
    asyncRetentionSweepScheduled = true
    const timer = setTimeout(() => {
        sweepExpiredAsyncDirs(getSubagentsDir(), {
            // Read at sweep time: a run registered after the timer was armed is
            // still live and must not be swept.
            protectedRunIds: new Set(activeSubagents.keys()),
        })
    }, ASYNC_RETENTION_SWEEP_DELAY_MS)
    timer.unref()
}

// Narrowed on purpose: the drain sends exactly one custom message; the row
// payload rides in `details` instead of a session entry.
function settlementSink(pi: ExtensionAPI): TerminalNoticeSink {
    return { sendMessage: (message, options) => pi.sendMessage(message, options) }
}

function backgroundSettlementStatus(result: SingleResult): TerminalRunStatus {
    if (result.aborted) return 'aborted'
    return isFailedResult(result) ? 'failed' : 'succeeded'
}

// Row-facing per-id block: keeps the report body for host-rendered rows.
function buildBackgroundNotification(result: SingleResult): string {
    const shortId = shortSubagentId(result.subagentId)
    if (isFailedResult(result)) {
        return [
            `Background subagent ${shortId} (${result.agent}) ${
                result.aborted ? 'aborted' : 'failed'
            }.`,
            formatFailureReport(result),
            result.resumeNote ?? '',
            formatResumeHint(result) ? `/subagents resume ${shortId}` : '',
            `Call subagent_collect { id: "${shortId}" } for the full result.`,
            'If you already collected this id, no action is needed.',
        ]
            .filter(Boolean)
            .join('\n\n')
    }
    const finalOutput = getFinalOutput(result.messages)
    const notification = [
        `Background subagent ${shortId} (${result.agent}) finished.`,
        finalOutput.length > INSPECT_FINAL_OUTPUT_CAP
            ? `${finalOutput.slice(0, INSPECT_FINAL_OUTPUT_CAP)}...`
            : finalOutput,
        formatUsageStats(result.usage, result.model),
        `Call subagent_collect { id: "${shortId}" } for the full result.`,
        'If you already collected this id, no action is needed.',
    ].join('\n\n')
    return result.resumeNote ? `${notification}\n\n${result.resumeNote}` : notification
}

// Model-facing wake text: the report reaches the model only through collect.
function buildBackgroundWakeText(result: SingleResult): string {
    const shortId = shortSubagentId(result.subagentId)
    const failed = isFailedResult(result)
    const lines = [
        failed
            ? `Background subagent ${shortId} (${result.agent}) ${
                  result.aborted ? 'aborted' : 'failed'
              }.`
            : `Background subagent ${shortId} (${result.agent}) finished.`,
    ]
    if (failed) {
        if (formatResumeHint(result)) lines.push(`/subagents resume ${shortId}`)
    } else {
        lines.push(formatUsageStats(result.usage, result.model))
    }
    lines.push(`Call subagent_collect { id: "${shortId}" } for the full result.`)
    lines.push('If you already collected this id, no action is needed.')
    if (result.resumeNote) lines.push(result.resumeNote)
    return lines.filter(Boolean).join('\n\n')
}

function buildBackgroundNotificationItem(result: SingleResult): SubagentTerminalNoticeData {
    const shortId = shortSubagentId(result.subagentId)
    return buildTerminalNotice({
        agent: result.agent,
        status: backgroundSettlementStatus(result),
        asyncToken: backgroundRunAsyncToken(result.subagentId),
        notification: { shortId, text: buildBackgroundNotification(result) },
    }).data
}

function enqueueBackgroundNotification(result: SingleResult): void {
    notifyQueue.push(result)
    if (!notifyDrainTimer) {
        notifyDrainTimer = setTimeout(drainBackgroundNotifications, 100)
        notifyDrainTimer.unref()
    }
}

// One message per drain covering every block enqueued since the last drain
// (kill-sweeps settle within ms of each other → one message, one turn of N
// parallel subagent_collect calls). The snapshot AND clear happen before the
// send: a block enqueued mid-drain sees no pending timer and arms a fresh one
// (never merged late, dropped, or double-counted).
function drainBackgroundNotifications(): void {
    notifyDrainTimer = undefined
    const batch = notifyQueue
    notifyQueue = []
    const liveBatch = batch.filter(r => backgroundResults.get(r.subagentId) === r)
    if (liveBatch.length === 0) return
    const message = buildTerminalNoticeMessage(
        liveBatch.map(buildBackgroundNotificationItem),
        liveBatch.map(buildBackgroundWakeText).join('\n\n')
    )
    const pi = latestPi
    emitTerminalNotice(pi && settlementSink(pi), message, err => {
        subagentDebugLog(
            `[subagent:background] notify failed: ${err instanceof Error ? err.message : String(err)}`
        )
    })
}

// Ring-buffer push: cap retained events so long-running children cannot grow
// memory unboundedly while still keeping recent history for late-attach replay.
function pushSubagentEvent(entry: ActiveSubagent, event: SubagentStreamEvent): void {
    entry.events.push(event)
    if (entry.events.length > RING_BUFFER_MAX_EVENTS) {
        entry.events.splice(0, entry.events.length - RING_BUFFER_MAX_EVENTS)
    }
}

// Crash/exit safety net: pi's uncaughtException path calls process.exit without
// disposing the runtime, so session_shutdown is NOT emitted there — SIGTERM every
// live subagent from the exit hook instead. Session *replacement* keeps the
// process alive and is covered by the session_shutdown handler; on a normal quit
// both run and the kill is idempotent. Best-effort only: the event loop stops once
// 'exit' handlers return, so no SIGKILL escalation can follow.
process.on('exit', () => {
    for (const entry of activeSubagents.values()) {
        try {
            entry.proc.kill('SIGTERM')
        } catch {
            /* already dead */
        }
    }
})

// File-only diagnostics, opt-in via the same gate as rc/debug.ts (PI_RC_DEBUG=1
// or PI_RC_DEBUG_FILE → ~/.pi/agent/rc-debug.log). console.* output lands in
// the TUI, so even lifecycle-only logging must not use it.
function subagentDebugLog(msg: string): void {
    const fromEnv = process.env.PI_RC_DEBUG_FILE?.trim()
    const target =
        fromEnv ||
        (process.env.PI_RC_DEBUG?.trim()
            ? path.join(os.homedir(), '.pi', 'agent', 'rc-debug.log')
            : null)
    if (!target) return
    try {
        fs.appendFileSync(target, `[${new Date().toISOString()}] ${msg}\n`)
    } catch {
        // Diagnostics must never break a run
    }
}

function formatTokens(count: number): string {
    if (count < 1000) return count.toString()
    if (count < 10000) return `${(count / 1000).toFixed(1)}k`
    if (count < 1000000) return `${Math.round(count / 1000)}k`
    return `${(count / 1000000).toFixed(1)}M`
}

function formatElapsedMs(ms: number): string {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000))
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}m`
    if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, '0')}s`
    return `${seconds}s`
}

function formatUsageStats(
    usage: {
        input: number
        output: number
        cacheRead: number
        cacheWrite: number
        cost: number
        contextTokens?: number
        turns?: number
    },
    model?: string
): string {
    const parts: string[] = []
    if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? 's' : ''}`)
    if (usage.input) parts.push(`↑${formatTokens(usage.input)}`)
    if (usage.output) parts.push(`↓${formatTokens(usage.output)}`)
    if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`)
    if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`)
    if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`)
    if (usage.contextTokens && usage.contextTokens > 0) {
        parts.push(`ctx:${formatTokens(usage.contextTokens)}`)
    }
    if (model) parts.push(model)
    return parts.join(' ')
}

function previewText(text: string, maxChars: number): string {
    const collapsed = text.replace(/\s+/g, ' ').trim()
    return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars)}...` : collapsed
}

// pi's host aborts the session when a component returns a line wider than the
// terminal, so every custom render() funnels its result through here.
function clampLines(lines: string[], width: number): string[] {
    return lines.map(line => truncateToWidth(line, width))
}

/** `cd <dir> && rest` — the form the bash tool call gets when the model re-states the run cwd. */
const SHELL_CD_PREFIX = /^\s*cd\s+(?:--\s+)?("[^"]*"|'[^']*'|[^\s;&|]+)\s*&&\s*(\S[\s\S]*)$/

/**
 * Subagent bash rows otherwise all begin with the same `cd <run cwd> &&`, which
 * pushes the distinguishing part of the command past the truncation point. Display-only:
 * a `cd` into any other directory is kept, since it carries information. Mirrors
 * smart-fold's helper so both surfaces read the same command.
 */
function stripRedundantCd(
    args: Record<string, unknown>,
    cwd: string | undefined
): Record<string, unknown> {
    if (!cwd) return args
    const command = args.command
    if (typeof command !== 'string') return args
    const match = SHELL_CD_PREFIX.exec(command)
    if (!match) return args
    const target = match[1].replace(/^(['"])([\s\S]*)\1$/, '$2')
    if (/[$*?`]/.test(target)) return args // cannot resolve a variable or glob
    const runCwd = path.resolve(cwd)
    const resolved =
        target === '~' || target.startsWith('~/')
            ? path.resolve(os.homedir(), target.slice(2))
            : path.resolve(runCwd, target)
    if (resolved !== runCwd) return args
    return { ...args, command: match[2] }
}

function formatToolCall(
    toolName: string,
    args: Record<string, unknown>,
    themeFg: (color: any, text: string) => string,
    cwd?: string
): string {
    const shortenPath = (p: string) => {
        const home = os.homedir()
        return p.startsWith(home) ? `~${p.slice(home.length)}` : p
    }

    switch (toolName) {
        case 'bash': {
            const command = (stripRedundantCd(args, cwd).command as string) || '...'
            const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command
            return themeFg('muted', '$ ') + themeFg('toolOutput', preview)
        }
        case 'read': {
            const rawPath = (args.file_path || args.path || '...') as string
            const filePath = shortenPath(rawPath)
            const offset = args.offset as number | undefined
            const limit = args.limit as number | undefined
            let text = themeFg('accent', filePath)
            if (offset !== undefined || limit !== undefined) {
                const startLine = offset ?? 1
                const endLine = limit !== undefined ? startLine + limit - 1 : ''
                text += themeFg('warning', `:${startLine}${endLine ? `-${endLine}` : ''}`)
            }
            return themeFg('muted', 'read ') + text
        }
        case 'write': {
            const rawPath = (args.file_path || args.path || '...') as string
            const filePath = shortenPath(rawPath)
            const content = (args.content || '') as string
            const lines = content.split('\n').length
            let text = themeFg('muted', 'write ') + themeFg('accent', filePath)
            if (lines > 1) text += themeFg('dim', ` (${lines} lines)`)
            return text
        }
        case 'edit': {
            const rawPath = (args.file_path || args.path || '...') as string
            return themeFg('muted', 'edit ') + themeFg('accent', shortenPath(rawPath))
        }
        case 'ls': {
            const rawPath = (args.path || '.') as string
            return themeFg('muted', 'ls ') + themeFg('accent', shortenPath(rawPath))
        }
        case 'find': {
            const pattern = (args.pattern || '*') as string
            const rawPath = (args.path || '.') as string
            return (
                themeFg('muted', 'find ') +
                themeFg('accent', pattern) +
                themeFg('dim', ` in ${shortenPath(rawPath)}`)
            )
        }
        case 'grep': {
            const pattern = (args.pattern || '') as string
            const rawPath = (args.path || '.') as string
            return (
                themeFg('muted', 'grep ') +
                themeFg('accent', `/${pattern}/`) +
                themeFg('dim', ` in ${shortenPath(rawPath)}`)
            )
        }
        default: {
            const argsStr = JSON.stringify(args)
            const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr
            return themeFg('accent', toolName) + themeFg('dim', ` ${preview}`)
        }
    }
}

interface UsageStats {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    cost: number
    contextTokens: number
    turns: number
}

interface SingleResult {
    agent: string
    agentSource: 'user' | 'project' | 'unknown'
    task: string
    subagentId: string
    sessionPath: string
    exitCode: number
    messages: Message[]
    stderr: string
    usage: UsageStats
    model?: string
    stopReason?: string
    aborted?: boolean
    resumeNote?: string
    errorMessage?: string
    // Run cwd; display-only, lets the renderer drop a redundant `cd <cwd> &&`
    // from bash rows. Never feeds execution.
    cwd?: string
    // Set when a foreground run was runtime-backgrounded: the awaiting tool
    // call returned early with the backgrounded notice instead of the result.
    runtimeBackgrounded?: boolean
}

interface SubagentDetails {
    mode: 'single'
    agentScope: AgentScope
    projectAgentsDir: string | null
    results: SingleResult[]
    // Background single runs only: external trackers key the completion notice
    // on these (see async-notice.ts). Both are absent for foreground runs,
    // whose tool result already carries the outcome.
    asyncId?: string
    asyncDir?: string
    // The transcript the background child writes (or will write, for a run that
    // has not created it yet). A tracker follows it for live progress.
    asyncSessionFile?: string
}

interface SubagentMeta {
    agent: string
    task: string
    model?: string
    thinkingLevel?: ThinkingLevel
    startedAt: string
    promptHash: string
    // Pi session that spawned (or last resumed) the run. Listing surfaces
    // scope to the current session's id; runs without the field (pre-scoping
    // metas) stay resolvable by explicit full id.
    parentSessionId?: string
    // Tool call id of the parent session's `subagent` invocation; lets downstream
    // tooling correlate a persisted run with the transcript step that spawned it.
    toolCallId?: string
    resumedCount?: number
    status?: 'succeeded' | 'failed' | 'aborted'
    stopReason?: string
    exitCode?: number
    sessionHeaderId?: string
    // Run cwd at spawn; absent on metas written before it was recorded.
    cwd?: string
}

interface ResumeTarget {
    id: string
    meta: SubagentMeta
    /** The agent this resume runs as: explicit, or the one the run recorded. */
    agent: string
}

function getFinalOutput(messages: Message[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.role === 'assistant') {
            for (const part of msg.content) {
                if (part.type === 'text') return part.text
            }
        }
    }
    return ''
}

function isFailedResult(result: SingleResult): boolean {
    return (
        result.aborted === true ||
        result.exitCode !== 0 ||
        result.stopReason === 'error' ||
        result.stopReason === 'aborted'
    )
}

function sessionArtifactsPersisted(result: SingleResult): boolean {
    if (!result.subagentId) return false
    const { session, meta } = getSubagentFilePaths(result.subagentId)
    return fs.existsSync(session) || fs.existsSync(meta)
}

function formatResumeHint(result: SingleResult): string | null {
    // Resume is only meaningful when spawn artifacts exist; pre-spawn failures
    // (e.g. unknown agent) leave nothing to inspect or resume.
    if (!sessionArtifactsPersisted(result)) return null
    return [
        `Subagent ID: ${shortSubagentId(result.subagentId)}`,
        `Inspect with subagent_inspect; continue with subagent ` +
            `{agent: "${result.agent}", task: "<continuation instruction>", resume: "${shortSubagentId(result.subagentId)}"}.`,
    ].join('\n')
}

function formatFailureReport(result: SingleResult): string {
    const outcome = result.aborted
        ? 'aborted'
        : `failed${result.stopReason && result.stopReason !== 'end' ? ` (${result.stopReason})` : ''}`
    const lines: string[] = [`Agent "${result.agent}" ${outcome}.`]
    const diagnostic = result.errorMessage || result.stderr.trim()
    if (diagnostic) lines.push(diagnostic)
    const partialOutput = getFinalOutput(result.messages)
    if (partialOutput) lines.push(`Partial output:\n${partialOutput}`)
    else if (result.aborted) lines.push('No partial output was persisted before interruption.')
    const hint = formatResumeHint(result)
    if (hint) lines.push(hint)
    return lines.join('\n\n')
}

// A miss is text plus `isError: true`. The text keeps the diagnosis in one line
// (FAILED: reason + next step); the error flag is what tells external trackers that
// this call settled with no run behind it — a non-error result carrying no result
// list, async id, or completion notice leaves their `running` row orphaned forever.
export function recoverableMiss(reason: string): string {
    // First line only: the resume misses append a persisted-run listing written for
    // humans, and the model only acts on the reason and the next step.
    const [firstLine = ''] = reason.split('\n')
    return `FAILED: ${firstLine.trim()}`
}

// The meta sidecar is written before the child is spawned, so artifacts exist for
// every run that got that far. Their absence means no child ever started: there is
// nothing to inspect, resume, or report as a delegation failure.
export function preSpawnMissReason(
    result: SingleResult,
    subject?: string
): string | undefined {
    if (!isFailedResult(result) || sessionArtifactsPersisted(result)) return undefined
    const diagnostic = (result.errorMessage || result.stderr.trim()).split('\n')[0].trim()
    return `${subject ?? `agent "${result.agent}"`} did not start: ${
        diagnostic || 'no diagnostic was captured'
    }`
}

type DisplayItem =
    | { type: 'text'; text: string }
    | { type: 'toolCall'; name: string; args: Record<string, any> }

function getDisplayItems(messages: Message[]): DisplayItem[] {
    const items: DisplayItem[] = []
    for (const msg of messages) {
        if (msg.role === 'assistant') {
            for (const part of msg.content) {
                if (part.type === 'text') items.push({ type: 'text', text: part.text })
                else if (part.type === 'toolCall')
                    items.push({
                        type: 'toolCall',
                        name: part.name,
                        args: part.arguments,
                    })
            }
        }
    }
    return items
}

async function writePromptToTempFile(
    agentName: string,
    prompt: string
): Promise<{ dir: string; filePath: string }> {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pi-subagent-'))
    const safeName = agentName.replace(/[^\w.-]+/g, '_')
    const filePath = path.join(tmpDir, `prompt-${safeName}.md`)
    await withFileMutationQueue(filePath, async () => {
        await fs.promises.writeFile(filePath, prompt, {
            encoding: 'utf-8',
            mode: 0o600,
        })
    })
    return { dir: tmpDir, filePath }
}

function getSubagentsDir(): string {
    return path.join(getAgentDir(), 'subagents')
}

function getSubagentFilePaths(subagentId: string): {
    /** The transcript this run actually wrote (retention dir first, else legacy). */
    session: string
    /** Deterministic path a fresh background run is spawned with. */
    sessionAsync: string
    /** The run directory retention owns; absent for foreground-only runs. */
    asyncDir: string
    pid: string
    meta: string
} {
    const subagentsDir = getSubagentsDir()
    return {
        session: resolveRunTranscriptPath(subagentsDir, subagentId),
        sessionAsync: asyncRunTranscriptPath(subagentsDir, subagentId),
        asyncDir: asyncRunDir(subagentsDir, subagentId),
        pid: path.join(subagentsDir, `${subagentId}.pid`),
        meta: path.join(subagentsDir, `${subagentId}.meta`),
    }
}

function ensureSubagentsDir(): void {
    try {
        fs.mkdirSync(getSubagentsDir(), {
            recursive: true,
            mode: SUBAGENTS_DIR_MODE,
        })
        // mkdir's mode is masked by the process umask; enforce the private mode explicitly.
        fs.chmodSync(getSubagentsDir(), SUBAGENTS_DIR_MODE)
    } catch (err) {
        /* persistence setup failures must not crash the delegation; the child run surfaces them */
        subagentDebugLog(
            `[subagent] subagents dir setup failed (${getSubagentsDir()}, ${
                (err as NodeJS.ErrnoException).syscall ?? 'setup'
            }): ${err instanceof Error ? err.message : String(err)}`
        )
    }
}

function writeSubagentMetaFile(metaPath: string, meta: SubagentMeta): void {
    try {
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, '\t'), {
            encoding: 'utf-8',
            mode: 0o600,
        })
    } catch (err) {
        // Resume/inspect list reads this sidecar; a lost write must at least leave a trace.
        subagentDebugLog(
            `[subagent] meta write failed (${metaPath}): ${err instanceof Error ? err.message : String(err)}`
        )
    }
}

function readSessionHeaderId(sessionPath: string): string | undefined {
    try {
        const firstLine = fs.readFileSync(sessionPath, 'utf-8').split('\n', 1)[0]
        const entry = JSON.parse(firstLine)
        if (entry?.type === 'session' && typeof entry.id === 'string') return entry.id
    } catch (err) {
        // A torn header drops the session id that resume needs for the original cwd.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            subagentDebugLog(
                `[subagent] session header unreadable (${sessionPath}): ${
                    err instanceof Error ? err.message : String(err)
                }`
            )
        }
    }
    return undefined
}

function removeSubagentFile(filePath: string): void {
    try {
        fs.rmSync(filePath, { force: true })
    } catch (err) {
        // A failed rm leaves a stale .pid guard, an orphaned .jsonl, or a phantom .meta entry.
        subagentDebugLog(
            `[subagent] rm failed (${filePath}): ${err instanceof Error ? err.message : String(err)}`
        )
    }
}

// The explicit delete path; the retention sweep removes expired terminal runs.
// Nothing serialises the two across processes — force: true makes a delete that
// loses the race a no-op rather than an error.
function removeSubagentDir(dirPath: string): void {
    try {
        fs.rmSync(dirPath, { recursive: true, force: true })
    } catch (err) {
        subagentDebugLog(
            `[subagent] rmdir failed (${dirPath}): ${err instanceof Error ? err.message : String(err)}`
        )
    }
}

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        // ESRCH means the pid is gone; EPERM means the process exists but is owned by another user.
        return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
}

interface PersistedSubagentEntry {
    id: string
    meta?: SubagentMeta
}

function listPersistedSubagents(): PersistedSubagentEntry[] {
    const dir = getSubagentsDir()
    let metaFiles: string[]
    try {
        metaFiles = fs.readdirSync(dir).filter(file => file.endsWith('.meta'))
    } catch {
        return []
    }
    return metaFiles
        .map(file => {
            const id = file.slice(0, -'.meta'.length)
            try {
                return {
                    id,
                    meta: JSON.parse(
                        fs.readFileSync(path.join(dir, file), 'utf-8')
                    ) as SubagentMeta,
                }
            } catch {
                return { id }
            }
        })
        .sort((a, b) => a.id.localeCompare(b.id))
}

// Session-scoped view of the persisted runs: only metas whose parentSessionId
// matches the current session. Runs without the field (pre-scoping metas, and
// anything spawned while the session id was unavailable) are hidden from all
// listing surfaces but stay resolvable by explicit full id — explicit id is
// explicit intent, and the live-pid guard already refuses other sessions'
// running children.
function listSessionPersistedSubagents(): PersistedSubagentEntry[] {
    const sessionId = currentPiSessionId
    if (!sessionId) return []
    return listPersistedSubagents().filter(entry => entry.meta?.parentSessionId === sessionId)
}

// Listing surfaces show what needs attention: interrupted, failed, or still
// running. A success keeps its meta only as an outcome record, so it stays
// reachable by id (inspect, resume, suffix resolution) but is not listed.
function listSessionListedSubagents(): PersistedSubagentEntry[] {
    return listSessionPersistedSubagents().filter(entry => entry.meta?.status !== 'succeeded')
}

// Listed persisted runs of the current session with a readable meta, not owned
// by a live process (this session's running children are registry entries,
// another session's by a live pidfile). Powers /subagents resume id omission
// and the manager view's PERSISTED section (§11).
function listSessionResumableSubagents(): PersistedSubagentEntry[] {
    return listSessionListedSubagents().filter(
        entry =>
            entry.meta !== undefined &&
            deriveSubagentRunStatus(entry.id, entry.meta).status !== 'running'
    )
}

function formatPersistedSubagentsList(entries: PersistedSubagentEntry[]): string[] {
    return entries.map(entry => {
        if (!entry.meta) return `- ${shortSubagentId(entry.id)} — (meta sidecar unreadable)`
        return `- ${shortSubagentId(entry.id)} — agent: ${entry.meta.agent}, status: ${
            entry.meta.status ?? 'unknown'
        }, task: ${previewText(entry.meta.task, LIST_TASK_PREVIEW_CHARS)}`
    })
}

function formatAvailableSubagentsError(resumeId: string): string {
    // Headline first, on one line: the tool surfaces only that line as its FAILED:
    // reason, so the next step has to live there, not in the listing below.
    const headline =
        `No subagent found with id "${resumeId}" (completed foreground runs are cleaned up); ` +
        're-dispatch with subagent {agent, task} instead of resuming.'
    const entries = listSessionListedSubagents()
    if (entries.length === 0) {
        return (
            `${headline} No persisted subagent runs from this session in ${getSubagentsDir()} ` +
            '(runs from other pi sessions are hidden — reference one by its full id).'
        )
    }
    return [
        headline,
        'Persisted runs from this session:',
        ...formatPersistedSubagentsList(entries),
        'Runs from other pi sessions are hidden; reference one by its full id.',
    ].join('\n')
}

function formatSessionFileSize(sessionPath: string): string {
    try {
        const bytes = fs.statSync(sessionPath).size
        if (bytes < 1024) return `${bytes} B`
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    } catch {
        // pi creates the session file at the first message_end, so runs interrupted
        // before that point have no file yet.
        return 'no file yet'
    }
}

function buildSubagentsListReport(): string {
    // Successes are not listed, so every entry is running, interrupted, or failed.
    // Missing-meta entries fall back to the uuidv7 id, which embeds a creation timestamp.
    // Scoped to the current session (§11): other sessions' runs are hidden from
    // listings but stay reachable by explicit full id.
    const entries = [...listSessionListedSubagents()].sort((a, b) =>
        (b.meta?.startedAt ?? b.id).localeCompare(a.meta?.startedAt ?? a.id)
    )
    if (entries.length === 0) return 'No persisted subagent runs from this session.'

    const dir = getSubagentsDir()
    const lines = entries.map(entry => {
        const status = formatSubagentStatus(deriveSubagentRunStatus(entry.id, entry.meta))
        const agent = entry.meta?.agent ?? 'unknown'
        const task = entry.meta
            ? previewText(entry.meta.task, LIST_TASK_PREVIEW_CHARS)
            : '(meta sidecar unreadable)'
        const size = formatSessionFileSize(getSubagentFilePaths(entry.id).session)
        return `- ${shortSubagentId(entry.id)} — agent: ${agent}, status: ${status}, size: ${size}, task: ${task}`
    })
    return [
        ...lines,
        `${entries.length} persisted subagent run${entries.length === 1 ? '' : 's'} from this session in ${dir}`,
        `session: ${currentPiSessionId ?? 'unknown'}`,
        `runs from other pi sessions are hidden — inspect/resume them by full id; ` +
            `inspect: subagent_inspect <id>; resume: /subagents resume <id>`,
    ].join('\n')
}

function formatRunningSubagentsList(entries: ActiveSubagent[]): string[] {
    return entries.map(
        entry =>
            `- ${shortSubagentId(entry.id)} — agent: ${entry.agent}, task: ${previewText(
                entry.task,
                LIST_TASK_PREVIEW_CHARS
            )}`
    )
}

// Honest steer receipt: the write was accepted, nothing more is known. Every line
// here exists to stop the model reading "steer" as "corrected".
function buildSteerResult(entry: ActiveSubagent): string {
    const shortId = shortSubagentId(entry.id)
    return `Message queued for delivery to ${shortId} at its next tool round — not yet in effect.`
}

function resolveAttachTarget(id?: string): ActiveSubagent | string {
    // Settled children are on their way out of the registry (proc 'close'
    // removes them); attaching would auto-detach instantly, so they are not
    // offered as targets.
    const running = [...activeSubagents.values()].filter(entry => !entry.settled)

    if (id) {
        const exact = running.find(entry => entry.id === id)
        if (exact) return exact
        const matches = running.filter(entry => idMatches(id, entry.id))
        if (matches.length === 1) return matches[0]
        if (matches.length > 1) {
            return [
                `Ambiguous subagent id "${id}" matches ${matches.length} running subagents:`,
                ...formatRunningSubagentsList(matches),
                'Use more characters or the full id.',
            ].join('\n')
        }
        if (running.length === 0) {
            return `No running subagent matches "${id}". Start one with the subagent tool first.`
        }
        return [
            `No running subagent matches "${id}". Running subagents:`,
            ...formatRunningSubagentsList(running),
        ].join('\n')
    }

    if (running.length === 0) {
        return (
            'No running subagents. Delegate a task with the subagent tool and run ' +
            '/subagents attach while it is still running.'
        )
    }
    if (running.length === 1) return running[0]
    return [
        `${running.length} subagents are running:`,
        ...formatRunningSubagentsList(running),
        'Attach with: /subagents attach <id>',
    ].join('\n')
}

// Steer text extraction from typed terminal input. Bracketed pastes are
// handled separately in the attach view's handleInput; this covers single
// keys and raw multi-char reads. Legacy mode delivers printable text as-is;
// kitty-protocol terminals encode it in CSI-u sequences
// (decodeKittyPrintable). Anything with an escape prefix or control codes is
// not steer input.
function decodeSteerText(data: string): string | undefined {
    const decoded = decodeKittyPrintable(data)
    if (decoded) return decoded
    if (data.length === 0 || data.startsWith('\x1b')) return undefined
    // Raw multi-char reads (terminals that deliver a paste without bracketed
    // markers) normalize embedded \r/\n/\t to spaces so the read is not
    // rejected wholesale. Lone keys stay strict.
    const text = data.length > 1 ? data.replace(/[\r\n\t]+/g, ' ') : data
    for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0
        if (code < 0x20 || code === 0x7f) return undefined
    }
    return text
}

// Transcript items for the attach view. Only *_end events render, by
// design: live streaming partials (message_update) are skipped deliberately
// — the completed message_end supersedes them — and onEvent's
// renderable-type check gates cache invalidation, so skipped frames never
// trigger a rebuild. User-role message_end frames (the initial task prompt
// and steered messages) render as ‹you› marker lines. A steer's message_end
// is emitted only at delivery — the next LLM request boundary, possibly
// minutes after acceptance — so acceptance alone is invisible; queued
// texts render as ‹pending› lines in the attach view's render(), driven by
// queue_update frames, until delivery swaps them for the ‹you› line.
function buildAttachItems(
    events: SubagentStreamEvent[],
    themeFg: (color: any, text: string) => string,
    cwd?: string
): Component[] {
    const items: Component[] = []

    const pushToolResult = (msg: Message) => {
        for (const part of msg.content) {
            if (part.type === 'text' && part.text.trim()) {
                items.push(
                    new Text(
                        themeFg(
                            'toolOutput',
                            previewText(part.text, ATTACH_TOOL_OUTPUT_PREVIEW_CHARS)
                        ),
                        0,
                        0
                    )
                )
                return
            }
        }
    }

    for (const event of events) {
        if (event.type === 'steer_error') {
            items.push(
                new Text(
                    themeFg(
                        'error',
                        `‹err› ${previewText(String(event.error ?? 'steer rejected'), ATTACH_STEER_PREVIEW_CHARS)}`
                    ),
                    0,
                    0
                )
            )
            continue
        }
        if (event.type !== 'message_end' && event.type !== 'tool_result_end') continue
        const msg = event.message as Message | undefined
        if (!msg) continue
        if (msg.role === 'toolResult') {
            pushToolResult(msg)
        } else if (msg.role === 'user') {
            for (const part of msg.content) {
                if (part.type === 'text' && part.text.trim()) {
                    items.push(
                        new Text(
                            themeFg('muted', '‹you› ') +
                                themeFg(
                                    'dim',
                                    previewText(part.text, ATTACH_STEER_PREVIEW_CHARS)
                                ),
                            0,
                            0
                        )
                    )
                }
            }
        } else if (msg.role === 'assistant') {
            for (const part of msg.content) {
                if (part.type === 'text' && part.text.trim()) {
                    items.push(new Markdown(part.text, 0, 0, getMarkdownTheme()))
                } else if (part.type === 'thinking' && part.thinking.trim()) {
                    items.push(
                        new Text(
                            themeFg(
                                'dim',
                                previewText(part.thinking, ATTACH_THINKING_PREVIEW_CHARS)
                            ),
                            0,
                            0
                        )
                    )
                } else if (part.type === 'toolCall') {
                    items.push(
                        new Text(
                            themeFg('muted', '→ ') +
                                formatToolCall(part.name, part.arguments, themeFg, cwd),
                            0,
                            0
                        )
                    )
                }
            }
        }
    }
    return items
}

async function attachToSubagent(ctx: ExtensionContext, entry: ActiveSubagent): Promise<void> {
    const shortId = shortSubagentId(entry.id)

    await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
        let finished = false
        let followEnd = true
        let scrollTop = 0
        let cachedWidth = -1
        let cachedLines: string[] | undefined
        let steerBuffer = ''
        // Mirror of pi-tui's Focusable flag: the TUI assigns `component.focused`
        // on focus change, and render() reads it through a closure local.
        let focused = false
        // Still-queued steers: seeded from the registry snapshot (late
        // attach sees texts queued before the view opened), then replaced
        // wholesale on queue_update — the authoritative stream drops a text
        // at delivery, when it starts rendering as a ‹you› line via the
        // child's user-role message_end.
        let pendingSteers: string[] = [...entry.pendingSteers]
        // Steer rejections arrive emitter-only (parent-side metadata, not
        // child transcript, so the ring stays free of them); collected here
        // for as long as this view is open.
        const steerErrors: SubagentStreamEvent[] = []

        // The custom component lives in the editor dock, outside the layout
        // engine's reach — a nested ScrollView cannot scroll there (no
        // bounded viewport, no scroll translation; verified against
        // pi-tui's layout walk). Scrolling is manual: render every
        // transcript line, slice a window, and keep the TOTAL rendered height
        // (window + chrome) within this budget, so the dock never has to clip
        // the bottom rows (the steer row).
        const attachBudgetRows = () =>
            Math.max(0, tui.terminal.rows - ATTACH_RESERVED_TERMINAL_ROWS)
        // Window height settled on by the last render(); handleInput has no
        // width and must scroll by exactly what is on screen.
        let lastViewportHeight = ATTACH_MIN_VIEWPORT_LINES

        function rebuild(width: number): string[] {
            if (cachedLines && cachedWidth === width) return cachedLines
            const items = buildAttachItems(
                [...entry.events, ...steerErrors],
                theme.fg.bind(theme),
                entry.cwd
            )
            const lines: string[] = []
            for (let i = 0; i < items.length; i++) {
                if (i > 0) lines.push('')
                lines.push(...items[i].render(width))
            }
            cachedLines = lines
            cachedWidth = width
            return lines
        }

        function finish(): void {
            if (finished) return
            finished = true
            entry.eventEmitter.off('event', onEvent)
            entry.proc.removeListener('close', finish)
            done()
        }

        function onEvent(event: SubagentStreamEvent): void {
            if (event.type === 'agent_settled') {
                finish()
                return
            }
            if (event.type === 'queue_update') {
                // Replacement only — delivered texts are dropped by the
                // child's dequeue re-emission, so no matching against
                // transcript messages is needed. Pending lines render
                // outside the cached transcript, so no cache invalidation.
                if (Array.isArray(event.steering)) {
                    pendingSteers = event.steering.map(String)
                }
                tui.requestRender()
                return
            }
            // Only event types the view renders invalidate the line cache;
            // streaming frames (message_update, tool_execution_*) would
            // force a full rebuild per token.
            if (
                event.type !== 'message_end' &&
                event.type !== 'tool_result_end' &&
                event.type !== 'steer_error'
            ) {
                return
            }
            if (event.type === 'steer_error') steerErrors.push(event)
            cachedLines = undefined
            tui.requestRender()
        }

        entry.eventEmitter.on('event', onEvent)
        // Safety net: the child can die without an agent_settled frame
        // (watchdog kill, crash) — detach instead of showing a frozen view.
        entry.proc.once('close', finish)

        function render(width: number): string[] {
            const lines = rebuild(width)
            const header = [
                theme.fg('toolTitle', theme.bold('attach ')) +
                    theme.fg('accent', entry.agent) +
                    theme.fg('muted', ` ${shortId}`),
                theme.fg('dim', previewText(entry.task, ATTACH_TASK_PREVIEW_CHARS)),
                followEnd
                    ? theme.fg('dim', 'type to steer · Esc detach · live')
                    : theme.fg('dim', `↑${scrollTop} above · End → live · Esc detach`),
            ]
            // Single-line input row: when the buffer outgrows the row, keep
            // its tail so the caret stays visible (terminal-input behavior).
            const prompt = '› '
            // The caret cell is the fake cursor, so it stays visible while
            // this component is unfocused; while focused the hardware cursor
            // is drawn there instead (pi-tui drops the fake cell then).
            const caret = renderFakeCursor('▌')
            // Only a focused component may claim the terminal cursor: pi-tui's
            // focus protocol sets `focused`, and layout.ts shifts the dock's
            // clip window to the CURSOR_MARKER row. Emitting it while another
            // dialog owns the focus would steal the cursor.
            const cursorMarker = focused ? CURSOR_MARKER : ''
            const budget = Math.max(0, width - visibleWidth(prompt) - visibleWidth(caret))
            const chars = Array.from(steerBuffer)
            let start = chars.length
            let used = 0
            while (start > 0) {
                const charWidth = visibleWidth(chars[start - 1])
                if (used + charWidth > budget) break
                used += charWidth
                start--
            }
            const steerRow =
                theme.fg('dim', prompt) +
                theme.fg('muted', chars.slice(start).join('')) +
                theme.fg('dim', cursorMarker + caret)
            // Pending steers render after the transcript window, before the
            // steer row — appended here, not in rebuild(), so queue updates
            // never invalidate the cached transcript lines.
            const pendingLines = pendingSteers.map(
                text =>
                    theme.fg('dim', '‹pending› ') +
                    theme.fg('dim', previewText(text, ATTACH_STEER_PREVIEW_CHARS))
            )
            // Chrome rows are taken from the arrays this render actually
            // emits (header + separator, separator + steer row), so the
            // transcript window shrinks by exactly what the chrome costs and
            // the total never exceeds the dock budget.
            const head = [...header, '']
            const tail = [...pendingLines, '', steerRow]
            const viewportHeight = Math.min(
                lines.length,
                Math.max(
                    ATTACH_MIN_VIEWPORT_LINES,
                    attachBudgetRows() - head.length - tail.length
                )
            )
            lastViewportHeight = viewportHeight
            const maxScrollTop = Math.max(0, lines.length - viewportHeight)
            // followEnd pins the window to the newest output; scrolling up
            // suspends the pin until the user jumps back with End.
            scrollTop = followEnd ? maxScrollTop : Math.min(scrollTop, maxScrollTop)
            return clampLines(
                [...head, ...lines.slice(scrollTop, scrollTop + viewportHeight), ...tail],
                width
            )
        }

        function handleInput(data: string): void {
            if (matchesKey(data, Key.escape)) {
                finish()
                return
            }
            // Steering input is consumed before the scroll keys so printable
            // characters never scroll the view. Enter on an empty buffer and
            // backspace on an empty buffer are no-ops, still consumed.
            if (matchesKey(data, Key.enter)) {
                if (steerBuffer.length > 0) {
                    const message = steerBuffer
                    steerBuffer = ''
                    entry.steer(message)
                    // The ‹you› echo arrives when the child forwards its
                    // user-role message_end; jump to live so the follow-up
                    // response is visible as it streams.
                    followEnd = true
                    tui.requestRender()
                }
                return
            }
            if (matchesKey(data, Key.backspace)) {
                if (steerBuffer.length > 0) {
                    steerBuffer = Array.from(steerBuffer).slice(0, -1).join('')
                    tui.requestRender()
                }
                return
            }
            // Bracketed paste (pi's TUI wraps pastes in \x1b[200~…\x1b[201~):
            // strip both markers, flatten newlines/tabs to spaces, and
            // append the remainder to the steer buffer.
            if (data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~')) {
                const pasted = data.slice('\x1b[200~'.length, -'\x1b[201~'.length)
                if (pasted) {
                    steerBuffer += pasted.replace(/[\r\n\t]+/g, ' ')
                    tui.requestRender()
                }
                return
            }
            const steerText = decodeSteerText(data)
            if (steerText !== undefined) {
                steerBuffer += steerText
                tui.requestRender()
                return
            }
            if (!cachedLines) return
            const viewportHeight = Math.min(cachedLines.length, lastViewportHeight)
            const maxScrollTop = Math.max(0, cachedLines.length - viewportHeight)
            if (matchesKey(data, Key.up)) {
                scrollTop = Math.max(0, scrollTop - 1)
                followEnd = false
            } else if (matchesKey(data, Key.down)) {
                scrollTop = Math.min(maxScrollTop, scrollTop + 1)
                followEnd = scrollTop >= maxScrollTop
            } else if (matchesKey(data, Key.pageUp)) {
                scrollTop = Math.max(0, scrollTop - viewportHeight)
                followEnd = false
            } else if (matchesKey(data, Key.pageDown)) {
                scrollTop = Math.min(maxScrollTop, scrollTop + viewportHeight)
                followEnd = scrollTop >= maxScrollTop
            } else if (matchesKey(data, Key.home)) {
                scrollTop = 0
                followEnd = false
            } else if (matchesKey(data, Key.end)) {
                followEnd = true
            } else {
                return
            }
            tui.requestRender()
        }

        return {
            render,
            invalidate: () => {
                cachedLines = undefined
            },
            handleInput,
            // pi-tui's Focusable contract: the TUI flips this on focus change.
            // Accessors keep the render closure in sync with the flag.
            get focused() {
                return focused
            },
            set focused(value: boolean) {
                focused = value
            },
            dispose: () => finish(),
        }
    })

    // custom() resolving means finish() ran (Esc, settled, or proc close)
    // and the parent editor is restored — a notify is safe here.
    ctx.ui.notify(`Detached from subagent ${shortId}.`, 'info')
}

/** An error when the run's child is still alive; a stale pidfile is removed. */
function checkResumeNotLive(runId: string): string | undefined {
    // The registry catches a child this session spawned before its pidfile lands.
    if (activeSubagents.has(runId)) {
        return (
            `Subagent "${shortSubagentId(runId)}" is still running in this session. ` +
            'Wait for it to finish or inspect it with subagent_inspect instead of resuming.'
        )
    }
    const { pid: pidPath } = getSubagentFilePaths(runId)
    if (!fs.existsSync(pidPath)) return undefined
    const pid = readSubagentPid(pidPath)
    if (pid !== undefined && isProcessAlive(pid)) {
        return (
            `Subagent "${shortSubagentId(runId)}" is still running (pid ${pid}). ` +
            'Wait for it to finish or inspect it with subagent_inspect instead of resuming.'
        )
    }
    // Stale pidfile: the parent died before cleanup. Unlock and treat the run as interrupted.
    removeSubagentFile(pidPath)
    return undefined
}

function resolveResumeTarget(
    resumeId: string,
    /** Explicit agent, or undefined to continue under the run's recorded agent. */
    agentName: string | undefined,
    agents: AgentConfig[],
    /** Scope `agents` was discovered under, named when the recorded agent is absent. */
    agentScope: AgentScope
): ResumeTarget | string {
    // Same id semantics as subagent_inspect and /subagents resume: an exact
    // id resolves across sessions, a unique suffix within this session.
    const resolution = resolvePersistedResumeTarget(resumeId)
    if ('error' in resolution) return resolution.error
    const { id: runId, meta } = resolution
    const shortId = shortSubagentId(runId)

    const liveError = checkResumeNotLive(runId)
    if (liveError) return liveError

    // Without a transcript the child would start an empty session told to
    // "continue": the run never wrote one, or retention removed it.
    if (!findRunTranscriptPath(getSubagentsDir(), runId)) {
        return `Cannot resume "${shortId}": no transcript was persisted for it, so there is nothing to continue. Start a fresh delegation instead.`
    }

    if (typeof meta.agent !== 'string' || !meta.agent) {
        return `Cannot resume "${shortId}": its meta sidecar records no agent; start a fresh delegation instead.`
    }
    const targetAgent = agentName ?? meta.agent

    if (meta.agent !== targetAgent) {
        return (
            `Cannot resume "${shortId}" with agent "${targetAgent}": the original run used agent "${meta.agent}". ` +
            'Resuming under a different agent changes the system prompt and toolset; use the original agent.'
        )
    }

    const agent = agents.find(a => a.name === targetAgent)
    if (!agent) {
        return (
            `Cannot resume "${shortId}": the "${targetAgent}" agent is not available in agentScope "${agentScope}". ` +
            'Pass agentScope "both" if it is a project-local agent.'
        )
    }
    const currentPromptHash = createHash('sha256').update(agent.systemPrompt).digest('hex')
    if (currentPromptHash !== meta.promptHash) {
        return `Cannot resume "${shortId}": the "${targetAgent}" agent definition changed since the original run; start a fresh delegation instead.`
    }

    return { id: runId, meta, agent: targetAgent }
}

type InspectTarget = { id: string } | { error: string }

function resolveInspectTarget(requestedId: string): InspectTarget {
    // An exact id is honored even when its meta sidecar is missing (jsonl-only runs)
    // and even when the run belongs to another session — explicit id is
    // explicit intent. Suffix candidates are scoped to this session.
    const { session, pid, meta } = getSubagentFilePaths(requestedId)
    if (fs.existsSync(session) || fs.existsSync(pid) || fs.existsSync(meta))
        return { id: requestedId }

    const matches = listSessionPersistedSubagents().filter(entry =>
        idMatches(requestedId, entry.id)
    )
    if (matches.length === 1) return { id: matches[0].id }
    if (matches.length > 1) {
        return {
            error: [
                `Ambiguous subagent id "${requestedId}" matches ${matches.length} persisted runs from this session:`,
                ...formatPersistedSubagentsList(matches),
            ].join('\n'),
        }
    }
    return {
        error:
            formatAvailableSubagentsError(requestedId) +
            '\n' +
            'A bare id with no artifacts is indistinguishable from a successfully completed foreground run ' +
            "(its artifacts are deleted on success); its output is in the parent session's tool result.",
    }
}

// Id resolution for subagent_collect (spec 1.2.4): exact or unique suffix
// against the in-memory union activeSubagents ∪ backgroundResults, running
// branch first — a resumed id is re-registered under its original id, so it
// must report "still running" instead of its superseded stale READY entry.
// File-based resolveInspectTarget is deliberately NOT used: a running id is
// not "indistinguishable from a successfully completed run". Persisted runs
// from other sessions are out of scope (subagent_inspect / /subagents).
type CollectTarget =
    { kind: 'running'; id: string } | { kind: 'ready'; id: string } | { error: string }

function resolveCollectTarget(requestedId: string): CollectTarget {
    // Running branch first (same exact/unique-suffix convention as
    // resolveAttachTarget, scoped to the registry keys).
    const running = [...activeSubagents.values()]
    const exactRunning = running.find(entry => entry.id === requestedId)
    if (exactRunning) return { kind: 'running', id: exactRunning.id }
    const runningMatches = running.filter(entry => idMatches(requestedId, entry.id))
    if (runningMatches.length === 1) return { kind: 'running', id: runningMatches[0].id }
    if (runningMatches.length > 1) {
        return {
            error: [
                `Ambiguous subagent id "${requestedId}" matches ${runningMatches.length} running subagents:`,
                ...formatRunningSubagentsList(runningMatches),
                'Use more characters or the full id.',
            ].join('\n'),
        }
    }

    const readyEntries = [...backgroundResults.entries()]
    const exactReady = readyEntries.find(([id]) => id === requestedId)
    if (exactReady) return { kind: 'ready', id: exactReady[0] }
    const readyMatches = readyEntries.filter(([id]) => idMatches(requestedId, id))
    if (readyMatches.length === 1) return { kind: 'ready', id: readyMatches[0][0] }
    if (readyMatches.length > 1) {
        return {
            error: [
                `Ambiguous subagent id "${requestedId}" matches ${readyMatches.length} ready subagents:`,
                ...readyMatches.map(
                    ([id, stored]) => `- ${shortSubagentId(id)} — agent: ${stored.agent}`
                ),
                'Use more characters or the full id.',
            ].join('\n'),
        }
    }

    const allIds = [...new Set([...activeSubagents.keys(), ...backgroundResults.keys()])]
    const listing =
        allIds.length > 0
            ? `Available subagents: ${allIds.map(shortSubagentId).join(', ')}`
            : 'There are no running or ready subagents in this session.'
    return {
        error:
            `Unknown subagent id "${requestedId}". ${listing} ` +
            'Persisted runs from other sessions live in /subagents.',
    }
}

// Id resolution for /subagents resume: exact or unique suffix against
// persisted runs that have a readable meta sidecar (the agent name and
// prompt hash needed to relaunch the run live there). Meta reading is
// shared with the other resolution helpers via listPersistedSubagents.
// Exact ids resolve across sessions; suffix candidates are scoped to this
// session (§11).
type PersistedResumeResolution = { id: string; meta: SubagentMeta } | { error: string }

function resolvePersistedResumeTarget(requestedId: string): PersistedResumeResolution {
    const exact = listPersistedSubagents().find(entry => entry.id === requestedId)
    if (exact) {
        if (!exact.meta) {
            return {
                error: `Cannot resume "${requestedId}": its meta sidecar is missing or unreadable. Start a fresh delegation instead.`,
            }
        }
        return { id: exact.id, meta: exact.meta }
    }

    const resumable = listSessionPersistedSubagents().filter(
        (entry): entry is PersistedSubagentEntry & { meta: SubagentMeta } =>
            entry.meta !== undefined
    )
    const matches = resumable.filter(entry => idMatches(requestedId, entry.id))
    if (matches.length === 1) return { id: matches[0].id, meta: matches[0].meta }
    if (matches.length > 1) {
        return {
            error: [
                `Ambiguous subagent id "${requestedId}" matches ${matches.length} persisted runs from this session; resume with the full id.`,
                ...formatPersistedSubagentsList(matches),
            ].join('\n'),
        }
    }
    return { error: formatAvailableSubagentsError(requestedId) }
}

function readSubagentPid(pidPath: string): number | undefined {
    try {
        const raw = fs.readFileSync(pidPath, 'utf-8').trim()
        const pid = Number.parseInt(raw, 10)
        if (Number.isNaN(pid) || pid <= 0) {
            // An unparsable pidfile is indistinguishable from no pidfile to every caller,
            // which is what lets a live child be treated as resumable/deletable.
            subagentDebugLog(
                `[subagent] pidfile unparsable (${pidPath}): ${JSON.stringify(raw.slice(0, 40))}`
            )
            return undefined
        }
        return pid
    } catch (err) {
        // ENOENT is the normal state for completed runs; anything else means the pidfile
        // exists but cannot be trusted.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            subagentDebugLog(
                `[subagent] pidfile unreadable (${pidPath}): ${err instanceof Error ? err.message : String(err)}`
            )
        }
        return undefined
    }
}

// Manager-view delete (§11): remove a persisted run's artifacts
// (.jsonl/.meta/.pid and the retention-managed run directory with its
// transcript). Refuses ids owned by a live child — this session's registry or
// another session's live pidfile — and returns the refusal reason; undefined
// means the artifacts were removed.
//
// Not atomic: a concurrent session could resume this id between the
// isProcessAlive check and the file removal, orphaning the child.
// Acceptable because resume + delete of the same id requires deliberate
// user action in two sessions simultaneously, and Node is single-threaded
// so in-process races are impossible.
export function deletePersistedRunArtifacts(subagentId: string): string | undefined {
    if (activeSubagents.has(subagentId)) {
        return `Refused: ${shortSubagentId(subagentId)} is running in this session — abort it first.`
    }
    const { session, pid, meta, asyncDir } = getSubagentFilePaths(subagentId)
    const livePid = readSubagentPid(pid)
    if (livePid !== undefined && isProcessAlive(livePid)) {
        return `Refused: pid ${livePid} is live — another session's child owns this run.`
    }
    removeSubagentFile(session)
    removeSubagentFile(pid)
    removeSubagentFile(meta)
    removeSubagentDir(asyncDir)
    settledRunOutcomes.delete(subagentId)
    return undefined
}

interface SubagentRunStatus {
    status: string
    runningPid?: number
}

function deriveSubagentRunStatus(
    subagentId: string,
    meta: SubagentMeta | undefined
): SubagentRunStatus {
    const { pid: pidPath } = getSubagentFilePaths(subagentId)
    const pid = readSubagentPid(pidPath)
    if (pid !== undefined && isProcessAlive(pid)) return { status: 'running', runningPid: pid }
    // A pidfile naming a dead process is a crashed parent's leftover, not this
    // function's to remove: unlinking it here would put a write on every read path
    // (list, inspect, the status tile). The retention sweep owns that cleanup and
    // resume unlinks it on its own action path.
    if (meta?.status) return { status: meta.status }
    // No live pid and no recorded outcome: the owner died before settling, or the
    // meta is gone (a foreground success deletes it with the transcript).
    return { status: 'unknown' }
}

function formatSubagentStatus(runStatus: SubagentRunStatus): string {
    return runStatus.runningPid !== undefined
        ? `${runStatus.status} (pid ${runStatus.runningPid})`
        : runStatus.status
}

function parseSubagentTranscript(sessionPath: string): Message[] {
    let content: string
    try {
        content = fs.readFileSync(sessionPath, 'utf-8')
    } catch {
        return []
    }
    const messages: Message[] = []
    for (const line of content.split('\n')) {
        if (!line.trim()) continue
        let entry: any
        try {
            entry = JSON.parse(line)
        } catch {
            // Torn lines (child killed mid-append) and unknown/future entry types
            // (session, model_change, thinking_level_change, compaction, ...) are skipped.
            continue
        }
        if (entry?.type === 'message' && entry.message) messages.push(entry.message as Message)
    }
    return messages
}

function computeTranscriptUsage(messages: Message[]): {
    usage: UsageStats
    model: string | undefined
} {
    const usage: UsageStats = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        contextTokens: 0,
        turns: 0,
    }
    let model: string | undefined
    for (const msg of messages) {
        if (msg.role !== 'assistant') continue
        usage.turns++
        // Mirrors runSingleAgent's stdout accounting so inspect totals match live results.
        if (msg.usage) {
            usage.input += msg.usage.input || 0
            usage.output += msg.usage.output || 0
            usage.cacheRead += msg.usage.cacheRead || 0
            usage.cacheWrite += msg.usage.cacheWrite || 0
            usage.cost += msg.usage.cost?.total || 0
            usage.contextTokens = msg.usage.totalTokens || 0
        }
        if (!model && msg.model) model = msg.model
    }
    return { usage, model }
}

// formatToolCall renders with theme colors for the TUI; model-facing tool-result text must stay plain.
function plainThemeFg(_color: any, text: string): string {
    return text
}

function buildSubagentInspectReport(subagentId: string, limit: number): string {
    const { session: sessionPath, meta: metaPath } = getSubagentFilePaths(subagentId)

    let meta: SubagentMeta | undefined
    try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as SubagentMeta
    } catch {
        /* absent or unreadable sidecar */
    }

    const runStatus = deriveSubagentRunStatus(subagentId, meta)
    const status = runStatus.status

    // Cross-session runs resolve only by full id, so their report must keep it.
    const displayId =
        currentPiSessionId !== undefined && meta?.parentSessionId === currentPiSessionId
            ? shortSubagentId(subagentId)
            : subagentId

    const lines: string[] = [`Subagent: ${displayId}`]
    lines.push(`Status: ${formatSubagentStatus(runStatus)}`)
    if (meta) {
        lines.push(`Agent: ${meta.agent}`)
        lines.push(`Task: ${previewText(meta.task, INSPECT_TASK_PREVIEW_CHARS)}`)
        if (meta.model) lines.push(`Model: ${meta.model}`)
        lines.push(`Started: ${meta.startedAt}`)
        if ((meta.resumedCount ?? 0) > 0) {
            lines.push(
                `Resumed: ${meta.resumedCount} time${meta.resumedCount === 1 ? '' : 's'}`
            )
        }
        if (status === 'failed' || status === 'aborted') {
            if (meta.stopReason) lines.push(`Stop reason: ${meta.stopReason}`)
            if (meta.exitCode !== undefined) lines.push(`Exit code: ${meta.exitCode}`)
        }
    } else {
        lines.push('Meta: missing (agent, task, and model unknown)')
    }

    const messages = parseSubagentTranscript(sessionPath)
    if (messages.length === 0) {
        // pi creates the session file at the first message_end, so runs interrupted
        // before that point have nothing to tail.
        lines.push('No transcript persisted yet.')
        return lines.join('\n')
    }

    const { usage, model } = computeTranscriptUsage(messages)
    const usageStr = formatUsageStats(usage, model ?? meta?.model)
    if (usageStr) lines.push(`Usage: ${usageStr}`)

    const items = getDisplayItems(messages)
    const tail = items.slice(-limit)
    lines.push(`--- Transcript: last ${tail.length} of ${items.length} entries ---`)
    for (const item of tail) {
        if (item.type === 'text') {
            const preview = item.text.replace(/\s+/g, ' ').trim()
            lines.push(
                preview.length > INSPECT_ENTRY_PREVIEW_CHARS
                    ? `${preview.slice(0, INSPECT_ENTRY_PREVIEW_CHARS)}...`
                    : preview
            )
        } else {
            lines.push(formatToolCall(item.name, item.args, plainThemeFg, meta?.cwd))
        }
    }

    const finalOutput = getFinalOutput(messages)
    if (finalOutput) {
        lines.push('--- Final output ---')
        lines.push(
            finalOutput.length > INSPECT_FINAL_OUTPUT_CAP
                ? `${finalOutput.slice(0, INSPECT_FINAL_OUTPUT_CAP)}...`
                : finalOutput
        )
    }

    if ((status === 'failed' || status === 'aborted') && meta) {
        lines.push(
            `Resume with subagent {agent: "${meta.agent}", task: "<continuation instruction>", resume: "${displayId}"}.`
        )
    }

    return lines.join('\n')
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
    const currentScript = process.argv[1]
    const isBunVirtualScript = currentScript?.startsWith('/$bunfs/root/')
    if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
        return { command: process.execPath, args: [currentScript, ...args] }
    }

    const execName = path.basename(process.execPath).toLowerCase()
    const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName)
    if (!isGenericRuntime) {
        return { command: process.execPath, args }
    }

    return { command: 'pi', args }
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void

// SIGTERM, then SIGKILL if the child is still alive after CHILD_KILL_ESCALATION_MS.
// The escalation checks exitCode/signalCode rather than proc.killed: a successful
// SIGTERM sets `killed` immediately, which made the old check dead code and left a
// child that ignored the signal running forever.
function killChildProc(proc: ChildProcess, debug: (msg: string) => void): void {
    try {
        proc.kill('SIGTERM')
    } catch {
        // Already dead — the close handler settles the registry.
        return
    }
    const escalate = setTimeout(() => {
        if (proc.exitCode !== null || proc.signalCode !== null) return
        debug('child ignored SIGTERM, sending SIGKILL')
        try {
            proc.kill('SIGKILL')
        } catch {
            /* already dead */
        }
    }, CHILD_KILL_ESCALATION_MS)
    escalate.unref()
}

interface DispatchDefaults {
    model?: string
    thinkingLevel?: ThinkingLevel
}

async function runSingleAgent(
    defaultCwd: string,
    dispatchDefaults: DispatchDefaults,
    agents: AgentConfig[],
    agentName: string,
    task: string,
    cwd: string | undefined,
    signal: AbortSignal | undefined,
    onUpdate: OnUpdateCallback | undefined,
    makeDetails: (results: SingleResult[]) => SubagentDetails,
    resume?: ResumeTarget,
    onSpawned?: (entry: ActiveSubagent) => void,
    relayUiRequest?: RelayUiRequest,
    toolCallId?: string,
    background: boolean = false,
    runtimeBackgroundable: boolean = false,
    overrideModel?: string
): Promise<SingleResult> {
    const subagentId = resume?.id ?? uuidv7()
    const resolvedCwd = cwd ?? defaultCwd
    const runEpoch = currentSessionEpoch()
    const {
        sessionAsync: sessionAsyncPath,
        pid: pidPath,
        meta: metaPath,
    } = getSubagentFilePaths(subagentId)
    // A fresh background run writes inside the directory retention owns from its
    // first byte. A resume continues the transcript the original run actually
    // wrote, which the resolver finds — including the legacy `<id>.jsonl` of a
    // run that was foreground-spawned and only backgrounded later.
    const sessionPath =
        (resume ? findRunTranscriptPath(getSubagentsDir(), subagentId) : undefined) ??
        (background
            ? sessionAsyncPath
            : legacyRunTranscriptPath(getSubagentsDir(), subagentId))
    const agent = agents.find(a => a.name === agentName)

    if (!agent) {
        const available = agents.map(a => `"${a.name}"`).join(', ') || 'none'
        return {
            agent: agentName,
            agentSource: 'unknown',
            task,
            subagentId,
            sessionPath,
            exitCode: 1,
            messages: [],
            stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
            usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                cost: 0,
                contextTokens: 0,
                turns: 0,
            },
            cwd: resolvedCwd,
        }
    }

    const args: string[] = ['--mode', 'rpc', '--session', sessionPath]
    // Resumes re-pass the recorded model/thinking because they reflect the original run;
    // continuity matters more than the current dispatch defaults. An explicit override
    // still wins: the user's choice at dispatch/resume time is the newer intent.
    let model: string | undefined
    let thinkingLevel: ThinkingLevel | undefined
    let resumeNote: string | undefined
    // Normalize the override so an empty string cannot win a ?? fallback or
    // reach spawnMeta/resumeNote.
    const override = overrideModel && overrideModel.trim() !== '' ? overrideModel : undefined
    if (resume) {
        model = override ?? resume.meta.model ?? dispatchDefaults.model
        if (override === undefined) {
            // Continuity: the recorded level belongs to the recorded model.
            thinkingLevel = resume.meta.thinkingLevel
        } else if (model === dispatchDefaults.model) {
            thinkingLevel = dispatchDefaults.thinkingLevel
        }
        if (override !== undefined) {
            resumeNote =
                override === resume.meta.model
                    ? `Resumed with the requested model override (${override}); the thinking level was re-derived from the current dispatch.`
                    : `Resumed with the requested model override (${override}); the original run's model and thinking level were not reused.`
        } else if (!resume.meta.model) {
            resumeNote = model
                ? `Resumed with the current dispatch model (${model}); the original run recorded none.`
                : 'Resumed without a recorded model; the child used its own default model.'
        }
    } else {
        model = override ?? agent.model ?? dispatchDefaults.model
        // A differing model is an explicit choice, so it gets the child's own default level.
        if (model === dispatchDefaults.model) thinkingLevel = dispatchDefaults.thinkingLevel
    }
    if (model) args.push('--model', model)
    if (thinkingLevel) args.push('--thinking', thinkingLevel)
    if (agent.tools && agent.tools.length > 0) args.push('--tools', agent.tools.join(','))
    // Unconditional: agents without `tools:` would otherwise inherit the full default
    // toolset and could delegate again, defeating the single-level guarantee.
    args.push('--exclude-tools', SUBAGENT_TOOL_NAMES.join(','))

    let tmpPromptDir: string | null = null
    let tmpPromptPath: string | null = null
    // Spawn-time background is immutable; runtime backgrounding (manager `b`)
    // flips this mid-flight. Everything that must re-evaluate after the flip
    // (relay abort wiring, onUpdate streaming, the settlement sink) reads this
    // mutable copy, not the `background` param.
    let backgrounded = background
    // Every run owns an abort source, background included: explicit aborts
    // (subagent_steer-adjacent kills, /subagents abort, the manager's x key) all
    // go through it, and the parent signal only bridges into it while attached.
    const runAbort = new AbortController()
    // The --append-system-prompt tmp file is deleted when this invocation is
    // done with it — except on the runtime-backgrounded early return, where
    // the child may still be booting and has not read the file yet (pi reads
    // it exactly once, at startup). That path defers to the exit continuation.
    const cleanupTmpPrompt = () => {
        if (tmpPromptPath)
            try {
                fs.unlinkSync(tmpPromptPath)
            } catch {
                /* ignore */
            }
        if (tmpPromptDir)
            try {
                fs.rmdirSync(tmpPromptDir)
            } catch {
                /* ignore */
            }
    }
    let tmpCleanupDeferred = false
    // Set once a child process exists; a throw before that leaves only setup
    // artifacts behind, which the catch below removes.
    let childSpawned = false

    const currentResult: SingleResult = {
        agent: agentName,
        agentSource: agent.source,
        task,
        subagentId,
        sessionPath,
        exitCode: 0,
        messages: [],
        stderr: '',
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            cost: 0,
            contextTokens: 0,
            turns: 0,
        },
        model,
        resumeNote,
        cwd: resolvedCwd,
    }

    const emitUpdate = () => {
        // Runtime-backgrounded: the tool call has returned; nothing streams.
        if (backgrounded) return
        if (onUpdate) {
            onUpdate({
                content: [
                    {
                        type: 'text',
                        text: getFinalOutput(currentResult.messages) || '(running...)',
                    },
                ],
                details: makeDetails([currentResult]),
            })
        }
    }

    try {
        if (agent.systemPrompt.trim()) {
            const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt)
            tmpPromptDir = tmp.dir
            tmpPromptPath = tmp.filePath
            args.push('--append-system-prompt', tmpPromptPath)
        }

        let wasAborted = false

        ensureSubagentsDir()
        if (background) {
            // Must exist before the child can write its transcript. A mkdir failure
            // surfaces as a failed run, not as a crash of the parent's delegation.
            const runDir = path.dirname(sessionAsyncPath)
            try {
                fs.mkdirSync(runDir, { recursive: true, mode: SUBAGENTS_DIR_MODE })
            } catch (err) {
                subagentDebugLog(
                    `[subagent] async run dir setup failed (${runDir}): ${
                        err instanceof Error ? err.message : String(err)
                    }`
                )
            }
        }
        const spawnMeta: SubagentMeta = {
            agent: agentName,
            task,
            model,
            thinkingLevel,
            startedAt: new Date().toISOString(),
            promptHash: createHash('sha256').update(agent.systemPrompt).digest('hex'),
            // Omitted (undefined) when the session id was unavailable at spawn.
            parentSessionId: currentPiSessionId,
            // Omitted (undefined) when the spawn was not a tool call (e.g. /subagents resume).
            toolCallId: toolCallId || undefined,
            resumedCount: resume ? (resume.meta.resumedCount ?? 0) + 1 : undefined,
            cwd: resolvedCwd,
        }
        writeSubagentMetaFile(metaPath, spawnMeta)

        const tag = shortSubagentId(subagentId)
        const debug = (msg: string) => subagentDebugLog(`[subagent:${tag}] ${msg}`)

        // Runtime backgrounding: resolved by entry.backgroundize (manager `b`)
        // while the child keeps running. Races the exit promise below, exit
        // term first, so a simultaneous settle counts as an exit.
        let backgroundizeResolve!: () => void
        const backgroundizePromise = runtimeBackgroundable
            ? new Promise<void>(resolve => {
                  backgroundizeResolve = resolve
              })
            : undefined

        // Counted outside the exit promise: the settle log reports the suppressed total.
        let frameParseFailures = 0
        const exitCodePromise = new Promise<number>(resolve => {
            const invocation = getPiInvocation(args)
            debug(`spawn: ${invocation.command} ${invocation.args.join(' ')}`)
            const proc = spawnChild(invocation.command, invocation.args, resolvedCwd)
            childSpawned = true
            debug(`pid: ${proc.pid ?? 'none'}`)
            if (proc.pid !== undefined) {
                try {
                    fs.writeFileSync(pidPath, `${proc.pid}\n`, {
                        encoding: 'utf-8',
                        mode: 0o600,
                    })
                } catch (err) {
                    // No pidfile: deriveSubagentRunStatus reports 'unknown' while the child is
                    // still alive, so /subagents can resume or delete a running run.
                    debug(
                        `pid write failed (${pidPath}): ${err instanceof Error ? err.message : String(err)}`
                    )
                }
            }
            let buffer = ''
            let resolved = false
            let lastActivityTime = Date.now()
            let relayPending = false
            // Abort-detach handle for a pending relayed question; runtime
            // backgrounding drops it, leaving relays without an abort source
            // exactly like spawn-time background.
            let pendingRelayAbortCleanup: (() => void) | undefined
            let eventCount = 0
            let lastEventType = ''
            let stdinClosed = false

            const safeResolve = (code: number, source: string) => {
                if (resolved) {
                    debug(`safeResolve (${source}): already resolved, ignoring code=${code}`)
                    return
                }
                resolved = true
                debug(
                    `safeResolve (${source}): code=${code}, events=${eventCount}, last=${lastEventType}`
                )
                clearInterval(stallWatchdog)
                resolve(code)
            }

            const drainBuffer = () => {
                try {
                    if (buffer.trim()) processLine(buffer)
                } catch (err) {
                    // Losing the tail frame (usually the last message_end) can leave the run
                    // looking successful with truncated output; resolve must still happen.
                    debug(
                        `tail frame dropped (${buffer.length}ch): ${
                            err instanceof Error ? err.message : String(err)
                        } — ${JSON.stringify(buffer.slice(0, 200))}`
                    )
                }
                buffer = ''
            }

            // rpc-mode children take newline-terminated JSON commands on stdin.
            // Writes return false when the kernel buffer is full — Node still
            // queues them, so a false return is logged, not treated as failure
            // (steers are small/rare). Returns the failure message on a throw so
            // callers that report to the model cannot claim a write that failed.
            const writeChildStdin = (command: Record<string, unknown>): string | undefined => {
                try {
                    const ok = proc.stdin.write(`${JSON.stringify(command)}\n`)
                    if (ok === false)
                        debug(`stdin backpressure after ${String(command.type)} write`)
                    return undefined
                } catch (err) {
                    const message = err instanceof Error ? err.message : String(err)
                    debug(`stdin write failed (${String(command.type)}): ${message}`)
                    return message
                }
            }

            const handleExtensionUiRequest = async (event: any) => {
                const method = String(event.method ?? '')
                const id = event.id

                // Relay select/confirm/input to the user when a callback is available.
                if (
                    relayUiRequest &&
                    (method === 'select' || method === 'confirm' || method === 'input')
                ) {
                    const controller = new AbortController()
                    // rpc-mode shows the dialog's own `timeout` on the request, and
                    // honours it locally by resolving the child's promise. A relay
                    // that ignores it leaves the parent dialog open past the child's
                    // tool call and holds the relay mutex, so every later question
                    // queues behind a dead prompt. The timer starts here, not after
                    // the mutex: queue time counts against the same budget.
                    const relayTimeoutMs =
                        typeof event.timeout === 'number' &&
                        Number.isFinite(event.timeout) &&
                        event.timeout > 0
                            ? event.timeout
                            : undefined
                    const relayTimer =
                        relayTimeoutMs === undefined
                            ? undefined
                            : setTimeout(() => controller.abort(), relayTimeoutMs)

                    const release = await acquireRelayMutex()
                    relayPending = true
                    let relayAbortCleanup: (() => void) | undefined
                    // Bridged to the parent signal only, which a background run never
                    // has: an explicit abort kills the child but does not retract this
                    // dialog, so it stays open until the user answers or dismisses
                    // (spec §1.1).
                    // `backgrounded` (mutable), not `background`: a
                    // runtime-backgrounded run stops wiring new relays mid-flight.
                    if (!backgrounded && signal) {
                        const onRunAbort = () => controller.abort()
                        signal.addEventListener('abort', onRunAbort, { once: true })
                        relayAbortCleanup = () =>
                            signal.removeEventListener('abort', onRunAbort)
                        pendingRelayAbortCleanup = relayAbortCleanup
                    }
                    try {
                        if (controller.signal.aborted) {
                            // The budget expired while this relay waited for the
                            // mutex; the child already dropped the request id, so a
                            // response would go nowhere. Do not show a dead dialog.
                            debug(`extension_ui: ${method} → deadline passed before display`)
                            return
                        }
                        const response = await relayUiRequest(
                            event,
                            agentName,
                            controller.signal
                        )
                        if (response) {
                            writeChildStdin({
                                type: 'extension_ui_response',
                                id,
                                ...response,
                            })
                            debug(`extension_ui: ${method} → relayed`)
                        } else {
                            writeChildStdin({
                                type: 'extension_ui_response',
                                id,
                                cancelled: true,
                            })
                            debug(`extension_ui: ${method} → relay cancelled`)
                        }
                    } catch (err) {
                        writeChildStdin({
                            type: 'extension_ui_response',
                            id,
                            cancelled: true,
                        })
                        debug(
                            `extension_ui: ${method} relay error: ${err instanceof Error ? err.message : String(err)}`
                        )
                    } finally {
                        relayPending = false
                        if (relayTimer) clearTimeout(relayTimer)
                        lastActivityTime = Date.now()
                        pendingRelayAbortCleanup = undefined
                        relayAbortCleanup?.()
                        release()
                    }
                    return
                }

                // Fallback auto-responder when no relay callback is available:
                // reply with conservative defaults so the child doesn't hang.
                switch (method) {
                    case 'confirm':
                        writeChildStdin({
                            type: 'extension_ui_response',
                            id,
                            confirmed: false,
                        })
                        debug('extension_ui: confirm → denied')
                        break
                    case 'select': {
                        const options = Array.isArray(event.options) ? event.options : []
                        if (options.length > 0) {
                            writeChildStdin({
                                type: 'extension_ui_response',
                                id,
                                value: options[0],
                            })
                            debug(`extension_ui: select → first of ${options.length} options`)
                        } else {
                            writeChildStdin({
                                type: 'extension_ui_response',
                                id,
                                cancelled: true,
                            })
                            debug('extension_ui: select → cancelled (no options)')
                        }
                        break
                    }
                    case 'input':
                    case 'editor':
                        writeChildStdin({
                            type: 'extension_ui_response',
                            id,
                            cancelled: true,
                        })
                        debug(`extension_ui: ${method} → cancelled`)
                        break
                    case 'notify':
                    case 'setStatus':
                    case 'setWidget':
                    case 'setTitle':
                    case 'set_editor_text':
                        debug(`extension_ui: ${method} → fire-and-forget`)
                        break
                    default:
                        debug(`extension_ui: unknown method "${method}" → no reply`)
                }
            }

            // A steer starts a new LLM turn that can be legitimately silent
            // for longer than the stall timeout during prefill; resetting the
            // activity timer keeps the watchdog from killing a healthy child.
            const steerFn = (message: string): SteerOutcome => {
                const writeError = writeChildStdin({ type: 'steer', message })
                lastActivityTime = Date.now()
                return writeError
            }

            // rpc mode ignores positional CLI args, so the task travels as the
            // first stdin prompt.
            writeChildStdin({ type: 'prompt', message: `Task: ${task}` })

            const entry: ActiveSubagent = {
                id: subagentId,
                agent: agentName,
                task,
                cwd: resolvedCwd,
                proc,
                startedAt: Date.now(),
                turns: 0,
                outputTokens: 0,
                eventEmitter: new EventEmitter(),
                settled: false,
                events: [],
                pendingSteers: [],
                steer: steerFn,
                abort: () => runAbort.abort(),
                spawnBackground: background,
            }
            registerActiveSubagent(entry)
            // Id supersession (spec 1.1): a re-running id reuses its id, so a stale
            // READY entry is deleted at registration. The delete is idempotent and
            // has no footer/manager side effect of its own; the refresh below is for
            // the just-registered RUNNING entry.
            backgroundResults.delete(subagentId)
            try {
                refreshSubagentStatus()
            } catch {
                // Best-effort footer status; never break the spawn path.
            }
            // Fires before any child output can arrive (stdout events are
            // async; the awaiting caller resumes first), so callers can
            // attach immediately — /subagents resume relies on this.
            onSpawned?.(entry)

            if (runtimeBackgroundable) {
                // Manager `b` converts this run mid-flight: the awaiting tool
                // call returns early while the child keeps running detached.
                // Refusals: already converted (idempotent), or the child
                // already exited/settled — the exit term wins the race below.
                entry.backgroundize = () => {
                    if (entry.runtimeBackgrounded) return true
                    if (resolved || entry.settled) return false
                    entry.runtimeBackgrounded = true
                    backgrounded = true
                    // Detach the parent's abort wiring: Escape must no longer
                    // kill the child, and a pending relay loses its abort source.
                    abortCleanup?.()
                    pendingRelayAbortCleanup?.()
                    backgroundizeResolve()
                    return true
                }
            }

            const processLine = (line: string) => {
                if (!line.trim()) return
                let event: any
                try {
                    event = JSON.parse(line)
                } catch (err) {
                    // Torn/truncated child frame: the run can settle short without this trace.
                    frameParseFailures++
                    if (frameParseFailures <= FRAME_PARSE_LOG_LIMIT) {
                        debug(
                            `unparsable frame #${frameParseFailures} (${line.length}ch): ${
                                err instanceof Error ? err.message : String(err)
                            } — ${JSON.stringify(line.slice(0, 200))}`
                        )
                    }
                    return
                }
                lastActivityTime = Date.now()
                const type = event.type ?? 'unknown'

                // rpc-mode-only frames (verified against
                // packages/coding-agent/src/modes/rpc/rpc-mode.ts). They sit
                // after the watchdog reset so a frame flood counts as genuine
                // stdout activity, but before eventCount so command acks and
                // control frames stay out of transcript accounting.
                if (type === 'response') {
                    // Command ack, not a transcript event — but a failed ack
                    // must not vanish silently: rpc-mode replies
                    // {success:false, error} when a command is rejected.
                    if (event.success === false) {
                        const command = String(event.command ?? 'unknown')
                        const error = String(event.error ?? 'unknown error')
                        debug(`response: ${command} rejected: ${error}`)
                        if (command === 'steer') {
                            // Emitter-only so an open attach view renders it:
                            // parent-side metadata, not child transcript, so
                            // the replay ring is not polluted with it.
                            entry.eventEmitter.emit('event', {
                                type: 'steer_error',
                                error: event.error ?? 'steer rejected',
                            })
                        } else if (command === 'prompt' && eventCount === 0) {
                            // Initial prompt rejected preflight: the child
                            // sits idle forever. Fail fast instead of waiting
                            // for the stall watchdog; safeResolve alone leaves
                            // the child running, so kill it too.
                            currentResult.stderr = currentResult.stderr
                                ? `${currentResult.stderr}\n${error}`
                                : error
                            currentResult.errorMessage = error
                            safeResolve(1, 'prompt-rejected')
                            killChildProc(proc, debug)
                        }
                    }
                    return
                }
                if (type === 'extension_error') {
                    debug(
                        `extension_error: ${String(event.extensionPath ?? '?')} ${String(event.error ?? '')}`
                    )
                    return
                }
                if (type === 'extension_ui_request') {
                    handleExtensionUiRequest(event).catch(err => {
                        debug(
                            `extension_ui relay error: ${err instanceof Error ? err.message : String(err)}`
                        )
                        writeChildStdin({
                            type: 'extension_ui_response',
                            id: event.id,
                            cancelled: true,
                        })
                    })
                    return
                }

                eventCount++
                lastEventType = type

                // Forward before the dispatch path so events that also hit
                // message_end / tool_result_end are forwarded too. The ring
                // holds only renderable events (late-attach replay history):
                // high-frequency streaming frames would evict real history
                // from the capped ring without ever being rendered. The
                // emitter and eventBus still carry the full live stream.
                const renderable = !NON_RENDERABLE_EVENT_TYPES.has(type)
                if (renderable) pushSubagentEvent(entry, event)
                entry.eventEmitter.emit('event', event)
                eventBus?.emit('subagent:event', {
                    subagentId,
                    agent: agentName,
                    event,
                })

                // Whole-list replacement: the child re-emits queue_update
                // without a text once it is dequeued for delivery, so the
                // latest frame is the authoritative pending set.
                if (type === 'queue_update' && Array.isArray(event.steering)) {
                    entry.pendingSteers = event.steering.map(String)
                }

                if (type === 'agent_settled') {
                    // Normal lifecycle end, never an error. Closing stdin makes
                    // the rpc child exit via its stdin-'end' → shutdown() path;
                    // guarded so the first frame is the only close attempt.
                    entry.settled = true
                    if (!stdinClosed) {
                        stdinClosed = true
                        try {
                            proc.stdin.end()
                        } catch {
                            /* stream already destroyed */
                        }
                        debug('agent_settled: stdin closed for clean child shutdown')
                    }
                } else if (event.type === 'message_end' && event.message) {
                    const msg = event.message as Message
                    currentResult.messages.push(msg)
                    debug(`message_end: role=${msg.role} stopReason=${msg.stopReason ?? '-'}`)

                    if (msg.role === 'assistant') {
                        currentResult.usage.turns++
                        const usage = msg.usage
                        if (usage) {
                            currentResult.usage.input += usage.input || 0
                            currentResult.usage.output += usage.output || 0
                            currentResult.usage.cacheRead += usage.cacheRead || 0
                            currentResult.usage.cacheWrite += usage.cacheWrite || 0
                            currentResult.usage.cost += usage.cost?.total || 0
                            currentResult.usage.contextTokens = usage.totalTokens || 0
                        }
                        entry.turns = currentResult.usage.turns
                        entry.outputTokens = currentResult.usage.output
                        if (!currentResult.model && msg.model) currentResult.model = msg.model
                        if (msg.stopReason) currentResult.stopReason = msg.stopReason
                        if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage
                    }
                    emitUpdate()
                    try {
                        refreshSubagentStatus()
                    } catch {
                        // Best-effort footer status; never break the event path.
                    }
                } else if (event.type === 'tool_result_end' && event.message) {
                    currentResult.messages.push(event.message as Message)
                    debug(`tool_result_end`)
                    emitUpdate()
                } else if (
                    type !== 'unknown' &&
                    type !== 'message_update' &&
                    type !== 'tool_execution_update'
                ) {
                    // Per-event logging is for low-rate lifecycle events only:
                    // message_update / tool_execution_update fire per streaming
                    // chunk and would spam the parent TUI. The activity tracking
                    // above still records them for the stall diagnostic.
                    debug(`event: ${type}`)
                }
            }

            proc.stdout.on('data', data => {
                lastActivityTime = Date.now()
                buffer += data.toString()
                const lines = buffer.split('\n')
                buffer = lines.pop() || ''
                for (const line of lines) processLine(line)
            })

            proc.stderr.on('data', data => {
                lastActivityTime = Date.now()
                currentResult.stderr += data.toString()
            })

            proc.on('close', (code, killSignal) => {
                debug(`close: code=${code} signal=${killSignal ?? '-'}`)
                // 'close' fires after 'exit' and also after 'error' (spawn
                // failures emit 'error' then 'close'), so this single
                // unregister point covers every exit path.
                unregisterActiveSubagent(subagentId)
                try {
                    refreshSubagentStatus()
                } catch {
                    // Best-effort footer status; never break the close path.
                }
                drainBuffer()
                safeResolve(killSignal ? 1 : (code ?? 0), 'close')
            })

            // `close` waits for stdio streams to end, which hangs when a
            // grandchild (e.g. a backgrounded bash tool) inherited the pipe.
            // Fall back to resolving shortly after the process itself exits.
            proc.on('exit', (code, killSignal) => {
                debug(`exit: code=${code} signal=${killSignal ?? '-'}`)
                const exitValue = killSignal ? 1 : (code ?? 0)
                const fallback = setTimeout(() => {
                    // The timer fires even when close already resolved; without
                    // this check every run logged a false "close did not fire".
                    if (resolved) return
                    debug('exit fallback: close did not fire in 3s, destroying streams')
                    proc.stdout?.destroy()
                    proc.stderr?.destroy()
                    drainBuffer()
                    safeResolve(exitValue, 'exit-fallback')
                }, 3000)
                fallback.unref()
            })

            proc.on('error', err => {
                debug(`error: ${err.message}`)
                safeResolve(1, 'error')
            })

            // Watchdog: kill the child if stdout+stderr go silent for too long.
            // Legitimate long operations (bash tools) still produce stderr
            // progress; true silence means the child is stuck.
            const stallWatchdog = setInterval(() => {
                if (relayPending) return
                const silentMs = Date.now() - lastActivityTime
                if (silentMs >= STALL_TIMEOUT_MS) {
                    debug(
                        `stall watchdog: no activity for ${Math.round(silentMs / 1000)}s, ` +
                            `events=${eventCount}, last=${lastEventType}, killing child`
                    )
                    clearInterval(stallWatchdog)
                    killChildProc(proc, debug)
                }
            }, STALL_CHECK_INTERVAL_MS)
            stallWatchdog.unref()

            // Spawn-time decision only (the `background` param): a foreground
            // run bridges the parent's abort signal into the run's own abort
            // source. abortCleanup lets runtime backgrounding drop the bridge
            // afterwards so Escape no longer kills; the run's own source stays,
            // which is what makes an explicit abort work on background runs too.
            let abortCleanup: (() => void) | undefined
            const killProc = () => {
                wasAborted = true
                debug('abort received, killing child')
                killChildProc(proc, debug)
            }
            runAbort.signal.addEventListener('abort', killProc, { once: true })
            if (signal) {
                const onParentAbort = () => runAbort.abort()
                if (signal.aborted) onParentAbort()
                else {
                    signal.addEventListener('abort', onParentAbort, { once: true })
                    abortCleanup = () => signal.removeEventListener('abort', onParentAbort)
                }
            }
        })
        const outcome = await (backgroundizePromise
            ? // Exit term first: when both are settled, Promise.race resolves
              // the first array element — an exit tie must not read backgrounded.
              Promise.race([
                  exitCodePromise.then((code): { kind: 'exit'; code: number } => ({
                      kind: 'exit',
                      code,
                  })),
                  backgroundizePromise.then((): { kind: 'backgrounded' } => ({
                      kind: 'backgrounded',
                  })),
              ])
            : exitCodePromise.then(code => ({ kind: 'exit' as const, code })))

        // Exit bookkeeping shared by the direct-exit path and the
        // runtime-backgrounded exit continuation — runs exactly once, and for
        // the latter only from the continuation, never inline (the tool call
        // has already returned).
        const finalizeExit = (exitCode: number): SingleResult => {
            debug(`promise resolved: exitCode=${exitCode}`)

            currentResult.exitCode = exitCode
            if (wasAborted) {
                currentResult.aborted = true
                currentResult.stopReason = 'aborted'
            }

            const status = wasAborted
                ? 'aborted'
                : isFailedResult(currentResult)
                  ? 'failed'
                  : 'succeeded'
            // Retention owns a transcript by where it lives, not by how this
            // invocation was launched: a foreground resume of a spawn-time
            // background run continues the run-directory transcript, and deleting
            // it would strip the run of the transcript `subagent_inspect` and a
            // further resume read. A legacy `<id>.jsonl` sits outside the run
            // directory and keeps the success cleanup.
            const retentionOwnsTranscript = sessionPath === sessionAsyncPath
            settledRunOutcomes.set(subagentId, {
                status,
                agent: spawnMeta.agent,
                task: spawnMeta.task,
                startedAt: spawnMeta.startedAt,
                parentSessionId: spawnMeta.parentSessionId,
                subagentsDir: path.dirname(metaPath),
            })
            removeSubagentFile(pidPath)
            // A success on a retention-owned transcript keeps its meta as the
            // outcome record for inspect and the control listing; the sweep
            // deletes it with the run directory.
            if (status === 'succeeded' && !retentionOwnsTranscript) {
                removeSubagentFile(sessionPath)
                removeSubagentFile(metaPath)
            } else {
                writeSubagentMetaFile(metaPath, {
                    ...spawnMeta,
                    status,
                    stopReason: currentResult.stopReason,
                    exitCode,
                    sessionHeaderId: readSessionHeaderId(sessionPath),
                })
            }

            debug(`returning: status=${status} stopReason=${currentResult.stopReason ?? '-'}`)
            if (frameParseFailures > FRAME_PARSE_LOG_LIMIT) {
                debug(
                    `unparsable frames: ${frameParseFailures} total (${FRAME_PARSE_LOG_LIMIT} logged individually)`
                )
            }
            if (backgrounded) {
                // Synchronous, no awaits: preserves the store-before-notify
                // ordering the sink's invariants rely on (spec 1.2.2).
                try {
                    settleBackgroundRun(subagentId, currentResult, runEpoch)
                } catch (err) {
                    subagentDebugLog(
                        `[subagent:background] settle failed: ${err instanceof Error ? err.message : String(err)}`
                    )
                }
            }
            return currentResult
        }

        if (outcome.kind === 'backgrounded') {
            // The finally must not delete the tmp prompt file while the child
            // may still be booting; the exit continuation cleans up instead.
            tmpCleanupDeferred = true
            void exitCodePromise
                .then(code => finalizeExit(code))
                .catch(err =>
                    subagentDebugLog(
                        `[subagent:${tag}] exit continuation failed: ${
                            err instanceof Error ? err.message : String(err)
                        }`
                    )
                )
                .finally(cleanupTmpPrompt)
            return { ...currentResult, runtimeBackgrounded: true }
        }
        return finalizeExit(outcome.code)
    } catch (err) {
        if (!childSpawned) {
            if (background) {
                // rmdir, not rm -r: only the empty directory this call created
                // goes; a resumed run's directory still holds its transcript.
                try {
                    fs.rmdirSync(path.dirname(sessionAsyncPath))
                } catch {
                    /* not empty, or already gone */
                }
            }
            // A fresh run's meta would list a run that never started; a resume's
            // meta belongs to the original run.
            if (!resume) removeSubagentFile(metaPath)
        }
        throw err
    } finally {
        if (!tmpCleanupDeferred) cleanupTmpPrompt()
    }
}

// Command-level notices: print mode has no UI, so stdout replaces notify
// (json/no-ui modes keep notify, a no-op there — same contract as the
// pre-existing branches this consolidates).
function emitCommandNotice(
    ctx: ExtensionContext,
    message: string,
    severity: 'info' | 'warning' | 'error'
): void {
    if (ctx.mode === 'print') {
        console.log(message)
        return
    }
    ctx.ui.notify(message, severity)
}

// /subagents resume <id> [instruction...] — relaunch a persisted failed or
// aborted run in this session and attach to it. Unlike the subagent tool's
// resume path, no tool result consumes the run: runSingleAgent is fired and
// forgotten, the handler returns when the attach view closes, and the
// child's outcome lands in the persisted meta/session files.
async function handleSubagentsResume(ctx: ExtensionContext, rest: string[]): Promise<void> {
    capturePiSessionId(ctx)

    // Id omission (§11): exactly one session-scoped resumable candidate
    // resumes with the default instruction. The zero-case names the
    // cross-session escape hatch — explicit full ids keep resolving globally.
    let requestedId = rest[0]
    if (!requestedId) {
        const candidates = listSessionResumableSubagents()
        if (candidates.length === 0) {
            emitCommandNotice(
                ctx,
                'No resumable subagent runs from this session. Runs from other pi sessions are hidden — ' +
                    'resume one with its full id: /subagents resume <id>.',
                'info'
            )
            return
        }
        if (candidates.length > 1) {
            emitCommandNotice(
                ctx,
                [
                    `${candidates.length} resumable runs from this session — pick one:`,
                    ...formatPersistedSubagentsList(candidates),
                ].join('\n'),
                'warning'
            )
            return
        }
        requestedId = candidates[0].id
    }

    // The command grammar carries no quoting: whitespace-split words are
    // re-joined with single spaces. When the id came from the omission
    // path, rest is empty and the default instruction applies.
    const instruction = rest.slice(1).join(' ') || RESUME_DEFAULT_INSTRUCTION

    const resolved = resolvePersistedResumeTarget(requestedId)
    if ('error' in resolved) {
        emitCommandNotice(ctx, resolved.error, 'warning')
        return
    }
    const shortId = shortSubagentId(resolved.id)

    // Resume needs the interactive attach view; checked after id handling so
    // the omission/resolution notices stay observable in print/rpc modes.
    if (ctx.mode !== 'tui') {
        emitCommandNotice(ctx, 'resume requires an interactive session', 'warning')
        return
    }

    if (activeSubagents.has(resolved.id)) {
        ctx.ui.notify(
            `Subagent ${shortId} is already running in this session — attach with /subagents attach instead of resuming.`,
            'warning'
        )
        return
    }

    // Scope "both": the run's agent may be project-local, and a user-typed
    // command needs no project-trust confirm (that gate protects
    // model-initiated tool calls, not direct user intent).
    const discovery = discoverAgents(ctx.cwd, 'both')
    const agents = discovery.agents
    if (!agents.some(a => a.name === resolved.meta.agent)) {
        const available = agents.map(a => `"${a.name}"`).join(', ') || 'none'
        ctx.ui.notify(
            `Cannot resume ${shortId}: agent "${resolved.meta.agent}" from the original run is no longer among the loaded agents (${available}).`,
            'warning'
        )
        return
    }

    // Shared gate with the subagent tool's resume parameter: pidfile not live
    // (another pi session's child), transcript exists, same agent, prompt hash
    // unchanged.
    const resumeTarget = resolveResumeTarget(resolved.id, resolved.meta.agent, agents, 'both')
    if (typeof resumeTarget === 'string') {
        ctx.ui.notify(resumeTarget, 'warning')
        return
    }

    const makeDetails = (results: SingleResult[]): SubagentDetails => ({
        mode: 'single',
        agentScope: 'both',
        projectAgentsDir: discovery.projectAgentsDir,
        results,
    })

    // The registry entry only exists once runSingleAgent spawns the child;
    // onSpawned bridges it out so the handler can attach without awaiting
    // the full run. Pre-spawn exits (early return or rejection) resolve
    // undefined via the settlement handlers below so the timeout message is
    // not stacked on top of the real failure.
    let deliverEntry!: (entry: ActiveSubagent | undefined) => void
    const entryPromise = new Promise<ActiveSubagent | undefined>(resolve => {
        deliverEntry = resolve
    })
    const spawnTimeout = setTimeout(() => deliverEntry(undefined), RESUME_SPAWN_TIMEOUT_MS)
    let failureNotified = false
    const relayUiRequest = buildRelayUiRequest(ctx)

    void runSingleAgent(
        ctx.cwd,
        {}, // Resume takes model/thinking from the meta sidecar; no dispatch defaults.
        agents,
        resolved.meta.agent,
        instruction,
        undefined,
        undefined,
        undefined,
        makeDetails,
        resumeTarget,
        entry => deliverEntry(entry),
        relayUiRequest
    ).then(
        () => deliverEntry(undefined),
        err => {
            failureNotified = true
            deliverEntry(undefined)
            ctx.ui.notify(
                `Resuming subagent ${shortId} failed: ${
                    err instanceof Error ? err.message : String(err)
                }`,
                'error'
            )
        }
    )

    const entry = await entryPromise
    clearTimeout(spawnTimeout)
    if (!entry) {
        if (!failureNotified) {
            ctx.ui.notify(
                `Resuming subagent ${shortId} failed: it did not start within ${Math.round(RESUME_SPAWN_TIMEOUT_MS / 1000)}s.`,
                'error'
            )
        }
        return
    }

    await attachToSubagent(ctx, entry)
    // Settled → the view closed on agent_settled; a non-null exit code or
    // signal covers watchdog kills and crashes that close the view via proc
    // close without a settle frame. Anything else means the user detached.
    if (entry.settled || entry.proc.exitCode !== null || entry.proc.signalCode !== null) {
        ctx.ui.notify(`Subagent ${shortId} finished.`, 'info')
    } else {
        ctx.ui.notify(
            `Subagent ${shortId} keeps running — reattach with /subagents attach.`,
            'info'
        )
    }
}

// ── /subagents manager view (§11) ───────────────────────────────────

type ManagerRow =
    | {
          kind: 'running'
          id: string
          agent: string
          task: string
          startedAt: number
          entry: ActiveSubagent
      }
    | {
          kind: 'persisted'
          id: string
          agent: string
          task: string
          status: string
      }

// Actions that close the manager (done() first, then the flow runs — no
// auto-return to the manager).
type ManagerAction =
    | { type: 'attach'; entry: ActiveSubagent }
    | { type: 'resume'; id: string }
    | { type: 'inspect'; id: string }

// Rows are re-scanned on every render: RUNNING children that settle while the
// view is open drop out on the next redraw, and fresh PERSISTED failures
// appear. Registry children get a close hook so a settle/abort/kill without a
// keypress still triggers the re-scan render.
async function openSubagentsManager(ctx: ExtensionContext): Promise<void> {
    const action = await ctx.ui.custom<ManagerAction | undefined>((tui, theme, _kb, done) => {
        let finished = false
        let selected = 0
        let message: string | undefined
        let messageIsError = false
        let cachedRows: ManagerRow[] | undefined
        const hookedProcs = new Set<ChildProcess>()
        const onProcClose = () => {
            if (!finished) {
                cachedRows = undefined
                tui.requestRender()
            }
        }

        const finish = (result: ManagerAction | undefined): void => {
            if (finished) return
            finished = true
            for (const proc of hookedProcs) proc.removeListener('close', onProcClose)
            done(result)
        }

        function scanRows(): ManagerRow[] {
            if (cachedRows) return cachedRows
            const running: ManagerRow[] = [...activeSubagents.values()]
                .filter(entry => !entry.settled)
                .sort((a, b) => a.startedAt - b.startedAt)
                .map(entry => {
                    if (!hookedProcs.has(entry.proc)) {
                        hookedProcs.add(entry.proc)
                        entry.proc.once('close', onProcClose)
                    }
                    return {
                        kind: 'running' as const,
                        id: entry.id,
                        agent: entry.agent,
                        task: entry.task,
                        startedAt: entry.startedAt,
                        entry,
                    }
                })
            const persisted: ManagerRow[] = listSessionResumableSubagents()
                .filter(entry => !activeSubagents.has(entry.id))
                .sort((a, b) =>
                    (b.meta!.startedAt ?? b.id).localeCompare(a.meta!.startedAt ?? a.id)
                )
                .map(entry => ({
                    kind: 'persisted' as const,
                    id: entry.id,
                    agent: entry.meta!.agent,
                    task: entry.meta!.task,
                    status: deriveSubagentRunStatus(entry.id, entry.meta).status,
                }))
            cachedRows = [...running, ...persisted]
            return cachedRows
        }

        function rowLine(row: ManagerRow, isSelected: boolean): string {
            const marker = isSelected ? theme.fg('accent', '▸ ') : '  '
            const preview = previewText(row.task, ATTACH_TASK_PREVIEW_CHARS)
            if (row.kind === 'running') {
                return (
                    marker +
                    theme.fg('accent', shortSubagentId(row.id)) +
                    ' ' +
                    theme.fg('toolTitle', row.agent) +
                    ' ' +
                    theme.fg('muted', formatElapsedMs(Date.now() - row.startedAt)) +
                    (row.entry.runtimeBackgrounded ? theme.fg('accent', ' bg') : '') +
                    ' ' +
                    theme.fg('dim', preview)
                )
            }
            const statusColor =
                row.status === 'failed'
                    ? 'error'
                    : row.status === 'aborted'
                      ? 'warning'
                      : 'dim'
            return (
                marker +
                theme.fg(statusColor, row.status) +
                ' ' +
                theme.fg('toolTitle', row.agent) +
                ' ' +
                theme.fg('accent', shortSubagentId(row.id)) +
                ' ' +
                theme.fg('dim', preview)
            )
        }

        function footerLegend(row: ManagerRow | undefined): string {
            if (!row) return theme.fg('dim', 'no subagents · Esc/q close')
            const nav = theme.fg('dim', '↑↓/jk select · ')
            if (row.kind === 'running')
                return (
                    nav +
                    theme.fg(
                        'dim',
                        'Enter/a attach · b background · x abort · i inspect · Esc/q close'
                    )
                )
            return nav + theme.fg('dim', 'Enter/r resume · d delete · i inspect · Esc/q close')
        }

        function render(width: number): string[] {
            const rows = scanRows()
            if (selected >= rows.length) selected = Math.max(0, rows.length - 1)
            const selectedRow: ManagerRow | undefined = rows[selected]

            const lines: string[] = [
                theme.fg('toolTitle', theme.bold('subagents ')) +
                    theme.fg(
                        'muted',
                        `session ${
                            currentPiSessionId ? shortSubagentId(currentPiSessionId) : '?'
                        }`
                    ),
                '',
                theme.fg('toolTitle', 'RUNNING'),
            ]
            const runningCount = rows.filter(row => row.kind === 'running').length
            if (runningCount === 0) lines.push(theme.fg('dim', '  (none)'))
            for (let i = 0; i < rows.length; i++) {
                if (rows[i].kind === 'running') lines.push(rowLine(rows[i], i === selected))
            }

            lines.push(
                '',
                theme.fg('toolTitle', 'PERSISTED ') + theme.fg('muted', 'this session')
            )
            const persistedCount = rows.length - runningCount
            if (persistedCount === 0) lines.push(theme.fg('dim', '  (none)'))
            for (let i = 0; i < rows.length; i++) {
                if (rows[i].kind === 'persisted') lines.push(rowLine(rows[i], i === selected))
            }

            if (message) {
                lines.push('', theme.fg(messageIsError ? 'error' : 'dim', message))
            }
            lines.push('', footerLegend(selectedRow))
            return clampLines(lines, width)
        }

        function handleInput(data: string): void {
            cachedRows = undefined
            if (matchesKey(data, Key.escape)) {
                finish(undefined)
                return
            }
            // j/k and the action letters arrive as raw chars on legacy
            // terminals and CSI-u sequences on kitty-protocol ones;
            // decodeSteerText covers both and rejects escape-prefixed input.
            const ch = decodeSteerText(data)
            if (ch === 'q') {
                finish(undefined)
                return
            }

            const rows = scanRows()
            if (selected >= rows.length) selected = Math.max(0, rows.length - 1)
            const row: ManagerRow | undefined = rows[selected]
            const showNotice = (text: string, isError = false): void => {
                message = text
                messageIsError = isError
                tui.requestRender()
            }

            if (matchesKey(data, Key.up) || ch === 'k') {
                selected = Math.max(0, selected - 1)
                message = undefined
                tui.requestRender()
                return
            }
            if (matchesKey(data, Key.down) || ch === 'j') {
                selected = Math.min(rows.length - 1, selected + 1)
                message = undefined
                tui.requestRender()
                return
            }
            if (!row) return

            if (matchesKey(data, Key.enter) || ch === 'a') {
                if (row.kind === 'running') {
                    finish({ type: 'attach', entry: row.entry })
                } else if (ch === 'a') {
                    showNotice('attach applies to running rows only', true)
                } else {
                    finish({ type: 'resume', id: row.id })
                }
                return
            }
            if (ch === 'x') {
                if (row.kind !== 'running') {
                    showNotice('abort applies to running rows only', true)
                    return
                }
                // Same abort path as a foreground Escape: SIGTERM now, SIGKILL
                // after 5s if the child is stuck inside a tool call.
                row.entry.abort()
                showNotice(
                    `Aborting ${shortSubagentId(row.id)} — SIGTERM sent (SIGKILL after 5s if ignored); the row drops out when the child exits.`
                )
                return
            }
            if (ch === 'b') {
                if (row.kind !== 'running') {
                    showNotice('background applies to running rows only', true)
                    return
                }
                const short = shortSubagentId(row.id)
                if (!row.entry.backgroundize) {
                    showNotice('background applies to foreground single-mode runs only', true)
                    return
                }
                if (row.entry.runtimeBackgrounded) {
                    showNotice(`${short} already backgrounded`, true)
                    return
                }
                // Does not close the view: the row stays RUNNING with a bg badge
                // until the child exits and the settlement sink takes over.
                if (row.entry.backgroundize())
                    showNotice(
                        `Backgrounded ${short} — the tool call returned; completion will be announced.`
                    )
                else showNotice(`${short} already finished — nothing to background`, true)
                return
            }
            if (ch === 'r') {
                if (row.kind !== 'persisted') {
                    showNotice('resume applies to persisted rows only', true)
                    return
                }
                finish({ type: 'resume', id: row.id })
                return
            }
            if (ch === 'd') {
                if (row.kind !== 'persisted') {
                    showNotice('delete applies to persisted rows only', true)
                    return
                }
                const refusal = deletePersistedRunArtifacts(row.id)
                if (refusal) showNotice(refusal, true)
                else
                    showNotice(
                        `Deleted ${shortSubagentId(row.id)} artifacts (.jsonl/.meta/.pid/run directory).`
                    )
                return
            }
            if (ch === 'i') {
                finish({ type: 'inspect', id: row.id })
            }
        }

        return {
            render,
            invalidate: () => {
                // Nothing caches across renders — every render re-scans.
            },
            handleInput,
            dispose: () => finish(undefined),
        }
    })

    if (!action) return
    if (action.type === 'attach') {
        await attachToSubagent(ctx, action.entry)
        return
    }
    if (action.type === 'resume') {
        await handleSubagentsResume(ctx, [action.id])
        return
    }
    await openSubagentInspectView(ctx, action.id)
}

// Shared by /subagents (bare) and the alt+s shortcut so the two entry points
// cannot drift.
async function runSubagentsDefaultView(ctx: ExtensionContext): Promise<void> {
    // TUI opens the manager view; print mode keeps the text report; other modes
    // fall back to notify.
    if (ctx.mode === 'tui') {
        await openSubagentsManager(ctx)
        return
    }
    const report = buildSubagentsListReport()
    // ctx.ui.notify is a no-op without a UI (pi -p / --mode json); print mode writes to stdout instead.
    if (ctx.mode === 'print') console.log(report)
    else ctx.ui.notify(report, 'info')
}

// Manager inspect action (§11): buildSubagentInspectReport rendered in a
// minimal scrollable text view using the attach view's manual scroll pattern
// (the layout engine cannot scroll inside ui.custom). Esc closes; the
// manager is not restored afterwards.
async function openSubagentInspectView(
    ctx: ExtensionContext,
    subagentId: string
): Promise<void> {
    const reportLines = buildSubagentInspectReport(subagentId, INSPECT_DEFAULT_LIMIT).split(
        '\n'
    )
    const shortId = shortSubagentId(subagentId)

    await ctx.ui.custom<void>((tui, theme, _kb, done) => {
        let finished = false
        let scrollTop = 0
        let cachedWidth = -1
        let cachedLines: string[] | undefined
        // The report window height settled on by the last render(); handleInput
        // has no width and must scroll by exactly what is on screen.
        let lastViewportHeight = ATTACH_MIN_VIEWPORT_LINES

        const finish = () => {
            if (finished) return
            finished = true
            done()
        }

        // Same dock reservation as the attach view: the surrounding status line
        // and footer must survive. The view's own chrome (header, blank
        // separators, key hint) is NOT mirrored as a constant — render() derives
        // the report window from the head/tail arrays it actually emits, so a
        // stale chrome count cannot push the key hint past the dock's clip.
        const inspectBudgetRows = () =>
            Math.max(0, tui.terminal.rows - ATTACH_RESERVED_TERMINAL_ROWS)

        // Report lines may carry ANSI and wide glyphs; wrap on visible
        // columns so escape sequences are never split.
        const wrapped = (width: number): string[] => {
            if (cachedLines && cachedWidth === width) return cachedLines
            const out = reportLines.flatMap(line =>
                visibleWidth(line) <= width ? [line] : wrapTextWithAnsi(line, width)
            )
            cachedLines = out
            cachedWidth = width
            return out
        }

        function render(width: number): string[] {
            const lines = wrapped(width)
            // Chrome rows come from the arrays below, so the report window
            // shrinks by exactly what the chrome costs and the total never
            // exceeds the dock budget.
            const head = [
                theme.fg('toolTitle', theme.bold('inspect ')) + theme.fg('accent', shortId),
                '',
            ]
            const tail = ['', theme.fg('dim', '↑↓/jk PgUp/PgDn Home/End scroll · Esc/q close')]
            const viewportHeight = Math.min(
                lines.length,
                Math.max(
                    ATTACH_MIN_VIEWPORT_LINES,
                    inspectBudgetRows() - head.length - tail.length
                )
            )
            lastViewportHeight = viewportHeight
            const maxScrollTop = Math.max(0, lines.length - viewportHeight)
            scrollTop = Math.min(scrollTop, maxScrollTop)
            return clampLines(
                [...head, ...lines.slice(scrollTop, scrollTop + viewportHeight), ...tail],
                width
            )
        }

        function handleInput(data: string): void {
            if (matchesKey(data, Key.escape)) {
                finish()
                return
            }
            const ch = decodeSteerText(data)
            if (ch === 'q') {
                finish()
                return
            }
            if (!cachedLines) return
            // Scroll by the window the last render actually emitted, so a page
            // step matches what is on screen.
            const viewportHeight = Math.min(cachedLines.length, lastViewportHeight)
            const maxScrollTop = Math.max(0, cachedLines.length - viewportHeight)
            if (matchesKey(data, Key.up) || ch === 'k') {
                scrollTop = Math.max(0, scrollTop - 1)
            } else if (matchesKey(data, Key.down) || ch === 'j') {
                scrollTop = Math.min(maxScrollTop, scrollTop + 1)
            } else if (matchesKey(data, Key.pageUp)) {
                scrollTop = Math.max(0, scrollTop - viewportHeight)
            } else if (matchesKey(data, Key.pageDown)) {
                scrollTop = Math.min(maxScrollTop, scrollTop + viewportHeight)
            } else if (matchesKey(data, Key.home)) {
                scrollTop = 0
            } else if (matchesKey(data, Key.end)) {
                scrollTop = maxScrollTop
            } else {
                return
            }
            tui.requestRender()
        }

        return {
            render,
            invalidate: () => {
                cachedLines = undefined
            },
            handleInput,
            dispose: () => finish(),
        }
    })
}

const MODEL_OVERRIDE_DESCRIPTION =
    "Model override for this dispatch, 'provider/model-id'. Precedence: explicit > agent file pin > parent session default."

const AgentScopeSchema = StringEnum(['user', 'project', 'both'] as const, {
    description:
        'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
    default: 'user',
})

const SubagentParams = Type.Object(
    {
        agent: Type.Optional(
            Type.String({
                description: 'Name of the agent to invoke',
            })
        ),
        task: Type.Optional(Type.String({ description: 'Task to delegate' })),
        model: Type.Optional(Type.String({ description: MODEL_OVERRIDE_DESCRIPTION })),
        resume: Type.Optional(
            Type.String({
                description:
                    'Id (exact or unique suffix) of a persisted subagent run to resume',
            })
        ),
        agentScope: Type.Optional(AgentScopeSchema),
        cwd: Type.Optional(
            Type.String({
                description: 'Working directory for the agent process',
            })
        ),
    },
    { additionalProperties: false }
)

const SubagentInspectParams = Type.Object({
    id: Type.String({
        description: 'Subagent id (exact filename id or unique suffix)',
    }),
    limit: Type.Optional(
        Type.Number({
            description: 'Number of transcript entries to show from the end',
            minimum: 1,
        })
    ),
})

const SubagentSteerParams = Type.Object({
    id: Type.String({
        description: 'Id of a running subagent (exact id or unique suffix)',
    }),
    message: Type.String({
        description:
            'Correction to queue for the child’s next turn boundary (not an interruption)',
    }),
})

// ── Programmatic control service ─────────────────────────────────────
//
// Paseo's in-process runtime bridge drives the same internals the manager view
// does (its `x` and `b` keys) without an LLM turn, through correlated
// request/reply on pi.events. Channel names and payload types live in
// ../paseo-control.ts; capabilities derive from state this module already owns.

export type {
    SubagentCapability,
    SubagentControlInfo,
    SubagentControlResult,
    SubagentControlStatus,
} from './paseo-control.ts'

export interface SubagentControlService {
    version: 1
    list(): SubagentControlInfo[]
    stop(id: string): Promise<SubagentControlResult>
    background(id: string): Promise<SubagentControlResult>
}

// A row with no recorded outcome and no live owner was interrupted before it
// settled, so it reads as canceled; a switch rather than a lookup table, because
// the meta is unvalidated JSON.
function controlStatusForOutcome(status: unknown): SubagentControlStatus {
    switch (status) {
        case 'succeeded':
            return 'completed'
        case 'failed':
            return 'failed'
        default:
            return 'canceled'
    }
}

const CONTROL_BACKGROUND_NOT_AVAILABLE =
    'background applies to foreground single-mode runs only'

interface ControlRunFacts {
    id: string
    agent?: string
    status: SubagentControlStatus
    task?: string
    startedAt?: number
    /** Present only for a run this process still has registered. */
    entry?: ActiveSubagent
    /** Disk rows: a live owner in another process runs it from a `.async` directory. */
    diskBackground?: boolean
    /** Transcript resolved by the disk pass; registry rows resolve it themselves. */
    sessionFile?: string
}

// One row of the session-scoped meta sidecars. list() is on the controller's poll
// path, so the disk half is one readdir, one stat per `.meta` (a parse only when
// the file changed since the last poll), one read per pidfile that exists, and
// one liveness syscall per recorded pid. A run this process still holds in its
// registry skips the pidfile work: the registry is the same fact without a disk
// round trip.
interface ControlDiskRow {
    id: string
    meta?: SubagentMeta
    /** Pid of a live owner process; undefined when absent, dead, or in the registry. */
    livePid?: number
    /** The run has a `.async` run directory (spawn-time background). */
    hasRunDir: boolean
    /** Transcript from the listing, or undefined when the run left none. */
    sessionFile?: string
}

interface CachedControlMeta {
    mtimeMs: number
    size: number
    meta: SubagentMeta | undefined
}

// Failed and aborted foreground runs keep their meta until an explicit delete, so
// the sidecar count only grows; a meta is rewritten at spawn and at settlement,
// which is what the mtime/size key tracks.
const controlMetaCache = new Map<string, CachedControlMeta>()

function readControlMeta(file: string): SubagentMeta | undefined {
    let stat: fs.Stats
    try {
        stat = fs.statSync(file)
    } catch {
        controlMetaCache.delete(file)
        return undefined
    }
    const cached = controlMetaCache.get(file)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.meta
    }
    let meta: SubagentMeta | undefined
    try {
        meta = JSON.parse(fs.readFileSync(file, 'utf-8')) as SubagentMeta
    } catch {
        meta = undefined
    }
    controlMetaCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta })
    return meta
}

interface ControlDiskListing {
    rows: ControlDiskRow[]
    /** The directory listing, reused to resolve transcripts without a stat per path. */
    present: ReadonlySet<string>
}

function readControlDiskRows(
    sessionId: string,
    registryIds: ReadonlySet<string>
): ControlDiskListing {
    const dir = getSubagentsDir()
    let names: string[]
    try {
        names = fs.readdirSync(dir)
    } catch {
        controlMetaCache.clear()
        return { rows: [], present: new Set() }
    }
    const present = new Set(names)
    const rows: ControlDiskRow[] = []
    const pidRows: ControlDiskRow[] = []
    const seenMetaFiles = new Set<string>()

    for (const name of names) {
        if (!name.endsWith('.meta')) continue
        const id = name.slice(0, -'.meta'.length)
        const file = path.join(dir, name)
        seenMetaFiles.add(file)
        const meta = readControlMeta(file)
        // Session scoping lives in the meta. An unparsable sidecar, or one without
        // the field (another session's run, or a pre-scoping meta), stays out.
        if (meta?.parentSessionId !== sessionId) continue
        const row: ControlDiskRow = {
            id,
            meta,
            hasRunDir: present.has(`${id}${ASYNC_DIR_SUFFIX}`),
            sessionFile: findRunTranscriptPath(dir, id, present),
        }
        rows.push(row)
        if (registryIds.has(id) || !present.has(`${id}.pid`)) continue
        const pid = readSubagentPid(path.join(dir, `${id}.pid`))
        if (pid !== undefined) {
            row.livePid = pid
            pidRows.push(row)
        }
    }

    // Anything not in this listing is gone, or belongs to a store no longer in use.
    for (const file of controlMetaCache.keys()) {
        if (!seenMetaFiles.has(file)) controlMetaCache.delete(file)
    }

    // Liveness is the per-row syscall: kill(0) is a direct probe, measured at
    // ~2ms for 500 rows against ~5ms for one batched `ps` fork, so this pass is
    // over a collected list rather than a process per row.
    for (const row of pidRows) {
        if (row.livePid !== undefined && !isProcessAlive(row.livePid)) row.livePid = undefined
    }

    return { rows, present }
}

// The union Paseo's adapter renders from, in increasing order of authority: this
// session's meta sidecars, this process's registry (only it can answer the live
// operations), and the outcomes this process recorded at settlement (the only
// record of a foreground success, whose meta is deleted). Registration clears a stale
// outcome, so an outcome present here is newer than its registry entry.
function collectControlRunFacts(): ControlRunFacts[] {
    const facts = new Map<string, ControlRunFacts>()
    const sessionId = currentPiSessionId
    // No session id means nothing is scoped to this process: the disk pass would
    // return every session's rows, so it returns none.
    if (!sessionId) return []

    const registry = [...activeSubagents.values()]
    const registryIds = new Set(registry.map(entry => entry.id))
    const disk = readControlDiskRows(sessionId, registryIds)
    for (const row of disk.rows) {
        const live = row.livePid !== undefined
        const startedAt = row.meta ? Date.parse(row.meta.startedAt) : Number.NaN
        facts.set(row.id, {
            id: row.id,
            agent: row.meta?.agent,
            status: live ? 'running' : controlStatusForOutcome(row.meta?.status),
            task: row.meta?.task,
            startedAt: Number.isFinite(startedAt) ? startedAt : undefined,
            diskBackground: live && row.hasRunDir,
            sessionFile: row.sessionFile,
        })
    }

    // A settled entry (agent_settled seen, process not yet closed) still reads as
    // running: its outcome is not recorded until the exit lands.
    for (const entry of registry) {
        facts.set(entry.id, {
            id: entry.id,
            agent: entry.agent,
            status: 'running',
            task: entry.task,
            startedAt: entry.startedAt,
            entry,
        })
    }

    const subagentsDir = getSubagentsDir()
    for (const [id, outcome] of settledRunOutcomes) {
        if (outcome.parentSessionId !== sessionId || outcome.subagentsDir !== subagentsDir) {
            continue
        }
        const startedAt = Date.parse(outcome.startedAt)
        facts.set(id, {
            id,
            agent: outcome.agent,
            status: controlStatusForOutcome(outcome.status),
            task: outcome.task,
            startedAt: Number.isFinite(startedAt) ? startedAt : undefined,
            sessionFile:
                facts.get(id)?.sessionFile ??
                findRunTranscriptPath(subagentsDir, id, disk.present),
        })
    }

    return [...facts.values()]
}

function controlFactsOrder(a: ControlRunFacts, b: ControlRunFacts): number {
    const rank = (facts: ControlRunFacts) => (facts.status === 'running' ? 0 : 1)
    return rank(a) - rank(b) || (b.startedAt ?? 0) - (a.startedAt ?? 0)
}

function controlInfoFor(facts: ControlRunFacts): SubagentControlInfo {
    const entry = facts.entry
    // Only an unsettled entry this process owns can be aborted or converted, so a
    // row without one advertises nothing it cannot do.
    const operable = entry !== undefined && !entry.settled
    const capabilities: SubagentCapability[] = []
    if (operable) capabilities.push('stop')
    // `backgroundize` exists only for runtimeBackgroundable runs, and an
    // already-converted run refuses (same gates as the manager `b` key).
    if (operable && entry.backgroundize !== undefined && entry.runtimeBackgrounded !== true)
        capabilities.push('background')

    const info: SubagentControlInfo = {
        id: facts.id,
        status: facts.status,
        background: entry
            ? entry.spawnBackground || entry.runtimeBackgrounded === true
            : facts.diskBackground === true,
        capabilities,
    }
    if (facts.agent) info.agent = facts.agent
    // Disk rows already resolved their transcript from the listing list() had to
    // read; a registry row resolves it here, for one row.
    const sessionFile = entry
        ? findRunTranscriptPath(getSubagentsDir(), facts.id)
        : facts.sessionFile
    if (sessionFile) info.sessionFile = sessionFile
    if (facts.task) info.title = previewText(facts.task, LIST_TASK_PREVIEW_CHARS)
    return info
}

function controlFailureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

// Exact ids only. The human and LLM paths resolve unique suffixes and fall back
// to "the one running run" on an empty id; a programmatic caller passing an
// empty or truncated id must get a refusal, never act on whichever run is live.
function resolveControlTarget(id: unknown): ActiveSubagent | string {
    if (typeof id !== 'string' || id.length === 0) return 'a subagent id is required'
    const entry = activeSubagents.get(id)
    if (!entry || entry.settled) return `no running subagent with id "${id}"`
    return entry
}

// Both operations reply `running`: abort is SIGTERM (then SIGKILL) and
// unregistration waits for the child's 'close', and a converted run keeps
// running by definition. The terminal status is list()'s to report once the
// exit lands; any terminal value here would be a guess.
function createSubagentControlService(): SubagentControlService {
    return {
        version: 1,

        list() {
            const infos: SubagentControlInfo[] = []
            let facts: ControlRunFacts[]
            try {
                facts = collectControlRunFacts().sort(controlFactsOrder)
            } catch (error) {
                subagentDebugLog(
                    `[subagent:control] list failed: ${controlFailureReason(error)}`
                )
                return infos
            }
            for (const run of facts) {
                try {
                    infos.push(controlInfoFor(run))
                } catch (error) {
                    // One unreadable row must not hide the rest from the controller.
                    subagentDebugLog(
                        `[subagent:control] row ${run.id} failed: ${controlFailureReason(error)}`
                    )
                }
            }
            return infos
        },

        async stop(id: string): Promise<SubagentControlResult> {
            try {
                const target = resolveControlTarget(id)
                if (typeof target === 'string') return { ok: false, id, reason: target }
                target.abort()
                return { ok: true, id: target.id, status: 'running' }
            } catch (error) {
                return { ok: false, id, reason: controlFailureReason(error) }
            }
        },

        async background(id: string): Promise<SubagentControlResult> {
            try {
                const target = resolveControlTarget(id)
                if (typeof target === 'string') return { ok: false, id, reason: target }
                const shortId = shortSubagentId(target.id)
                // Same refusals, same order, same text as the manager `b` key.
                if (!target.backgroundize)
                    return {
                        ok: false,
                        id: target.id,
                        reason: CONTROL_BACKGROUND_NOT_AVAILABLE,
                    }
                if (target.runtimeBackgrounded)
                    return {
                        ok: false,
                        id: target.id,
                        reason: `${shortId} already backgrounded`,
                    }
                if (!target.backgroundize())
                    return {
                        ok: false,
                        id: target.id,
                        reason: `${shortId} already finished — nothing to background`,
                    }
                return { ok: true, id: target.id, status: 'running' }
            } catch (error) {
                return { ok: false, id, reason: controlFailureReason(error) }
            }
        },
    }
}

const SUBAGENT_CONTROL_TARGET: ControlTarget = 'subagent'
const CONTROL_SESSION_SHUT_DOWN_REASON =
    'Pi subagent control is unavailable: the session is shut down'

interface SubagentControlState {
    available: boolean
}

function controlProtocolVersionReason(version: unknown): string {
    return version === undefined
        ? `Pi subagent control requires protocol version ${CONTROL_PROTOCOL_VERSION}`
        : `Pi subagent control does not support protocol version ${String(version)}`
}

function isControlRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null
}

function emitSubagentControlReply(bus: EventBus, reply: SubagentControlReply): void {
    try {
        bus.emit(SUBAGENT_CONTROL_REPLY_CHANNEL, reply)
    } catch (error) {
        subagentDebugLog(`[subagent:control] reply failed: ${controlFailureReason(error)}`)
    }
}

function emitSubagentDescribeReply(bus: EventBus, reply: ControlDescribeReply): void {
    try {
        bus.emit(CONTROL_DESCRIBE_REPLY_CHANNEL, reply)
    } catch (error) {
        subagentDebugLog(`[subagent:control] reply failed: ${controlFailureReason(error)}`)
    }
}

function emitSubagentAvailability(bus: EventBus, available: boolean): void {
    const event: ControlAvailabilityEvent = {
        version: 1,
        target: SUBAGENT_CONTROL_TARGET,
        available,
    }
    try {
        bus.emit(CONTROL_AVAILABILITY_CHANNEL, event)
    } catch (error) {
        subagentDebugLog(
            `[subagent:control] availability failed: ${controlFailureReason(error)}`
        )
    }
}

function handleSubagentDescribeRequest(
    bus: EventBus,
    state: SubagentControlState,
    data: unknown
): void {
    if (!isControlRecord(data)) return
    const requestId = data.requestId
    if (typeof requestId !== 'string' || requestId.length === 0) return
    if (data.target !== SUBAGENT_CONTROL_TARGET) return
    if (data.version !== CONTROL_PROTOCOL_VERSION) {
        emitSubagentDescribeReply(bus, {
            requestId,
            version: 1,
            target: SUBAGENT_CONTROL_TARGET,
            available: false,
            code: 'unsupported_version',
            reason: controlProtocolVersionReason(data.version),
        })
        return
    }
    emitSubagentDescribeReply(bus, {
        requestId,
        version: 1,
        target: SUBAGENT_CONTROL_TARGET,
        available: state.available,
    })
}

async function handleSubagentControlRequest(
    bus: EventBus,
    service: SubagentControlService,
    state: SubagentControlState,
    data: unknown
): Promise<void> {
    if (!isControlRecord(data)) return
    const requestId = data.requestId
    if (typeof requestId !== 'string' || requestId.length === 0) return
    const action = data.action
    const id = typeof data.id === 'string' ? data.id : ''
    const refusalId = action === 'list' ? '' : id
    try {
        if (data.version !== CONTROL_PROTOCOL_VERSION) {
            emitSubagentControlReply(bus, {
                version: 1,
                requestId,
                ok: false,
                id: refusalId,
                code: 'unsupported_version',
                reason: controlProtocolVersionReason(data.version),
            })
            return
        }
        if (!state.available) {
            emitSubagentControlReply(bus, {
                version: 1,
                requestId,
                ok: false,
                id: refusalId,
                code: 'no_control_channel',
                reason: CONTROL_SESSION_SHUT_DOWN_REASON,
            })
            return
        }
        if (action === 'list') {
            const runs = service.list()
            emitSubagentControlReply(bus, { version: 1, requestId, ok: true, runs })
            return
        }
        if (action !== 'stop' && action !== 'background') {
            emitSubagentControlReply(bus, {
                version: 1,
                requestId,
                ok: false,
                id,
                reason: `Pi subagent control does not support ${String(action)}`,
            })
            return
        }
        const result =
            action === 'stop' ? await service.stop(id) : await service.background(id)
        if ('reason' in result) {
            emitSubagentControlReply(bus, {
                version: 1,
                requestId,
                ok: false,
                id: result.id,
                reason: result.reason,
            })
            return
        }
        emitSubagentControlReply(bus, {
            version: 1,
            requestId,
            ok: true,
            id: result.id,
            status: result.status,
        })
    } catch (error) {
        emitSubagentControlReply(bus, {
            version: 1,
            requestId,
            ok: false,
            id: refusalId,
            reason: controlFailureReason(error),
        })
    }
}

interface SubagentControlSubscription {
    detach(): void
}

const controlSubscriptions = new WeakMap<EventBus, SubagentControlSubscription>()

function subscribeSubagentControl(
    bus: EventBus,
    service: SubagentControlService,
    state: SubagentControlState
): SubagentControlSubscription | undefined {
    controlSubscriptions.get(bus)?.detach()
    const unsubscribers: Array<() => void> = []
    const subscription: SubagentControlSubscription = {
        detach() {
            if (controlSubscriptions.get(bus) === subscription)
                controlSubscriptions.delete(bus)
            for (const unsubscribe of unsubscribers.splice(0)) {
                try {
                    unsubscribe()
                } catch (error) {
                    subagentDebugLog(
                        `[subagent:control] unregistration failed: ${controlFailureReason(error)}`
                    )
                }
            }
        },
    }
    try {
        unsubscribers.push(
            bus.on(SUBAGENT_CONTROL_REQUEST_CHANNEL, data => {
                void handleSubagentControlRequest(bus, service, state, data)
            }),
            bus.on(CONTROL_DESCRIBE_REQUEST_CHANNEL, data => {
                handleSubagentDescribeRequest(bus, state, data)
            })
        )
    } catch (error) {
        subagentDebugLog(
            `[subagent:control] registration failed: ${controlFailureReason(error)}`
        )
        subscription.detach()
        return undefined
    }
    controlSubscriptions.set(bus, subscription)
    return subscription
}

export default function (pi: ExtensionAPI) {
    eventBus = pi.events
    latestPi = pi
    const controlService = createSubagentControlService()
    const controlState: SubagentControlState = { available: true }
    const controlSubscription = subscribeSubagentControl(
        pi.events,
        controlService,
        controlState
    )
    const isCurrentControl = () =>
        controlSubscription !== undefined &&
        controlSubscriptions.get(pi.events) === controlSubscription
    const publishAvailability = (available: boolean) => {
        if (!isCurrentControl()) return
        emitSubagentAvailability(pi.events, available)
    }
    scheduleAsyncRetentionSweep()
    if (entryRendererPi !== pi) {
        // Kept for replaying `subagent-notify` entries written by older builds;
        // settlements are custom messages now. Text wraps the lines to the
        // terminal width: the main screen throws on an over-wide line.
        pi.registerEntryRenderer(
            SUBAGENT_NOTIFY_CUSTOM_TYPE,
            createTerminalNoticeRenderer(lines => new Text(lines.join('\n'), 0, 0))
        )
        entryRendererPi = pi
    }

    // pi caches the extension factory and does NOT re-evaluate this module on
    // session replacement, so this handler explicitly advances the epoch and
    // resets session state: killed children belong to the session going away,
    // and their epoch-stale settlements must not notify into the new one.
    pi.on('session_shutdown', () => {
        controlState.available = false
        publishAvailability(false)
        advanceSessionEpoch()
        if (notifyDrainTimer) {
            clearTimeout(notifyDrainTimer)
            notifyDrainTimer = undefined
        }
        notifyQueue = []
        // The dead session's id would keep scoping listings for the replacement
        // session. Outcomes are kept: a /reload restarts the same session, and
        // session_start prunes them when the id changes.
        currentPiSessionId = undefined
        if (subagentStatusTimer) {
            clearInterval(subagentStatusTimer)
            subagentStatusTimer = undefined
        }
        try {
            latestExtensionCtx?.ui.setStatus?.('subagent', undefined)
        } catch {
            // The old ctx may already be stale; the new session clears its own slot.
        }
        try {
            backgroundResults.clear()
        } catch {
            // In-memory only; the reload drops it regardless.
        }
        for (const entry of activeSubagents.values()) {
            // Same kill path as an explicit abort, so a child stuck in a tool call is
            // still escalated to SIGKILL while the (surviving) parent process lives.
            entry.abort()
        }
        activeSubagents.clear()
    })

    // The control listing is session-scoped, and shutdown clears the id: without
    // this capture the replacement session lists nothing until the model happens
    // to call a subagent tool. The request listener stays registered across
    // shutdown (gated on controlState), so only availability changes here.
    pi.on('session_start', (_event, ctx) => {
        controlState.available = true
        publishAvailability(true)
        capturePiSessionId(ctx)
        pruneSettledRunOutcomes(currentPiSessionId)
    })

    pi.registerTool({
        name: 'subagent',
        label: 'Subagent',
        description: [
            'Delegate a task to a specialized subagent with isolated context.',
            'Resume: pass resume: <subagentId> to continue a persisted interrupted/failed run ' +
                "(agent is optional there: it defaults to the run's recorded agent, and must match if given).",
            `Default agent scope is "user" (from ${path.join(getAgentDir(), 'agents')}).`,
            `To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
            'Runs detached: the call returns immediately; the child keeps running and completion is reported via notification; fetch results with subagent_collect. Print mode always runs foreground. Do not wait or poll on a background run: end your turn, and the completion notification starts the next one.',
            'Model: model: "provider/model-id" overrides the agent file pin and the parent session default for that dispatch.',
        ].join(' '),
        parameters: SubagentParams,

        async execute(toolCallId, params, signal, onUpdate, ctx) {
            capturePiSessionId(ctx)
            const agentScope: AgentScope = params.agentScope ?? 'user'
            const dispatchDefaults: DispatchDefaults = {
                model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
                thinkingLevel: ctx.thinkingLevel,
            }
            const discovery = discoverAgents(ctx.cwd, agentScope)
            const agents = discovery.agents

            const makeDetails = (results: SingleResult[]): SubagentDetails => ({
                mode: 'single',
                agentScope,
                projectAgentsDir: discovery.projectAgentsDir,
                results,
            })

            // Resume resolves before the agent check: the run's meta sidecar records
            // the agent, so a resume needs no explicit `agent`, and the trust gate
            // below has to see the agent this call will actually load.
            // Models fill optional strings with "" — that means "not given", not an agent name.
            const requestedAgent = params.agent?.trim() || undefined
            let resume: ResumeTarget | undefined
            if (params.resume) {
                const resolved = resolveResumeTarget(
                    params.resume,
                    requestedAgent,
                    agents,
                    agentScope
                )
                if (typeof resolved === 'string') {
                    return {
                        content: [{ type: 'text', text: recoverableMiss(resolved) }],
                        details: makeDetails([]),
                        isError: true,
                    }
                }
                resume = resolved
            }

            const agentName = requestedAgent ?? resume?.agent
            if (!params.task || !agentName) {
                const available =
                    agents.map(a => `${a.name} (${a.source})`).join(', ') || 'none'
                return {
                    content: [
                        {
                            type: 'text',
                            text: recoverableMiss(
                                'task is required, and agent is required unless resume names a persisted run. ' +
                                    `Available agents: ${available}`
                            ),
                        },
                    ],
                    details: makeDetails([]),
                    isError: true,
                }
            }

            // Print mode exits the parent before a detached child could settle, so it
            // forces foreground; interactive calls always spawn detached.
            const background = ctx.mode !== 'print'
            if (params.model !== undefined && params.model.trim() === '') {
                return {
                    content: [
                        {
                            type: 'text',
                            text: recoverableMiss(
                                'model must be a non-empty "provider/model-id" string; ' +
                                    "omit it to use the agent's default model."
                            ),
                        },
                    ],
                    details: makeDetails([]),
                    isError: true,
                }
            }

            if (
                (agentScope === 'project' || agentScope === 'both') &&
                ctx.hasUI &&
                !ctx.isProjectTrusted()
            ) {
                const requested = agents.find(a => a.name === agentName)
                if (requested?.source === 'project') {
                    const dir = discovery.projectAgentsDir ?? '(unknown)'
                    const ok = await ctx.ui.confirm(
                        'Run project-local agents?',
                        `Agents: ${requested.name}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`
                    )
                    if (!ok)
                        return {
                            content: [
                                {
                                    type: 'text',
                                    text: 'Canceled: project-local agents not approved.',
                                },
                            ],
                            details: makeDetails([]),
                            isError: true,
                        }
                    // The confirm can stay open indefinitely; a parallel call may have
                    // resumed the same run meanwhile.
                    if (resume) {
                        const liveError = checkResumeNotLive(resume.id)
                        if (liveError) {
                            return {
                                content: [{ type: 'text', text: recoverableMiss(liveError) }],
                                details: makeDetails([]),
                                isError: true,
                            }
                        }
                    }
                }
            }

            const relayUiRequest = buildRelayUiRequest(ctx)

            if (background) {
                // Spawn bridge (mirrors handleSubagentsResume): settle on the
                // first of onSpawned, a pre-spawn failure of the floating run
                // promise, or the timeout. Spawn + registration are synchronous,
                // so the timeout is pure insurance.
                type SpawnBridge =
                    | { kind: 'spawned'; entry: ActiveSubagent }
                    | { kind: 'pre-spawn'; result: SingleResult }
                    | { kind: 'timeout' }
                    | { kind: 'not-started'; message: string }
                let settled: SpawnBridge | undefined
                let settleBridge: (v: SpawnBridge) => void
                const bridgePromise = new Promise<SpawnBridge>(resolve => {
                    settleBridge = v => {
                        if (!settled) {
                            settled = v
                            resolve(v)
                        }
                    }
                })
                const timer = setTimeout(() => settleBridge({ kind: 'timeout' }), 5000)
                timer.unref()
                const runPromise = runSingleAgent(
                    ctx.cwd,
                    dispatchDefaults,
                    agents,
                    agentName,
                    params.task,
                    params.cwd,
                    undefined, // signal: runAbort is this run's abort path; undefined so Escape cannot kill it (spec §1.1)
                    undefined, // onUpdate: tool returns immediately; nothing to stream to
                    makeDetails,
                    resume,
                    entry => {
                        clearTimeout(timer)
                        settleBridge({ kind: 'spawned', entry })
                    },
                    relayUiRequest,
                    toolCallId, // rc-server attach-by-toolCallId correlation
                    true,
                    false,
                    params.model
                )
                runPromise.then(
                    result => settleBridge({ kind: 'pre-spawn', result }),
                    err => {
                        if (settled)
                            subagentDebugLog(
                                `[subagent:background] post-spawn run failure: ${err instanceof Error ? err.message : String(err)}`
                            )
                        else
                            settleBridge({
                                kind: 'not-started',
                                message: err instanceof Error ? err.message : String(err),
                            })
                    }
                )
                const spawn = await bridgePromise
                clearTimeout(timer)
                if (spawn.kind === 'spawned') {
                    const entry = spawn.entry
                    return {
                        content: [
                            {
                                type: 'text',
                                text: [
                                    `Background subagent ${shortSubagentId(entry.id)} started (agent: ${agentName}).`,
                                    `Task: ${previewText(params.task, LIST_TASK_PREVIEW_CHARS)}`,
                                    `You'll be notified when it completes. Call subagent_collect { id: "${shortSubagentId(entry.id)}" } for the result;`,
                                    `subagent_inspect { id: "${shortSubagentId(entry.id)}" } for progress.`,
                                    `subagent_steer { id: "${shortSubagentId(entry.id)}", message } to correct it mid-run — queued at its next turn boundary, not an interruption.`,
                                    'There is nothing to wait for: end your turn now. The ' +
                                        'completion notification starts your next turn; ' +
                                        'sleeping or polling delays it without bringing the ' +
                                        'result any sooner.',
                                ].join('\n'),
                            },
                        ],
                        // The async id/token let external trackers settle this
                        // call from the completion notice instead of waiting on
                        // a result that this run will never return here.
                        details: {
                            ...makeDetails([]),
                            asyncId: entry.id,
                            asyncDir: backgroundRunAsyncToken(entry.id),
                            asyncSessionFile: getSubagentFilePaths(entry.id).sessionAsync,
                        },
                    }
                }
                if (spawn.kind === 'pre-spawn') {
                    const miss = preSpawnMissReason(spawn.result)
                    if (miss)
                        return {
                            content: [{ type: 'text', text: recoverableMiss(miss) }],
                            details: makeDetails([spawn.result]),
                            isError: true,
                        }
                    return {
                        content: [{ type: 'text', text: formatFailureReport(spawn.result) }],
                        details: makeDetails([spawn.result]),
                        isError: true,
                    }
                }
                if (spawn.kind === 'timeout')
                    return {
                        content: [
                            {
                                type: 'text',
                                text: recoverableMiss(
                                    'the spawn did not confirm within 5s, so the run may or may not ' +
                                        'have started; check /subagents before re-dispatching.'
                                ),
                            },
                        ],
                        details: makeDetails([]),
                        isError: true,
                    }
                return {
                    content: [
                        {
                            type: 'text',
                            text: recoverableMiss(
                                `the run did not start (${spawn.message}); check /subagents for ` +
                                    'a live run, then re-dispatch.'
                            ),
                        },
                    ],
                    details: makeDetails([]),
                    isError: true,
                }
            }
            const result = await runSingleAgent(
                ctx.cwd,
                dispatchDefaults,
                agents,
                agentName,
                params.task,
                params.cwd,
                signal,
                onUpdate,
                makeDetails,
                resume,
                undefined,
                relayUiRequest,
                toolCallId,
                false,
                // Manager `b` may convert this awaiting call mid-flight
                // (foreground single tool-call runs, incl. resume, only).
                true,
                params.model
            )
            if (result.runtimeBackgrounded) {
                return {
                    content: [
                        {
                            type: 'text',
                            text: [
                                `Subagent ${shortSubagentId(result.subagentId)} (agent: ${agentName}) was sent to the background by the user; it keeps running.`,
                                `Task: ${previewText(params.task, LIST_TASK_PREVIEW_CHARS)}`,
                                `You'll be notified when it completes. Call subagent_collect { id: "${shortSubagentId(result.subagentId)}" } for the result;`,
                                `subagent_inspect { id: "${shortSubagentId(result.subagentId)}" } for progress.`,
                                'End your turn — there is nothing to wait for; the ' +
                                    'completion notification starts your next turn.',
                            ].join('\n'),
                        },
                    ],
                    // Same contract as a spawn-time background run: the awaited
                    // call returns no result, so the notice carries the outcome.
                    details: {
                        ...makeDetails([]),
                        asyncId: result.subagentId,
                        asyncDir: backgroundRunAsyncToken(result.subagentId),
                        asyncSessionFile: getSubagentFilePaths(result.subagentId).session,
                    },
                }
            }
            const isError = isFailedResult(result)
            if (isError) {
                const miss = preSpawnMissReason(result)
                if (miss)
                    return {
                        content: [{ type: 'text', text: recoverableMiss(miss) }],
                        details: makeDetails([result]),
                        isError: true,
                    }
                return {
                    content: [
                        {
                            type: 'text',
                            text: result.resumeNote
                                ? `${formatFailureReport(result)}\n\n${result.resumeNote}`
                                : formatFailureReport(result),
                        },
                    ],
                    details: makeDetails([result]),
                    isError: true,
                }
            }
            const finalOutput = getFinalOutput(result.messages) || '(no output)'
            return {
                content: [
                    {
                        type: 'text',
                        text: result.resumeNote
                            ? `${finalOutput}\n\n${result.resumeNote}`
                            : finalOutput,
                    },
                ],
                details: makeDetails([result]),
            }
        },

        renderCall(args, theme, _context) {
            const scope: AgentScope = args.agentScope ?? 'user'
            const agentName =
                args.agent || (args.resume ? `resume ${shortSubagentId(args.resume)}` : '...')
            const preview = args.task
                ? args.task.length > 60
                    ? `${args.task.slice(0, 60)}...`
                    : args.task
                : '...'
            let text =
                theme.fg('toolTitle', theme.bold('subagent ')) +
                theme.fg('accent', agentName) +
                theme.fg('muted', ` [${scope}]`) +
                (args.model ? theme.fg('muted', ` model=${args.model}`) : '')
            text += `\n  ${theme.fg('dim', preview)}`
            return new Text(text, 0, 0)
        },

        renderResult(result, { expanded }, theme, _context) {
            const details = result.details as SubagentDetails | undefined
            if (!details || details.results.length === 0) {
                const text = result.content[0]
                return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0)
            }

            const mdTheme = getMarkdownTheme()

            const renderDisplayItems = (
                items: DisplayItem[],
                limit?: number,
                cwd?: string
            ) => {
                const toShow = limit ? items.slice(-limit) : items
                const skipped = limit && items.length > limit ? items.length - limit : 0
                let text = ''
                if (skipped > 0) text += theme.fg('muted', `... ${skipped} earlier items\n`)
                for (const item of toShow) {
                    if (item.type === 'text') {
                        const preview = expanded
                            ? item.text
                            : item.text.split('\n').slice(0, 3).join('\n')
                        text += `${theme.fg('toolOutput', preview)}\n`
                    } else {
                        text += `${theme.fg('muted', '→ ') + formatToolCall(item.name, item.args, theme.fg.bind(theme), cwd)}\n`
                    }
                }
                return text.trimEnd()
            }

            if (details.results.length === 1) {
                const r = details.results[0]
                const isError = isFailedResult(r)
                const icon = isError ? theme.fg('error', '✗') : theme.fg('success', '✓')
                const displayItems = getDisplayItems(r.messages)
                const finalOutput = getFinalOutput(r.messages)

                if (expanded) {
                    const container = new Container()
                    let header = `${icon} ${theme.fg('toolTitle', theme.bold(r.agent))}${theme.fg('muted', ` (${r.agentSource})`)}`
                    if (isError && r.stopReason)
                        header += ` ${theme.fg('error', `[${r.stopReason}]`)}`
                    container.addChild(new Text(header, 0, 0))
                    if (isError && r.errorMessage)
                        container.addChild(
                            new Text(theme.fg('error', `Error: ${r.errorMessage}`), 0, 0)
                        )
                    container.addChild(new Spacer(1))
                    container.addChild(new Text(theme.fg('muted', '─── Task ───'), 0, 0))
                    container.addChild(new Text(theme.fg('dim', r.task), 0, 0))
                    container.addChild(new Spacer(1))
                    container.addChild(new Text(theme.fg('muted', '─── Output ───'), 0, 0))
                    if (displayItems.length === 0 && !finalOutput) {
                        container.addChild(new Text(theme.fg('muted', '(no output)'), 0, 0))
                    } else {
                        for (const item of displayItems) {
                            if (item.type === 'toolCall')
                                container.addChild(
                                    new Text(
                                        theme.fg('muted', '→ ') +
                                            formatToolCall(
                                                item.name,
                                                item.args,
                                                theme.fg.bind(theme),
                                                r.cwd
                                            ),
                                        0,
                                        0
                                    )
                                )
                        }
                        if (finalOutput) {
                            container.addChild(new Spacer(1))
                            container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme))
                        }
                    }
                    const usageStr = formatUsageStats(r.usage, r.model)
                    if (usageStr) {
                        container.addChild(new Spacer(1))
                        container.addChild(new Text(theme.fg('dim', usageStr), 0, 0))
                    }
                    return container
                }

                let text = `${icon} ${theme.fg('toolTitle', theme.bold(r.agent))}${theme.fg('muted', ` (${r.agentSource})`)}`
                if (isError && r.stopReason)
                    text += ` ${theme.fg('error', `[${r.stopReason}]`)}`
                if (isError && r.errorMessage)
                    text += `\n${theme.fg('error', `Error: ${r.errorMessage}`)}`
                else if (displayItems.length === 0)
                    text += `\n${theme.fg('muted', '(no output)')}`
                else {
                    text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT, r.cwd)}`
                    if (displayItems.length > COLLAPSED_ITEM_COUNT)
                        text += `\n${theme.fg('muted', '(Ctrl+O to expand)')}`
                }
                const usageStr = formatUsageStats(r.usage, r.model)
                if (usageStr) text += `\n${theme.fg('dim', usageStr)}`
                return new Text(text, 0, 0)
            }

            const text = result.content[0]
            return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0)
        },
    })

    pi.registerTool({
        name: 'subagent_inspect',
        label: 'Subagent Inspect',
        description: [
            'Inspect a persisted subagent run by id (exact or unique suffix): status, agent, task, usage,',
            'and the tail of its transcript. Works on running subagents (e.g. debugging stuck runs).',
            'Failed and aborted runs persist until resumed; successful runs are cleaned up on completion,',
            "so their output is only in the parent session's tool result.",
        ].join(' '),
        parameters: SubagentInspectParams,

        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            capturePiSessionId(ctx)
            const limit = Math.max(1, Math.floor(params.limit ?? INSPECT_DEFAULT_LIMIT))
            const resolved = resolveInspectTarget(params.id)
            if ('error' in resolved) {
                return {
                    content: [{ type: 'text', text: resolved.error }],
                    details: undefined,
                    isError: true,
                }
            }
            return {
                content: [
                    {
                        type: 'text',
                        text: buildSubagentInspectReport(resolved.id, limit),
                    },
                ],
                details: undefined,
            }
        },

        renderCall(args, theme, _context) {
            const preview = args.id.length > 40 ? `${args.id.slice(0, 40)}...` : args.id
            let text =
                theme.fg('toolTitle', theme.bold('subagent_inspect ')) +
                theme.fg('accent', preview)
            if (args.limit !== undefined) text += theme.fg('muted', ` (last ${args.limit})`)
            return new Text(text, 0, 0)
        },

        renderResult(result, _options, _theme, _context) {
            const text = result.content[0]
            return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0)
        },
    })

    pi.registerTool({
        name: 'subagent_collect',
        label: 'Subagent Collect',
        description: [
            'Collect the result of a background subagent run by id (exact or unique suffix). Running runs',
            'return their current progress immediately (non-blocking); settled background runs return the',
            'full result and are removed from the ready set. Persisted runs from other sessions use',
            'subagent_inspect / /subagents.',
        ].join(' '),
        parameters: Type.Object({
            id: Type.String({
                description:
                    'Subagent id (exact or unique suffix): running or settled-background',
            }),
        }),

        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            capturePiSessionId(ctx)
            const resolved = resolveCollectTarget(params.id)
            if ('error' in resolved) {
                return {
                    content: [{ type: 'text', text: resolved.error }],
                    details: undefined,
                    isError: true,
                }
            }
            if (resolved.kind === 'running') {
                return {
                    content: [
                        {
                            type: 'text',
                            text:
                                'Still running — this returns immediately; the completion ' +
                                'notification will arrive on its own.\n\n' +
                                buildSubagentInspectReport(resolved.id, INSPECT_DEFAULT_LIMIT),
                        },
                    ],
                    details: undefined,
                }
            }
            const result = backgroundResults.get(resolved.id)
            if (!result) {
                // Collected between resolution and render; report it as unknown.
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Unknown subagent id "${params.id}". There are no running or ready subagents in this session. Persisted runs from other sessions live in /subagents.`,
                        },
                    ],
                    details: undefined,
                    isError: true,
                }
            }
            const status = result.aborted
                ? 'aborted'
                : isFailedResult(result)
                  ? 'failed'
                  : 'succeeded'
            const shortId = shortSubagentId(resolved.id)
            const lines: string[] = [
                `Background subagent ${shortId} (${result.agent}) — ${status}`,
            ]
            if (status === 'succeeded') {
                let finalOutput = getFinalOutput(result.messages)
                // Collect has no separate details payload, so the truncation
                // note cannot point at a complete result elsewhere.
                const byteLength = Buffer.byteLength(finalOutput, 'utf8')
                if (byteLength > PER_TASK_OUTPUT_CAP) {
                    let truncated = finalOutput.slice(0, PER_TASK_OUTPUT_CAP)
                    while (Buffer.byteLength(truncated, 'utf8') > PER_TASK_OUTPUT_CAP) {
                        truncated = truncated.slice(0, -1)
                    }
                    finalOutput = `${truncated}\n(truncated to ${PER_TASK_OUTPUT_CAP} chars)`
                }
                lines.push(finalOutput.length > 0 ? finalOutput : '(no final output)')
                const usageStr = formatUsageStats(result.usage, result.model)
                if (usageStr) lines.push(usageStr)
            } else {
                lines.push(formatFailureReport(result))
            }
            if (result.resumeNote) lines.push(result.resumeNote)
            backgroundResults.delete(resolved.id)
            return {
                content: [{ type: 'text', text: lines.join('\n\n') }],
                details: undefined,
            }
        },

        renderCall(args, theme, _context) {
            const preview = args.id.length > 40 ? `${args.id.slice(0, 40)}...` : args.id
            const text =
                theme.fg('toolTitle', theme.bold('subagent_collect ')) +
                theme.fg('accent', preview)
            return new Text(text, 0, 0)
        },

        renderResult(result, _options, _theme, _context) {
            const text = result.content[0]
            return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0)
        },
    })

    pi.registerTool({
        name: 'subagent_steer',
        label: 'Subagent Steer',
        description: [
            'Queue a steering message for a running subagent (exact id or unique suffix): foreground or background.',
            "Delivery happens at the child's next turn boundary — after the tool call it is running now,",
            'before its next LLM request — so it does not interrupt a running tool call and does not undo a',
            'committed edit. Its effect is unverified: prefer aborting and resuming with a corrected brief',
            'when the run has already gone the wrong way.',
        ].join(' '),
        parameters: SubagentSteerParams,

        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            capturePiSessionId(ctx)
            // Same registry resolution (exact, then unique suffix) the collect tool
            // uses: a steer target is a registry entry, not a persisted run.
            const resolved = resolveCollectTarget(params.id)
            if ('error' in resolved) {
                return {
                    content: [{ type: 'text', text: resolved.error }],
                    details: undefined,
                    isError: true,
                }
            }
            const shortId = shortSubagentId(resolved.id)
            if (resolved.kind === 'ready') {
                return {
                    content: [
                        {
                            type: 'text',
                            text:
                                `Refused: subagent ${shortId} has already settled — nothing is running to steer. ` +
                                `Call subagent_collect { id: "${shortId}" } for its result, or start a new run ` +
                                `(subagent { agent, task, resume: "${shortId}" } to continue it).`,
                        },
                    ],
                    details: undefined,
                    isError: true,
                }
            }
            const entry = activeSubagents.get(resolved.id)
            if (
                !entry ||
                entry.settled ||
                entry.proc.exitCode !== null ||
                entry.proc.signalCode !== null
            ) {
                // A settled child is on its way out of the registry: a steer would be
                // written to a dying process and never reach a turn boundary.
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Refused: subagent ${shortId} is settling or already exited — its last turn boundary has passed. Call subagent_collect { id: "${shortId}" } for the result.`,
                        },
                    ],
                    details: undefined,
                    isError: true,
                }
            }
            const writeError = entry.steer(params.message)
            if (writeError !== undefined) {
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Steer FAILED for subagent ${shortId}: the stdin write to the child did not succeed (${writeError}). Nothing was queued; the child may be exiting. Abort it (/subagents abort ${shortId}) and resume with a corrected brief.`,
                        },
                    ],
                    details: undefined,
                    isError: true,
                }
            }
            return {
                content: [{ type: 'text', text: buildSteerResult(entry) }],
                details: undefined,
            }
        },

        renderCall(args, theme, _context) {
            const preview = args.id.length > 40 ? `${args.id.slice(0, 40)}...` : args.id
            const text =
                theme.fg('toolTitle', theme.bold('subagent_steer ')) +
                theme.fg('accent', preview) +
                theme.fg('muted', `: ${previewText(args.message, LIST_TASK_PREVIEW_CHARS)}`)
            return new Text(text, 0, 0)
        },

        renderResult(result, _options, _theme, _context) {
            const text = result.content[0]
            return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0)
        },
    })

    pi.registerCommand('subagents', {
        description:
            'Manage subagents: bare = interactive manager view (TUI) or session-scoped text report (print); ' +
            'attach to a running one (/subagents attach [id]); resume a persisted one (/subagents resume [id] [instruction...]); ' +
            'abort a running one (/subagents abort [id])',
        handler: async (args, ctx) => {
            capturePiSessionId(ctx)
            const [sub, ...rest] = args.trim().split(/\s+/)
            if (sub === 'attach') {
                const resolved = resolveAttachTarget(rest[0])
                if (typeof resolved === 'string') {
                    emitCommandNotice(ctx, resolved, 'warning')
                    return
                }
                if (ctx.mode !== 'tui') {
                    emitCommandNotice(ctx, 'attach requires an interactive session', 'warning')
                    return
                }
                await attachToSubagent(ctx, resolved)
                return
            }
            if (sub === 'abort') {
                // Registry-resolved like attach (exact/unique suffix/single-entry
                // default) and killed through the run's own abort source, so a
                // background run escalates to SIGKILL exactly like a foreground one.
                const resolved = resolveAttachTarget(rest[0])
                if (typeof resolved === 'string') {
                    emitCommandNotice(ctx, resolved, 'warning')
                    return
                }
                resolved.abort()
                emitCommandNotice(
                    ctx,
                    `Aborting subagent ${shortSubagentId(resolved.id)} (SIGTERM sent, SIGKILL after 5s if ignored).`,
                    'info'
                )
                return
            }
            if (sub === 'resume') {
                await handleSubagentsResume(ctx, rest)
                return
            }
            if (!sub) {
                await runSubagentsDefaultView(ctx)
                return
            }
            emitCommandNotice(
                ctx,
                `Unknown subcommand "${sub}". Usage: /subagents [attach [id] | resume [id] [instruction...] | abort [id]]`,
                'warning'
            )
        },
    })

    pi.registerShortcut('alt+s', {
        description: 'Open the subagents manager view (same as /subagents)',
        handler: async ctx => {
            capturePiSessionId(ctx)
            await runSubagentsDefaultView(ctx)
        },
    })
}
