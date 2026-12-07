/**
 * The production pin reader: it builds the block from the pin files (§8.1) and
 * syncs the `pins` table as a side effect, in `defer` mode. These tests use a real
 * scratch database with the §4 schema and real `.serena/memories` trees, because
 * the thing under test is the two-root scan and its tier split.
 */

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'

import { count, scratchIndex, tempDir, testDeps } from '../tools/testkit.ts'
import { openIndex } from '../store/schema.ts'
import { pinIndexReader, readPinsWith } from './reader.ts'

interface Tree {
    sharedRoot: string
    project: string
    globalMemories: string
    projectMemories: string
}

/** A shared root with a global memories tree and a project toplevel with its own. */
function pinTree(t: TestContext): Tree {
    const root = tempDir(t, 'logmem-pins-')
    const sharedRoot = path.join(root, 'shared')
    const project = path.join(root, 'project')
    const globalMemories = path.join(sharedRoot, '.serena', 'memories')
    const projectMemories = path.join(project, '.serena', 'memories')
    fs.mkdirSync(path.join(globalMemories, 'reference'), { recursive: true })
    fs.mkdirSync(path.join(projectMemories, 'notes'), { recursive: true })
    return { sharedRoot, project, globalMemories, projectMemories }
}

function writePin(dir: string, relative: string, body: string): void {
    const file = path.join(dir, `${relative}.md`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, body)
}

function busyTimeout(db: { prepare(sql: string): { get(): unknown } }): number {
    const row = db.prepare('pragma busy_timeout').get() as { timeout?: number } | undefined
    return Number(row?.timeout ?? -1)
}

test('project pins come first, global second, each by key', t => {
    const tree = pinTree(t)
    writePin(tree.projectMemories, 'notes/zeta', '# Zeta\n\nproject body')
    writePin(tree.projectMemories, 'notes/alpha', '# Alpha\nproject body')
    writePin(tree.globalMemories, 'reference/pi5', '# pi5 — Raspberry Pi 5\nbody')
    const scratch = scratchIndex(t)
    const deps = testDeps({
        db: scratch.db,
        cwd: tree.project,
        sharedRoot: tree.sharedRoot,
        toplevel: tree.project,
    })

    const read = readPinsWith(deps, 'defer')
    assert.deepEqual(read.source.project, [
        { key: 'notes/alpha', firstLine: '# Alpha' },
        { key: 'notes/zeta', firstLine: '# Zeta' },
    ])
    assert.deepEqual(read.source.global, [
        { key: 'reference/pi5', firstLine: '# pi5 — Raspberry Pi 5' },
    ])
})

test('the deferred read also syncs the pins table and restores busy_timeout', t => {
    const tree = pinTree(t)
    writePin(tree.projectMemories, 'notes/alpha', '# Alpha\nbody')
    writePin(tree.globalMemories, 'reference/pi5', '# pi5\nbody')
    const scratch = scratchIndex(t)
    const deps = testDeps({
        db: scratch.db,
        cwd: tree.project,
        sharedRoot: tree.sharedRoot,
        toplevel: tree.project,
    })

    assert.equal(busyTimeout(scratch.db), 5000)
    const read = readPinsWith(deps, 'defer')

    // The block came from the files; the counts are incidental for a turn but real.
    assert.deepEqual(read.sync, {
        scanned: 2,
        inserted: 2,
        deleted: 0,
        unreadable: 0,
        dangling: [],
    })
    assert.equal(read.syncError, null)
    assert.equal(count(scratch.db, 'select count(*) as n from pins'), 2)
    assert.equal(busyTimeout(scratch.db), 5000, 'the 0 ms window must not outlive the attempt')
    // The FTS rows `log_search` reads are the reason the sync runs at all.
    assert.equal(
        count(scratch.db, "select count(*) as n from pins_fts where pins_fts match 'alpha'"),
        1
    )
})

test('wait mode reports what the sync did, for /log pins', t => {
    const tree = pinTree(t)
    writePin(tree.projectMemories, 'notes/alpha', '# Alpha\nbody')
    const scratch = scratchIndex(t)
    const deps = testDeps({
        db: scratch.db,
        cwd: tree.project,
        sharedRoot: tree.sharedRoot,
        toplevel: tree.project,
    })

    const read = readPinsWith(deps, 'wait')
    assert.deepEqual(read.sync, {
        scanned: 1,
        inserted: 1,
        deleted: 0,
        unreadable: 0,
        dangling: [],
    })
    assert.equal(read.syncError, null)
    assert.equal(count(scratch.db, 'select count(*) as n from pins'), 1)
})

test('a toplevel that is the shared root has a global tier only, once', t => {
    const tree = pinTree(t)
    writePin(tree.globalMemories, 'reference/pi5', '# pi5\nbody')
    const scratch = scratchIndex(t)
    const deps = testDeps({
        db: scratch.db,
        cwd: tree.sharedRoot,
        sharedRoot: tree.sharedRoot,
        toplevel: tree.sharedRoot,
    })

    const read = readPinsWith(deps, 'wait')
    assert.deepEqual(read.source.project, [])
    assert.deepEqual(read.source.global, [{ key: 'reference/pi5', firstLine: '# pi5' }])
    assert.equal(
        count(scratch.db, "select count(*) as n from pins where scope = 'project'"),
        0
    )
})

