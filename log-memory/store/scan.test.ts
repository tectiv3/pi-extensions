import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'

import {
    bodyReadCount,
    completeLines,
    defaultSessionsRoot,
    defaultSubagentsRoot,
    encodeProject,
    gitToplevel,
    readSessionFile,
    resetBodyReadCount,
    scanCorpus,
    scanPaths,
    tailHash,
} from './scan.ts'

// `import.meta` is rejected by the repo's CommonJS tsconfig; the node test runner
// hands each test file over as argv[1].
const HERE = path.dirname(path.resolve(process.argv[1] ?? '.'))
const TESTDATA = path.join(HERE, '..', 'testdata')
const SESSIONS = path.join(TESTDATA, 'sessions')
const SUBAGENTS = path.join(TESTDATA, 'subagents')
const DEMO_ID = '01a0000a-0000-7000-8000-00000000a001'
const OTHER_ID = '01a0000a-0000-7000-8000-00000000a002'
const SUBAGENT_HEADER_ID = '01a0000b-1111-7000-8000-00000000b0aa'
const ASYNC_ID = '01a0000c-2222-7000-8000-00000000c0bb'

const noToplevel = () => null

function scratch(t: TestContext): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-scan-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}

function writeSession(root: string, relative: string, lines: unknown[]): string {
    const target = path.join(root, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, lines.map(line => `${JSON.stringify(line)}\n`).join(''))
    return target
}

function header(id: string, cwd: string, extra: Record<string, unknown> = {}): unknown[] {
    return [
        {
            type: 'session',
            version: 3,
            id,
            timestamp: '2026-01-02T03:04:05.000Z',
            cwd,
            ...extra,
        },
    ]
}

function scanFixture() {
    return scanCorpus({
        sessionsRoot: SESSIONS,
        subagentsRoot: SUBAGENTS,
        toplevel: noToplevel,
    })
}

function byId(result: ReturnType<typeof scanCorpus>, id: string) {
    const found = result.sessions.find(record => record.id === id)
    assert.ok(found, `no record for ${id}`)
    return found
}

test('the fixture corpus yields one record per jsonl with header ids and dir tokens', () => {
    const result = scanFixture()
    assert.deepEqual(result.errors, [])
    assert.deepEqual(
        result.sessions.map(record => record.id).sort(),
        [DEMO_ID, OTHER_ID, SUBAGENT_HEADER_ID, ASYNC_ID].sort()
    )

    const demo = byId(result, DEMO_ID)
    assert.equal(demo.corpus, 'session')
    // §4: project is the session-dir token with the `--` wrapping stripped.
    assert.equal(demo.project, 'home-user-code-demo')
    assert.equal(demo.cwd, '/home/user/code/demo')
    assert.equal(demo.name, 'widget dry-run')
    assert.equal(demo.started, '2026-01-02T03:04:05.000Z')
    assert.equal(demo.ended, '2026-01-02T03:12:00.000Z')
    assert.equal(demo.parent, null)
    assert.equal(demo.agent, null)
    assert.equal(demo.toplevel, null)
    assert.ok(demo.bytes > 0)
    assert.equal(demo.mtime, Math.floor(fs.statSync(demo.path).mtimeMs))

    const other = byId(result, OTHER_ID)
    assert.equal(other.project, 'home-user-code-other')
    assert.equal(other.name, null)

    // §5: the header id is not the filename stem, and `.meta.sessionHeaderId` is the
    // authoritative source when it is present.
    const subagent = byId(result, SUBAGENT_HEADER_ID)
    assert.equal(subagent.corpus, 'subagent')
    assert.notEqual(path.basename(subagent.path, '.jsonl'), SUBAGENT_HEADER_ID)
    assert.equal(subagent.parent, DEMO_ID)
    assert.equal(subagent.agent, 'worker')
    // Inherited from the parent session, which is why subagents show up in a project.
    assert.equal(subagent.cwd, '/home/user/code/demo')
    assert.equal(subagent.project, 'home-user-code-demo')

    const async = byId(result, ASYNC_ID)
    assert.equal(async.corpus, 'subagent')
    assert.equal(async.parent, null)
    assert.equal(async.agent, null)
    assert.equal(async.cwd, '/home/user/code/other')
    assert.equal(async.project, 'home-user-code-other')
    assert.ok(async.path.endsWith(path.join('.async', 'transcript.jsonl')))
})

