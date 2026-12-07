import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'

import { rebuildIndex } from './rebuild.ts'
import { openIndex } from './schema.ts'
import { scanCorpus, type ScanOptions, type SessionRecord } from './scan.ts'
import { bodyReadCount, resetBodyReadCount } from './scan.ts'
import { reindexFile, syncCorpus, syncFile } from './tail.ts'

const SESSION_ID = '01a0000d-0000-7000-8000-00000000d001'
const CWD = '/home/user/code/demo'
const STAMP = '2026-01-02T03:04:05.000Z'

// `import.meta` is rejected by the repo's CommonJS tsconfig; the node test runner
// hands each test file over as argv[1].
interface Workspace {
    dir: string
    project: string
    subagents: string
    options: ScanOptions
}

function workspace(t: TestContext): Workspace {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-tail-'))
    const sessions = path.join(dir, 'sessions')
    const subagents = path.join(dir, 'subagents')
    const project = path.join(sessions, '--home-user-code-demo--')
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(subagents, { recursive: true })
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return {
        dir,
        project,
        subagents,
        options: {
            sessionsRoot: sessions,
            subagentsRoot: subagents,
            // The fixtures have no real repository behind them.
            toplevel: () => null,
        },
    }
}

function openDb(t: TestContext): DatabaseSync {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-tail-db-'))
    const db = openIndex(path.join(dir, 'index.db'))
    t.after(() => {
        try {
            db.close()
        } catch {}
        fs.rmSync(dir, { recursive: true, force: true })
    })
    return db
}

let counter = 0

function nextId(prefix: string): string {
    counter += 1
    return `${prefix}${String(counter).padStart(6, '0')}`
}

/** A line written verbatim, so a test can produce unparsable or empty lines. */
class Raw {
    text: string

    constructor(text: string) {
        this.text = text
    }
}

function header(sessionId = SESSION_ID): Record<string, unknown> {
    return { type: 'session', version: 3, id: sessionId, timestamp: STAMP, cwd: CWD }
}

function message(role: string, content: unknown, extra: Record<string, unknown> = {}) {
    return {
        type: 'message',
        id: nextId('m'),
        parentId: null,
        timestamp: STAMP,
        message: { role, content, ...extra },
    }
}

function userText(text: string) {
    return message('user', [{ type: 'text', text }])
}

function assistantText(text: string) {
    return message('assistant', [{ type: 'text', text }], { model: 'demo-model' })
}

/** One of every entry that consumes a `seq` without producing a `blocks` row. */
function noRowEntries(): unknown[] {
    return [
        {
            type: 'model_change',
            id: nextId('c'),
            timestamp: STAMP,
            provider: 'local',
            modelId: 'demo-model',
        },
        {
            type: 'thinking_level_change',
            id: nextId('c'),
            timestamp: STAMP,
            thinkingLevel: 'high',
        },
        { type: 'session_info', id: nextId('c'), timestamp: STAMP, name: 'renamed' },
        {
            type: 'context_edit',
            id: nextId('c'),
            timestamp: STAMP,
            targetId: 'target',
            replacement: null,
        },
        { type: 'custom', id: nextId('c'), timestamp: STAMP, data: { targetId: 'target' } },
        message('user', []),
        message('user', [{ type: 'image', data: 'AA==', mimeType: 'image/png' }]),
    ]
}

function render(lines: Array<unknown | Raw>): string {
    return lines
        .map(line => (line instanceof Raw ? line.text : JSON.stringify(line)) + '\n')
        .join('')
}

function write(file: string, lines: Array<unknown | Raw>): void {
    fs.writeFileSync(file, render(lines))
}

function append(file: string, lines: Array<unknown | Raw>): void {
    fs.appendFileSync(file, render(lines))
}

function scalar(db: DatabaseSync, sql: string, ...params: Array<string | number>): unknown {
    return db.prepare(sql).get(...params)?.['v']
}

function countRows(db: DatabaseSync, table: 'sessions' | 'blocks'): number {
    return Number(scalar(db, `select count(*) as v from ${table}`))
}

function rowsOf(db: DatabaseSync, session: string): unknown[] {
    return db
        .prepare(
            `select seq, blk, entry_id, role, kind, tool, ts, model, text
               from blocks where session = ? order by seq, blk`
        )
        .all(session)
}

