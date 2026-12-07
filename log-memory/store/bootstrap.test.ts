import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'

import logMemory from '../index.ts'
import { closeStore, ensureIndex } from './db.ts'

// `import.meta` is rejected by the repo's CommonJS tsconfig; the node test runner
// hands each test file over as argv[1].
const HERE = path.dirname(path.resolve(process.argv[1] ?? '.'))
const TESTDATA = path.join(HERE, '..', 'testdata')

interface FakePi {
    commands: Map<string, any>
    hooks: Map<string, any>
    /** Recorded, not rejected: §5.0 is about *whether* anything registers. */
    tools: Map<string, any>
}

function fakePi(): FakePi {
    const commands = new Map<string, any>()
    const hooks = new Map<string, any>()
    const tools = new Map<string, any>()
    return {
        commands,
        hooks,
        tools,
        registerCommand: (name: string, opts: unknown) => commands.set(name, opts),
        registerShortcut: () => {},
        registerTool: (tool: { name: string }) => tools.set(tool.name, tool),
        on: (event: string, handler: unknown) => {
            hooks.set(event, handler)
            return () => {}
        },
    } as unknown as FakePi
}

function fakeCtx(sink: Array<{ message: string; severity: string }>) {
    return {
        cwd: '/home/user/code/demo',
        mode: 'tui',
        hasUI: true,
        sessionManager: { getBranch: () => [] },
        ui: {
            notify: (message: string, severity: string) => sink.push({ message, severity }),
            confirm: async () => false,
            input: async () => undefined,
        },
    }
}

/** Points the store and both corpus roots at scratch locations for the test. */
function useScratch(t: TestContext, options: { sessions?: string; blockers?: boolean } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-bootstrap-'))
    const saved = {
        index: process.env.LOGMEM_INDEX_PATH,
        sessions: process.env.LOGMEM_SESSIONS_DIR,
        subagents: process.env.LOGMEM_SUBAGENTS_DIR,
    }
    t.after(() => {
        closeStore()
        for (const [key, value] of [
            ['LOGMEM_INDEX_PATH', saved.index],
            ['LOGMEM_SESSIONS_DIR', saved.sessions],
            ['LOGMEM_SUBAGENTS_DIR', saved.subagents],
        ] as const) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
        fs.rmSync(dir, { recursive: true, force: true })
    })
    // A file where the store directory should be makes `mkdir -p` fail, which is
    // the only portable way to reach the SQLITE_CANTOPEN path.
    const storeParent = options.blockers === true ? path.join(dir, 'blocked') : dir
    if (options.blockers === true) fs.writeFileSync(storeParent, 'not a directory')
    process.env.LOGMEM_INDEX_PATH = path.join(storeParent, 'log-memory', 'index.db')
    process.env.LOGMEM_SESSIONS_DIR = options.sessions ?? path.join(TESTDATA, 'sessions')
    process.env.LOGMEM_SUBAGENTS_DIR = path.join(TESTDATA, 'subagents')
    return dir
}

test('a cold database is created and /log registers against it', t => {
    useScratch(t)
    const pi = fakePi()
    logMemory(pi as never)

    assert.ok(fs.existsSync(process.env.LOGMEM_INDEX_PATH ?? ''), 'index.db was not created')
    assert.deepEqual([...pi.commands.keys()], ['log'])
    // §7's injection hook is registered here too; it is the only addition since 1a.
    assert.deepEqual([...pi.hooks.keys()].sort(), ['before_agent_start', 'session_start'])
})

test('/log reindex builds the whole index and /log stats reports it', t => {
    useScratch(t)
    const pi = fakePi()
    logMemory(pi as never)
    const log = pi.commands.get('log')
    const sink: Array<{ message: string; severity: string }> = []
    const ctx = fakeCtx(sink)

    return (async () => {
        const cold = await log.handler('stats', ctx)
        assert.equal(cold, undefined)
        assert.equal(sink.length, 1, 'one notification per invocation')
        assert.match(sink[0].message, /sessions 0, blocks 0, pins 0/)
        assert.match(sink[0].message, /system sections 2/)

        await log.handler('reindex', ctx)
        assert.match(sink.at(-1)?.message ?? '', /reindexed 4 sessions, 21 blocks in \d+ ms/)

        await log.handler('stats', ctx)
        const stats = sink.at(-1)?.message ?? ''
        assert.match(stats, /sessions 4, blocks 21, pins 0/)
        assert.match(stats, /corpus sessions: session 2, subagent 2/)
        assert.match(stats, /corpus blocks: session 17, subagent 4/)
        assert.match(stats, /system sections 2/)
        assert.match(stats, /1 \.meta without \.jsonl, 1 \.async without transcript\.jsonl/)
        assert.match(stats, /schema v1/)
        assert.equal(sink.length, 3)
    })()
})

test('an unknown subcommand reports the usage instead of doing anything', async t => {
    useScratch(t)
    const pi = fakePi()
    logMemory(pi as never)
    const sink: Array<{ message: string; severity: string }> = []
    await pi.commands.get('log').handler('', fakeCtx(sink))
    assert.equal(sink.length, 1)
    assert.match(sink[0].message, /usage: \/log stats \| \/log reindex/)
})

