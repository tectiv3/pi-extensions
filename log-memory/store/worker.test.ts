import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { Worker } from 'node:worker_threads'

import { openIndex } from './schema.ts'
import {
    runBuildInWorker,
    resolveWorkerPath,
    WorkerUnavailableError,
    type BuildJob,
    type BuildProgress,
} from './worker.ts'

// `import.meta` is rejected by the repo's CommonJS tsconfig; the node test runner
// hands each test file over as argv[1].
const HERE = path.dirname(path.resolve(process.argv[1] ?? '.'))
const TESTDATA = path.join(HERE, '..', 'testdata')
/** The worker entry, named explicitly: the test runner has no `__filename`. */
const WORKER = path.join(HERE, 'worker.ts')

interface Scratch {
    dir: string
    indexPath: string
    job: BuildJob
}

function scratch(t: TestContext): Scratch {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-worker-'))
    const sessions = path.join(dir, 'sessions')
    const subagents = path.join(dir, 'subagents')
    fs.cpSync(path.join(TESTDATA, 'sessions'), sessions, { recursive: true })
    fs.cpSync(path.join(TESTDATA, 'subagents'), subagents, { recursive: true })
    const indexPath = path.join(dir, 'index', 'index.db')
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return {
        dir,
        indexPath,
        job: { indexPath, sessionsRoot: sessions, subagentsRoot: subagents },
    }
}

function count(db: DatabaseSync, sql: string): number {
    return Number(db.prepare(sql).get()?.['n'] ?? 0)
}

function rowsAt(indexPath: string): { sessions: number; blocks: number } {
    const db = openIndex(indexPath)
    try {
        return {
            sessions: count(db, 'select count(*) as n from sessions'),
            blocks: count(db, 'select count(*) as n from blocks'),
        }
    } finally {
        db.close()
    }
}

test('the worker builds the corpus and reports monotonic per-file progress', async t => {
    const s = scratch(t)
    const seen: BuildProgress[] = []
    const result = await runBuildInWorker({
        job: s.job,
        workerPath: WORKER,
        onProgress: progress => seen.push({ ...progress }),
    })

    assert.equal(result.sessions, 4)
    assert.equal(result.blocks, 21)
    // One counter before the loop and one per file: `index warming (n/total)`.
    assert.deepEqual(
        seen.map(progress => progress.done),
        [0, 1, 2, 3, 4]
    )
    assert.ok(
        seen.every(progress => progress.total === 4),
        `total moved: ${JSON.stringify(seen)}`
    )
    for (let index = 1; index < seen.length; index += 1) {
        assert.ok(seen[index].done >= seen[index - 1].done, 'progress went backwards')
    }
    assert.deepEqual(rowsAt(s.indexPath), { sessions: 4, blocks: 21 })
})