function cursorOf(db: DatabaseSync, session: string): Record<string, unknown> {
    const row = db
        .prepare('select offset, entries, bytes, tail_hash, blocks from sessions where id = ?')
        .get(session)
    assert.ok(row, `no sessions row for ${session}`)
    return row
}

function recordFor(options: ScanOptions, file: string): SessionRecord {
    const scan = scanCorpus(options)
    assert.deepEqual(scan.errors, [])
    const record = scan.sessions.find(item => item.path === file)
    assert.ok(record, `no scan record for ${file}`)
    return record
}

/**
 * Compares against a whole rebuild of the same corpus. `name`/`ended` are scan
 * metadata and may legitimately be older on an append-only row (§5.3's update
 * touches only the cursor); the block content and the cursor must be identical.
 */
function assertSameAsRebuild(t: TestContext, db: DatabaseSync, options: ScanOptions): void {
    const expected = openDb(t)
    rebuildIndex(expected, options)
    const ids = db
        .prepare('select id from sessions order by id')
        .all()
        .map(row => String(row['id']))
    const expectedIds = expected
        .prepare('select id from sessions order by id')
        .all()
        .map(row => String(row['id']))
    assert.deepEqual(ids, expectedIds)

    for (const sessionId of ids) {
        assert.deepEqual(
            rowsOf(db, sessionId),
            rowsOf(expected, sessionId),
            `blocks differ for ${sessionId}`
        )
        const actual = cursorOf(db, sessionId)
        const wanted = cursorOf(expected, sessionId)
        for (const key of ['offset', 'entries', 'bytes', 'tail_hash', 'blocks']) {
            assert.deepEqual(actual[key], wanted[key], `${key} differs for ${sessionId}`)
        }
    }
    assert.equal(countRows(db, 'blocks'), countRows(expected, 'blocks'))
}

function assertFtsConsistent(db: DatabaseSync): void {
    // Errcode 267 (a missing FTS 'delete') does not show in `integrity_check` on
    // its own, but this command does fail on an inconsistent external-content index.
    db.exec("insert into blocks_fts(blocks_fts) values('integrity-check')")
    assert.equal(
        Number(scalar(db, 'select count(*) as v from blocks_fts')),
        countRows(db, 'blocks')
    )
}

test('a new session file is consumed from offset 0 by the tail path', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [header(), userText('hello tail'), assistantText('hi there')])
    const db = openDb(t)

    const result = syncCorpus(db, ws.options)
    assert.equal(result.files.length, 1)
    assert.equal(result.removed, 0)
    assert.equal(result.skipped, 0)

    const only = result.files[0]
    assert.equal(only.status, 'appended')
    assert.equal(only.entries, 3)
    assert.equal(only.offset, fs.statSync(file).size)
    assert.equal(only.blocksAdded, 2)
    assert.equal(countRows(db, 'sessions'), 1)
    assert.equal(countRows(db, 'blocks'), 2)
    assertSameAsRebuild(t, db, ws.options)
})

test('offset stays on the last newline and a partial line is parsed exactly once', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    const head = render([header(), userText('first entry')])
    fs.writeFileSync(file, head)
    const db = openDb(t)
    syncCorpus(db, ws.options)
    assert.equal(cursorOf(db, SESSION_ID)['offset'], Buffer.byteLength(head))

    const pending = JSON.stringify(assistantText('a line that arrives in two pieces'))
    const split = 12
    fs.appendFileSync(file, pending.slice(0, split))

    const partial = syncCorpus(db, ws.options)
    assert.equal(partial.files[0].status, 'appended')
    assert.equal(partial.files[0].blocksAdded, 0)
    const afterPartial = cursorOf(db, SESSION_ID)
    assert.equal(afterPartial['offset'], Buffer.byteLength(head))
    assert.equal(afterPartial['entries'], 2)
    assert.ok(fs.statSync(file).size > Number(afterPartial['offset']))
    // The cursor landed on a `\n`, so the partial bytes were never parsed.
    assert.equal(fs.readFileSync(file)[Number(afterPartial['offset']) - 1], 0x0a)

    fs.appendFileSync(file, `${pending.slice(split)}\n`)
    const completed = syncCorpus(db, ws.options)
    assert.equal(completed.files[0].blocksAdded, 1)
    assert.equal(completed.files[0].entries, 3)
    assert.equal(cursorOf(db, SESSION_ID)['offset'], fs.statSync(file).size)
    assertSameAsRebuild(t, db, ws.options)
})

