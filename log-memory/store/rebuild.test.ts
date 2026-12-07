import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'

import { IncompleteCorpusError, rebuildIndex } from './rebuild.ts'
import { openIndex } from './schema.ts'

// `import.meta` is rejected by the repo's CommonJS tsconfig; the node test runner
// hands each test file over as argv[1].
const HERE = path.dirname(path.resolve(process.argv[1] ?? '.'))
const TESTDATA = path.join(HERE, '..', 'testdata')
const SESSIONS = path.join(TESTDATA, 'sessions')
const SUBAGENTS = path.join(TESTDATA, 'subagents')
const DEMO_ID = '01a0000a-0000-7000-8000-00000000a001'
const SUBAGENT_ID = '01a0000b-1111-7000-8000-00000000b0aa'

const toplevel = (cwd: string): string | null =>
    cwd.endsWith('/demo') ? '/home/user/code/demo' : null

const FIXTURE = {
    sessionsRoot: SESSIONS,
    subagentsRoot: SUBAGENTS,
    toplevel,
}

function tempDir(t: TestContext): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-rebuild-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}

function openTemp(t: TestContext): { dir: string; file: string; db: DatabaseSync } {
    const dir = tempDir(t)
    const file = path.join(dir, 'index.db')
    const db = openIndex(file)
    t.after(() => {
        try {
            db.close()
        } catch {}
    })
    return { dir, file, db }
}

function scalar(db: DatabaseSync, sql: string, ...params: string[]): unknown {
    return db.prepare(sql).get(...params)?.['v']
}

function blockCount(db: DatabaseSync): number {
    return Number(scalar(db, 'select count(*) as v from blocks'))
}

test('a cold rebuild indexes both corpora and reports counts', t => {
    const { db } = openTemp(t)
    const result = rebuildIndex(db, FIXTURE)
    assert.equal(result.sessions, 4)
    // 15 (demo) + 2 (other) + 2 (subagent) + 2 (async transcript)
    assert.equal(result.blocks, 21)
    assert.equal(result.sections, 2)
    assert.ok(result.elapsedMs >= 0)
    assert.equal(blockCount(db), 21)
})

test('a session row carries the derived columns and a usable cursor', t => {
    const { db } = openTemp(t)
    rebuildIndex(db, FIXTURE)
    const row = db.prepare('select * from sessions where id = ?').get(DEMO_ID)
    assert.ok(row)
    assert.equal(row['corpus'], 'session')
    assert.equal(row['project'], 'home-user-code-demo')
    assert.equal(row['toplevel'], '/home/user/code/demo')
    assert.equal(row['name'], 'widget dry-run')
    assert.equal(row['started'], '2026-01-02T03:04:05.000Z')
    assert.equal(row['ended'], '2026-01-02T03:12:00.000Z')
    assert.equal(row['parent'], null)
    assert.equal(row['agent'], null)
    assert.equal(row['entries'], 24)
    assert.equal(row['blocks'], 15)
    assert.equal(row['offset'], fs.statSync(String(row['path'])).size)
    assert.match(String(row['tail_hash']), /^[0-9a-f]{40}$/)
    assert.equal(row['bytes'], row['offset'])
})

test('a subagent row inherits the parent cwd and keeps the meta agent', t => {
    const { db } = openTemp(t)
    rebuildIndex(db, FIXTURE)
    const row = db.prepare('select * from sessions where id = ?').get(SUBAGENT_ID)
    assert.ok(row)
    assert.equal(row['corpus'], 'subagent')
    assert.equal(row['parent'], DEMO_ID)
    assert.equal(row['agent'], 'worker')
    assert.equal(row['cwd'], '/home/user/code/demo')
    assert.equal(row['project'], 'home-user-code-demo')
    assert.equal(row['blocks'], 2)
})

