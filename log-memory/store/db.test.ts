import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { Worker } from 'node:worker_threads'

import {
    BUSY_MESSAGE,
    OPEN_RETRY_MS,
    closeStore,
    ensureIndex,
    getDb,
    indexStatus,
    isBusyScanError,
    openStore,
} from './db.ts'
import { openIndex } from './schema.ts'
import type { WorkerFactory } from './worker.ts'

// `import.meta` is rejected by the repo's CommonJS tsconfig; the node test runner
// hands each test file over as argv[1].
const HERE = path.dirname(path.resolve(process.argv[1] ?? '.'))
const TESTDATA = path.join(HERE, '..', 'testdata')
/**
 * `__filename` is absent under the node test runner (native ESM), so `db.ts`'s
 * default worker anchor only exists inside pi's jiti loader. Every worker test
 * here injects the entry, and the tests that inject nothing exercise the §5.2
 * synchronous fallback that the same absence produces.
 */
const WORKER = path.join(HERE, 'worker.ts')

interface Scratch {
    dir: string
    sessions: string
    subagents: string
    indexPath: string
}

/** Fixture corpus + a throwaway index, both redirected through the env seams. */
function scratch(t: TestContext): Scratch {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-db-'))
    const sessions = path.join(dir, 'sessions')
    const subagents = path.join(dir, 'subagents')
    fs.cpSync(path.join(TESTDATA, 'sessions'), sessions, { recursive: true })
    fs.cpSync(path.join(TESTDATA, 'subagents'), subagents, { recursive: true })
    const indexPath = path.join(dir, 'index', 'index.db')
    const saved = {
        index: process.env.LOGMEM_INDEX_PATH,
        sessions: process.env.LOGMEM_SESSIONS_DIR,
        subagents: process.env.LOGMEM_SUBAGENTS_DIR,
    }
    process.env.LOGMEM_INDEX_PATH = indexPath
    process.env.LOGMEM_SESSIONS_DIR = sessions
    process.env.LOGMEM_SUBAGENTS_DIR = subagents
    closeStore()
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
    return { dir, sessions, subagents, indexPath }
}

function count(db: DatabaseSync, sql: string): number {
    return Number(db.prepare(sql).get()?.['n'] ?? 0)
}

function userVersion(db: DatabaseSync): number {
    return Number(db.prepare('pragma user_version').get()?.['user_version'] ?? 0)
}

function demoDir(sessions: string): string {
    return path.join(sessions, '--home-user-code-demo--')
}

/** A second session file in the demo project: one header, one user block. */
function writeSession(file: string, id: string, text: string): void {
    const stamp = '2026-01-03T04:05:06.000Z'
    const lines = [
        { type: 'session', version: 3, id, timestamp: stamp, cwd: '/home/user/code/demo' },
        {
            type: 'message',
            id: `${id}-m1`,
            parentId: null,
            timestamp: stamp,
            message: { role: 'user', content: [{ type: 'text', text }] },
        },
    ]
    fs.writeFileSync(file, lines.map(line => `${JSON.stringify(line)}\n`).join(''))
}

test('a cold index is built in a worker and reports the §4 counts', async t => {
    const scratchDir = scratch(t)
    const status = await ensureIndex({ workerPath: WORKER })

    assert.equal(status.state, 'ready')
    assert.equal(status.rebuilt, true)
    assert.equal(status.build, 'worker')
    assert.equal(status.rebuild?.sessions, 4)
    assert.equal(status.rebuild?.blocks, 21)
    // A blocking build cannot report progress; a worker build settles without one.
    assert.equal(status.progress, undefined)
    assert.ok(fs.existsSync(scratchDir.indexPath))

    const db = getDb()
    assert.ok(db !== undefined)
    assert.equal(count(db, 'select count(*) as n from sessions'), 4)
    assert.equal(count(db, 'select count(*) as n from blocks'), 21)
    assert.equal(userVersion(db), 1)
})