test('entries that produce no rows still advance the seq cursor', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [header(), userText('first')])
    const db = openDb(t)
    syncCorpus(db, ws.options)

    // 7 zero-row entries, one unparsable line, one empty line, then two messages:
    // seq 11 and 12 must not be shifted down by any of them (§5.3).
    append(file, [
        ...noRowEntries(),
        new Raw('this is not json'),
        new Raw(''),
        assistantText('after the gap'),
        userText('last'),
    ])
    syncCorpus(db, ws.options)

    const rows = rowsOf(db, SESSION_ID)
    assert.equal(rows.length, 3)
    assert.equal(rows[1]['seq'], 11)
    assert.equal(rows[1]['role'], 'assistant')
    assert.equal(rows[2]['seq'], 12)
    assert.equal(rows[2]['role'], 'user')
    assert.equal(cursorOf(db, SESSION_ID)['entries'], 13)
    assertSameAsRebuild(t, db, ws.options)
})

test('two successive appends produce the same rows as one whole rebuild', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    const db = openDb(t)

    write(file, [header(), userText('one')])
    syncCorpus(db, ws.options)
    append(file, [...noRowEntries(), assistantText('two')])
    syncCorpus(db, ws.options)
    append(file, [userText('three'), assistantText('four')])
    syncCorpus(db, ws.options)

    assert.equal(countRows(db, 'blocks'), 4)
    assertSameAsRebuild(t, db, ws.options)
})

test('grow-by-rewrite is detected by tail_hash, not by size', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    const first = render([header(), userText('AAA first version')])
    // The partial tail keeps `size > offset`, which is the condition §5.3 hashes.
    fs.writeFileSync(file, `${first}{"partial":`)
    const db = openDb(t)
    syncCorpus(db, ws.options)
    assert.equal(cursorOf(db, SESSION_ID)['offset'], Buffer.byteLength(first))

    const before = fs.statSync(file)
    const rewritten = fs
        .readFileSync(file, 'utf8')
        .replace('AAA first version', 'BBB other version')
    assert.equal(rewritten.length, fs.statSync(file).size)
    fs.writeFileSync(file, rewritten)
    // Restoring the mtime leaves the tail hash as the only signal that moved.
    fs.utimesSync(file, before.atime, before.mtime)

    const result = syncCorpus(db, ws.options)
    assert.equal(result.files[0].status, 'reindexed')
    const rows = rowsOf(db, SESSION_ID)
    assert.equal(rows.length, 1)
    assert.match(String(rows[0]['text']), /BBB other version/)
    assertSameAsRebuild(t, db, ws.options)
})

test('an offset below 256 hashes the bytes that exist', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    const head = render([header()])
    assert.ok(Buffer.byteLength(head) < 256)
    fs.writeFileSync(file, head)
    const db = openDb(t)

    syncCorpus(db, ws.options)
    assert.equal(cursorOf(db, SESSION_ID)['offset'], Buffer.byteLength(head))

    append(file, [userText('first message after a short header')])
    const result = syncCorpus(db, ws.options)
    assert.equal(result.files[0].status, 'appended')
    assert.equal(result.files[0].blocksAdded, 1)
    assertSameAsRebuild(t, db, ws.options)
})

test('a shrink re-indexes the file from zero', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [header(), userText('one'), assistantText('two')])
    const db = openDb(t)
    syncCorpus(db, ws.options)
    assert.equal(countRows(db, 'blocks'), 2)

    write(file, [header(), userText('only this survives')])
    const result = syncCorpus(db, ws.options)
    assert.equal(result.files[0].status, 'reindexed')
    assert.equal(result.files[0].blocksAdded, 1)
    assert.equal(countRows(db, 'blocks'), 1)
    assertSameAsRebuild(t, db, ws.options)
})

test('reindexFile rebuilds one file in place and keeps blocks_fts usable', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [header(), userText('the original widget note')])
    const db = openDb(t)
    syncCorpus(db, ws.options)

    write(file, [header(), userText('the replacement gadget note')])
    const record = recordFor(ws.options, file)
    const result = reindexFile(db, record)
    assert.equal(result.status, 'reindexed')
    assert.equal(result.offset, fs.statSync(file).size)
    assertFtsConsistent(db)
    const snippet = String(
        scalar(
            db,
            "select snippet(blocks_fts, 0, '[', ']', '…', 8) as v from blocks_fts where blocks_fts match 'gadget'"
        )
    )
    assert.match(snippet, /\[gadget\]/)
    assert.equal(
        Number(
            scalar(db, "select count(*) as v from blocks_fts where blocks_fts match 'widget'")
        ),
        0
    )
})