test('orphan metadata is counted, not raised as an error', () => {
    const result = scanFixture()
    assert.equal(result.counts.metaWithoutJsonl, 1)
    assert.equal(result.counts.asyncWithoutJsonl, 1)
    assert.equal(result.counts.skipped, 0)
    assert.deepEqual(
        result.roots.map(root => [path.basename(root.path), root.corpus, root.present]),
        [
            ['sessions', 'session', true],
            ['subagents', 'subagent', true],
        ]
    )
})

test('the sections counter counts system messages with a non-empty sections map', () => {
    // One in the demo session, one in the subagent transcript; the compaction's
    // checkpoint is a system message nested in an entry and is never indexed.
    assert.equal(scanFixture().counts.sections, 2)
})

test('the header id wins over a filename stem that disagrees', () => {
    const result = scanFixture()
    const session = byId(result, DEMO_ID)
    assert.equal(path.basename(session.path).split('_').pop(), `${DEMO_ID}.jsonl`)
})

test('a fork parent path resolves to the parent session id', t => {
    const root = path.join(scratch(t), 'sessions')
    fs.cpSync(SESSIONS, root, { recursive: true })
    const parentFile = path.join(
        root,
        '--home-user-code-demo--',
        '2026-01-02T03-04-05-000Z_01a0000a-0000-7000-8000-00000000a001.jsonl'
    )
    writeSession(root, '--home-user-code-other--/fork.jsonl', [
        {
            type: 'session',
            version: 3,
            id: '01a0000a-0000-7000-8000-00000000a0ff',
            timestamp: '2026-01-04T09:00:00.000Z',
            cwd: '/home/user/code/other',
            parentSession: parentFile,
        },
    ])
    const result = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: SUBAGENTS,
        toplevel: noToplevel,
    })
    assert.deepEqual(result.errors, [])
    const fork = byId(result, '01a0000a-0000-7000-8000-00000000a0ff')
    assert.equal(fork.parent, DEMO_ID)
})

test('a fork parent outside the corpus is null, not a path in an id column', t => {
    const root = path.join(scratch(t), 'sessions')
    writeSession(root, '--tmp--/fork.jsonl', [
        {
            type: 'session',
            version: 3,
            id: '01a0000a-0000-7000-8000-00000000a0fe',
            timestamp: '2026-01-04T09:00:00.000Z',
            cwd: '/tmp',
            parentSession:
                '/nowhere/2026-01-01T00-00-00-000Z_01a0000a-0000-7000-8000-00000000a0fd.jsonl',
        },
    ])
    const result = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: path.join(root, 'absent'),
        toplevel: noToplevel,
    })
    // `/tmp` exists but is not a repository, and the parent file was never scanned.
    assert.equal(result.sessions[0].parent, null)
    assert.equal(result.sessions[0].project, 'tmp')
})