test('no toplevel means no project tier', t => {
    const tree = pinTree(t)
    writePin(tree.projectMemories, 'notes/alpha', '# Alpha\nbody')
    writePin(tree.globalMemories, 'reference/pi5', '# pi5\nbody')
    const scratch = scratchIndex(t)
    const deps = testDeps({
        db: scratch.db,
        cwd: path.join(tree.project, 'subdir'),
        sharedRoot: tree.sharedRoot,
        toplevel: null,
    })

    const read = readPinsWith(deps, 'defer')
    assert.deepEqual(read.source.project, [])
    assert.equal(read.source.global.length, 1)
})

test('a missing DB leaves the block intact: the pins are files, not rows', t => {
    const tree = pinTree(t)
    writePin(tree.projectMemories, 'notes/alpha', '# Alpha\nbody')
    const deps = testDeps({
        db: undefined,
        cwd: tree.project,
        sharedRoot: tree.sharedRoot,
        toplevel: tree.project,
    })

    const read = readPinsWith(deps, 'defer')
    assert.equal(read.sync, null)
    assert.equal(read.syncError, null)
    assert.deepEqual(read.source.project, [{ key: 'notes/alpha', firstLine: '# Alpha' }])
})

test('the reader is shaped for the injection: identical bytes on every call', t => {
    const tree = pinTree(t)
    writePin(tree.globalMemories, 'reference/pi5', '# pi5\nbody')
    const scratch = scratchIndex(t)
    const read = pinIndexReader(
        testDeps({
            db: scratch.db,
            cwd: tree.project,
            sharedRoot: tree.sharedRoot,
            toplevel: tree.project,
        })
    )

    assert.deepEqual(read('/ignored', 'defer').source, read('/ignored', 'wait').source)
})

test('a deferred sync that lost the lock re-attempts after the turn instead of giving up', async t => {
    const tree = pinTree(t)
    writePin(tree.projectMemories, 'notes/alpha', '# Alpha\nbody')
    writePin(tree.globalMemories, 'reference/pi5', '# pi5\nbody')
    const scratch = scratchIndex(t)
    const deps = testDeps({
        db: scratch.db,
        cwd: tree.project,
        sharedRoot: tree.sharedRoot,
        toplevel: tree.project,
    })

    // A rebuild holds the write lock for the whole build, which is the normal case
    // on the first session after one (§5.2): the defer attempt must lose instantly.
    const blocker = openIndex(scratch.indexPath)
    blocker.exec('begin immediate')
    const started = Date.now()
    let read
    try {
        const retries: number[] = []
        read = readPinsWith(deps, 'defer', {
            retryDelaysMs: [400],
            onRetry: attempt => retries.push(attempt),
        })
        // The block always comes from the files, so the skip is invisible there.
        assert.equal(read.sync, null)
        assert.deepEqual(read.source.project, [{ key: 'notes/alpha', firstLine: '# Alpha' }])
        assert.equal(count(scratch.db, 'select count(*) as n from pins'), 0)
        assert.deepEqual(retries, [1], 'the skipped sync was not re-deferred')
    } finally {
        blocker.exec('rollback')
        blocker.close()
    }
    // Not one millisecond of the 400 ms retry delay, and nothing of the lock, was
    // waited for on the turn itself.
    assert.ok(Date.now() - started < 350, `the turn stalled for ${Date.now() - started} ms`)

    await new Promise(resolve => setTimeout(resolve, 700))
    assert.equal(count(scratch.db, 'select count(*) as n from pins'), 2)
    assert.equal(
        count(scratch.db, "select count(*) as n from pins_fts where pins_fts match 'alpha'"),
        1,
        'the retried sync did not reach pins_fts'
    )
})

test('a deferred sync that failed for a reason other than the lock is not re-attempted', async t => {
    const tree = pinTree(t)
    writePin(tree.projectMemories, 'notes/alpha', '# Alpha\nbody')
    const scratch = scratchIndex(t)
    const retries: number[] = []
    const read = readPinsWith(
        testDeps({
            db: scratch.db,
            cwd: tree.project,
            sharedRoot: tree.sharedRoot,
            toplevel: tree.project,
        }),
        'defer',
        { retryDelaysMs: [20], onRetry: attempt => retries.push(attempt) }
    )
    // First attempt succeeds in this fixture; the closed handle then proves that a
    // non-BUSY failure is not something a timer should keep retrying.
    assert.notEqual(read.sync, null)
    scratch.close()

    const after = readPinsWith(
        testDeps({
            db: scratch.db,
            cwd: tree.project,
            sharedRoot: tree.sharedRoot,
            toplevel: tree.project,
        }),
        'defer',
        { retryDelaysMs: [20], onRetry: attempt => retries.push(attempt) }
    )
    assert.equal(after.sync, null)
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.deepEqual(retries, [], 'a closed store was treated as a locked one')
})