test('syncing an unchanged file twice reports unchanged and adds nothing', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [header(), userText('stable'), assistantText('stable reply')])
    const db = openDb(t)
    const record = recordFor(ws.options, file)

    const first = syncFile(db, record)
    assert.equal(first.status, 'appended')
    const second = syncFile(db, record)
    assert.equal(second.status, 'unchanged')
    assert.equal(second.blocksAdded, 0)
    assert.equal(second.entries, first.entries)
    assert.equal(second.offset, first.offset)
    assert.equal(countRows(db, 'blocks'), 2)
})

test('a file rebuilt from scratch is unchanged on the next warm pass', t => {
    const ws = workspace(t)
    write(path.join(ws.project, 'a.jsonl'), [header(), userText('one'), assistantText('two')])
    write(path.join(ws.project, 'b.jsonl'), [
        { ...header('01a0000d-0000-7000-8000-00000000d002') },
        userText('three'),
    ])
    const db = openDb(t)
    rebuildIndex(db, ws.options)

    const result = syncCorpus(db, ws.options)
    assert.equal(result.files.length, 2)
    assert.equal(result.removed, 0)
    assert.equal(result.skipped, 0)
    assert.ok(result.files.every(file => file.status === 'unchanged'))
    assert.ok(result.files.every(file => file.blocksAdded === 0))
})

test('a deleted file loses its session and block rows through syncCorpus', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [header(), userText('gone soon'), assistantText('also gone')])
    const db = openDb(t)
    syncCorpus(db, ws.options)
    assert.equal(countRows(db, 'blocks'), 2)

    fs.rmSync(file)
    const result = syncCorpus(db, ws.options)
    assert.equal(result.removed, 1)
    assert.equal(result.files.filter(item => item.status === 'removed').length, 1)
    assert.equal(countRows(db, 'sessions'), 0)
    assert.equal(countRows(db, 'blocks'), 0)
    assertFtsConsistent(db)
})

test('syncFile on a deleted file removes its rows and says so', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [header(), userText('gone soon')])
    const db = openDb(t)
    syncCorpus(db, ws.options)
    const record = recordFor(ws.options, file)

    fs.rmSync(file)
    const result = syncFile(db, record)
    assert.equal(result.status, 'removed')
    assert.equal(result.id, SESSION_ID)
    assert.equal(result.blocksAdded, 0)
    assert.equal(countRows(db, 'sessions'), 0)
    assert.equal(countRows(db, 'blocks'), 0)
})

test('a .meta-only subagent run never appears as a session', t => {
    const ws = workspace(t)
    fs.writeFileSync(
        path.join(ws.subagents, 'run-without-jsonl.meta'),
        JSON.stringify({
            sessionHeaderId: '01a0000d-0000-7000-8000-00000000d0aa',
            parentSessionId: SESSION_ID,
            agent: 'worker',
        })
    )
    fs.mkdirSync(path.join(ws.subagents, 'run-without-jsonl.async'))
    fs.writeFileSync(
        path.join(ws.subagents, 'run-without-jsonl.async', 'status.json'),
        JSON.stringify({ runId: 'run-without-jsonl', state: 'done', steps: [] })
    )
    write(path.join(ws.project, 'session.jsonl'), [header(), userText('the only session')])

    const db = openDb(t)
    const result = syncCorpus(db, ws.options)
    assert.equal(result.files.length, 1)
    assert.equal(countRows(db, 'sessions'), 1)
    assert.equal(
        Number(scalar(db, "select count(*) as v from sessions where corpus = 'subagent'")),
        0
    )
    assertSameAsRebuild(t, db, ws.options)
})

test('a scan error on a corpus root suppresses gone-removal entirely', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [header(), userText('survives a broken scan')])
    const db = openDb(t)
    syncCorpus(db, ws.options)
    assert.equal(countRows(db, 'sessions'), 1)

    const sessionsRoot = path.dirname(ws.project)
    fs.chmodSync(sessionsRoot, 0o000)
    try {
        const result = syncCorpus(db, ws.options)
        assert.equal(result.removed, 0)
        assert.ok(result.skipped >= 1)
        assert.equal(countRows(db, 'sessions'), 1)
        assert.equal(countRows(db, 'blocks'), 1)
    } finally {
        fs.chmodSync(sessionsRoot, 0o755)
    }
})