test('a new session file costs one warm pass, never a rebuild', async t => {
    const scratchDir = scratch(t)
    await ensureIndex({ workerPath: WORKER })
    writeSession(
        path.join(demoDir(scratchDir.sessions), '2026-01-03T04-05-06-000Z_new.jsonl'),
        '01a0000f-0000-7000-8000-00000000f001',
        'a brand new session'
    )

    const status = await ensureIndex({ workerPath: WORKER })
    assert.equal(status.state, 'ready')
    assert.equal(status.rebuilt, false)
    assert.equal(status.build, 'none')
    assert.equal(status.warm?.files, 5, 'every corpus file was stat-ed exactly once')
    assert.equal(status.warm?.changed, 1, 'only the new file was consumed')
    assert.equal(status.warm?.removed, 0)

    const db = getDb()
    assert.ok(db !== undefined)
    assert.equal(count(db, 'select count(*) as n from sessions'), 5)
    assert.equal(count(db, 'select count(*) as n from blocks'), 22)

    // One pass means the second one has nothing left to do.
    const again = await ensureIndex({ workerPath: WORKER })
    assert.equal(again.rebuilt, false)
    assert.equal(again.warm?.changed, 0)
})

test('a user_version mismatch rebuilds the index in place', async t => {
    const scratchDir = scratch(t)
    await ensureIndex({ workerPath: WORKER })
    const db = getDb()
    assert.ok(db !== undefined)
    const before = fs.statSync(scratchDir.indexPath)
    db.exec('pragma user_version = 99')

    const status = await ensureIndex({ workerPath: WORKER })
    assert.equal(status.rebuilt, true, 'a version mismatch is a §5.2 rebuild trigger')
    assert.equal(status.rebuild?.sessions, 4)

    const rebuilt = getDb()
    assert.ok(rebuilt !== undefined)
    assert.equal(userVersion(rebuilt), 1)
    assert.equal(count(rebuilt, 'select count(*) as n from sessions'), 4)
    // In place: no file swap, so a stale `-wal` can never be replayed over a new
    // database (§4).
    assert.equal(fs.statSync(scratchDir.indexPath).ino, before.ino)
})

test('two concurrent ensureIndex calls produce exactly one rebuild', async t => {
    scratch(t)
    let created = 0
    const workerFactory: WorkerFactory = (data, file) => {
        created += 1
        return new Worker(file, { workerData: data })
    }
    const [first, second] = await Promise.all([
        ensureIndex({ workerPath: WORKER, workerFactory }),
        ensureIndex({ workerPath: WORKER, workerFactory }),
    ])

    assert.equal(created, 1, 'the second call started a second worker')
    assert.equal(first, second, 'the joined call returned a different status object')
    assert.equal(first.rebuilt, true)
    assert.equal(first.rebuild?.blocks, 21)
})

test('a concurrent reindex queues behind a warm pass instead of racing it', async t => {
    const scratchDir = scratch(t)
    await ensureIndex({ workerPath: WORKER })
    writeSession(
        path.join(demoDir(scratchDir.sessions), '2026-01-03T04-05-06-000Z_queued.jsonl'),
        '01a0000f-0000-7000-8000-00000000f002',
        'queued behind the warm pass'
    )

    // Started in the same tick: the warm pass is still in flight when the
    // reindex arrives, so the reindex is one queued follow-up, not a second run.
    const warm = ensureIndex({ workerPath: WORKER })
    const reindex = ensureIndex({ reindex: true, workerPath: WORKER })
    const [warmStatus, reindexStatus] = await Promise.all([warm, reindex])

    assert.equal(warmStatus.rebuilt, false)
    assert.equal(reindexStatus.rebuilt, true)
    assert.equal(reindexStatus.rebuild?.sessions, 5)
    assert.equal(reindexStatus.rebuild?.blocks, 22)
})

test('a second process building at the same time converges instead of doubling', async t => {
    const scratchDir = scratch(t)
    const script = path.join(scratchDir.dir, 'child.ts')
    const dbModule = path.join(HERE, 'db.ts')
    fs.writeFileSync(
        script,
        [
            `import { closeStore, ensureIndex } from ${JSON.stringify(dbModule)}`,
            `const status = await ensureIndex({ workerPath: ${JSON.stringify(WORKER)} })`,
            'closeStore()',
            'console.log(JSON.stringify({',
            '  state: status.state, rebuilt: status.rebuilt, build: status.build,',
            '  sessions: status.rebuild?.sessions, blocks: status.rebuild?.blocks,',
            '  error: status.error,',
            '}))',
            '',
        ].join('\n')
    )

    const child = spawn(
        process.execPath,
        ['--experimental-strip-types', '--no-warnings', script],
        {
            env: { ...process.env },
            stdio: ['ignore', 'pipe', 'pipe'],
        }
    )
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', chunk => (out += String(chunk)))
    child.stderr.setEncoding('utf8').on('data', chunk => (err += String(chunk)))
    const exited = new Promise<number | null>(resolve =>
        child.on('exit', code => resolve(code))
    )

    const mine = await ensureIndex({ workerPath: WORKER })
    const code = await exited

    assert.equal(code, 0, `child failed: ${err}`)
    const theirs = JSON.parse(out.trim().split('\n').at(-1) ?? '{}')
    assert.equal(mine.state, 'ready')
    assert.equal(theirs.state, 'ready', `child status: ${out}`)
    // Whichever process rebuilt (or both, serially), the rows are the corpus's,
    // not the corpus twice over: the rebuild is a delete-then-insert.
    const db = getDb()
    assert.ok(db !== undefined)
    assert.equal(count(db, 'select count(*) as n from sessions'), 4)
    assert.equal(count(db, 'select count(*) as n from blocks'), 21)
    assert.ok(theirs.rebuilt === false || theirs.sessions === 4)
})