test('an async transcript joins status.json only for the id, and the header wins', t => {
    const root = path.join(scratch(t), 'subagents')
    const withHeader = path.join(root, '01a0000c-0000-7000-8000-00000000c0aa.async')
    const withoutHeader = path.join(root, '01a0000c-0000-7000-8000-00000000c0bb.async')
    for (const dir of [withHeader, withoutHeader]) fs.mkdirSync(dir, { recursive: true })

    writeSession(withHeader, 'transcript.jsonl', [
        ...header('01a0000c-5555-7000-8000-00000000c0aa', '/home/user/code/a'),
    ])
    fs.writeFileSync(
        path.join(withHeader, 'status.json'),
        JSON.stringify({
            runId: '01a0000c-6666-7000-8000-00000000c0aa',
            state: 'completed',
            steps: [],
        })
    )
    // A transcript caught mid-write: no header yet, so the status runId is the id.
    writeSession(withoutHeader, 'transcript.jsonl', [
        {
            type: 'model_change',
            id: 'm1',
            parentId: null,
            timestamp: '2026-01-05T00:00:00.000Z',
        },
    ])
    fs.writeFileSync(
        path.join(withoutHeader, 'status.json'),
        JSON.stringify({
            runId: '01a0000c-6666-7000-8000-00000000c0bb',
            state: 'failed',
            steps: [],
        })
    )

    const result = scanCorpus({
        sessionsRoot: path.join(root, 'absent'),
        subagentsRoot: root,
        toplevel: noToplevel,
    })
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.sessions.map(record => [record.id, record.cwd]).sort(), [
        ['01a0000c-5555-7000-8000-00000000c0aa', '/home/user/code/a'],
        ['01a0000c-6666-7000-8000-00000000c0bb', ''],
    ])
    assert.equal(result.counts.asyncWithoutJsonl, 0)
})

test('a subagent without a parent in the corpus keeps its own header cwd', t => {
    const root = path.join(scratch(t), 'subagents')
    writeSession(root, '01a0000b-0000-7000-8000-00000000b0aa.jsonl', [
        ...header('01a0000b-0000-7000-8000-00000000b0aa', '/home/user/code/orphan'),
        {
            type: 'message',
            id: 'u1',
            parentId: null,
            timestamp: '2026-01-02T04:00:02.000Z',
            message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        },
    ])
    fs.writeFileSync(
        path.join(root, '01a0000b-0000-7000-8000-00000000b0aa.meta'),
        JSON.stringify({
            agent: 'scout',
            parentSessionId: '01a0ffff-0000-7000-8000-00000000ffff',
        })
    )
    const result = scanCorpus({
        sessionsRoot: path.join(root, 'absent'),
        subagentsRoot: root,
        toplevel: noToplevel,
    })
    assert.equal(result.sessions[0].cwd, '/home/user/code/orphan')
    assert.equal(result.sessions[0].project, 'home-user-code-orphan')
    assert.equal(result.sessions[0].agent, 'scout')
})

test('a subagent with no .meta falls back to its first line for the id', t => {
    const root = path.join(scratch(t), 'subagents')
    writeSession(root, '01a0000b-0000-7000-8000-00000000b0ab.jsonl', [
        ...header('01a0000b-3333-7000-8000-00000000b0ab', '/home/user/code/demo'),
    ])
    const result = scanCorpus({
        sessionsRoot: path.join(root, 'absent'),
        subagentsRoot: root,
        toplevel: noToplevel,
    })
    assert.equal(result.sessions[0].id, '01a0000b-3333-7000-8000-00000000b0ab')
    assert.equal(result.sessions[0].parent, null)
})

test('the toplevel resolver is asked once per distinct cwd', t => {
    const root = path.join(scratch(t), 'sessions')
    writeSession(
        root,
        '--home-user-code-a--/one.jsonl',
        header('01a0000a-0000-7000-8000-00000000a001', '/home/user/code/a')
    )
    writeSession(
        root,
        '--home-user-code-a--/two.jsonl',
        header('01a0000a-0000-7000-8000-00000000a002', '/home/user/code/a')
    )
    writeSession(
        root,
        '--home-user-code-b--/three.jsonl',
        header('01a0000a-0000-7000-8000-00000000a003', '/home/user/code/b')
    )
    const seen: string[] = []
    const result = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: path.join(root, 'absent'),
        toplevel: cwd => {
            seen.push(cwd)
            return cwd.endsWith('/a') ? '/home/user/code/a' : null
        },
    })
    assert.deepEqual(seen.sort(), ['/home/user/code/a', '/home/user/code/b'])
    assert.deepEqual(
        result.sessions.map(record => record.toplevel).sort(),
        ['/home/user/code/a', '/home/user/code/a', null].sort()
    )
})