test('a header-less session file is skipped by the warm pass, other files unaffected', t => {
    const ws = workspace(t)
    write(path.join(ws.project, 'good.jsonl'), [header(), userText('indexable')])
    const broken = path.join(ws.project, 'broken.jsonl')
    fs.writeFileSync(broken, '{"type":"model_change","id":"m","timestamp":"t"}\n')
    const db = openDb(t)

    const result = syncCorpus(db, ws.options)
    assert.equal(countRows(db, 'sessions'), 1)
    assert.equal(countRows(db, 'blocks'), 1)
    // §5.4: a per-file anomaly is reported, never fatal.
    assert.deepEqual(result.errors, [])
    assert.equal(result.skipped, 1)
    assert.deepEqual(
        result.skippedFiles.map(skip => skip.path),
        [broken]
    )
    const skippedResult = result.files.find(item => item.status === 'skipped')
    assert.ok(skippedResult, 'the header-less file produced no result')
    assert.match(String(skippedResult.reason), /no session header/)
})

test('a duplicate id on the warm pass keeps the fresher file and reports it', t => {
    const ws = workspace(t)
    const first = path.join(ws.project, 'a.jsonl')
    const second = path.join(ws.project, 'b.jsonl')
    write(first, [header(), userText('the stale copy')])
    const db = openDb(t)
    syncCorpus(db, ws.options)

    // Same session id from a second file, fresher than the indexed one.
    write(second, [header(), userText('the fresh copy')])
    const later = new Date(Date.now() + 60_000)
    fs.utimesSync(second, later, later)

    const result = syncCorpus(db, ws.options)
    assert.deepEqual(result.conflicts, [{ id: SESSION_ID, kept: second, dropped: first }])
    assert.equal(result.removed, 0)
    assert.equal(countRows(db, 'sessions'), 1)
    assert.equal(scalar(db, 'select path as v from sessions where id = ?', SESSION_ID), second)
    assert.match(String(rowsOf(db, SESSION_ID)[0]?.['text']), /the fresh copy/)

    // The older file must not take the id back on the next pass.
    const again = syncCorpus(db, ws.options)
    assert.equal(again.conflicts[0]?.kept, second)
    assert.equal(scalar(db, 'select count(*) as v from sessions'), 1)
    assert.match(String(rowsOf(db, SESSION_ID)[0]?.['text']), /the fresh copy/)
})

test('a per-file read error is surfaced in errors and is not a removal', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [header(), userText('already indexed')])
    const db = openDb(t)
    syncCorpus(db, ws.options)

    // Growth forces a body read; the unreadable mode makes that read fail.
    append(file, [userText('appended, then the file becomes unreadable')])
    fs.chmodSync(file, 0o000)
    t.after(() => {
        try {
            fs.chmodSync(file, 0o644)
        } catch {}
    })

    const result = syncCorpus(db, ws.options)
    assert.equal(result.removed, 0, 'a read failure was treated as a deletion')
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0].path, file)
    assert.equal(result.skipped, 1)
    assert.equal(countRows(db, 'sessions'), 1)
    assert.equal(countRows(db, 'blocks'), 1)
})

test('a warm pass decides from stat alone: an in-place rewrite is not even seen', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [header(), userText('the original widget note'), assistantText('ack')])
    // A whole-millisecond mtime, so "restored" is exact on filesystems whose
    // timestamps carry sub-millisecond digits that `utimes` rounds away.
    const pinned = new Date('2026-01-02T04:00:00.000Z')
    fs.utimesSync(file, pinned, pinned)
    const db = openDb(t)
    syncCorpus(db, ws.options)
    const before = rowsOf(db, SESSION_ID)

    // Same length, mtime restored: the §5.1 signature is unchanged, so nothing is
    // read. A pass that parsed the body would change or lose these rows.
    const original = fs.readFileSync(file, 'utf8')
    const corrupted = original.replace('original widget', 'CORRUPTED widge')
    assert.equal(corrupted.length, original.length)
    fs.writeFileSync(file, corrupted)
    fs.utimesSync(file, pinned, pinned)
    const after = fs.statSync(file)
    const cursor = db
        .prepare('select offset, mtime from sessions where id = ?')
        .get(SESSION_ID)
    // The signature really is identical: same size, same mtime as the index saw.
    assert.equal(after.size, Number(cursor?.['offset']))
    assert.equal(Math.floor(after.mtimeMs), Number(cursor?.['mtime']))

    resetBodyReadCount()
    const result = syncCorpus(db, ws.options)
    assert.equal(bodyReadCount(), 0, 'a warm pass read a corpus file body')
    assert.equal(result.files.length, 1)
    assert.equal(result.files[0].status, 'unchanged')
    assert.deepEqual(rowsOf(db, SESSION_ID), before)
})