test('a warm pass that cannot get the write lock returns the busy string', async t => {
    const scratchDir = scratch(t)
    await ensureIndex({ workerPath: WORKER })
    fs.appendFileSync(
        path.join(
            demoDir(scratchDir.sessions),
            '2026-01-02T03-04-05-000Z_01a0000a-0000-7000-8000-00000000a001.jsonl'
        ),
        `${JSON.stringify({
            type: 'message',
            id: 'extra-1',
            parentId: null,
            timestamp: '2026-01-02T03:04:06.000Z',
            message: { role: 'user', content: [{ type: 'text', text: 'appended later' }] },
        })}\n`
    )

    // Another process holding the write lock is exactly §5.7's case.
    const blocker = openIndex(scratchDir.indexPath)
    blocker.exec('begin immediate')
    let status
    try {
        status = await ensureIndex({ workerPath: WORKER, busyTimeoutMs: 150 })
    } finally {
        blocker.exec('rollback')
        blocker.close()
    }

    assert.equal(status.state, 'failed')
    assert.equal(status.error, BUSY_MESSAGE)
    assert.equal(status.rebuilt, false)

    // The retry the message asks for converges.
    const retried = await ensureIndex({ workerPath: WORKER })
    assert.equal(retried.state, 'ready')
    assert.equal(retried.warm?.changed, 1)
})

test('a busy scan error is classified by its code, not by its wording', () => {
    // Tagged where the `errcode` still existed: the code decides, whatever the
    // text happens to say (§5.7).
    assert.equal(isBusyScanError({ path: 'p.jsonl', reason: 'locked', code: 'busy' }), true)
    // Untagged errors from another site still fall back to the message.
    assert.equal(isBusyScanError({ path: 'p.jsonl', reason: 'database is locked' }), true)
    assert.equal(
        isBusyScanError({ path: 'p.jsonl', reason: 'database table is locked' }),
        true
    )
    // Everything else is a plain per-file failure, not a retry.
    assert.equal(
        isBusyScanError({ path: 'p.jsonl', reason: 'EACCES: permission denied' }),
        false
    )
    assert.equal(isBusyScanError({ path: 'p.jsonl', reason: 'the file is busy' }), false)
})

test('a worker that cannot start falls back to the synchronous build', async t => {
    scratch(t)
    const status = await ensureIndex({
        workerPath: WORKER,
        workerFactory: () => {
            throw new Error('no worker threads here')
        },
    })

    assert.equal(status.state, 'ready')
    assert.equal(status.build, 'sync')
    assert.equal(status.rebuilt, true)
    assert.equal(status.rebuild?.blocks, 21)
    assert.equal(status.progress, undefined, 'a blocking build reports no progress')

    const db = getDb()
    assert.ok(db !== undefined)
    assert.equal(count(db, 'select count(*) as n from blocks'), 21)
})

test('a worker entry that does not load also falls back to the sync build', async t => {
    scratch(t)
    const status = await ensureIndex({ workerPath: path.join(HERE, 'no-such-worker.ts') })
    assert.equal(status.state, 'ready')
    assert.equal(status.build, 'sync')
    assert.equal(status.rebuild?.blocks, 21)
})

test('without a worker anchor the build runs synchronously on the call', async t => {
    scratch(t)
    // The node test runner has no `__filename`, which is the same condition pi's
    // jiti loader does *not* have: there the worker path resolves.
    const status = await ensureIndex()
    assert.equal(status.build, 'sync')
    assert.equal(status.state, 'ready')
    assert.equal(status.rebuild?.blocks, 21)
})

