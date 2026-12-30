import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { afterEach, test } from 'node:test'
import {
    BG_RUN_CONTROL_CHANGE_CHANNEL,
    BG_RUN_CONTROL_REPLY_CHANNEL,
    BG_RUN_CONTROL_REQUEST_CHANNEL,
    CONTROL_AVAILABILITY_CHANNEL,
    CONTROL_DESCRIBE_REPLY_CHANNEL,
    CONTROL_DESCRIBE_REQUEST_CHANNEL,
} from '../paseo-control.ts'

// pi provides typebox at runtime; the tools' schemas are not under test.
const HOST_STUB = 'export const Type = new Proxy({}, { get: () => () => ({}) })'

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === 'typebox') {
            return {
                url: `data:text/javascript,${encodeURIComponent(HOST_STUB)}`,
                shortCircuit: true,
            }
        }
        return nextResolve(specifier, context)
    },
})

// Loaded after the hook is in place; a static import would resolve typebox first.
const loadExtension = () => import('./index.ts')

interface RegisteredTool {
    name: string
    execute(
        id: string,
        params: Record<string, any>
    ): Promise<{ content: Array<{ text: string }> }>
}

interface SentMessage {
    message: {
        customType: string
        content: string
        display: boolean
        details?: {
            jobs: Array<{
                id: string
                label: string
                command: string
                status: string
                exitCode: number | null
                startedAt: number
                endedAt: number | null
                logPath: string
            }>
        }
    }
    options?: { deliverAs?: string; triggerTurn?: boolean }
}

interface ControlBus {
    emit(channel: string, data: unknown): void
    on(channel: string, handler: (data: unknown) => void): () => void
}

function createControlBus(): ControlBus {
    const handlers = new Map<string, Set<(data: unknown) => void>>()
    return {
        emit(channel, data) {
            for (const handler of [...(handlers.get(channel) ?? [])]) handler(data)
        },
        on(channel, handler) {
            let set = handlers.get(channel)
            if (!set) {
                set = new Set()
                handlers.set(channel, set)
            }
            set.add(handler)
            return () => {
                set.delete(handler)
                if (set.size === 0 && handlers.get(channel) === set) handlers.delete(channel)
            }
        },
    }
}

type ControlReply = { requestId: string; ok: boolean; [key: string]: unknown }
type DescribeReply = { requestId: string; [key: string]: unknown }

let nextRequestId = 0

function correlatedRequest<T extends Record<string, unknown>>(
    bus: ControlBus,
    requestChannel: string,
    replyChannel: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
    options: { omitVersion?: boolean } = {}
): Promise<T> {
    const requestId = `req-${++nextRequestId}`
    return new Promise((resolve, reject) => {
        let settled = false
        let unsubscribe = () => {}
        const timer = setTimeout(() => {
            if (settled) return
            settled = true
            unsubscribe()
            reject(
                new Error(
                    `timed out waiting for ${String(payload.action ?? payload.target)} reply`
                )
            )
        }, timeoutMs)
        unsubscribe = bus.on(replyChannel, data => {
            if (settled || typeof data !== 'object' || data === null) return
            const reply = data as Record<string, unknown>
            if (reply.requestId !== requestId) return
            settled = true
            clearTimeout(timer)
            unsubscribe()
            resolve(reply as T)
        })
        const request: Record<string, unknown> = { ...payload, requestId }
        if (!options.omitVersion && !('version' in payload)) request.version = 1
        bus.emit(requestChannel, request)
    })
}

function controlRequest(
    bus: ControlBus,
    payload: Record<string, unknown>,
    timeoutMs = 2000,
    options: { omitVersion?: boolean } = {}
): Promise<ControlReply> {
    return correlatedRequest<ControlReply>(
        bus,
        BG_RUN_CONTROL_REQUEST_CHANNEL,
        BG_RUN_CONTROL_REPLY_CHANNEL,
        payload,
        timeoutMs,
        options
    )
}

function describeRequest(
    bus: ControlBus,
    payload: Record<string, unknown>,
    timeoutMs = 2000,
    options: { omitVersion?: boolean } = {}
): Promise<DescribeReply> {
    return correlatedRequest<DescribeReply>(
        bus,
        CONTROL_DESCRIBE_REQUEST_CHANNEL,
        CONTROL_DESCRIBE_REPLY_CHANNEL,
        payload,
        timeoutMs,
        options
    )
}