test('the warm pass does not scale with the size of an unchanged file', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'big.jsonl')
    write(file, [header(), userText('x'.repeat(8 * 1024 * 1024))])
    const db = openDb(t)
    syncCorpus(db, ws.options)
    assert.equal(countRows(db, 'blocks'), 1)

    resetBodyReadCount()
    const warm = syncCorpus(db, ws.options)
    // Asserting on the counter, not the clock: 8 MB of body reads would be the
    // only way this pass could care how big the file is.
    assert.equal(bodyReadCount(), 0)
    assert.equal(warm.files[0].status, 'unchanged')
    assert.equal(countRows(db, 'blocks'), 1)
})

test('a new subagent transcript inherits its parent cwd on the warm pass', t => {
    const ws = workspace(t)
    write(path.join(ws.project, 'session.jsonl'), [header(), userText('the parent')])
    const db = openDb(t)
    syncCorpus(db, ws.options)

    const subagentId = '01a0000d-1111-7000-8000-00000000d0aa'
    const transcript = path.join(ws.subagents, 'run-one.jsonl')
    write(transcript, [
        {
            type: 'session',
            version: 3,
            id: subagentId,
            timestamp: STAMP,
            cwd: '/home/user/code/other',
        },
        userText('the child'),
    ])
    fs.writeFileSync(
        path.join(ws.subagents, 'run-one.meta'),
        JSON.stringify({
            sessionHeaderId: subagentId,
            parentSessionId: SESSION_ID,
            agent: 'worker',
        })
    )

    syncCorpus(db, ws.options)
    const row = db
        .prepare('select cwd, project, parent, agent from sessions where id = ?')
        .get(subagentId)
    assert.ok(row, 'the new transcript was not indexed')
    // §4/§11: the parent's cwd wins, exactly as `finish` resolves it on a scan.
    assert.equal(row['cwd'], CWD)
    assert.equal(row['project'], 'home-user-code-demo')
    assert.equal(row['parent'], SESSION_ID)
    assert.equal(row['agent'], 'worker')
    assertSameAsRebuild(t, db, ws.options)
})

test('blocks_fts renders a snippet after a per-file re-index', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [
        header(),
        userText('the original widget note'),
        assistantText('widget accepted'),
    ])
    const db = openDb(t)
    syncCorpus(db, ws.options)

    const before = fs.statSync(file)
    write(file, [
        header(),
        userText('the replacement gadget note'),
        assistantText('gadget accepted'),
    ])
    fs.utimesSync(file, before.atime, before.mtime)

    const result = syncCorpus(db, ws.options)
    assert.equal(result.files[0].status, 'reindexed')
    const snippet = String(
        scalar(
            db,
            "select snippet(blocks_fts, 0, '[', ']', '…', 8) as v from blocks_fts where blocks_fts match 'gadget'"
        )
    )
    assert.match(snippet, /\[gadget\]/)
    assert.equal(
        Number(
            scalar(db, "select count(*) as v from blocks_fts where blocks_fts match 'widget'")
        ),
        0
    )
    assertFtsConsistent(db)
})

test('a corpus root that is absent is not an empty one: nothing is deleted', t => {
    const ws = workspace(t)
    const file = path.join(ws.project, 'session.jsonl')
    write(file, [header(), userText('survives an unmounted root')])
    const db = openDb(t)
    syncCorpus(db, ws.options)
    assert.equal(countRows(db, 'sessions'), 1)

    // The volume is gone: the scan reports no error and no files, and every row
    // under the root looks deleted (§5.4, the same invariant as §8.1's).
    const sessionsRoot = path.dirname(ws.project)
    const parked = `${sessionsRoot}-unmounted`
    fs.renameSync(sessionsRoot, parked)
    try {
        const result = syncCorpus(db, ws.options)
        assert.deepEqual(result.errors, [])
        assert.equal(result.removed, 0, 'a vanished root was treated as an empty one')
        assert.equal(result.files.filter(item => item.status === 'removed').length, 0)
        assert.equal(countRows(db, 'sessions'), 1)
        assert.equal(countRows(db, 'blocks'), 1)
    } finally {
        fs.renameSync(parked, sessionsRoot)
    }

    // Back again: a stat-only pass, not a re-index of the whole corpus.
    const back = syncCorpus(db, ws.options)
    assert.equal(back.files.filter(item => item.status === 'reindexed').length, 0)
    assert.equal(back.removed, 0)
    assert.equal(countRows(db, 'sessions'), 1)
})