test('a failing reindex reports an error string and throws nothing', async t => {
    const scratch = useScratch(t)
    const pi = fakePi()
    logMemory(pi as never)
    const sink: Array<{ message: string; severity: string }> = []
    // A copy of the corpus inside the scratch dir, with the root itself unreadable:
    // the only scan failure §5.4 still treats as fatal.
    const corpus = path.join(scratch, 'locked-corpus')
    fs.cpSync(path.join(TESTDATA, 'sessions'), corpus, { recursive: true })
    process.env.LOGMEM_SESSIONS_DIR = corpus
    fs.chmodSync(corpus, 0o000)
    try {
        await pi.commands.get('log').handler('reindex', fakeCtx(sink))
    } finally {
        fs.chmodSync(corpus, 0o755)
    }
    assert.equal(sink.length, 1)
    assert.equal(sink[0].severity, 'warning')
    assert.match(sink[0].message, /\/log reindex failed: corpus scan incomplete/)
})

test('a nested unreadable directory no longer fails the whole reindex', async t => {
    const scratch = useScratch(t)
    const pi = fakePi()
    logMemory(pi as never)
    const sink: Array<{ message: string; severity: string }> = []
    const corpus = path.join(scratch, 'locked-corpus')
    fs.cpSync(path.join(TESTDATA, 'sessions'), corpus, { recursive: true })
    process.env.LOGMEM_SESSIONS_DIR = corpus
    const locked = path.join(corpus, '--home-user-code-other--')
    fs.chmodSync(locked, 0o000)
    try {
        await pi.commands.get('log').handler('reindex', fakeCtx(sink))
        await pi.commands.get('log').handler('stats', fakeCtx(sink))
    } finally {
        fs.chmodSync(locked, 0o755)
    }
    assert.equal(sink.length, 2)
    assert.equal(sink[0].severity, 'info')
    assert.match(sink[0].message, /reindexed 3 sessions/)
    assert.match(sink[0].message, /1 skipped/)

    const stats = sink.at(-1)?.message ?? ''
    assert.match(stats, /skipped files: 1/)
    assert.match(stats, /home-user-code-other--: .*EACCES|permission denied/i)
})

test('/log stats lists each id conflict and each skipped file with a reason', async t => {
    const scratch = useScratch(t)
    const pi = fakePi()
    logMemory(pi as never)
    const corpus = path.join(scratch, 'sessions')
    fs.cpSync(path.join(TESTDATA, 'sessions'), corpus, { recursive: true })
    process.env.LOGMEM_SESSIONS_DIR = corpus
    process.env.LOGMEM_SUBAGENTS_DIR = path.join(scratch, 'no-subagents')

    const project = path.join(corpus, '--home-user-code-demo--')
    const duplicate = path.join(project, 'duplicate.jsonl')
    const original = path.join(
        project,
        '2026-01-02T03-04-05-000Z_01a0000a-0000-7000-8000-00000000a001.jsonl'
    )
    fs.copyFileSync(original, duplicate)
    fs.utimesSync(duplicate, new Date(), new Date(Date.now() + 60_000))

    const broken = path.join(project, 'broken.jsonl')
    fs.writeFileSync(broken, '{"type":"model_change","id":"m","timestamp":"t"}\n')

    const sink: Array<{ message: string; severity: string }> = []
    await pi.commands.get('log').handler('stats', fakeCtx(sink))
    const stats = sink.at(-1)?.message ?? ''
    assert.match(stats, /session id conflicts: 1/)
    assert.match(stats, new RegExp(`kept ${duplicate}, dropped ${original}`))
    assert.match(stats, /skipped files: 1/)
    assert.match(stats, /broken\.jsonl: no session header/)
})

test('an unopenable database registers nothing and warns exactly once from session_start', t => {
    useScratch(t, { blockers: true })
    const pi = fakePi()
    logMemory(pi as never)

    assert.equal(pi.commands.size, 0, 'a command registered without a database')
    assert.equal(pi.tools.size, 0, 'a tool registered without a database')
    assert.deepEqual([...pi.hooks.keys()], ['session_start'])

    const warn = pi.hooks.get('session_start')
    const sink: Array<{ message: string; severity: string }> = []
    warn({ type: 'session_start', reason: 'startup' }, fakeCtx(sink))
    warn({ type: 'session_start', reason: 'reload' }, fakeCtx(sink))
    warn({ type: 'session_start', reason: 'new' }, fakeCtx(sink))
    assert.equal(sink.length, 1, 'the warning must not repeat on every session_start')
    assert.equal(sink[0].severity, 'warning')
    assert.match(sink[0].message, /index unavailable/)
    // Registration is asserted structurally above: the warning's wording is the
    // host's business, the fact that nothing registered is the contract (§5.6).
})

test('a working database stays silent on session_start', async t => {
    useScratch(t)
    const pi = fakePi()
    logMemory(pi as never)
    const sink: Array<{ message: string; severity: string }> = []
    pi.hooks.get('session_start')({ type: 'session_start', reason: 'startup' }, fakeCtx(sink))
    // §5.2 starts the cold build from this hook; joining it keeps the assertions
    // and the scratch-directory cleanup deterministic.
    assert.equal((await ensureIndex()).state, 'ready')
    assert.deepEqual(sink, [])
})
