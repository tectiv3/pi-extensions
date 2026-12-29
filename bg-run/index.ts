/**
 * Background shell jobs: `bg_run`, `bg_list`, `bg_kill`, and a completion
 * message that wakes the agent.
 *
 * Forked from pi-bg-run (huanhc1311, MIT) as a starting point. Jobs belong to
 * the session that started them and are stopped when it ends.
 *
 * Paseo's runtime bridge sends control requests over the shared pi.events
 * EventBus (`paseo:bg-run:control`) and waits for a correlated reply
 * (`paseo:bg-run:control:reply`). Channel names and payload types live in
 * ../paseo-control.ts.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { EventBus, ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import {
    BG_RUN_CONTROL_REPLY_CHANNEL,
    BG_RUN_CONTROL_REQUEST_CHANNEL,
    type BgRunControlInfo,
    type BgRunControlReply,
    type BgRunControlResult,
} from '../paseo-control.ts'
import { JobManager, formatElapsed, type Job } from './jobs.ts'

export type {
    BgRunCapability,
    BgRunControlInfo,
    BgRunControlResult,
} from '../paseo-control.ts'

export interface BgRunControlService {
    version: 1
    /** This session's jobs, running first-class and recently settled ones. */
    list(): BgRunControlInfo[]
    /** Resolves after the job has exited. */
    stop(id: string): Promise<BgRunControlResult>
    /** Fires after every job start and settle; returns an unsubscribe. */
    subscribe(listener: () => void): () => void
}

export type BgRunCompletionStatus = 'completed' | 'failed' | 'killed'

export interface BgRunCompletionJob {
    id: string
    label: string
    command: string
    status: BgRunCompletionStatus
    exitCode: number | null
    startedAt: number
    endedAt: number | null
    logPath: string
}

function isControlRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null
}

function emitBgRunControlReply(bus: EventBus, reply: BgRunControlReply): void {
    try {
        bus.emit(BG_RUN_CONTROL_REPLY_CHANNEL, reply)
    } catch {
        // A failed reply is indistinguishable from a timeout and must not break the handler.
    }
}

async function handleBgRunControlRequest(
    bus: EventBus,
    service: BgRunControlService,
    data: unknown
): Promise<void> {
    if (!isControlRecord(data)) return
    const requestId = data.requestId
    if (typeof requestId !== 'string' || requestId.length === 0) return
    const id = typeof data.id === 'string' ? data.id : ''
    try {
        if (data.action !== 'stop') {
            emitBgRunControlReply(bus, {
                requestId,
                ok: false,
                id,
                reason: `Pi background work control does not support ${String(data.action)}`,
            })
            return
        }
        const result = await service.stop(id)
        if ('reason' in result) {
            emitBgRunControlReply(bus, {
                requestId,
                ok: false,
                id: result.id,
                reason: result.reason,
            })
            return
        }
        emitBgRunControlReply(bus, {
            requestId,
            ok: true,
            id: result.id,
            status: result.status,
        })
    } catch (error) {
        emitBgRunControlReply(bus, {
            requestId,
            ok: false,
            id,
            reason: error instanceof Error ? error.message : String(error),
        })
    }
}

const controlSubscriptions = new WeakMap<EventBus, () => void>()

function subscribeBgRunControl(
    bus: EventBus,
    service: BgRunControlService
): (() => void) | undefined {
    controlSubscriptions.get(bus)?.()
    let unsubscribe: (() => void) | undefined
    try {
        unsubscribe = bus.on(BG_RUN_CONTROL_REQUEST_CHANNEL, data => {
            void handleBgRunControlRequest(bus, service, data)
        })
    } catch {
        return undefined
    }
    const detach = () => {
        if (controlSubscriptions.get(bus) === detach) controlSubscriptions.delete(bus)
        try {
            unsubscribe?.()
        } catch {
            // The bus may already be gone; detaching is best effort.
        }
    }
    controlSubscriptions.set(bus, detach)
    return detach
}

const NOTIFY_BATCH_MS = 50

const BgRunParams = Type.Object({
    command: Type.String({ description: 'Shell command to run in the background' }),
    label: Type.Optional(Type.String({ description: 'Short human-readable label' })),
})

const BgKillParams = Type.Object({
    job_id: Type.String({ description: 'Job id, e.g. bg_1' }),
})

function textResult(text: string, details?: unknown) {
    return { content: [{ type: 'text', text }], details }
}

function describeJob(job: Job): string {
    const outcome =
        job.status === 'running'
            ? 'running'
            : job.status === 'killed'
              ? 'killed'
              : `${job.status} (exit ${job.exitCode})`
    return `[${job.id}] ${job.label} — ${outcome}, ${formatElapsed(job)}\n    log: ${job.logPath}`
}

function describeJobs(jobs: Job[]): string {
    if (jobs.length === 0) return 'No background jobs. Use bg_run to start one.'
    return jobs.map(describeJob).join('\n')
}