async function createPi() {
    // Node resolves this module as ESM; tsc, under CommonJS, types the default one level deeper.
    const bgRun = (await loadExtension()).default as unknown as (pi: never) => void
    const tools = new Map<string, RegisteredTool>()
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
    const sent: SentMessage[] = []
    const bus = createControlBus()
    const pi = {
        registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
        registerCommand: () => undefined,
        on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
            handlers.set(event, handler),
        sendMessage: (message: SentMessage['message'], options?: SentMessage['options']) =>
            sent.push({ message, options }),
        events: bus,
    }
    bgRun(pi as never)
    return {
        tools,
        sent,
        bus,
        start: () => handlers.get('session_start')?.({}, {}),
        shutdown: () => handlers.get('session_shutdown')?.({}, {}),
        run: (command: string, label?: string) =>
            tools.get('bg_run')!.execute('call', { command, label }),
        list: () => tools.get('bg_list')!.execute('call', {}),
    }
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
    const deadline = Date.now() + ms
    while (!check()) {
        if (Date.now() > deadline) throw new Error('timed out')
        await new Promise(resolve => setTimeout(resolve, 10))
    }
}

const sessions: Array<Awaited<ReturnType<typeof createPi>>> = []
afterEach(async () => {
    await Promise.all(sessions.splice(0).map(session => session.shutdown()))
})

async function session() {
    const created = await createPi()
    sessions.push(created)
    return created
}

test('control stop request stops this session’s job and replies with its settled status', async () => {
    const pi = await session()
    await pi.start()
    await pi.run('sleep 60', 'napper')
    const before = await pi.list()
    assert.match(before.content[0].text, /\[bg_1\] napper — running/)

    const stopped = await controlRequest(pi.bus, { action: 'stop', id: 'bg_1' })
    assert.equal(stopped.ok, true)
    assert.equal(stopped.id, 'bg_1')
    assert.equal(stopped.status, 'killed')

    const after = await pi.list()
    assert.match(after.content[0].text, /\[bg_1\] napper — killed/)
})

test('control requests validate payloads and refuse unknown jobs without throwing', async () => {
    const pi = await session()
    await pi.start()

    const unknown = await controlRequest(pi.bus, { action: 'stop', id: 'bg_9' })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.id, 'bg_9')
    assert.match(String(unknown.reason), /not found/)

    const missing = await controlRequest(pi.bus, { action: 'stop' })
    assert.equal(missing.ok, false)
    assert.equal(missing.id, '')
    assert.match(String(missing.reason), /not found/)

    const listed = await controlRequest(pi.bus, { action: 'list' })
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.runs, [])

    const unsupported = await controlRequest(pi.bus, { action: 'pause' })
    assert.equal(unsupported.ok, false)
    assert.equal(unsupported.id, '')
    assert.match(String(unsupported.reason), /does not support pause/)

    const rawReplies: unknown[] = []
    const off = pi.bus.on(BG_RUN_CONTROL_REPLY_CHANNEL, data => rawReplies.push(data))
    pi.bus.emit(BG_RUN_CONTROL_REQUEST_CHANNEL, { action: 'stop', id: 'bg_1' })
    await new Promise(resolve => setTimeout(resolve, 20))
    off()
    assert.equal(rawReplies.length, 0, 'a payload without a requestId gets no reply')
})

test('a session_start re-registration keeps one control handler', async () => {
    const pi = await session()
    await pi.start()
    await pi.start()
    await pi.run('sleep 60')

    const replies: unknown[] = []
    const unsubscribe = pi.bus.on(BG_RUN_CONTROL_REPLY_CHANNEL, data => replies.push(data))
    const stopped = await controlRequest(pi.bus, { action: 'stop', id: 'bg_1' })
    assert.equal(stopped.ok, true)
    await new Promise(resolve => setTimeout(resolve, 20))
    unsubscribe()
    assert.equal(replies.length, 1, 'one request produces one reply')
})

