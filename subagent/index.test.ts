import assert from 'node:assert/strict'
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
    CONTROL_AVAILABILITY_CHANNEL,
    CONTROL_DESCRIBE_REPLY_CHANNEL,
    CONTROL_DESCRIBE_REQUEST_CHANNEL,
    SUBAGENT_CONTROL_REPLY_CHANNEL,
    SUBAGENT_CONTROL_REQUEST_CHANNEL,
    type SubagentControlInfo,
} from '../paseo-control.ts'
import { ASYNC_DIR_SUFFIX, ASYNC_RETENTION_MS, sweepExpiredAsyncDirs } from './run-storage.ts'
import { advanceSessionEpoch } from './session-epoch.ts'

// The extension's entry module imports the host packages that pi provides at
// runtime, so the test has to substitute them: everything here is only reached
// by renderers and the persisted-run store, neither of which a dispatch miss
// touches. `getAgentDir` follows the host's PI_CODING_AGENT_DIR override so the
// subagents dir can be pointed at a temp dir.
const HOST_STUB = `
export const CONFIG_DIR_NAME = '.pi'
export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR ?? '/nonexistent-pi-agent-dir'
export const getMarkdownTheme = () => ({})
export const parseFrontmatter = text => {
    const match = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n?([\\s\\S]*)$/.exec(text)
    if (!match) return { frontmatter: {}, body: text }
    const frontmatter = {}
    for (const line of match[1].split(/\\r?\\n/)) {
        const colon = line.indexOf(':')
        if (colon === -1) continue
        const key = line.slice(0, colon).trim()
        if (key) frontmatter[key] = line.slice(colon + 1).trim()
    }
    return { frontmatter, body: match[2] }
}
export const withFileMutationQueue = (_path, fn) => fn()
export const StringEnum = values => ({ type: 'string', enum: values })
export const uuidv7 = (() => { let counter = 0; return () => 'stub0000-0000-4000-8000-' + String(++counter).padStart(12, '0') })()
export class Container { addChild() {} }
export class Text { constructor(text) { this.text = text } }
export class Markdown { constructor(text) { this.text = text } }
export class Spacer {}
export const CURSOR_MARKER = '\\u0000'
export const decodeKittyPrintable = () => undefined
export const Key = {}
export const matchesKey = () => false
export const renderFakeCursor = () => ''
export const truncateToWidth = text => text
export const visibleWidth = text => String(text).length
export const wrapTextWithAnsi = text => [text]
export const Type = new Proxy({}, { get: () => () => ({}) })
`

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier.startsWith('@earendil-works/') || specifier === 'typebox') {
            return {
                url: `data:text/javascript,${encodeURIComponent(HOST_STUB)}`,
                shortCircuit: true,
            }
        }
        return nextResolve(specifier, context)
    },
})

type ToolResult = {
    content: Array<{ type: string; text?: string }>
    details?: { results: unknown[] }
    isError?: boolean
}

type SingleResult = Parameters<SubagentModule['preSpawnMissReason']>[0]

type SubagentModule = {
    default: (pi: unknown) => void
    recoverableMiss: (reason: string) => string
    deletePersistedRunArtifacts: (subagentId: string) => string | undefined
    preSpawnMissReason: (result: any, subject?: string) => string | undefined
}

type EntryRecord = { customType: string; data: unknown }

type SentMessage = {
    message: {
        customType: string
        content: string
        display: boolean
        details: {
            notifications: Array<{
                agent: string
                status: string
                asyncToken: string
                content: string
                notification?: { shortId: string; text: string }
            }>
        }
    }
    options: { deliverAs?: string; triggerTurn?: boolean } | undefined
}