function completionMessage(jobs: Job[]): string {
    const lines = jobs.map(job => describeJob(job))
    const head =
        jobs.length === 1
            ? 'Background job finished:'
            : `${jobs.length} background jobs finished:`
    return `${head}\n${lines.join('\n')}\n\nRead the log to see the output.`
}

function completionJob(job: Job): BgRunCompletionJob {
    return {
        id: job.id,
        label: job.label,
        command: job.command,
        // Only settled jobs are queued for notification, so status is never 'running'.
        status: job.status as BgRunCompletionStatus,
        exitCode: job.exitCode,
        startedAt: job.startedAt,
        endedAt: job.endedAt,
        logPath: job.logPath,
    }
}

export default function bgRun(pi: ExtensionAPI) {
    let manager: JobManager | undefined
    let pendingNotify: Job[] = []
    let notifyTimer: ReturnType<typeof setTimeout> | undefined
    const listeners = new Set<() => void>()

    const flushNotifications = () => {
        notifyTimer = undefined
        const jobs = pendingNotify
        pendingNotify = []
        if (jobs.length === 0) return
        try {
            pi.sendMessage(
                {
                    customType: 'bg-run-completion',
                    content: completionMessage(jobs),
                    display: true,
                    details: { jobs: jobs.map(completionJob) },
                },
                { deliverAs: 'steer', triggerTurn: true }
            )
        } catch {
            // The session may be ending.
        }
    }

    const createManager = () =>
        new JobManager({
            runDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bg-run-')),
            onSettled: job => {
                if (job.status === 'killed') return
                pendingNotify.push(job)
                notifyTimer ??= setTimeout(flushNotifications, NOTIFY_BATCH_MS)
            },
            onChange: () => {
                for (const listener of [...listeners]) {
                    try {
                        listener()
                    } catch {
                        // A bad subscriber must not break job bookkeeping.
                    }
                }
            },
        })

    const requireManager = (): JobManager => {
        if (!manager) throw new Error('bg-run: no active session')
        return manager
    }

    const service: BgRunControlService = {
        version: 1,
        list: () =>
            (manager?.list() ?? []).map(job => ({
                id: job.id,
                label: job.label,
                command: job.command,
                status: job.status,
                startedAt: job.startedAt,
                capabilities: job.status === 'running' ? ['stop'] : [],
            })),
        async stop(id) {
            try {
                const job = await requireManager().stop(id)
                return { ok: true, id, status: job.status }
            } catch (error) {
                return {
                    ok: false,
                    id,
                    reason: error instanceof Error ? error.message : String(error),
                }
            }
        },
        subscribe(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
        },
    }
    let unsubscribeControl: (() => void) | undefined
    const attachControl = () => {
        if (unsubscribeControl) return
        unsubscribeControl = subscribeBgRunControl(pi.events, service)
    }
    const detachControl = () => {
        const drop = unsubscribeControl
        unsubscribeControl = undefined
        drop?.()
    }
    attachControl()

    pi.registerTool({
        name: 'bg_run',
        label: 'Background Run',
        description:
            'Run a shell command in the background and return immediately with a job id and log path. ' +
            'You are woken with a message when it finishes, so do not poll. Use bg_list to check status and bg_kill to stop it.',
        parameters: BgRunParams,
        async execute(_id, params) {
            const job = requireManager().start(params.command, params.label)
            return textResult(
                `Started ${job.id}: ${job.label}\nCommand: ${job.command}\nLog: ${job.logPath}`,
                { jobId: job.id, logPath: job.logPath }
            )
        },
    })

    pi.registerTool({
        name: 'bg_list',
        label: 'Background List',
        description: 'List background jobs with status, elapsed time and log path.',
        parameters: Type.Object({}),
        async execute() {
            return textResult(describeJobs(requireManager().list()))
        },
    })

    pi.registerTool({
        name: 'bg_kill',
        label: 'Background Kill',
        description:
            'Stop a running background job: SIGTERM, then SIGKILL after 10 seconds. Returns once the job has exited.',
        parameters: BgKillParams,
        async execute(_id, params) {
            const job = await requireManager().stop(params.job_id)
            return textResult(`Stopped ${job.id}: ${job.label}`, { jobId: job.id })
        },
    })

    pi.registerCommand('bg', {
        description: 'List background jobs',
        handler: async (_args, ctx) => {
            ctx.ui.notify(describeJobs(manager?.list() ?? []), 'info')
        },
    })

    pi.on('session_start', () => {
        manager = createManager()
        attachControl()
    })

    pi.on('session_shutdown', async () => {
        detachControl()
        const ending = manager
        manager = undefined
        if (notifyTimer) clearTimeout(notifyTimer)
        notifyTimer = undefined
        pendingNotify = []
        await ending?.shutdown()
    })
}