test('a non-repository cwd has no toplevel, a repository cwd has one', t => {
    const root = path.join(scratch(t), 'corpus')
    const cwd = path.join(scratch(t), 'project')
    fs.mkdirSync(cwd)
    writeSession(root, '--home-user-project--/session.jsonl', header(OTHER_ID, cwd))

    const before = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: path.join(root, 'absent'),
        toplevel: gitToplevel,
    })
    assert.equal(before.sessions[0].toplevel, null)

    const git = spawnSync('git', ['init', '--quiet', cwd], { encoding: 'utf8' })
    if (git.error || git.status !== 0) {
        t.diagnostic('git unavailable; repository half of the toplevel test skipped')
        return
    }
    const after = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: path.join(root, 'absent'),
        toplevel: gitToplevel,
    })
    assert.equal(after.sessions[0].toplevel, fs.realpathSync(cwd))
})

test('a cwd that no longer exists still yields a record with a null toplevel', t => {
    const root = path.join(scratch(t), 'corpus')
    const gone = path.join(scratch(t), 'gone')
    writeSession(root, '--home-user-gone--/session.jsonl', header(OTHER_ID, gone))
    const result = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: path.join(root, 'absent'),
        toplevel: gitToplevel,
    })
    assert.equal(result.sessions.length, 1)
    assert.equal(result.sessions[0].cwd, gone)
    assert.equal(result.sessions[0].project, 'home-user-gone')
    assert.equal(result.sessions[0].toplevel, null)
})

test('a session file directly under the root falls back to the encoded cwd', t => {
    const root = path.join(scratch(t), 'corpus')
    writeSession(root, 'stray.jsonl', header(OTHER_ID, '/home/user/code/stray'))
    const result = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: path.join(root, 'absent'),
        toplevel: noToplevel,
    })
    assert.equal(result.sessions[0].project, 'home-user-code-stray')
})

test('a missing corpus root is absent, not a failure', t => {
    const root = path.join(scratch(t), 'nothing-here')
    const result = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: path.join(root, 'nor-here'),
        toplevel: noToplevel,
    })
    assert.deepEqual(result.sessions, [])
    assert.deepEqual(result.errors, [])
    assert.deepEqual(
        result.roots.map(entry => entry.present),
        [false, false]
    )
})

test('an unreadable nested directory is a skip, never a silently empty scan', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-scan-'))
    const root = path.join(dir, 'corpus')
    writeSession(
        root,
        '--home-user-code-a--/readable.jsonl',
        header(OTHER_ID, '/home/user/code/a')
    )
    const locked = path.join(root, '--home-user-code-b--')
    fs.mkdirSync(locked, { recursive: true })
    fs.chmodSync(locked, 0o000)
    // Registered before the cleanup, so `rm -rf` runs on a readable tree.
    t.after(() => fs.chmodSync(locked, 0o755))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

    const result = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: path.join(root, 'absent'),
        toplevel: noToplevel,
    })
    assert.equal(result.sessions.length, 1)
    // A nested unreadable directory hides its files; that is a per-file anomaly,
    // not evidence the corpus is broken, so the index is still buildable.
    assert.deepEqual(result.errors, [])
    assert.equal(result.skipped.length, 1)
    assert.equal(result.skipped[0].path, locked)
    assert.match(result.skipped[0].reason, /EACCES|permission denied/i)
})

test('an unreadable corpus root is fatal, not an empty scan', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-scan-'))
    const root = path.join(dir, 'corpus')
    writeSession(
        root,
        '--home-user-code-a--/session.jsonl',
        header(OTHER_ID, '/home/user/code/a')
    )
    fs.chmodSync(root, 0o000)
    t.after(() => fs.chmodSync(root, 0o755))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

    const result = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: path.join(dir, 'absent'),
        toplevel: noToplevel,
    })
    assert.equal(result.sessions.length, 0)
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0].path, root)
    assert.match(result.errors[0].reason, /EACCES|permission denied/i)
})

