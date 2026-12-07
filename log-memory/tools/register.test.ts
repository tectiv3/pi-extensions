/**
 * §9.1 "Failure" and "Tools" rows that need the production wiring: registration,
 * a cold index registering tools, an unwritable store registering nothing, and a
 * database that disappears under a live session.
 */

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import { closeStore, indexStatus } from '../store/db.ts'
import logMemory from '../index.ts'
import { logDeps } from './entry.ts'
import { LOG_TOOL_NAMES, registerLogTools } from './register.ts'
import { fixtureCorpus, scratchIndex, testDeps, useEnv } from './testkit.ts'

const DEMO = '/home/user/code/demo'

interface Result {
    content: { type: string; text: string }[]
    details?: unknown
    isError?: boolean
}

interface RegisteredTool {
    name: string
    label: string
    description: string
    parameters: unknown
    executionMode?: string
    execute(
        toolCallId: string,
        params: Record<string, any>,
        signal: AbortSignal | undefined,
        onUpdate: undefined,
        ctx: ExtensionContext
    ): Promise<Result>
}

interface FakePi {
    api: ExtensionAPI
    tools: Map<string, RegisteredTool>
    commands: string[]
    notifications: string[]
    emit(event: string, payload?: unknown, ctx?: unknown): Promise<void>
}

function fakePi(): FakePi {
    const tools = new Map<string, RegisteredTool>()
    const commands: string[] = []
    const notifications: string[] = []
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
    const api = {
        registerTool(tool: RegisteredTool) {
            tools.set(tool.name, tool)
        },
        registerCommand(name: string) {
            commands.push(name)
        },
        registerShortcut() {},
        on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
            handlers.set(event, handler)
        },
        registerMarkdownTransformer() {},
        registerToolRenderer() {},
        appendEntry() {},
        registerEntryRenderer() {},
        sendUserMessage() {},
        exec: async () => ({ stdout: '', stderr: '', code: 0, killed: false }),
        getAgentDir: () => '/tmp',
        getEventBus: () => ({ emit() {}, on: () => () => {} }),
    }
    return {
        api: api as unknown as ExtensionAPI,
        tools,
        commands,
        notifications,
        async emit(event, payload, ctx) {
            const handler = handlers.get(event)
            if (handler === undefined) return
            await handler(payload, ctx)
        },
    }
}

function context(cwd: string, notifications: string[] = []): ExtensionContext {
    return {
        cwd,
        mode: 'print',
        isIdle: () => true,
        hasPendingMessages: () => false,
        abort() {},
        compact() {},
        isProjectTrusted: () => true,
        getContextUsage: () => null,
        ui: {
            notify: (text: string) => notifications.push(text),
            confirm: async () => false,
        },
    } as unknown as ExtensionContext
}

async function call(
    pi: FakePi,
    name: string,
    params: Record<string, unknown>,
    cwd = DEMO
): Promise<Result> {
    const tool = pi.tools.get(name)
    assert.ok(tool !== undefined, `${name} is not registered`)
    return tool.execute('call-1', params, undefined, undefined, context(cwd))
}

function load(t: TestContext, cwd = DEMO): FakePi {
    closeStore()
    t.after(closeStore)
    const pi = fakePi()
    logMemory(pi.api)
    void cwd
    return pi
}

test('an open store registers the four tools and the /log command', t => {
    const env = fixtureCorpus(t)
    useEnv(t, env)
    const pi = load(t)
    assert.deepEqual([...pi.tools.keys()].sort(), [...LOG_TOOL_NAMES].sort())
    assert.deepEqual(pi.commands, ['log'])
    for (const tool of pi.tools.values()) {
        assert.ok(tool.description.length > 80, `${tool.name} has no description`)
        assert.equal((tool.parameters as { type: string }).type, 'object')
    }
})