test('jobs that finish together wake the agent once; killed jobs do not wake it', async () => {
    const pi = await session()
    await pi.start()
    await pi.run('true', 'one')
    await pi.run('exit 2', 'two')
    await pi.run('sleep 60', 'victim')
    await until(() => pi.sent.length === 1)
    const notice = pi.sent[0]
    assert.equal(notice.message.customType, 'bg-run-completion')
    assert.equal(notice.message.display, true)
    assert.deepEqual(notice.options, { deliverAs: 'steer', triggerTurn: true })
    assert.match(notice.message.content, /2 background jobs finished/)
    assert.match(notice.message.content, /one/)
    assert.match(notice.message.content, /exit 2/)
    assert.match(notice.message.content, /Read the log to see the output\./)

    const jobs = notice.message.details?.jobs ?? []
    assert.equal(jobs.length, 2)
    for (const job of jobs) {
        assert.deepEqual(Object.keys(job).sort(), [
            'command',
            'endedAt',
            'exitCode',
            'id',
            'label',
            'logPath',
            'startedAt',
            'status',
        ])
        assert.equal(typeof job.startedAt, 'number')
        assert.equal(typeof job.endedAt, 'number')
        assert.equal(typeof job.exitCode, 'number')
    }
    const completed = jobs.find(job => job.id === 'bg_1')
    assert.equal(completed?.label, 'one')
    assert.equal(completed?.command, 'true')
    assert.equal(completed?.status, 'completed')
    assert.equal(completed?.exitCode, 0)
    assert.match(completed?.logPath ?? '', /bg_1\.log$/)
    const failed = jobs.find(job => job.id === 'bg_2')
    assert.equal(failed?.label, 'two')
    assert.equal(failed?.command, 'exit 2')
    assert.equal(failed?.status, 'failed')
    assert.equal(failed?.exitCode, 2)
    assert.match(failed?.logPath ?? '', /bg_2\.log$/)

    const stopped = await controlRequest(pi.bus, { action: 'stop', id: 'bg_3' })
    assert.equal(stopped.ok, true)
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(pi.sent.length, 1)
})

test('after session_shutdown control requests still reply immediately with no_control_channel', async () => {
    const pi = await session()
    await pi.start()
    await pi.run('sleep 60')
    await pi.shutdown()

    const stopped = await controlRequest(pi.bus, { action: 'stop', id: 'bg_1' }, 100)
    assert.equal(stopped.version, 1)
    assert.equal(stopped.ok, false)
    assert.equal(stopped.id, 'bg_1')
    assert.equal(stopped.code, 'no_control_channel')
    assert.match(String(stopped.reason), /session is shut down/)

    const listed = await controlRequest(pi.bus, { action: 'list' }, 100)
    assert.equal(listed.version, 1)
    assert.equal(listed.ok, false)
    assert.equal(listed.id, '')
    assert.equal(listed.code, 'no_control_channel')

    await assert.rejects(pi.list(), /no active session/)
    assert.equal(pi.sent.length, 0)
})

test('control list describes running jobs with state-derived capabilities and version', async () => {
    const pi = await session()
    await pi.start()
    await pi.run('sleep 60', 'napper')

    const listed = await controlRequest(pi.bus, { action: 'list' })
    assert.equal(listed.version, 1)
    assert.equal(listed.ok, true)
    assert.ok(Array.isArray(listed.runs))
    const runs = listed.runs as Array<Record<string, unknown>>
    assert.equal(runs.length, 1)
    assert.equal(runs[0].id, 'bg_1')
    assert.equal(runs[0].label, 'napper')
    assert.equal(runs[0].command, 'sleep 60')
    assert.equal(runs[0].status, 'running')
    assert.equal(typeof runs[0].startedAt, 'number')
    assert.deepEqual(runs[0].capabilities, ['stop'])
})

test('control change events report job starts and settles once, and stop after shutdown', async () => {
    const pi = await session()
    await pi.start()
    await pi.start()
    const changes: Array<{ version?: unknown; runs?: Array<Record<string, unknown>> }> = []
    const off = pi.bus.on(BG_RUN_CONTROL_CHANGE_CHANNEL, data => {
        changes.push(data as { version?: unknown; runs?: Array<Record<string, unknown>> })
    })

    await pi.run('true', 'quick')
    await until(() =>
        changes.some(change =>
            change.runs?.some(run => run.id === 'bg_1' && run.status === 'completed')
        )
    )
    assert.ok(changes.every(change => change.version === 1))
    const running = changes.filter(change =>
        change.runs?.some(run => run.id === 'bg_1' && run.status === 'running')
    )
    assert.equal(
        running.length,
        1,
        'a repeated session_start adds no duplicate change listener'
    )
    const settled = changes.find(change =>
        change.runs?.some(run => run.id === 'bg_1' && run.status === 'completed')
    )
    assert.ok(settled)
    const completed = settled.runs?.find(run => run.id === 'bg_1')
    assert.equal(completed?.status, 'completed')
    assert.deepEqual(completed?.capabilities, [])

    await pi.shutdown()
    const afterShutdown = changes.length
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(changes.length, afterShutdown, 'shutdown detaches the change subscription')

    await pi.start()
    const afterRestart = changes.length
    await pi.run('true', 'again')
    await until(() =>
        changes
            .slice(afterRestart)
            .some(change =>
                change.runs?.some(run => run.id === 'bg_1' && run.status === 'completed')
            )
    )
    const restartEvents = changes.slice(afterRestart)
    assert.equal(
        restartEvents.filter(change =>
            change.runs?.some(run => run.id === 'bg_1' && run.status === 'running')
        ).length,
        1,
        'restart attaches exactly one change listener'
    )
    off()
})