test('a re-index that collides with a fresher session keeps that session instead of deleting it', t => {
    const victimId = '01a0000d-0000-7000-8000-00000000d0f1'
    const moverId = '01a0000d-0000-7000-8000-00000000d0f2'
    const ws = workspace(t)
    const mover = path.join(ws.project, 'a.jsonl')
    const victim = path.join(ws.project, 'b.jsonl')
    write(mover, [header(moverId), userText('the first generation of a.jsonl')])
    const longAgo = new Date(Date.now() - 1_200_000)
    fs.utimesSync(mover, longAgo, longAgo)
    write(victim, [header(victimId), userText('the session that must survive')])

    const db = openDb(t)
    syncCorpus(db, ws.options)
    assert.equal(countRows(db, 'sessions'), 2)
    const record = recordFor(ws.options, mover)

    // a.jsonl is rewritten in place with the victim's header id and an mtime older
    // than the victim's own row: the re-index must lose the id, not take the
    // victim's `sessions` row and blocks with `delete ... where path = ? or id = ?`.
    const midAgo = new Date(Date.now() - 600_000)
    write(mover, [header(victimId), userText('an older copy of the victim id')])
    fs.utimesSync(mover, midAgo, midAgo)

    const result = reindexFile(db, { ...record, id: victimId })
    assert.equal(result.status, 'skipped')
    assert.deepEqual(result.conflict, { id: victimId, kept: victim, dropped: mover })
    assert.match(String(result.reason), /duplicate session id/)
    // The victim's row *and* its blocks are untouched.
    assert.equal(countRows(db, 'sessions'), 1)
    assert.equal(scalar(db, 'select path as v from sessions where id = ?', victimId), victim)
    assert.match(String(rowsOf(db, victimId)[0]?.['text']), /must survive/)
    // The stale row for a.jsonl is gone, so the next pass is stable.
    assert.equal(scalar(db, 'select count(*) as v from sessions where id = ?', moverId), 0)
    assert.equal(reindexFile(db, { ...record, id: victimId }).status, 'skipped')
    assert.equal(countRows(db, 'sessions'), 1)
    assertFtsConsistent(db)
})

test('a re-index that wins a duplicate id reports the conflict instead of silently replacing a session', t => {
    const victimId = '01a0000d-0000-7000-8000-00000000d0f3'
    const moverId = '01a0000d-0000-7000-8000-00000000d0f4'
    const ws = workspace(t)
    const mover = path.join(ws.project, 'a.jsonl')
    const victim = path.join(ws.project, 'b.jsonl')
    write(mover, [header(moverId), userText('the first generation of a.jsonl')])
    const longAgo = new Date(Date.now() - 1_200_000)
    fs.utimesSync(mover, longAgo, longAgo)
    write(victim, [header(victimId), userText('the older copy')])
    fs.utimesSync(victim, longAgo, longAgo)

    const db = openDb(t)
    syncCorpus(db, ws.options)
    assert.equal(countRows(db, 'sessions'), 2)
    const record = recordFor(ws.options, mover)

    // Fresher than the row it collides with: §5.4 keeps the fresher file, and that
    // decision is now *reported* on the re-index path instead of being silent.
    write(mover, [header(victimId), userText('the fresher copy of the victim id')])
    const soon = new Date(Date.now() + 60_000)
    fs.utimesSync(mover, soon, soon)

    const result = reindexFile(db, { ...record, id: victimId })
    assert.equal(result.status, 'reindexed')
    assert.deepEqual(result.conflict, { id: victimId, kept: mover, dropped: victim })

    assert.equal(countRows(db, 'sessions'), 1)
    assert.equal(scalar(db, 'select path as v from sessions where id = ?', victimId), mover)
    assert.match(String(rowsOf(db, victimId)[0]?.['text']), /the fresher copy/)
    assertFtsConsistent(db)
})