test('an unwritable store registers no tools and warns once from session_start', async t => {
    const dir = fs.mkdtempSync(path.join(process.cwd(), '.logmem-unwritable-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const blocked = path.join(dir, 'blocked')
    fs.writeFileSync(blocked, 'a file where the store directory should be')
    useEnv(t, {
        sessions: path.join(dir, 's'),
        subagents: path.join(dir, 'a'),
        indexPath: path.join(blocked, 'index.db'),
    })

    const pi = load(t)
    assert.equal(pi.tools.size, 0)
    assert.deepEqual(pi.commands, [])

    const warnings: string[] = []
    await pi.emit('session_start', {}, context(DEMO, warnings))
    await pi.emit('session_start', {}, context(DEMO, warnings))
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /log-memory: index unavailable .*no log tools registered/)
})

test('a cold index still registers, and the first tool call builds it', async t => {
    const env = fixtureCorpus(t)
    useEnv(t, env)
    assert.equal(fs.existsSync(env.indexPath), false)

    const pi = load(t)
    assert.equal(pi.tools.size, 4)

    const list = await call(pi, 'log_list', {})
    assert.equal(list.isError, undefined, list.content[0]?.text)
    assert.match(list.content[0]?.text ?? '', /01a0000a-0000-7000-8000-00000000a001/)
    assert.equal(indexStatus().state, 'ready')
})

test('all four tools answer against the fixture corpus', async t => {
    const env = fixtureCorpus(t)
    useEnv(t, env)
    const pi = load(t)

    const list = await call(pi, 'log_list', {})
    const listText = list.content[0]?.text ?? ''
    assert.equal(list.isError, undefined, listText)
    assert.match(
        listText,
        /^id \| started \| blocks \| maxSeq \| project \| name \| first user$/m
    )
    assert.match(listText, /demo cluster|--dry-run|Add a/)
    assert.match(listText, /\(2 sessions, scope project\)/)

    const search = await call(pi, 'log_search', { query: '--dry-run' })
    const searchText = search.content[0]?.text ?? ''
    assert.equal(search.isError, undefined, searchText)
    assert.match(searchText, /01a0000a-0000-7000-8000-00000000a001 seq=\d+ user /)

    const read = await call(pi, 'log_read', {
        session: '01a0000a-0000-7000-8000-00000000a001',
        fromSeq: 0,
        toSeq: 1,
    })
    const readText = read.content[0]?.text ?? ''
    assert.equal(read.isError, undefined, readText)
    assert.match(readText, /^0\t\{"type":"session"/m)

    // No redaction: the fixture's secret is in the file (line 8) and comes back
    // verbatim, while the index copy of the same block is redacted.
    const secretEntry = await call(pi, 'log_read', {
        session: '01a0000a-0000-7000-8000-00000000a001',
        fromSeq: 8,
        toSeq: 8,
    })
    assert.match(
        secretEntry.content[0]?.text ?? '',
        /^8\t.*sk-fixture0000000000000000000000b/m
    )
    const redacted = await call(pi, 'log_query', {
        sql: "select text from blocks where session = '01a0000a-0000-7000-8000-00000000a001' and seq = 8",
    })
    assert.doesNotMatch(redacted.content[0]?.text ?? '', /sk-fixture0000000000000000000000b/)

    const query = await call(pi, 'log_query', {
        sql: 'select corpus, count(*) as n from sessions group by corpus order by corpus;',
    })
    const queryText = query.content[0]?.text ?? ''
    assert.equal(query.isError, undefined, queryText)
    assert.match(queryText, /^corpus\|n\nsession\|2\nsubagent\|2$/m)
})

test('a warming build is reported through a registered tool', async t => {
    const env = fixtureCorpus(t)
    useEnv(t, env)
    const scratch = scratchIndex(t)
    const pi = fakePi()
    registerLogTools(pi.api, {
        deps: () => ({
            ...logDeps(DEMO),
            db: () => scratch.db,
            ensure: async () => ({
                state: 'warming',
                rebuilt: false,
                elapsedMs: 3,
                build: 'worker',
                progress: { done: 3, total: 9 },
            }),
        }),
    })
    const result = await call(pi, 'log_list', {})
    assert.ok((result.content[0]?.text ?? '').startsWith('index warming (3/9)\n'))
})

test('a failed build is a result-level error carrying its message verbatim', async t => {
    const scratch = scratchIndex(t)
    const pi = fakePi()
    registerLogTools(pi.api, {
        deps: () => ({
            ...testDeps({ db: scratch.db }),
            ensure: async () => ({
                state: 'failed',
                rebuilt: false,
                elapsedMs: 0,
                build: 'none',
                error: 'SQLITE_IOERR: disk I/O error',
            }),
        }),
    })
    for (const tool of ['log_list', 'log_search', 'log_read', 'log_query'] as const) {
        const params =
            tool === 'log_search'
                ? { query: 'x' }
                : tool === 'log_read'
                  ? { session: 'x', fromSeq: 0, toSeq: 0 }
                  : tool === 'log_query'
                    ? { sql: 'select 1' }
                    : {}
        const result = await call(pi, tool, params)
        assert.equal(result.isError, true, tool)
        assert.equal(result.content[0]?.text, 'SQLITE_IOERR: disk I/O error', tool)
    }
})

test('a database deleted under a live session is an error string, not a throw', async t => {
    const env = fixtureCorpus(t)
    useEnv(t, env)
    const pi = load(t)

    const first = await call(pi, 'log_list', {})
    assert.equal(first.isError, undefined, first.content[0]?.text)

    // The store goes away mid-session: the directory is replaced by a file, so the
    // next open cannot even mkdir the store path.
    closeStore()
    const storeDir = path.dirname(env.indexPath)
    fs.rmSync(storeDir, { recursive: true, force: true })
    fs.writeFileSync(storeDir, 'gone')

    const after = await call(pi, 'log_list', { cwd: DEMO })
    assert.equal(after.isError, true)
    assert.match(after.content[0]?.text ?? '', /^log-memory:|ENOTDIR|EEXIST|EISDIR/)
    assert.doesNotMatch(after.content[0]?.text ?? '', /\n {4}at /)

    const query = await call(pi, 'log_query', { sql: 'select 1' })
    assert.equal(query.isError, true)
    assert.doesNotMatch(query.content[0]?.text ?? '', /\n {4}at /)
})

test('a registered tool never throws when the deps factory fails', async () => {
    const pi = fakePi()
    registerLogTools(pi.api, {
        deps: () => {
            throw new Error('store closed under us')
        },
    })
    const result = await call(pi, 'log_list', {})
    assert.equal(result.isError, true)
    assert.equal(result.content[0]?.text, 'log_list: store closed under us')
})