type Tool = {
    name: string
    execute: (
        toolCallId: string,
        params: Record<string, unknown>,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown
    ) => Promise<ToolResult>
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

type Dispatch = {
    module: SubagentModule
    subagent: Tool
    tools: Map<string, Tool>
    entries: EntryRecord[]
    sendMessages: SentMessage[]
    handlers: Map<string, (...args: unknown[]) => unknown>
    bus: ControlBus
}

let dispatch: Promise<Dispatch> | undefined

/** pi registers the tool from the factory, so the module is loaded once per process. */
function loadDispatch(): Promise<Dispatch> {
    dispatch ??= (async () => {
        const module = (await import('./index.ts')) as unknown as SubagentModule
        const tools = new Map<string, Tool>()
        const entries: EntryRecord[] = []
        const sendMessages: SentMessage[] = []
        const handlers = new Map<string, (...args: unknown[]) => unknown>()
        const bus = createControlBus()
        module.default({
            registerTool: (tool: Tool) => tools.set(tool.name, tool),
            registerCommand: () => {},
            registerShortcut: () => {},
            registerEntryRenderer: () => {},
            registerMarkdownTheme: () => {},
            registerToolRenderer: () => {},
            on: (event: string, handler: (...args: unknown[]) => unknown) =>
                handlers.set(event, handler),
            appendEntry: (customType: string, data: unknown) =>
                entries.push({ customType, data }),
            sendMessage: (message: SentMessage['message'], options?: SentMessage['options']) =>
                sendMessages.push({ message, options }),
            events: bus,
        })
        const subagent = tools.get('subagent')
        assert.ok(subagent, 'the subagent tool was registered')
        return { module, subagent, tools, entries, sendMessages, handlers, bus }
    })()
    return dispatch
}

/** Isolates the agent dir (subagents store) and the cwd (project agent discovery). */
function tempAgentDir(t: TestContext): string {
    const dir = mkdtempSync(join(tmpdir(), 'subagent-index-'))
    const previous = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = dir
    t.after(() => {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
        else process.env.PI_CODING_AGENT_DIR = previous
        rmSync(dir, { recursive: true, force: true })
    })
    return dir
}

function makeCtx(cwd: string, mode = 'rpc'): unknown {
    return {
        cwd,
        hasUI: false,
        mode,
        isProjectTrusted: () => true,
        model: undefined,
        thinkingLevel: undefined,
        sessionManager: { getSessionId: () => 'test-session' },
        ui: { notify: () => {}, confirm: async () => true },
    }
}

function textOf(result: ToolResult): string {
    const [first] = result.content
    assert.equal(first?.type, 'text', 'the miss is reported as text content')
    return first.text ?? ''
}

async function execute(
    t: TestContext,
    params: Record<string, unknown>,
    mode = 'rpc'
): Promise<ToolResult> {
    const { subagent } = await loadDispatch()
    const cwd = tempAgentDir(t)
    return subagent.execute('tool-call-1', params, undefined, undefined, makeCtx(cwd, mode))
}

function spawnArtifacts(t: TestContext, subagentId: string): void {
    const dir = join(process.env.PI_CODING_AGENT_DIR ?? '', 'subagents')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${subagentId}.meta`), '{}\n')
}

function failedResult(overrides: Record<string, unknown> = {}): SingleResult {
    return {
        agent: 'worker',
        agentSource: 'user',
        task: 'do it',
        subagentId: 'stub0000-0000-4000-8000-000000000001',
        sessionPath: '/nonexistent/session.jsonl',
        exitCode: 1,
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
        cwd: '/tmp',
        ...overrides,
    } as SingleResult
}

test('an unresolvable resume id is a failed call', async t => {
    const result = await execute(t, { agent: 'worker', task: 'continue', resume: '6d' })

    assert.equal(result.isError, true, 'the call settled with no run behind it')
    const text = textOf(result)
    assert.ok(text.startsWith('FAILED: '), text)
    assert.match(text, /No subagent found with id "6d"/)
    assert.match(text, /re-dispatch with subagent \{agent, task\} instead of resuming/)
    // A single line: the persisted-run listing stays in /subagents for humans.
    assert.equal(text.includes('\n'), false, text)
    assert.deepEqual(result.details?.results, [])

    // Same miss without an explicit agent: an unknown id is a resolution failure,
    // not the argument error about a missing agent.
    const withoutAgent = await execute(t, { task: 'continue', resume: '6d' })
    assert.equal(withoutAgent.isError, true)
    assert.match(textOf(withoutAgent), /^FAILED: .*No subagent found with id "6d"/)
})

test('an unknown agent in a background dispatch is a failed call', async t => {
    const result = await execute(t, { agent: 'ghost', task: 'do it' })

    assert.equal(result.isError, true)
    const text = textOf(result)
    assert.ok(text.startsWith('FAILED: '), text)
    assert.match(text, /^FAILED: agent "ghost" did not start: Unknown agent: "ghost"/)
})

test('an unknown agent in a foreground dispatch is a failed call', async t => {
    const result = await execute(t, { agent: 'ghost', task: 'do it' }, 'print')

    assert.equal(result.isError, true)
    assert.match(
        textOf(result),
        /^FAILED: agent "ghost" did not start: Unknown agent: "ghost"/
    )
})

test('request validation misses are failed calls', async t => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
        [{}, /^FAILED: task is required, and agent is required unless resume names/],
        // A task alone still needs an agent: resume is the only source of one.
        [{ task: 'do it' }, /^FAILED: task is required, and agent is required unless resume/],
        [
            { agent: 'worker', task: 'do it', model: '  ' },
            /^FAILED: model must be a non-empty/,
        ],
    ]
    for (const [params, expected] of cases) {
        const result = await execute(t, params)
        assert.equal(result.isError, true, JSON.stringify(params))
        const text = textOf(result)
        assert.ok(text.startsWith('FAILED: '), text)
        assert.match(text, expected, JSON.stringify(params))
    }
})

test('a failed run that spawned a child stays a failed call', async t => {
    const { module } = await loadDispatch()
    tempAgentDir(t)

    // No artifacts: the call never reached a child, so it is a miss.
    assert.match(String(module.preSpawnMissReason(failedResult())), /did not start/)

    // Artifacts on disk: the child ran and failed, so the call stays an error.
    spawnArtifacts(t, 'stub0000-0000-4000-8000-000000000001')
    assert.equal(module.preSpawnMissReason(failedResult()), undefined)

    // An interrupted run keeps its artifacts too, and stays an error.
    assert.equal(
        module.preSpawnMissReason(failedResult({ aborted: true, exitCode: 1 })),
        undefined
    )

    // A successful run is not a failure at all, whether or not artifacts remain.
    assert.equal(module.preSpawnMissReason(failedResult({ exitCode: 0 })), undefined)
    assert.equal(
        module.preSpawnMissReason(
            failedResult({ subagentId: 'stub0000-0000-4000-8000-000000000002', exitCode: 0 })
        ),
        undefined
    )
})

test('recoverableMiss keeps one prefixed line', async () => {
    const { module } = await loadDispatch()
    assert.equal(module.recoverableMiss('only a reason'), 'FAILED: only a reason')
    assert.equal(
        module.recoverableMiss('reason; next step.\nlisting line\n- run 1'),
        'FAILED: reason; next step.'
    )
})

function existsFile(target: string): boolean {
    try {
        return existsSync(target)
    } catch {
        return false
    }
}

async function waitFor<T>(read: () => T | undefined, what: string): Promise<T> {
    const deadline = Date.now() + 10_000
    for (;;) {
        const value = read()
        if (value !== undefined) return value
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
        await new Promise(resolve => setTimeout(resolve, 25))
    }
}

function seedAgent(agentDir: string, name = 'worker'): void {
    const dir = join(agentDir, 'agents')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
        join(dir, `${name}.md`),
        `---\nname: ${name}\ndescription: test agent\n---\nSystem prompt.\n`
    )
}

// The real child would be a pi process. This stand-in records the `--session`
// path it was spawned with, optionally waits for a release file, then writes that
// session file and exits cleanly. The wait lets a test observe the spawn payload
// before the child creates the transcript, which is the point of advertising a
// deterministic path.
const FAKE_PI_SOURCE = `
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
const args = process.argv.slice(2)
const sessionIndex = args.indexOf('--session')
if (sessionIndex !== -1) {
    const session = args[sessionIndex + 1]
    writeFileSync(process.env.FAKE_PI_LOG, session + '\\n')
    if (process.env.FAKE_PI_READY_DIR) {
        writeFileSync(process.env.FAKE_PI_READY_DIR + '/' + process.pid, 'ready\\n')
    }
    if (process.env.FAKE_PI_WAIT) {
        const deadline = Date.now() + 5000
        while (!existsSync(process.env.FAKE_PI_WAIT) && Date.now() < deadline) {
            await sleep(10)
        }
    }
    writeFileSync(session, JSON.stringify({ type: 'session', id: 'fake-session' }) + '\\n')
}
if (process.env.FAKE_PI_OUTPUT !== undefined) {
    process.stdout.write(JSON.stringify({
        type: 'message_end',
        message: {
            role: 'assistant',
            content: [{ type: 'text', text: process.env.FAKE_PI_OUTPUT }],
            stopReason: 'end',
            model: 'fake-model',
            usage: {
                input: 10,
                output: 5,
                cacheRead: 0,
                cacheWrite: 0,
                cost: { total: 0 },
                totalTokens: 15,
            },
        },
    }) + '\\n')
}
if (process.env.FAKE_PI_STDERR) process.stderr.write(process.env.FAKE_PI_STDERR + '\\n')
if (process.env.FAKE_PI_HOLD) {
    // Settled but not exited: the parent sees agent_settled while the process lives.
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n')
    const deadline = Date.now() + 5000
    while (!existsSync(process.env.FAKE_PI_HOLD) && Date.now() < deadline) {
        await sleep(10)
    }
}
process.exit(Number(process.env.FAKE_PI_EXIT_CODE ?? 0))
`

interface FakePi {
    /** Records the `--session` path the child was spawned with. */
    spawnLog: string
    /** Lets a waiting child write its transcript and exit. */
    release: () => void
    /** Makes the next spawn wait for another release. */
    rearm: () => void
    /** With holdAfterSettle: lets a settled child exit. */
    releaseExit: () => void
}

/** Points getPiInvocation at the stand-in. */
function useFakePi(
    t: TestContext,
    agentDir: string,
    opts: {
        waitForRelease?: boolean
        holdAfterSettle?: boolean
        exitCode?: number
        output?: string
        stderr?: string
        readyDir?: string
    } = {}
): FakePi {
    const script = join(agentDir, 'fake-pi.mjs')
    const spawnLog = join(agentDir, 'spawn-session.log')
    const waitPath = join(agentDir, 'fake-pi-go')
    const holdPath = join(agentDir, 'fake-pi-exit')
    writeFileSync(script, FAKE_PI_SOURCE)
    const previousArgv1 = process.argv[1]
    const previousLog = process.env.FAKE_PI_LOG
    const previousWait = process.env.FAKE_PI_WAIT
    const previousHold = process.env.FAKE_PI_HOLD
    const previousExitCode = process.env.FAKE_PI_EXIT_CODE
    const previousOutput = process.env.FAKE_PI_OUTPUT
    const previousStderr = process.env.FAKE_PI_STDERR
    const previousReadyDir = process.env.FAKE_PI_READY_DIR
    process.argv[1] = script
    process.env.FAKE_PI_LOG = spawnLog
    if (opts.waitForRelease) process.env.FAKE_PI_WAIT = waitPath
    else delete process.env.FAKE_PI_WAIT
    if (opts.holdAfterSettle) process.env.FAKE_PI_HOLD = holdPath
    else delete process.env.FAKE_PI_HOLD
    if (opts.exitCode !== undefined) process.env.FAKE_PI_EXIT_CODE = String(opts.exitCode)
    else delete process.env.FAKE_PI_EXIT_CODE
    if (opts.output !== undefined) process.env.FAKE_PI_OUTPUT = opts.output
    else delete process.env.FAKE_PI_OUTPUT
    if (opts.stderr !== undefined) process.env.FAKE_PI_STDERR = opts.stderr
    else delete process.env.FAKE_PI_STDERR
    if (opts.readyDir !== undefined) process.env.FAKE_PI_READY_DIR = opts.readyDir
    else delete process.env.FAKE_PI_READY_DIR
    const releaseExit = () => {
        try {
            writeFileSync(holdPath, 'go')
        } catch {
            // Temp dir already cleaned up; the child's deadline ends the hold.
        }
    }
    const release = () => {
        try {
            writeFileSync(waitPath, 'go')
        } catch {
            // The temp dir's cleanup may already have run; the child's own
            // deadline then ends the wait.
        }
    }
    t.after(() => {
        // Never leave a waiting child behind when an assertion failed first.
        release()
        releaseExit()
        process.argv[1] = previousArgv1
        if (previousLog === undefined) delete process.env.FAKE_PI_LOG
        else process.env.FAKE_PI_LOG = previousLog
        if (previousWait === undefined) delete process.env.FAKE_PI_WAIT
        else process.env.FAKE_PI_WAIT = previousWait
        if (previousHold === undefined) delete process.env.FAKE_PI_HOLD
        else process.env.FAKE_PI_HOLD = previousHold
        if (previousExitCode === undefined) delete process.env.FAKE_PI_EXIT_CODE
        else process.env.FAKE_PI_EXIT_CODE = previousExitCode
        if (previousOutput === undefined) delete process.env.FAKE_PI_OUTPUT
        else process.env.FAKE_PI_OUTPUT = previousOutput
        if (previousStderr === undefined) delete process.env.FAKE_PI_STDERR
        else process.env.FAKE_PI_STDERR = previousStderr
        if (previousReadyDir === undefined) delete process.env.FAKE_PI_READY_DIR
        else process.env.FAKE_PI_READY_DIR = previousReadyDir
    })
    const rearm = () => rmSync(waitPath, { force: true })
    return { spawnLog, release, rearm, releaseExit }
}

function spawnedSession(log: string): string | undefined {
    if (!existsFile(log)) return undefined
    const value = readFileSync(log, 'utf-8').trim()
    return value.length > 0 ? value : undefined
}

test('a background settlement sends one custom message with row text but no report body', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const output = `REPORT_START${'x'.repeat(2100)}REPORT_TAIL`
    const fake = useFakePi(t, agentDir, { waitForRelease: true, output })
    const { subagent, tools, sendMessages, entries } = await loadDispatch()
    sendMessages.length = 0
    entries.length = 0

    const result = await subagent.execute(
        'tool-call-notify',
        { agent: 'worker', task: 'notify me' },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    const details = result.details as { asyncId?: string; asyncDir?: string }
    assert.ok(details.asyncId)
    assert.ok(details.asyncDir)
    fake.release()

    const sent = await waitFor(
        () => (sendMessages.length > 0 ? sendMessages[0] : undefined),
        'the settlement message'
    )
    const shortId = details.asyncId.slice(-8)
    assert.equal(sendMessages.length, 1, 'one message per drain')
    assert.equal(sent.message.customType, 'subagent-notify')
    assert.equal(sent.message.display, false)
    assert.deepEqual(sent.options, { deliverAs: 'steer', triggerTurn: true })
    assert.equal(sent.message.details.notifications.length, 1)
    const item = sent.message.details.notifications[0]
    assert.equal(item.agent, 'worker')
    assert.equal(item.status, 'succeeded')
    assert.equal(item.asyncToken, details.asyncDir)
    assert.equal(
        item.content,
        `Background task completed: **worker**\n\nRetention-managed async directory: ${details.asyncDir}`
    )
    assert.equal(item.notification?.shortId, shortId)
    // Row-facing text keeps the capped report body.
    assert.ok(item.notification?.text.includes(`${output.slice(0, 2000)}...`))
    assert.equal(item.notification?.text.includes('REPORT_TAIL'), false)
    // Model-facing content carries no report body, only the collect hint.
    assert.match(
        sent.message.content,
        new RegExp(`^Background subagent ${shortId} \\(worker\\) finished\\.`)
    )
    assert.ok(sent.message.content.includes('1 turn'))
    assert.ok(
        sent.message.content.includes(
            `Call subagent_collect { id: "${shortId}" } for the full result.`
        )
    )
    assert.ok(
        sent.message.content.includes('If you already collected this id, no action is needed.')
    )
    assert.equal(sent.message.content.includes('REPORT_START'), false)
    assert.equal(sent.message.content.includes('REPORT_TAIL'), false)
    assert.equal(
        entries.some(entry => entry.customType === 'subagent-notify'),
        false,
        'no settlement entry is appended'
    )

    const collect = tools.get('subagent_collect')
    assert.ok(collect, 'the collect tool was registered')
    const collected = textOf(
        await collect.execute(
            'tool-call-collect',
            { id: shortId },
            undefined,
            undefined,
            makeCtx(agentDir)
        )
    )
    assert.ok(collected.includes('REPORT_START'))
    assert.ok(collected.includes('REPORT_TAIL'))
})

test('a failed settlement keeps the failure report in row text and out of model text', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const fake = useFakePi(t, agentDir, {
        waitForRelease: true,
        exitCode: 1,
        output: 'PARTIAL_BODY',
        stderr: 'DIAGNOSTIC_LINE',
    })
    const { subagent, tools, sendMessages, entries } = await loadDispatch()
    sendMessages.length = 0
    entries.length = 0

    const result = await subagent.execute(
        'tool-call-notify-failed',
        { agent: 'worker', task: 'fail me' },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    const { asyncId } = result.details as { asyncId?: string }
    assert.ok(asyncId)
    fake.release()

    const sent = await waitFor(
        () => (sendMessages.length > 0 ? sendMessages[0] : undefined),
        'the failure settlement message'
    )
    const shortId = asyncId.slice(-8)
    assert.equal(sendMessages.length, 1)
    const item = sent.message.details.notifications[0]
    assert.equal(item.status, 'failed')
    assert.match(item.notification?.text ?? '', /Agent "worker" failed\./)
    assert.ok(item.notification?.text.includes('DIAGNOSTIC_LINE'))
    assert.ok(item.notification?.text.includes('PARTIAL_BODY'))
    assert.match(
        sent.message.content,
        new RegExp(`^Background subagent ${shortId} \\(worker\\) failed\\.`)
    )
    assert.ok(sent.message.content.includes(`/subagents resume ${shortId}`))
    assert.ok(
        sent.message.content.includes(
            `Call subagent_collect { id: "${shortId}" } for the full result.`
        )
    )
    assert.ok(
        sent.message.content.includes('If you already collected this id, no action is needed.')
    )
    assert.equal(sent.message.content.includes('DIAGNOSTIC_LINE'), false)
    assert.equal(sent.message.content.includes('PARTIAL_BODY'), false)
    assert.equal(sent.message.content.includes('Agent "worker" failed.'), false)
    assert.equal(
        entries.some(entry => entry.customType === 'subagent-notify'),
        false
    )

    const collect = tools.get('subagent_collect')
    assert.ok(collect, 'the collect tool was registered')
    const collected = textOf(
        await collect.execute(
            'tool-call-collect',
            { id: shortId },
            undefined,
            undefined,
            makeCtx(agentDir)
        )
    )
    assert.match(collected, /Agent "worker" failed\./)
    assert.ok(collected.includes('DIAGNOSTIC_LINE'))
    assert.ok(collected.includes('PARTIAL_BODY'))
})

test('settlements within the drain window coalesce into one message with two items', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const readyDir = join(agentDir, 'ready')
    mkdirSync(readyDir)
    const fake = useFakePi(t, agentDir, {
        waitForRelease: true,
        output: 'COALESCED_REPORT',
        readyDir,
    })
    const { subagent, sendMessages, entries } = await loadDispatch()
    sendMessages.length = 0
    entries.length = 0

    const run = () =>
        subagent.execute(
            'tool-call-coalesce',
            { agent: 'worker', task: 'coalesce' },
            undefined,
            undefined,
            makeCtx(agentDir)
        )
    const [first, second] = await Promise.all([run(), run()])
    const firstId = (first.details as { asyncId?: string }).asyncId
    const secondId = (second.details as { asyncId?: string }).asyncId
    assert.ok(firstId)
    assert.ok(secondId)
    assert.notEqual(firstId, secondId)
    await waitFor(
        () => (readdirSync(readyDir).length >= 2 ? true : undefined),
        'both children waiting at the release point'
    )
    fake.release()

    const sent = await waitFor(
        () => (sendMessages.length > 0 ? sendMessages[0] : undefined),
        'the coalesced message'
    )
    assert.equal(sendMessages.length, 1, 'both settlements fit one drain')
    const notifications = sent.message.details.notifications
    assert.equal(notifications.length, 2)
    assert.deepEqual(
        new Set(notifications.map(item => item.notification?.shortId)),
        new Set([firstId.slice(-8), secondId.slice(-8)])
    )
    for (const item of notifications) {
        assert.ok(item.notification?.text.includes('COALESCED_REPORT'))
    }
    assert.equal(sent.message.content.split('\n\nBackground subagent ').length, 2)
    assert.equal(sent.message.content.includes('COALESCED_REPORT'), false)
    assert.equal(
        entries.some(entry => entry.customType === 'subagent-notify'),
        false
    )
})

test('a stale-epoch settlement sends no message and writes no entry', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const fake = useFakePi(t, agentDir, { waitForRelease: true })
    const { subagent, sendMessages, entries } = await loadDispatch()
    sendMessages.length = 0
    entries.length = 0

    const result = await subagent.execute(
        'tool-call-stale',
        { agent: 'worker', task: 'stale settlement' },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    const { asyncId } = result.details as { asyncId?: string }
    assert.ok(asyncId)
    advanceSessionEpoch()
    fake.release()
    await waitFor(
        () => (existsFile(join(agentDir, 'subagents', `${asyncId}.pid`)) ? undefined : true),
        'the stale child exit'
    )
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(sendMessages.length, 0)
    assert.equal(
        entries.some(entry => entry.customType === 'subagent-notify'),
        false
    )
})

test('a background spawn writes its transcript inside the run directory and keeps it on success', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const fake = useFakePi(t, agentDir, { waitForRelease: true })
    const { subagent } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-1',
        { agent: 'worker', task: 'do it' },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    const details = result.details as {
        asyncId?: string
        asyncDir?: string
        asyncSessionFile?: string
    }
    assert.ok(details.asyncId, 'the spawn reported an async id')
    assert.ok(details.asyncDir, 'the spawn reported an async dir')

    const asyncDir = details.asyncDir
    const transcript = join(asyncDir, 'transcript.jsonl')
    assert.equal(
        details.asyncSessionFile,
        transcript,
        'the spawn names the transcript to follow'
    )
    assert.equal(transcript.startsWith(asyncDir), true)
    assert.equal(existsFile(transcript), false, 'the child has not written it yet')

    // The child's own `--session` is the file the run directory advertises.
    assert.equal(
        await waitFor(() => spawnedSession(fake.spawnLog), 'the child spawn'),
        transcript
    )
    fake.release()
    await waitFor(
        () =>
            existsFile(join(agentDir, 'subagents', `${details.asyncId}.pid`))
                ? undefined
                : true,
        'the child exit'
    )

    // Retention owns the transcript and the meta, which now records the outcome.
    assert.equal(existsFile(transcript), true)
    const metaPath = join(agentDir, 'subagents', `${details.asyncId}.meta`)
    assert.equal(
        (JSON.parse(readFileSync(metaPath, 'utf-8')) as { status?: string }).status,
        'succeeded'
    )
})

test('a foreground spawn keeps the legacy path and deletes transcript and meta on success', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const fake = useFakePi(t, agentDir)
    const { subagent } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-1',
        { agent: 'worker', task: 'do it' },
        undefined,
        undefined,
        makeCtx(agentDir, 'print')
    )
    const details = result.details as {
        asyncId?: string
        results: Array<{ subagentId: string }>
    }
    assert.equal(details.asyncId, undefined, 'a foreground run has no async dir')
    const id = details.results[0].subagentId
    const legacy = join(agentDir, 'subagents', `${id}.jsonl`)

    assert.equal(await waitFor(() => spawnedSession(fake.spawnLog), 'the child spawn'), legacy)
    assert.equal(existsFile(legacy), false)
    assert.equal(existsFile(join(agentDir, 'subagents', `${id}.meta`)), false)
    assert.equal(existsFile(join(agentDir, 'subagents', `${id}.async`)), false)
})

const PROMPT_HASH = createHash('sha256').update('System prompt.\n').digest('hex')
const RESUME_ID = '0195f2c4-7b1e-7c3a-9f21-8d0e6a4b2c99'

function seedFailedRun(agentDir: string, id: string): string {
    const dir = join(agentDir, 'subagents')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
        join(dir, `${id}.meta`),
        JSON.stringify({
            agent: 'worker',
            task: 'do it',
            startedAt: new Date().toISOString(),
            promptHash: PROMPT_HASH,
            status: 'failed',
        })
    )
    return dir
}

test('resume refuses a run whose transcript is gone', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    seedFailedRun(agentDir, RESUME_ID)
    const { subagent } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-1',
        { agent: 'worker', task: 'continue', resume: RESUME_ID },
        undefined,
        undefined,
        makeCtx(agentDir, 'print')
    )
    const text = textOf(result)
    assert.equal(result.isError, true)
    assert.match(text, /^FAILED: Cannot resume ".+": no transcript was persisted/)
})

test('resume refuses a run the retention sweep deleted', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const subagentsDir = seedFailedRun(agentDir, RESUME_ID)
    const runDir = join(subagentsDir, `${RESUME_ID}${ASYNC_DIR_SUFFIX}`)
    mkdirSync(runDir)
    const transcript = join(runDir, 'transcript.jsonl')
    writeFileSync(transcript, '{}\n')
    const old = Date.now() - ASYNC_RETENTION_MS - 60_000
    for (const target of [transcript, runDir]) {
        utimesSync(target, new Date(old), new Date(old))
    }

    assert.equal(sweepExpiredAsyncDirs(subagentsDir).deleted, 1)
    assert.equal(existsFile(join(subagentsDir, `${RESUME_ID}.meta`)), false)

    const { subagent } = await loadDispatch()
    const result = await subagent.execute(
        'tool-call-1',
        { agent: 'worker', task: 'continue', resume: RESUME_ID },
        undefined,
        undefined,
        makeCtx(agentDir, 'print')
    )
    assert.match(textOf(result), /^FAILED: .*No subagent found/)
    assert.equal(result.isError, true)
})

test('a foreground resume of a background run keeps its transcript', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    useFakePi(t, agentDir)
    const subagentsDir = seedFailedRun(agentDir, RESUME_ID)
    const runDir = join(subagentsDir, `${RESUME_ID}${ASYNC_DIR_SUFFIX}`)
    const transcript = join(runDir, 'transcript.jsonl')
    mkdirSync(runDir)
    writeFileSync(transcript, JSON.stringify({ type: 'session', id: 'earlier' }) + '\n')
    const { module, subagent, tools } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-1',
        { agent: 'worker', task: 'continue', resume: RESUME_ID },
        undefined,
        undefined,
        makeCtx(agentDir, 'print')
    )
    assert.equal(result.isError, undefined, textOf(result))
    assert.equal(existsFile(transcript), true, 'retention still owns the transcript')
    const meta = JSON.parse(
        readFileSync(join(subagentsDir, `${RESUME_ID}.meta`), 'utf-8')
    ) as {
        status?: string
    }
    assert.equal(meta.status, 'succeeded', 'the kept meta records the outcome')

    const inspect = tools.get('subagent_inspect')
    assert.ok(inspect)
    const report = textOf(
        await inspect.execute(
            'tool-call-2',
            { id: RESUME_ID },
            undefined,
            undefined,
            makeCtx(agentDir)
        )
    )
    assert.match(report, /Status: succeeded/)

    // Listings show what needs attention; the success stays out of the report.
    let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined
    module.default({
        ...(stubExtensionApi() as Record<string, unknown>),
        registerCommand: (
            name: string,
            command: { handler: (args: string, ctx: unknown) => Promise<void> }
        ) => {
            if (name === 'subagents') handler = command.handler
        },
    })
    assert.ok(handler, 'the /subagents command was registered')
    const notices: string[] = []
    await handler('', {
        ...(makeCtx(agentDir) as Record<string, unknown>),
        ui: { notify: (message: string) => notices.push(message) },
    })
    assert.deepEqual(notices, ['No persisted subagent runs from this session.'])
})

test('a resume without an agent continues as the agent the run recorded', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const fake = useFakePi(t, agentDir, { waitForRelease: true })
    const subagentsDir = seedFailedRun(agentDir, RESUME_ID)
    const legacy = join(subagentsDir, `${RESUME_ID}.jsonl`)
    writeFileSync(legacy, JSON.stringify({ type: 'session', id: 'earlier' }) + '\n')
    const { subagent } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-1',
        { task: 'continue', resume: RESUME_ID },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    const asyncDir = (result.details as { asyncDir?: string }).asyncDir
    assert.ok(asyncDir, textOf(result))
    assert.equal(result.isError, undefined, textOf(result))
    // The meta sidecar supplied the agent: the spawn result names it, and the
    // child was started on the run's own transcript.
    assert.match(textOf(result), /agent: worker/)
    assert.equal(await waitFor(() => spawnedSession(fake.spawnLog), 'the child spawn'), legacy)

    // The next test resumes the same id, which is refused while this run is
    // still registered: wait for the child to settle.
    fake.release()
    await waitFor(
        () => (existsFile(join(subagentsDir, `${RESUME_ID}.pid`)) ? undefined : true),
        'the child exit'
    )
})

test('a resume with an empty agent string infers the recorded agent', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const fake = useFakePi(t, agentDir)
    const subagentsDir = seedFailedRun(agentDir, RESUME_ID)
    const legacy = join(subagentsDir, `${RESUME_ID}.jsonl`)
    writeFileSync(legacy, JSON.stringify({ type: 'session', id: 'earlier' }) + '\n')
    const { subagent } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-1',
        { agent: '', task: 'continue', resume: RESUME_ID },
        undefined,
        undefined,
        makeCtx(agentDir, 'print')
    )
    assert.equal(result.isError, undefined, textOf(result))
    assert.equal(await waitFor(() => spawnedSession(fake.spawnLog), 'the child spawn'), legacy)
})

test('a resume naming a different agent than the run recorded is a failed call', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    seedAgent(agentDir, 'other')
    const subagentsDir = seedFailedRun(agentDir, RESUME_ID)
    writeFileSync(join(subagentsDir, `${RESUME_ID}.jsonl`), '{}\n')
    const { subagent } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-1',
        { agent: 'other', task: 'continue', resume: RESUME_ID },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    assert.equal(result.isError, true)
    assert.match(textOf(result), /^FAILED: .*the original run used agent "worker"/)
    assert.deepEqual((result.details as { results: unknown[] }).results, [])
})

test('a resume whose meta records no agent reports that, not a changed definition', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const subagentsDir = seedFailedRun(agentDir, RESUME_ID)
    writeFileSync(join(subagentsDir, `${RESUME_ID}.meta`), JSON.stringify({ task: 'do it' }))
    writeFileSync(join(subagentsDir, `${RESUME_ID}.jsonl`), '{}\n')
    const { subagent } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-1',
        { task: 'continue', resume: RESUME_ID },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    assert.equal(result.isError, true)
    assert.match(textOf(result), /meta sidecar records no agent/)
})

test('a resume of a project agent under user scope names the scope', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(join(agentDir, '.pi'))
    const subagentsDir = seedFailedRun(agentDir, RESUME_ID)
    writeFileSync(join(subagentsDir, `${RESUME_ID}.jsonl`), '{}\n')
    const { subagent } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-1',
        { task: 'continue', resume: RESUME_ID },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    assert.equal(result.isError, true)
    assert.match(textOf(result), /not available in agentScope "user"/)
})

function untrustedCtx(cwd: string, answer: boolean, asked: string[]): unknown {
    const base = makeCtx(cwd) as Record<string, unknown>
    return {
        ...base,
        hasUI: true,
        isProjectTrusted: () => false,
        ui: {
            notify: () => {},
            confirm: async (_title: string, body: string) => {
                asked.push(body)
                return answer
            },
        },
    }
}

test('declining the project-agent confirm is a failed call', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(join(agentDir, '.pi'))
    const { subagent } = await loadDispatch()
    const asked: string[] = []

    const result = await subagent.execute(
        'tool-call-1',
        { agent: 'worker', task: 'do it', agentScope: 'both' },
        undefined,
        undefined,
        untrustedCtx(agentDir, false, asked)
    )
    assert.equal(asked.length, 1)
    assert.equal(result.isError, true)
    assert.equal(textOf(result), 'Canceled: project-local agents not approved.')
    assert.deepEqual((result.details as { results: unknown[] }).results, [])
})

test('an inferred project agent on resume still goes through the trust gate', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(join(agentDir, '.pi'))
    const subagentsDir = seedFailedRun(agentDir, RESUME_ID)
    writeFileSync(join(subagentsDir, `${RESUME_ID}.jsonl`), '{}\n')
    const { subagent } = await loadDispatch()
    const asked: string[] = []

    const result = await subagent.execute(
        'tool-call-1',
        { task: 'continue', resume: RESUME_ID, agentScope: 'both' },
        undefined,
        undefined,
        untrustedCtx(agentDir, false, asked)
    )
    assert.equal(asked.length, 1)
    assert.match(asked[0], /Agents: worker/)
    assert.equal(result.isError, true)
})

test('a resume re-checks liveness after the trust confirm', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(join(agentDir, '.pi'))
    const subagentsDir = seedFailedRun(agentDir, RESUME_ID)
    writeFileSync(join(subagentsDir, `${RESUME_ID}.jsonl`), '{}\n')
    const { subagent } = await loadDispatch()
    const base = untrustedCtx(agentDir, true, []) as { ui: Record<string, unknown> }
    // A parallel resume of the same run spawned its child while this confirm was open.
    base.ui.confirm = async () => {
        writeFileSync(join(subagentsDir, `${RESUME_ID}.pid`), `${process.pid}\n`)
        return true
    }

    const result = await subagent.execute(
        'tool-call-1',
        { task: 'continue', resume: RESUME_ID, agentScope: 'both' },
        undefined,
        undefined,
        base
    )
    assert.equal(result.isError, true)
    assert.match(textOf(result), /is still running \(pid \d+\)/)
})

// ── Programmatic control service ─────────────────────────────────────
//
// Paseo's in-process bridge talks to the extension over pi.events request/reply.
// These tests pin the correlated channels, the capabilities derived from state,
// and fail-closed behavior.

type ControlReply = { requestId: string; ok: boolean; [key: string]: unknown }
type DescribeReply = { requestId: string; [key: string]: unknown }

let nextControlRequestId = 0

function correlatedRequest<T extends Record<string, unknown>>(
    bus: ControlBus,
    requestChannel: string,
    replyChannel: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
    options: { omitVersion?: boolean } = {}
): Promise<T> {
    const requestId = `req-${++nextControlRequestId}`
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
        SUBAGENT_CONTROL_REQUEST_CHANNEL,
        SUBAGENT_CONTROL_REPLY_CHANNEL,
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

async function controlList(bus: ControlBus): Promise<SubagentControlInfo[]> {
    const reply = await controlRequest(bus, { action: 'list' })
    assert.equal(reply.ok, true, JSON.stringify(reply))
    assert.ok(Array.isArray(reply.runs))
    return reply.runs as SubagentControlInfo[]
}

async function waitForControlRow(
    bus: ControlBus,
    predicate: (row: SubagentControlInfo) => boolean,
    what: string
): Promise<SubagentControlInfo> {
    const deadline = Date.now() + 10_000
    for (;;) {
        const row = (await controlList(bus)).find(predicate)
        if (row) return row
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
        await new Promise(resolve => setTimeout(resolve, 25))
    }
}

/** The extension factory runs once per load and again on reload. */
function stubExtensionApi(events = createControlBus()): unknown {
    return {
        registerTool: () => {},
        registerCommand: () => {},
        registerShortcut: () => {},
        registerEntryRenderer: () => {},
        registerMarkdownTheme: () => {},
        registerToolRenderer: () => {},
        on: () => {},
        appendEntry: () => {},
        sendMessage: () => {},
        events,
    }
}

/** A fresh init whose lifecycle handlers the test drives itself. */
function initWithHandlers(
    module: SubagentModule,
    events: ControlBus = createControlBus()
): {
    handlers: Map<string, (...args: unknown[]) => unknown>
    bus: ControlBus
} {
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    module.default({
        ...(stubExtensionApi(events) as Record<string, unknown>),
        on: (event: string, handler: (...args: unknown[]) => unknown) =>
            handlers.set(event, handler),
    })
    return { handlers, bus: events }
}

const CONTROL_ABORTED_ID = '0195f2c4-7b1e-7c3a-9f21-8d0e6a4b2caa'
const CONTROL_FOREIGN_ID = '0195f2c4-7b1e-7c3a-9f21-8d0e6a4b2cac'
const CONTROL_OTHER_SESSION_ID = '0195f2c4-7b1e-7c3a-9f21-8d0e6a4b2cad'
const CONTROL_UNSCOPED_ID = '0195f2c4-7b1e-7c3a-9f21-8d0e6a4b2cae'
const CONTROL_UNPARSABLE_ID = '0195f2c4-7b1e-7c3a-9f21-8d0e6a4b2caf'

function seedControlStore(agentDir: string): string {
    const dir = join(agentDir, 'subagents')
    mkdirSync(dir, { recursive: true })

    // Aborted run: meta survives, transcript on the legacy path.
    writeFileSync(
        join(dir, `${CONTROL_ABORTED_ID}.meta`),
        JSON.stringify({
            agent: 'worker',
            task: 'resume\nme',
            startedAt: new Date().toISOString(),
            promptHash: PROMPT_HASH,
            parentSessionId: 'test-session',
            status: 'aborted',
        })
    )
    writeFileSync(join(dir, `${CONTROL_ABORTED_ID}.jsonl`), '{}\n')

    // Another process's live child: status derives to running, but this
    // process has no entry to abort or background.
    writeFileSync(
        join(dir, `${CONTROL_FOREIGN_ID}.meta`),
        JSON.stringify({
            agent: 'worker',
            task: 'elsewhere',
            startedAt: new Date().toISOString(),
            promptHash: PROMPT_HASH,
            parentSessionId: 'test-session',
        })
    )
    writeFileSync(join(dir, `${CONTROL_FOREIGN_ID}.pid`), `${process.pid}\n`)

    // None of these belong to this session's listing.
    const excluded = {
        agent: 'worker',
        task: 'not mine',
        startedAt: new Date().toISOString(),
        promptHash: PROMPT_HASH,
        status: 'failed',
    }
    writeFileSync(
        join(dir, `${CONTROL_OTHER_SESSION_ID}.meta`),
        JSON.stringify({ ...excluded, parentSessionId: 'other-session' })
    )
    writeFileSync(join(dir, `${CONTROL_UNSCOPED_ID}.meta`), JSON.stringify(excluded))
    writeFileSync(join(dir, `${CONTROL_UNPARSABLE_ID}.meta`), '{not json')
    return dir
}

test('init registers the control handler on pi.events and re-init replaces it without duplicates', async t => {
    tempAgentDir(t)
    const { module, bus } = await loadDispatch()
    const replies: unknown[] = []
    const unsubscribe = bus.on(SUBAGENT_CONTROL_REPLY_CHANNEL, data => replies.push(data))
    await controlList(bus)
    assert.equal(replies.length, 1, 'one reply for one request')

    const reinit = initWithHandlers(module, bus)
    const replacement = await controlRequest(reinit.bus, { action: 'list' })
    assert.equal(replacement.ok, true)
    assert.equal(replies.length, 2, 're-init replaced the handler instead of adding one')
    unsubscribe()
})

test('list exposes active and persisted rows with state-derived capabilities', async t => {
    const agentDir = tempAgentDir(t)
    seedControlStore(agentDir)
    const { subagent, bus } = await loadDispatch()
    // The persisted rows are session-scoped; this is the capture point.
    await subagent.execute(
        'capture-session',
        { agent: 'ghost', task: 'noop' },
        undefined,
        undefined,
        makeCtx(agentDir)
    )

    const infos = await controlList(bus)
    const byId = new Map(infos.map(info => [info.id, info]))
    // Another session's meta, a meta without parentSessionId, and an unparsable
    // meta are all out of scope.
    assert.deepEqual([...byId.keys()].sort(), [CONTROL_ABORTED_ID, CONTROL_FOREIGN_ID].sort())

    const aborted = byId.get(CONTROL_ABORTED_ID)
    assert.ok(aborted)
    assert.equal(aborted.status, 'canceled')
    assert.equal(aborted.agent, 'worker')
    assert.equal(aborted.title, 'resume me')
    assert.equal(
        aborted.sessionFile,
        join(agentDir, 'subagents', `${CONTROL_ABORTED_ID}.jsonl`)
    )
    assert.equal(aborted.background, false)
    // Nothing live to abort or convert: capabilities come from the registry.
    assert.deepEqual(aborted.capabilities, [])

    const foreign = byId.get(CONTROL_FOREIGN_ID)
    assert.ok(foreign)
    assert.equal(foreign.status, 'running', 'a live pidfile in another process')
    assert.deepEqual(foreign.capabilities, [])

    // Running rows first, mirroring the manager's RUNNING section.
    assert.equal(infos[0].id, CONTROL_FOREIGN_ID)
})

test('control operations fail closed instead of throwing', async t => {
    tempAgentDir(t)
    const { bus } = await loadDispatch()
    const unknownId = '0195f2c4-7b1e-7c3a-9f21-8d0e6a4b2cff'

    const stop = await controlRequest(bus, { action: 'stop', id: unknownId })
    assert.equal(stop.ok, false)
    assert.equal(stop.id, unknownId)
    assert.match(String(stop.reason), /no running subagent with id/)

    const background = await controlRequest(bus, { action: 'background', id: unknownId })
    assert.equal(background.ok, false)
    assert.equal(background.id, unknownId)
    assert.match(String(background.reason), /no running subagent with id/)

    assert.deepEqual(await controlList(bus), [], 'an empty store lists nothing')
})

test('control requests validate payloads and stay correlated', async t => {
    tempAgentDir(t)
    const { bus } = await loadDispatch()

    const unsupported = await controlRequest(bus, { action: 'dance', id: 'run-1' })
    assert.equal(unsupported.ok, false)
    assert.equal(unsupported.id, 'run-1')
    assert.match(String(unsupported.reason), /does not support dance/)

    const missingId = await controlRequest(bus, { action: 'stop' })
    assert.equal(missingId.ok, false)
    assert.equal(missingId.id, '')
    assert.match(String(missingId.reason), /id is required/)

    const rawReplies: unknown[] = []
    const off = bus.on(SUBAGENT_CONTROL_REPLY_CHANNEL, data => rawReplies.push(data))
    bus.emit(SUBAGENT_CONTROL_REQUEST_CHANNEL, { action: 'list' })
    await new Promise(resolve => setTimeout(resolve, 20))
    off()
    assert.equal(rawReplies.length, 0, 'a payload without a requestId gets no reply')
})

test('a live foreground run advertises background and stop, and both drive it', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    useFakePi(t, agentDir, { waitForRelease: true })
    const { subagent, bus } = await loadDispatch()

    const pending = subagent.execute(
        'tool-call-control',
        { agent: 'worker', task: 'watch me' },
        undefined,
        undefined,
        makeCtx(agentDir, 'print')
    )

    const live = await waitForControlRow(
        bus,
        info => info.status === 'running',
        'the live registry row'
    )
    assert.equal(live.background, false)
    assert.deepEqual([...live.capabilities].sort(), ['background', 'stop'])
    assert.equal(live.title, 'watch me')

    // Exact ids only: with one run live, an empty id or a unique suffix must not
    // resolve to it the way the human-facing commands do.
    const empty = await controlRequest(bus, { action: 'stop', id: '' })
    assert.equal(empty.ok, false)
    assert.match(String(empty.reason), /id is required/)
    const suffix = await controlRequest(bus, { action: 'stop', id: live.id.slice(-8) })
    assert.equal(suffix.ok, false)
    assert.match(String(suffix.reason), /no running subagent with id/)
    const suffixBackground = await controlRequest(bus, {
        action: 'background',
        id: live.id.slice(-8),
    })
    assert.equal(suffixBackground.ok, false)
    assert.equal(
        (await controlList(bus)).find(info => info.id === live.id)?.status,
        'running',
        'the refused calls left the run alone'
    )

    const converted = await controlRequest(bus, { action: 'background', id: live.id })
    assert.equal(converted.ok, true)
    assert.equal(converted.id, live.id)

    const after = (await controlList(bus)).find(info => info.id === live.id)
    assert.ok(after)
    assert.equal(after.background, true)
    // One-shot conversion: the manager's refusals apply unchanged.
    assert.deepEqual(after.capabilities, ['stop'])
    const again = await controlRequest(bus, { action: 'background', id: live.id })
    assert.equal(again.ok, false)
    assert.match(String(again.reason), /already backgrounded$/)

    // Conversion is what returns the awaiting tool call; the child keeps running.
    assert.match(textOf(await pending), /sent to the background by the user/)

    const stopped = await controlRequest(bus, { action: 'stop', id: live.id })
    assert.equal(stopped.ok, true)
    assert.equal(stopped.id, live.id)
    const settled = await waitForControlRow(
        bus,
        info => info.id === live.id && info.status === 'canceled',
        'the aborted row'
    )
    assert.deepEqual(settled.capabilities, [])
    assert.equal(settled.background, false, 'not running any more')
})

test('a spawn-time background run is background with only stop', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const fake = useFakePi(t, agentDir, { waitForRelease: true })
    const { subagent, bus } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-background',
        { agent: 'worker', task: 'detached' },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    const { asyncId } = result.details as { asyncId?: string }
    assert.ok(asyncId)

    const info = await waitForControlRow(bus, row => row.id === asyncId, 'the background row')
    assert.equal(info.status, 'running')
    assert.equal(info.background, true)
    assert.deepEqual(info.capabilities, ['stop'])

    const stopped = await controlRequest(bus, { action: 'stop', id: asyncId })
    assert.equal(stopped.ok, true)
    fake.release()
    await waitForControlRow(
        bus,
        row => row.id === asyncId && row.status === 'canceled',
        'the stopped background row'
    )
})

test('stop replies running, never a terminal status it did not observe', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    useFakePi(t, agentDir, { waitForRelease: true })
    const { subagent, bus } = await loadDispatch()

    const pending = subagent.execute(
        'tool-call-stop-measure',
        { agent: 'worker', task: 'measure me' },
        undefined,
        undefined,
        makeCtx(agentDir, 'print')
    )
    const live = await waitForControlRow(
        bus,
        info => info.status === 'running',
        'the live registry row'
    )

    const stopped = await controlRequest(bus, { action: 'stop', id: live.id })
    assert.equal(stopped.ok, true)
    // The registry still holds the row while the reply is built — unregistration
    // runs on the child's 'close' — so the reply carries that measurement and not
    // the settlement it has not seen. Any terminal value here would be a guess:
    // the run may end as canceled, failed, or (racing an exit) completed.
    assert.equal(stopped.status, 'running')

    // The settlement arrives after the reply, which is exactly why the reply must
    // not pre-empt it.
    await pending
    await waitForControlRow(
        bus,
        info => info.id === live.id && info.status === 'canceled',
        'the aborted row'
    )
})

test('session_shutdown keeps the control handler and refuses immediately; a new session re-registers', async t => {
    const agentDir = tempAgentDir(t)
    seedControlStore(agentDir)
    const { module } = await loadDispatch()
    const { handlers, bus } = initWithHandlers(module)
    const start = handlers.get('session_start')
    assert.ok(start, 'the extension registered a session_start handler')
    // session_start alone scopes the listing; no tool call is needed.
    start({ type: 'session_start' }, makeCtx(agentDir))
    const live = await controlList(bus)
    assert.equal(live.length, 2, 'the session-scoped rows are listed while it lives')

    const shutdown = handlers.get('session_shutdown')
    assert.ok(shutdown, 'the extension registered a session_shutdown handler')
    shutdown()

    const refusedList = await controlRequest(bus, { action: 'list' }, 100)
    assert.equal(refusedList.version, 1)
    assert.equal(refusedList.ok, false)
    assert.equal(refusedList.id, '')
    assert.equal(refusedList.code, 'no_control_channel')
    assert.match(String(refusedList.reason), /session is shut down/)

    const refusedStop = await controlRequest(
        bus,
        { action: 'stop', id: CONTROL_ABORTED_ID },
        100
    )
    assert.equal(refusedStop.version, 1)
    assert.equal(refusedStop.ok, false)
    assert.equal(refusedStop.id, CONTROL_ABORTED_ID)
    assert.equal(refusedStop.code, 'no_control_channel')

    // The replacement session starts with its own handler and lists its own rows.
    const next = initWithHandlers(module)
    assert.deepEqual(
        await controlList(next.bus),
        [],
        'no session captured before session_start'
    )
    next.handlers.get('session_start')?.({ type: 'session_start' }, makeCtx(agentDir))
    assert.equal((await controlList(next.bus)).length, 2)
})

test('control requests reject missing or unsupported protocol versions explicitly', async t => {
    const agentDir = tempAgentDir(t)
    seedControlStore(agentDir)
    const { module } = await loadDispatch()
    const { handlers, bus } = initWithHandlers(module)
    handlers.get('session_start')?.({ type: 'session_start' }, makeCtx(agentDir))

    const missing = await controlRequest(bus, { action: 'list' }, 1000, {
        omitVersion: true,
    })
    assert.equal(missing.version, 1)
    assert.equal(missing.ok, false)
    assert.equal(missing.id, '')
    assert.equal(missing.code, 'unsupported_version')
    assert.match(String(missing.reason), /requires protocol version 1/)

    const wrong = await controlRequest(bus, {
        version: 2,
        action: 'stop',
        id: CONTROL_ABORTED_ID,
    })
    assert.equal(wrong.version, 1)
    assert.equal(wrong.ok, false)
    assert.equal(wrong.id, CONTROL_ABORTED_ID)
    assert.equal(wrong.code, 'unsupported_version')
    assert.match(String(wrong.reason), /does not support protocol version 2/)

    assert.equal((await controlList(bus)).length, 2, 'version refusals do not act')
})

test('describe and availability report session state per target and reject bad versions', async t => {
    const agentDir = tempAgentDir(t)
    const { module } = await loadDispatch()
    const { handlers, bus } = initWithHandlers(module)
    const availability: Array<Record<string, unknown>> = []
    const off = bus.on(CONTROL_AVAILABILITY_CHANNEL, data => {
        availability.push(data as Record<string, unknown>)
    })

    handlers.get('session_start')?.({ type: 'session_start' }, makeCtx(agentDir))
    const ready = await describeRequest(bus, { target: 'subagent' })
    assert.equal(ready.version, 1)
    assert.equal(ready.target, 'subagent')
    assert.equal(ready.available, true)
    assert.deepEqual(availability, [{ version: 1, target: 'subagent', available: true }])

    await assert.rejects(
        describeRequest(bus, { target: 'bg-run' }, 50),
        /timed out/,
        'an extension answers only for its own target'
    )

    handlers.get('session_shutdown')?.()
    const stopped = await describeRequest(bus, { target: 'subagent' })
    assert.equal(stopped.version, 1)
    assert.equal(stopped.target, 'subagent')
    assert.equal(stopped.available, false)
    assert.deepEqual(availability.at(-1), {
        version: 1,
        target: 'subagent',
        available: false,
    })

    const wrong = await describeRequest(bus, { target: 'subagent', version: 2 })
    assert.equal(wrong.version, 1)
    assert.equal(wrong.target, 'subagent')
    assert.equal(wrong.available, false)
    assert.equal(wrong.code, 'unsupported_version')
    assert.match(String(wrong.reason), /does not support protocol version 2/)

    const missing = await describeRequest(bus, { target: 'subagent' }, 1000, {
        omitVersion: true,
    })
    assert.equal(missing.available, false)
    assert.equal(missing.code, 'unsupported_version')
    assert.match(String(missing.reason), /requires protocol version 1/)
    off()
})

test("an older session shutdown does not retire a newer init's handler", async t => {
    tempAgentDir(t)
    const { module } = await loadDispatch()
    const bus = createControlBus()
    const older = initWithHandlers(module, bus)
    const newer = initWithHandlers(module, bus)
    const replies: unknown[] = []
    const unsubscribe = bus.on(SUBAGENT_CONTROL_REPLY_CHANNEL, data => replies.push(data))

    older.handlers.get('session_shutdown')?.()
    const reply = await controlRequest(newer.bus, { action: 'list' })
    assert.equal(reply.ok, true)
    assert.equal(replies.length, 1, 'the newer registration survives alone')
    unsubscribe()
})

test('a successful run lists as completed after it exits', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    useFakePi(t, agentDir)
    const { subagent, bus } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-control-success',
        { agent: 'worker', task: 'finish me' },
        undefined,
        undefined,
        makeCtx(agentDir, 'print')
    )
    assert.notEqual(result.isError, true)
    // Outcomes are scoped to this test's store, so the title identifies the run.
    const rows = (await controlList(bus)).filter(info => info.title === 'finish me')
    assert.equal(rows.length, 1)
    const [row] = rows
    assert.ok(row, 'the success is still listed although its meta is gone')
    assert.equal(row.status, 'completed')
    assert.deepEqual(row.capabilities, [])
    assert.equal(row.agent, 'worker')
})

test('a resume clears the previous outcome while the run is live again', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const fake = useFakePi(t, agentDir, { waitForRelease: true })
    const { subagent, bus } = await loadDispatch()

    const spawned = await subagent.execute(
        'tool-call-resume-outcome',
        { agent: 'worker', task: 'first pass' },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    const { asyncId } = spawned.details as { asyncId?: string }
    assert.ok(asyncId)
    fake.release()
    await waitForControlRow(
        bus,
        row => row.id === asyncId && row.status === 'completed',
        'the completed first run'
    )

    fake.rearm()
    const pending = subagent.execute(
        'tool-call-resume-outcome-2',
        { agent: 'worker', task: 'second pass', resume: asyncId },
        undefined,
        undefined,
        makeCtx(agentDir, 'print')
    )
    const live = await waitForControlRow(
        bus,
        row => row.id === asyncId && row.status === 'running',
        'the resumed run listed as running, not as its old outcome'
    )
    assert.ok(live.capabilities.includes('stop'))
    fake.release()
    assert.notEqual((await pending).isError, true)
})

test('a settled run that has not exited lists as running with no capabilities', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    const fake = useFakePi(t, agentDir, { holdAfterSettle: true })
    const { subagent, bus } = await loadDispatch()

    const result = await subagent.execute(
        'tool-call-settled-hold',
        { agent: 'worker', task: 'settle then linger' },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    const { asyncId } = result.details as { asyncId?: string }
    assert.ok(asyncId)
    const settled = await waitForControlRow(
        bus,
        row => row.id === asyncId && row.capabilities.length === 0,
        'the settled row'
    )
    assert.equal(settled.status, 'running', 'no outcome until the process exits')
    const stop = await controlRequest(bus, { action: 'stop', id: asyncId })
    assert.equal(stop.ok, false, 'a settled run is not operable')

    fake.releaseExit()
    await waitForControlRow(
        bus,
        row => row.id === asyncId && row.status === 'completed',
        'the outcome once the process exits'
    )
})

test('outcomes survive a reload of the same session and go with a different one', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    useFakePi(t, agentDir)
    const { module, subagent, bus } = await loadDispatch()
    await subagent.execute(
        'tool-call-reload-outcome',
        { agent: 'worker', task: 'before reload' },
        undefined,
        undefined,
        makeCtx(agentDir, 'print')
    )
    const completed = async () =>
        (await controlList(bus)).filter(
            row => row.title === 'before reload' && row.status === 'completed'
        )
    assert.equal((await completed()).length, 1)

    // /reload: shutdown, a fresh init, and session_start with the same session id.
    const reloaded = initWithHandlers(module, bus)
    reloaded.handlers.get('session_start')?.({ type: 'session_start' }, makeCtx(agentDir))
    assert.equal(
        (await completed()).length,
        1,
        'a foreground success has no meta; the outcome is its record'
    )

    const switched = initWithHandlers(module, bus)
    switched.handlers.get('session_start')?.(
        { type: 'session_start' },
        {
            ...(makeCtx(agentDir) as Record<string, unknown>),
            sessionManager: { getSessionId: () => 'other-session' },
        }
    )
    switched.handlers.get('session_start')?.({ type: 'session_start' }, makeCtx(agentDir))
    assert.equal((await completed()).length, 0, 'switching sessions pruned the outcome')
})

test('deleting a persisted run drops its recorded outcome', async t => {
    const agentDir = tempAgentDir(t)
    seedAgent(agentDir)
    useFakePi(t, agentDir, { exitCode: 1 })
    const { module, subagent, bus } = await loadDispatch()
    const result = await subagent.execute(
        'tool-call-delete-outcome',
        { agent: 'worker', task: 'fail then delete' },
        undefined,
        undefined,
        makeCtx(agentDir, 'print')
    )
    const { results } = result.details as { results: Array<{ subagentId: string }> }
    const id = results[0].subagentId
    assert.equal((await controlList(bus)).find(row => row.id === id)?.status, 'failed')

    assert.equal(module.deletePersistedRunArtifacts(id), undefined)
    assert.equal(
        (await controlList(bus)).find(row => row.id === id),
        undefined,
        'no row for a run whose files are gone'
    )
})

test('a changed meta is re-read between polls', async t => {
    const agentDir = tempAgentDir(t)
    const dir = join(agentDir, 'subagents')
    mkdirSync(dir, { recursive: true })
    const metaPath = join(dir, `${CONTROL_ABORTED_ID}.meta`)
    const meta = {
        agent: 'worker',
        task: 'changing',
        startedAt: new Date().toISOString(),
        promptHash: PROMPT_HASH,
        parentSessionId: 'test-session',
    }
    writeFileSync(metaPath, JSON.stringify(meta))
    const { subagent, bus } = await loadDispatch()
    await subagent.execute(
        'capture-session',
        { agent: 'ghost', task: 'noop' },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    const status = async () =>
        (await controlList(bus)).find(row => row.id === CONTROL_ABORTED_ID)?.status
    assert.equal(await status(), 'canceled', 'no outcome recorded yet')

    writeFileSync(metaPath, JSON.stringify({ ...meta, status: 'failed' }))
    assert.equal(await status(), 'failed')
})

test('a disk row is background only while a live owner runs it from a run directory', async t => {
    const agentDir = tempAgentDir(t)
    const dir = seedControlStore(agentDir)
    const { subagent, bus } = await loadDispatch()
    await subagent.execute(
        'capture-session',
        { agent: 'ghost', task: 'noop' },
        undefined,
        undefined,
        makeCtx(agentDir)
    )
    const foreign = async () =>
        (await controlList(bus)).find(row => row.id === CONTROL_FOREIGN_ID)
    assert.equal((await foreign())?.background, false, 'live, but no run directory')

    mkdirSync(join(dir, `${CONTROL_FOREIGN_ID}${ASYNC_DIR_SUFFIX}`))
    assert.equal((await foreign())?.background, true)

    // A run directory without a live owner is a finished run, not a background one.
    mkdirSync(join(dir, `${CONTROL_ABORTED_ID}${ASYNC_DIR_SUFFIX}`))
    assert.equal(
        (await controlList(bus)).find(row => row.id === CONTROL_ABORTED_ID)?.background,
        false
    )
})

test('list never deletes a stale pidfile; the retention sweep owns that cleanup', async t => {
    const agentDir = tempAgentDir(t)
    const dir = seedControlStore(agentDir)
    // A crashed parent's leftover: the pid names no process (macOS caps pids at 99999).
    const stalePid = join(dir, `${CONTROL_ABORTED_ID}.pid`)
    writeFileSync(stalePid, '999999\n')
    const { subagent, bus } = await loadDispatch()
    await subagent.execute(
        'capture-session',
        { agent: 'ghost', task: 'noop' },
        undefined,
        undefined,
        makeCtx(agentDir)
    )

    const aborted = (await controlList(bus)).find(info => info.id === CONTROL_ABORTED_ID)
    assert.equal(aborted?.status, 'canceled', 'the dead pid does not make the run live')
    assert.ok(existsSync(stalePid), 'a read path must not delete')

    // The sweep is where stale pidfiles go.
    sweepExpiredAsyncDirs(dir, { isProcessAlive: () => false })
    assert.equal(existsSync(stalePid), false)
})