test('the worker holds no row writer of its own', () => {
    const source = fs.readFileSync(WORKER, 'utf8')
    // Exactly one writer of the §4 row shape: the copy reimplemented
    // `rebuild.ts`'s loop and the two had to stay in step by hand.
    assert.ok(!/insert\s+(or\s+ignore\s+)?into/i.test(source), 'worker.ts writes rows itself')
    assert.ok(!/fileRows/.test(source), 'worker.ts still parses files itself')
    // It drives the rebuild instead.
    assert.match(source, /rebuildIndex\(db, options,/)
})

test('the main thread keeps running while the worker builds', async t => {
    const s = scratch(t)
    let ticks = 0
    const timer = setInterval(() => {
        ticks += 1
    }, 2)
    const samples: number[] = []
    try {
        await runBuildInWorker({
            job: s.job,
            workerPath: WORKER,
            // The callback runs on this thread while the build is in flight, so a
            // blocked main thread would show the same tick count at every sample.
            onProgress: () => samples.push(ticks),
        })
    } finally {
        clearInterval(timer)
    }
    assert.ok(samples.length > 0)
    assert.ok(samples[0] > 0, 'the event loop never ticked while the worker started')
})

test('a fatal scan error comes back as a build error, not a crash', async t => {
    const s = scratch(t)
    // A root that cannot be listed is §5.4's only fatal scan error.
    const root = path.join(s.dir, 'sessions')
    fs.chmodSync(root, 0o000)
    try {
        await assert.rejects(
            runBuildInWorker({ job: s.job, workerPath: WORKER }),
            (error: unknown) => {
                assert.ok(error instanceof Error)
                assert.ok(!(error instanceof WorkerUnavailableError))
                assert.match(error.message, /corpus scan incomplete/)
                return true
            }
        )
    } finally {
        fs.chmodSync(root, 0o755)
    }
})

test('a worker factory that throws reports the worker as unavailable', async t => {
    const s = scratch(t)
    await assert.rejects(
        runBuildInWorker({
            job: s.job,
            workerPath: WORKER,
            workerFactory: () => {
                throw new Error('threads are not available')
            },
        }),
        WorkerUnavailableError
    )
})

test('a worker entry that does not load reports the worker as unavailable', async t => {
    const s = scratch(t)
    await assert.rejects(
        runBuildInWorker({ job: s.job, workerPath: path.join(HERE, 'missing-worker.ts') }),
        WorkerUnavailableError
    )
    assert.ok(
        !fs.existsSync(s.indexPath),
        'an unavailable worker must not have built anything'
    )
})

test('the loader anchor is a real file when it exists at all', () => {
    const anchor = resolveWorkerPath()
    // jiti (pi's loader) provides `__filename`; Node's native ESM runner does not.
    if (anchor !== undefined) assert.ok(fs.existsSync(anchor))
})

test('a lock held by another writer delays the build instead of failing it', async t => {
    const s = scratch(t)
    const blocker = openIndex(s.indexPath)
    blocker.exec('begin immediate')
    const release = setTimeout(() => {
        try {
            blocker.exec('rollback')
        } catch {}
    }, 500)

    try {
        const result = await runBuildInWorker({ job: s.job, workerPath: WORKER })
        assert.equal(result.blocks, 21)
    } finally {
        clearTimeout(release)
        try {
            blocker.exec('rollback')
        } catch {}
        blocker.close()
    }
    assert.deepEqual(rowsAt(s.indexPath), { sessions: 4, blocks: 21 })
})

test('a build that fails mid-transaction leaves the previous index in place', async t => {
    const s = scratch(t)
    await runBuildInWorker({ job: s.job, workerPath: WORKER })
    assert.deepEqual(rowsAt(s.indexPath), { sessions: 4, blocks: 21 })

    // A trigger that aborts every block insert: the build gets past its deletes
    // and then fails, which is the crash the single transaction has to survive.
    const db = openIndex(s.indexPath)
    try {
        db.exec(
            "create trigger blocks_boom before insert on blocks begin select raise(abort, 'boom'); end;"
        )
    } finally {
        db.close()
    }

    await assert.rejects(runBuildInWorker({ job: s.job, workerPath: WORKER }), /boom/)
    // Rolled back to the committed snapshot, not left half-empty.
    assert.deepEqual(rowsAt(s.indexPath), { sessions: 4, blocks: 21 })
})

test('the watchdog terminates a worker that never reports and rejects with a plain error', async t => {
    const s = scratch(t)
    // Starts, reports nothing and never exits: no `done`, no `error`, no `exit`.
    const stuck = () => new Worker('setInterval(() => {}, 1000)', { eval: true })
    const started = Date.now()
    let captured: Worker | undefined

    await assert.rejects(
        runBuildInWorker({
            job: s.job,
            workerPath: WORKER,
            timeoutMs: 200,
            workerFactory: () => {
                captured = stuck()
                return captured
            },
        }),
        (error: unknown) => {
            assert.ok(error instanceof Error)
            // A `WorkerUnavailableError` here would send db.ts to the synchronous
            // rebuild on the main thread, i.e. the hang this watchdog exists to stop.
            assert.ok(!(error instanceof WorkerUnavailableError))
            assert.match(error.message, /timed out after 200 ms/)
            return true
        }
    )
    assert.ok(Date.now() - started < 5000, 'the watchdog did not fire')
    // Terminated, not merely abandoned: a live worker keeps the process alive.
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(captured?.threadId, -1)

    // Nothing was written, so the next build is the same idempotent rebuild.
    assert.ok(!fs.existsSync(s.indexPath) || rowsAt(s.indexPath).blocks === 0)
    const result = await runBuildInWorker({ job: s.job, workerPath: WORKER })
    assert.equal(result.blocks, 21)
    assert.deepEqual(rowsAt(s.indexPath), { sessions: 4, blocks: 21 })
})