test('a session file with no header is skipped, not a failed scan', t => {
    const root = path.join(scratch(t), 'corpus')
    const target = path.join(root, '--tmp--', 'broken.jsonl')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, '{"type":"model_change","id":"m","timestamp":"t"}\n')
    const result = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: path.join(root, 'absent'),
        toplevel: noToplevel,
    })
    assert.deepEqual(result.errors, [])
    assert.equal(result.sessions.length, 0)
    assert.equal(result.skipped.length, 1)
    assert.equal(result.skipped[0].path, target)
    assert.match(result.skipped[0].reason, /no session header/)
})

test('a duplicate session id is a conflict, and the fresher file is kept', t => {
    const root = path.join(scratch(t), 'corpus')
    const older = writeSession(root, '--tmp--/older.jsonl', header(OTHER_ID, '/tmp'))
    const newer = writeSession(root, '--tmp--/newer.jsonl', header(OTHER_ID, '/tmp'))
    fs.utimesSync(older, new Date(1000), new Date(1000))
    fs.utimesSync(newer, new Date(2000), new Date(2000))
    const result = scanCorpus({
        sessionsRoot: root,
        subagentsRoot: path.join(root, 'absent'),
        toplevel: noToplevel,
    })
    assert.equal(result.sessions.length, 1)
    assert.equal(result.sessions[0].path, newer)
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.conflicts, [{ id: OTHER_ID, kept: newer, dropped: older }])
})

test('an unreadable .meta is a skip rather than a wrong id', t => {
    const root = path.join(scratch(t), 'subagents')
    writeSession(root, '01a0000b-0000-7000-8000-00000000b0ac.jsonl', [
        ...header('01a0000b-4444-7000-8000-00000000b0ac', '/tmp'),
    ])
    fs.writeFileSync(
        path.join(root, '01a0000b-0000-7000-8000-00000000b0ac.meta'),
        '{ not json'
    )
    const result = scanCorpus({
        sessionsRoot: path.join(root, 'absent'),
        subagentsRoot: root,
        toplevel: noToplevel,
    })
    assert.deepEqual(result.errors, [])
    // The header still supplies the id, so the session is indexed either way.
    assert.equal(result.sessions.length, 1)
    assert.equal(result.sessions[0].id, '01a0000b-4444-7000-8000-00000000b0ac')
    assert.equal(result.skipped.length, 1)
    assert.match(result.skipped[0].reason, /unreadable subagent metadata/)
})

test('the corpus roots are overridable through the environment', t => {
    const saved = {
        sessions: process.env.LOGMEM_SESSIONS_DIR,
        subagents: process.env.LOGMEM_SUBAGENTS_DIR,
    }
    process.env.LOGMEM_SESSIONS_DIR = SESSIONS
    process.env.LOGMEM_SUBAGENTS_DIR = SUBAGENTS
    t.after(() => {
        if (saved.sessions === undefined) delete process.env.LOGMEM_SESSIONS_DIR
        else process.env.LOGMEM_SESSIONS_DIR = saved.sessions
        if (saved.subagents === undefined) delete process.env.LOGMEM_SUBAGENTS_DIR
        else process.env.LOGMEM_SUBAGENTS_DIR = saved.subagents
    })
    assert.equal(defaultSessionsRoot(), path.resolve(SESSIONS))
    assert.equal(defaultSubagentsRoot(), path.resolve(SUBAGENTS))
    const result = scanCorpus({ toplevel: noToplevel })
    assert.equal(result.sessions.length, 4)
})