test('the indexed rows match the §4 enum, in seq/blk order', t => {
    const { db } = openTemp(t)
    rebuildIndex(db, FIXTURE)
    const rows = db
        .prepare(
            'select seq, blk, role, kind, tool from blocks where session = ? order by seq, blk'
        )
        .all(DEMO_ID)
    assert.deepEqual(
        rows.map(row => `${row['seq']}:${row['blk']} ${row['role']}/${row['kind']}`),
        [
            '4:0 user/text',
            '5:0 assistant/thinking',
            '5:1 assistant/text',
            '6:0 assistant/toolCall',
            '7:0 toolResult/text',
            '8:0 user/text',
            '9:0 assistant/toolCall',
            '10:0 toolResult/text',
            '11:0 assistant/toolCall',
            '12:0 toolResult/text',
            '15:0 toolResult/text',
            '16:0 compaction/summary',
            '18:0 compaction/summary',
            '19:0 custom/text',
            '23:0 assistant/text',
        ]
    )
    assert.equal(
        scalar(db, 'select tool as v from blocks where session = ? and seq = 6', DEMO_ID),
        'bash'
    )
    // The system message produced nothing; `context_edit` and the empty/image-only
    // messages are absent from the index entirely.
    for (const seq of [0, 1, 2, 3, 13, 14, 17, 20, 21, 22]) {
        assert.equal(
            scalar(
                db,
                'select count(*) as v from blocks where session = ? and seq = ?',
                DEMO_ID,
                String(seq)
            ),
            0,
            `seq ${seq} produced a row`
        )
    }
})