test('control requests reject missing or unsupported protocol versions explicitly', async () => {
    const pi = await session()
    await pi.start()
    await pi.run('sleep 60', 'napper')

    const missing = await controlRequest(pi.bus, { action: 'list' }, 1000, {
        omitVersion: true,
    })
    assert.equal(missing.version, 1)
    assert.equal(missing.ok, false)
    assert.equal(missing.id, '')
    assert.equal(missing.code, 'unsupported_version')
    assert.match(String(missing.reason), /requires protocol version 1/)

    const wrong = await controlRequest(pi.bus, { version: 2, action: 'stop', id: 'bg_1' })
    assert.equal(wrong.version, 1)
    assert.equal(wrong.ok, false)
    assert.equal(wrong.id, 'bg_1')
    assert.equal(wrong.code, 'unsupported_version')
    assert.match(String(wrong.reason), /does not support protocol version 2/)
    assert.doesNotMatch(String(wrong.reason), /unsupported action/)

    const listed = await controlRequest(pi.bus, { action: 'list' })
    assert.equal(listed.ok, true)
    assert.equal((listed.runs as Array<Record<string, unknown>>)[0]?.status, 'running')
})

test('describe and availability report state per target and reject bad versions', async () => {
    const pi = await session()
    const availability: Array<Record<string, unknown>> = []
    const off = pi.bus.on(CONTROL_AVAILABILITY_CHANNEL, data => {
        availability.push(data as Record<string, unknown>)
    })

    await pi.start()
    const ready = await describeRequest(pi.bus, { target: 'bg-run' })
    assert.equal(ready.version, 1)
    assert.equal(ready.target, 'bg-run')
    assert.equal(ready.available, true)
    assert.deepEqual(availability, [{ version: 1, target: 'bg-run', available: true }])

    await assert.rejects(
        describeRequest(pi.bus, { target: 'subagent' }, 50),
        /timed out/,
        'an extension answers only for its own target'
    )

    await pi.shutdown()
    const stopped = await describeRequest(pi.bus, { target: 'bg-run' })
    assert.equal(stopped.version, 1)
    assert.equal(stopped.target, 'bg-run')
    assert.equal(stopped.available, false)
    assert.deepEqual(availability.at(-1), { version: 1, target: 'bg-run', available: false })

    const wrong = await describeRequest(pi.bus, { target: 'bg-run', version: 2 })
    assert.equal(wrong.version, 1)
    assert.equal(wrong.target, 'bg-run')
    assert.equal(wrong.available, false)
    assert.equal(wrong.code, 'unsupported_version')
    assert.match(String(wrong.reason), /does not support protocol version 2/)

    const missing = await describeRequest(pi.bus, { target: 'bg-run' }, 1000, {
        omitVersion: true,
    })
    assert.equal(missing.available, false)
    assert.equal(missing.code, 'unsupported_version')
    assert.match(String(missing.reason), /requires protocol version 1/)
    off()
})

test('a new session starts with fresh ids, no inherited jobs and a re-registered control handler', async () => {
    const pi = await session()
    await pi.start()
    await pi.run('sleep 60')
    await pi.shutdown()
    await pi.start()
    const empty = await pi.list()
    assert.equal(empty.content[0].text, 'No background jobs. Use bg_run to start one.')
    const started = await pi.run('sleep 60')
    assert.match(started.content[0].text, /bg_1/)
    const stopped = await controlRequest(pi.bus, { action: 'stop', id: 'bg_1' })
    assert.equal(stopped.ok, true)
    assert.equal(stopped.status, 'killed')
})

test('re-running the extension factory does not add exit listeners', async () => {
    const before = process.listenerCount('exit')
    await session()
    const after = process.listenerCount('exit')
    await session()
    await session()
    assert.equal(process.listenerCount('exit'), after)
    assert.ok(after - before <= 1)
})

test('bg_kill reports an unknown job as an error', async () => {
    const pi = await session()
    await pi.start()
    await assert.rejects(
        pi.tools.get('bg_kill')!.execute('call', { job_id: 'bg_9' }),
        /not found/
    )
})