test('scanPaths is the stat-only signature of the same file set', () => {
    resetBodyReadCount()
    const paths = scanPaths({
        sessionsRoot: SESSIONS,
        subagentsRoot: SUBAGENTS,
        toplevel: noToplevel,
    })
    // §5.1's whole budget: a warm pass must not open a single corpus file.
    assert.equal(bodyReadCount(), 0)
    assert.deepEqual(paths.errors, [])
    assert.deepEqual(paths.skipped, [])
    assert.equal(paths.counts.metaWithoutJsonl, 1)
    assert.equal(paths.counts.asyncWithoutJsonl, 1)

    const stats = scanCorpus({
        sessionsRoot: SESSIONS,
        subagentsRoot: SUBAGENTS,
        toplevel: noToplevel,
    })
    assert.deepEqual(
        paths.files.map(entry => entry.path).sort(),
        stats.sessions.map(record => record.path).sort()
    )
    for (const entry of paths.files) {
        const info = fs.statSync(entry.path)
        assert.equal(entry.size, info.size, 'size for ' + entry.path)
        assert.equal(entry.mtime, Math.floor(info.mtimeMs), 'mtime for ' + entry.path)
        assert.equal(entry.root, entry.corpus === 'session' ? SESSIONS : SUBAGENTS)
    }
})

test('scanPaths counts a nested unreadable directory as a skip too', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-scan-'))
    const root = path.join(dir, 'corpus')
    writeSession(
        root,
        '--home-user-code-a--/readable.jsonl',
        header(OTHER_ID, '/home/user/code/a')
    )
    const locked = path.join(root, '--home-user-code-b--')
    fs.mkdirSync(locked, { recursive: true })
    fs.chmodSync(locked, 0o000)
    t.after(() => fs.chmodSync(locked, 0o755))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

    const paths = scanPaths({
        sessionsRoot: root,
        subagentsRoot: path.join(root, 'absent'),
        toplevel: noToplevel,
    })
    assert.equal(paths.files.length, 1)
    assert.deepEqual(paths.errors, [])
    assert.equal(paths.skipped.length, 1)
    assert.equal(paths.skipped[0].path, locked)
})

test('readSessionFile reports the cursor a tail pass will resume from', () => {
    const file = path.join(
        SESSIONS,
        '--home-user-code-demo--',
        '2026-01-02T03-04-05-000Z_01a0000a-0000-7000-8000-00000000a001.jsonl'
    )
    const scan = readSessionFile(file)
    const size = fs.statSync(file).size
    assert.equal(scan.entries, 24)
    assert.equal(scan.offset, size)
    assert.match(scan.tailHash, /^[0-9a-f]{40}$/)
    assert.equal(scan.header?.['id'], DEMO_ID)
    assert.equal(scan.name, 'widget dry-run')
    assert.equal(scan.ended, '2026-01-02T03:12:00.000Z')
    assert.equal(scan.sections, 1)
    assert.equal(scan.bytes, size)
})

test('a partial trailing line is not consumed and not counted', () => {
    const buf = Buffer.from('{"a":1}\n{"b":2}\n{"type":"sess', 'utf8')
    const lines = [...completeLines(buf)]
    assert.deepEqual(
        lines.map(line => [line.seq, buf.toString('utf8', line.start, line.end)]),
        [
            [0, '{"a":1}'],
            [1, '{"b":2}'],
        ]
    )
    assert.equal(lines.at(-1)!.end + 1, buf.length - '{"type":"sess'.length)
})

test('tailHash covers the 256 bytes before the offset, and short files hash what exists', () => {
    const buf = Buffer.from(Array.from({ length: 400 }, (_, index) => index % 251))
    assert.equal(tailHash(Buffer.alloc(0), 0), 'da39a3ee5e6b4b0d3255bfef95601890afd80709')
    assert.match(tailHash(buf, 400), /^[0-9a-f]{40}$/)
    assert.notEqual(tailHash(buf, 400), tailHash(buf, 300))
    assert.equal(tailHash(buf, 10), tailHash(buf.subarray(0, 10), 10))
})

test('encodeProject mirrors pi session-dir tokens', () => {
    assert.equal(
        encodeProject('/home/ubuntu/code/pi-extensions'),
        'home-ubuntu-code-pi-extensions'
    )
    assert.equal(encodeProject('/tmp'), 'tmp')
    assert.equal(encodeProject('/'), '')
})