test('a rebuild that loses the lock retries and converges', async t => {
    const scratchDir = scratch(t)
    // The store handle has to exist before the lock is taken: `openIndex` runs DDL,
    // and a cold open on this thread would wait for the lock synchronously, which
    // is the one blocking path §5.0 already owns.
    await ensureIndex({ workerPath: WORKER })

    // Held longer than the worker's own `busy_timeout`, so its first attempt is
    // defeated by the lock and the whole rebuild has to restart (§5.7).
    const blocker = openIndex(scratchDir.indexPath)
    blocker.exec('begin immediate')
    const release = setTimeout(() => {
        try {
            blocker.exec('rollback')
        } catch {}
    }, 5400)

    // A restart begins by posting `done: 0` again, so two of those is one lost
    // attempt plus the attempt that won.
    let starts = 0
    const workerFactory: WorkerFactory = (data, file) => {
        const worker = new Worker(file, { workerData: data })
        worker.on('message', (message: { type?: string; done?: number }) => {
            if (message?.type === 'progress' && message.done === 0) starts += 1
        })
        return worker
    }

    try {
        const status = await ensureIndex({ reindex: true, workerPath: WORKER, workerFactory })
        assert.equal(status.state, 'ready')
        assert.equal(status.rebuilt, true)
        assert.equal(status.build, 'worker')
        assert.equal(status.rebuild?.blocks, 21)
        assert.ok(starts >= 2, `the rebuild was not restarted after the lost lock (${starts})`)
    } finally {
        clearTimeout(release)
        try {
            blocker.exec('rollback')
        } catch {}
        blocker.close()
    }

    const db = getDb()
    assert.ok(db !== undefined)
    assert.equal(count(db, 'select count(*) as n from sessions'), 4)
    assert.equal(count(db, 'select count(*) as n from blocks'), 21)
})

test('a database deleted mid-session is reopened and rebuilt', async t => {
    const scratchDir = scratch(t)
    await ensureIndex({ workerPath: WORKER })
    // A live handle keeps serving an unlinked inode, so a delete is invisible to
    // it — and every later process would see no index at all.
    for (const file of [
        scratchDir.indexPath,
        `${scratchDir.indexPath}-wal`,
        `${scratchDir.indexPath}-shm`,
    ]) {
        fs.rmSync(file, { force: true })
    }

    const status = await ensureIndex({ workerPath: WORKER })
    assert.equal(status.state, 'ready')
    assert.equal(status.rebuilt, true)
    assert.ok(fs.existsSync(scratchDir.indexPath))
    const db = getDb()
    assert.ok(db !== undefined)
    assert.equal(count(db, 'select count(*) as n from blocks'), 21)
})

test('a database deleted in an unwritable directory returns an error string', async t => {
    const scratchDir = scratch(t)
    await ensureIndex({ workerPath: WORKER })
    fs.rmSync(path.dirname(scratchDir.indexPath), { recursive: true, force: true })
    fs.chmodSync(scratchDir.dir, 0o500)
    let status
    try {
        status = await ensureIndex({ workerPath: WORKER })
    } finally {
        fs.chmodSync(scratchDir.dir, 0o700)
    }

    assert.equal(status.state, 'failed')
    assert.equal(status.rebuilt, false)
    assert.ok(status.error !== undefined && status.error.length > 0, 'no error string')
    // §5.6: the failure is a value, not a rejection. A second call stays a value.
    const again = await ensureIndex({ workerPath: WORKER })
    assert.equal(again.state, 'failed')
    assert.ok(again.error !== undefined)
})

test('an unopenable store reports the open error instead of throwing', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-db-blocked-'))
    const saved = process.env.LOGMEM_INDEX_PATH
    fs.writeFileSync(path.join(dir, 'blocked'), 'not a directory')
    process.env.LOGMEM_INDEX_PATH = path.join(dir, 'blocked', 'index.db')
    closeStore()
    t.after(() => {
        closeStore()
        if (saved === undefined) delete process.env.LOGMEM_INDEX_PATH
        else process.env.LOGMEM_INDEX_PATH = saved
        fs.rmSync(dir, { recursive: true, force: true })
    })

    const opened = openStore()
    assert.equal(opened.db, undefined)
    assert.ok(opened.error !== undefined)

    const status = await ensureIndex()
    assert.equal(status.state, 'failed')
    assert.ok(status.error !== undefined && status.error.length > 0)
})