test('the index copy is redacted at index time', t => {
    const { db } = openTemp(t)
    rebuildIndex(db, FIXTURE)
    const text = String(
        scalar(db, 'select text as v from blocks where session = ? and seq = 8', DEMO_ID)
    )
    assert.ok(text.includes('sandbox token'))
    assert.ok(!text.includes('sk-fixture0000000000000000000000b'))
    assert.match(text, /\[REDACTED:/)
})

test('a second rebuild is idempotent in content and leaves blocks_fts working', t => {
    const { db, file } = openTemp(t)
    rebuildIndex(db, FIXTURE)
    const before = inode(file)
    const firstBlocks = snapshotBlocks(db)
    const firstSessions = snapshotSessions(db)

    const second = rebuildIndex(db, FIXTURE)
    assert.equal(second.blocks, 21)

    assert.deepEqual(snapshotBlocks(db), firstBlocks)
    assert.deepEqual(snapshotSessions(db), firstSessions)
    assert.equal(inode(file), before, 'the database file was replaced instead of rebuilt')

    const snippet = String(
        scalar(
            db,
            "select snippet(blocks_fts, 0, '[', ']', '…', 8) as v from blocks_fts where blocks_fts match 'sandbox'"
        )
    )
    assert.match(snippet, /\[sandbox\]/)
    // The external-content FTS consistency check: errcode 267 is what a missing
    // 'delete' command looks like, and `integrity_check` does not report it.
    db.exec("insert into blocks_fts(blocks_fts) values('integrity-check')")
    assert.equal(
        Number(scalar(db, 'select count(*) as v from blocks_fts')),
        Number(scalar(db, 'select count(*) as v from blocks'))
    )
})

test('a rebuild reports progress per file from inside its transaction', t => {
    const { db } = openTemp(t)
    const events: string[] = []
    const counts: Array<[number, number]> = []
    const result = rebuildIndex(db, FIXTURE, {
        // Before the lock: the file count is fixed and nothing is written yet.
        onStart: total => events.push(`start ${total}`),
        onFile: (done, total) => {
            // The whole rebuild is one transaction (§5.2), so a per-file counter
            // must never be a commit boundary.
            assert.equal(db.isTransaction, true, 'progress fired after the commit')
            events.push(`file ${done}/${total}`)
            counts.push([done, total])
        },
    })

    assert.deepEqual(events, ['start 4', 'file 1/4', 'file 2/4', 'file 3/4', 'file 4/4'])
    assert.deepEqual(
        counts.map(([done]) => done),
        [1, 2, 3, 4],
        'progress went backwards'
    )
    // `total` is the file count, never the row count.
    assert.ok(counts.every(([, total]) => total === result.sessions))
    assert.equal(result.sessions, 4)
    // The hook saw every file, and the rows it counted are the ones committed.
    assert.equal(counts.length, result.sessions)
    assert.equal(blockCount(db), result.blocks)
})

test('a rebuild fires no hooks when none are given', t => {
    const { db } = openTemp(t)
    const result = rebuildIndex(db, FIXTURE)
    assert.equal(result.sessions, 4)
    assert.equal(result.blocks, 21)
})

test('an unreadable corpus root aborts the rebuild and leaves the index untouched', t => {
    const { dir, db } = openTemp(t)
    rebuildIndex(db, FIXTURE)
    const rows = blockCount(db)

    const corpus = path.join(dir, 'sessions')
    fs.cpSync(SESSIONS, corpus, { recursive: true })
    // The root itself is the one failure §5.4 treats as a failed scan: nothing
    // under it can be listed, so every row would look gone.
    const lockedDirMode = 0o000
    fs.chmodSync(corpus, lockedDirMode)

    try {
        assert.throws(
            () => rebuildIndex(db, { ...FIXTURE, sessionsRoot: corpus }),
            (error: unknown) => {
                assert.ok(error instanceof IncompleteCorpusError)
                assert.equal(error.errors.length, 1)
                assert.equal(error.errors[0].path, corpus)
                return true
            }
        )
        assert.equal(blockCount(db), rows, 'a failed scan deleted the index')
    } finally {
        // Restored here so the shared cleanup can remove the tree.
        fs.chmodSync(corpus, 0o755)
    }
})

test('a duplicate session id is indexed from the fresher file, not fatal', t => {
    const { dir, db } = openTemp(t)
    const corpus = path.join(dir, 'sessions')
    const project = path.join(corpus, '--home-user-code-demo--')
    fs.mkdirSync(project, { recursive: true })
    const id = '01a0000a-0000-7000-8000-00000000a0aa'
    const older = path.join(project, 'older.jsonl')
    const newer = path.join(project, 'newer.jsonl')
    writeSession(older, id, 'the stale copy')
    writeSession(newer, id, 'the fresh copy')
    fs.utimesSync(older, new Date(1000), new Date(1000))
    fs.utimesSync(newer, new Date(2000), new Date(2000))

    const result = rebuildIndex(db, {
        ...FIXTURE,
        sessionsRoot: corpus,
        subagentsRoot: path.join(dir, 'none'),
    })
    assert.equal(result.sessions, 1)
    assert.equal(result.conflicts, 1)
    assert.equal(result.skipped, 0)
    assert.equal(Number(scalar(db, 'select count(*) as v from sessions')), 1)
    assert.equal(scalar(db, 'select path as v from sessions where id = ?', id), newer)
    assert.match(
        String(db.prepare('select text from blocks where session = ?').get(id)?.['text']),
        /fresh copy/
    )
})

test('a header-less session file is skipped, and the rest still rebuilds', t => {
    const { dir, db } = openTemp(t)
    const corpus = path.join(dir, 'sessions')
    fs.cpSync(SESSIONS, corpus, { recursive: true })
    const broken = path.join(corpus, '--home-user-code-other--', 'broken.jsonl')
    fs.writeFileSync(broken, '{"type":"model_change","id":"m","timestamp":"t"}\n')

    const result = rebuildIndex(db, { ...FIXTURE, sessionsRoot: corpus })
    assert.equal(result.sessions, 4, 'the other four files must still be indexed')
    assert.equal(result.blocks, 21)
    assert.equal(result.conflicts, 0)
    assert.equal(result.skipped, 1)
    assert.equal(Number(scalar(db, 'select count(*) as v from sessions')), 4)
})

test('a rebuild into a database without the schema fails loudly, not silently', t => {
    const { db } = openTemp(t)
    db.exec('drop table blocks_fts')
    db.exec('drop table blocks')
    db.exec('drop table sessions')
    assert.throws(() => rebuildIndex(db, FIXTURE))
})

function inode(file: string): number {
    return fs.statSync(file).ino
}

/** One session file with a header and a single user message. */
function writeSession(file: string, id: string, text: string): void {
    const lines = [
        {
            type: 'session',
            version: 3,
            id,
            timestamp: '2026-01-02T03:04:05.000Z',
            cwd: '/home/user/code/demo',
        },
        {
            type: 'message',
            id: `${id}-m1`,
            parentId: null,
            timestamp: '2026-01-02T03:04:06.000Z',
            message: { role: 'user', content: [{ type: 'text', text }] },
        },
    ]
    fs.writeFileSync(file, lines.map(line => `${JSON.stringify(line)}\n`).join(''))
}

function snapshotBlocks(db: DatabaseSync): unknown[] {
    return db
        .prepare(
            'select session, seq, blk, entry_id, role, kind, tool, ts, model, text from blocks order by session, seq, blk'
        )
        .all()
}

function snapshotSessions(db: DatabaseSync): unknown[] {
    return db.prepare('select * from sessions order by id').all()
}