test('indexStatus reports warming during a run and the settled status after it', async t => {
    scratch(t)
    const pending = ensureIndex({ workerPath: WORKER })
    const during = indexStatus()
    assert.equal(during.state, 'warming')
    assert.equal(during.progress, undefined, 'no counter before the worker posts one')

    const settled = await pending
    assert.equal(settled.state, 'ready')
    const after = indexStatus()
    assert.equal(after.state, 'ready')
    assert.equal(after.rebuilt, true)
    assert.equal(after.progress, undefined)
})

test('a non-waiting call answers warming and the run still settles', async t => {
    scratch(t)
    // What a hook or a tool entry point needs: start the build, do not sit on it.
    const early = await ensureIndex({ workerPath: WORKER, wait: false })
    assert.equal(early.state, 'warming')
    assert.equal(early.rebuilt, false)

    const settled = await ensureIndex({ workerPath: WORKER })
    assert.equal(settled.state, 'ready')
    assert.equal(settled.rebuilt, true)
    assert.equal(indexStatus().state, 'ready')
})

test('a failed open is retried on a later call instead of disabling the store', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-db-retry-'))
    const blocked = path.join(dir, 'blocked')
    fs.writeFileSync(blocked, 'not a directory')
    const saved = process.env.LOGMEM_INDEX_PATH
    process.env.LOGMEM_INDEX_PATH = path.join(blocked, 'index.db')
    closeStore()
    t.after(() => {
        closeStore()
        if (saved === undefined) delete process.env.LOGMEM_INDEX_PATH
        else process.env.LOGMEM_INDEX_PATH = saved
        fs.rmSync(dir, { recursive: true, force: true })
    })

    const first = openStore()
    assert.equal(first.db, undefined)
    assert.ok(first.error !== undefined)
    // Inside the retry window the same failure is remembered, not re-attempted.
    assert.equal(openStore().db, undefined)

    // The condition was transient: the path is usable again.
    fs.rmSync(blocked)
    fs.mkdirSync(blocked, { recursive: true })
    await new Promise(resolve => setTimeout(resolve, OPEN_RETRY_MS + 50))

    const later = openStore()
    assert.ok(later.db !== undefined, `a failed open was never retried (${later.error})`)
    assert.equal(later.error, undefined)
    assert.ok(later.db?.prepare('select count(*) as n from sessions'))
})

test('a worker build that never settles fails within the watchdog and the next call succeeds', async t => {
    scratch(t)
    // A worker that starts, reports nothing and never exits: no `done`, no `error`,
    // no `exit`. Without a watchdog this is a log_* call that never returns.
    const stuck: WorkerFactory = () =>
        new Worker('setInterval(() => {}, 1000)', { eval: true })

    const started = Date.now()
    const status = await ensureIndex({
        workerPath: WORKER,
        workerFactory: stuck,
        watchdogMs: 150,
    })
    const elapsed = Date.now() - started

    // §5.6: an error string, not a throw, and **not** the synchronous fallback —
    // a `build: 'sync'` here would have blocked the main thread for the whole build.
    assert.equal(status.state, 'failed')
    assert.equal(status.build, 'none')
    assert.ok(status.error !== undefined)
    assert.match(status.error, /timed out after 150 ms/)
    assert.ok(elapsed < 5000, `the watchdog did not fire (${elapsed} ms)`)
    // Nothing is left claiming the index is warming.
    assert.equal(indexStatus().state, 'failed')

    // The single-flight slot was released, so a later call can still build.
    const later = await ensureIndex({ workerPath: WORKER })
    assert.equal(later.state, 'ready')
    assert.equal(later.rebuilt, true)
    assert.equal(later.rebuild?.blocks, 21)
})

test('an empty corpus rebuilds once, not on every call', async t => {
    const scratchDir = scratch(t)
    // A corpus that indexes zero sessions: the §5.2 cold trigger (`sessions` is
    // empty) would stay true forever.
    fs.rmSync(scratchDir.sessions, { recursive: true, force: true })
    fs.rmSync(scratchDir.subagents, { recursive: true, force: true })
    fs.mkdirSync(scratchDir.sessions, { recursive: true })
    fs.mkdirSync(scratchDir.subagents, { recursive: true })

    const first = await ensureIndex({ workerPath: WORKER })
    assert.equal(first.rebuilt, true)
    assert.equal(first.rebuild?.sessions, 0)

    for (const pass of [2, 3]) {
        const status = await ensureIndex({ workerPath: WORKER })
        assert.equal(status.rebuilt, false, `call ${pass} rebuilt an empty corpus again`)
        assert.equal(status.build, 'none')
        assert.ok(status.warm, `call ${pass} did not run a warm pass`)
        assert.equal(status.warm?.files, 0)
    }
})
