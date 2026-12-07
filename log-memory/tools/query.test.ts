/**
 * §9.1 "Tools" row for `log_query`: the UX gate, enforcement on the read-only
 * handle (including `WITH … INSERT`), trailing `;`, the row and cell caps, and the
 * "no read-write fallback" failure mode.
 */

import assert from 'node:assert/strict'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { BUSY_MESSAGE } from '../store/db.ts'
import { logQuery } from './query.ts'
import { count, scratchIndex, seedBlock, seedSession, testDeps } from './testkit.ts'

test('a trailing semicolon and a trailing comment are accepted', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'one', cwd: '/repo' })
    const deps = testDeps({ db: scratch.db, dbPath: scratch.indexPath })

    const plain = await logQuery(deps, { sql: 'select count(*) as n from sessions;' })
    assert.equal(plain.isError, undefined, plain.text)
    assert.match(plain.text, /^n\n1\n/)

    const commented = await logQuery(deps, {
        sql: 'select count(*) as n from sessions; -- done',
    })
    assert.equal(commented.isError, undefined, commented.text)
    assert.match(commented.text, /^n\n1\n/)
})

test('the gate rejects INSERT, UPDATE, ATTACH, PRAGMA, RECURSIVE and two statements', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'one', cwd: '/repo' })
    const deps = testDeps({ db: scratch.db, dbPath: scratch.indexPath })

    for (const [sql, pattern] of [
        [
            "insert into pins (scope, project, key, path, first_line, body, mtime) values ('global','','k','p','f','b',0)",
            /must start with SELECT or WITH/,
        ],
        ["update sessions set name = 'x'", /must start with SELECT or WITH/],
        ["attach database '/tmp/other.db' as other", /must start with SELECT or WITH/],
        ['select 1; pragma journal_mode', /Only one statement is allowed/],
        [
            'select * from sqlite_master where name = 1; drop table pins',
            /Only one statement is allowed/,
        ],
    ] as const) {
        const result = await logQuery(deps, { sql })
        assert.equal(result.isError, true, sql)
        assert.match(result.text, pattern, sql)
    }

    const attach = await logQuery(deps, {
        sql: "select 1 where 1 = 1 attach database 'x' as y",
    })
    assert.equal(attach.isError, true)
    assert.match(attach.text, /ATTACH is not allowed/)

    const pragma = await logQuery(deps, { sql: 'select 1 from (select 1) where pragma = 1' })
    assert.equal(pragma.isError, true)
    assert.match(pragma.text, /PRAGMA is not allowed/)

    const recursive = await logQuery(deps, {
        sql: 'with recursive c(x) as (select 1 union all select x + 1 from c) select * from c',
    })
    assert.equal(recursive.isError, true)
    assert.match(recursive.text, /RECURSIVE is not allowed/)
})

test('the read-only handle rejects WITH … INSERT, which the gate lets through', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'one', cwd: '/repo' })
    const deps = testDeps({ db: scratch.db, dbPath: scratch.indexPath })
    const sql =
        "with c as (select 'x' as name) insert into sessions (id, path, corpus, cwd, project, bytes, mtime, offset, entries, blocks) select name, '/p', 'session', '/repo', 'repo', 0, 0, 0, 0, 0 from c"

    const result = await logQuery(deps, { sql })
    assert.equal(result.isError, true, result.text)
    assert.equal(count(scratch.db, 'select count(*) as n from sessions'), 1)

    // The write itself is refused by the handle: the wrapper's `SELECT * FROM (…)`
    // happens to reject this shape first, which is why the enforcement is tested
    // against the same statement unwrapped.
    const ro = new DatabaseSync(scratch.indexPath, { readOnly: true })
    try {
        ro.exec('pragma query_only = 1')
        assert.throws(() => ro.exec(sql), /readonly/i)
    } finally {
        ro.close()
    }
    assert.equal(count(scratch.db, 'select count(*) as n from sessions'), 1)
})

test('both handles enforce read-only: the second one directly, the process handle by never being used', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'one', cwd: '/repo' })

    // The read-only connection on its own terms.
    const ro = new DatabaseSync(scratch.indexPath, { readOnly: true })
    try {
        ro.exec('pragma query_only = 1')
        assert.throws(() => ro.exec("insert into sessions (id) values ('x')"), /readonly/i)
        assert.throws(() => ro.exec("update sessions set name = 'x'"), /readonly/i)
        assert.throws(() => ro.exec('create temp table t (a)'), /readonly/i)
    } finally {
        ro.close()
    }

    // `log_query` must not touch the process handle: hand it one that is closed.
    const closed = new DatabaseSync(scratch.indexPath)
    closed.close()
    const result = await logQuery(testDeps({ db: closed, dbPath: scratch.indexPath }), {
        sql: 'select count(*) as n from sessions',
    })
    assert.equal(result.isError, undefined, result.text)
    assert.match(result.text, /^n\n1\n/)
})

test('200 rows and 2000 characters per cell are the caps, with notes', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'many', cwd: '/repo' })
    for (let i = 0; i < 250; i++)
        seedBlock(scratch.db, { session: 'many', seq: i, text: 'short' })
    seedBlock(scratch.db, { session: 'many', seq: 999, text: 'x'.repeat(3000) })

    const deps = testDeps({ db: scratch.db, dbPath: scratch.indexPath })
    const rows = await logQuery(deps, { sql: 'select seq from blocks order by seq' })
    assert.equal(rows.isError, undefined, rows.text)
    const dataLines = rows.text
        .split('\n')
        .slice(1)
        .filter(line => /^\d+$/.test(line))
    assert.equal(dataLines.length, 200)
    assert.match(rows.text, /\(201 rows; 1 more rows not shown\)/)

    const cell = await logQuery(deps, { sql: 'select text from blocks where seq = 999' })
    const value = cell.text.split('\n')[1] ?? ''
    assert.equal(value.length, 2001)
    assert.ok(value.endsWith('…'))
    assert.match(cell.text, /1 cell truncated at 2000 chars/)
})

test('a result is capped in total, not just per cell, and says so', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'wide', cwd: '/repo' })
    // 20 rows x 2 001 rendered chars of one cell: the per-cell cap is satisfied and
    // the result is still 40 000 chars, which is the budget that has to stop it.
    for (let i = 0; i < 20; i++)
        seedBlock(scratch.db, { session: 'wide', seq: i, text: 'x'.repeat(3000) })

    const result = await logQuery(testDeps({ db: scratch.db, dbPath: scratch.indexPath }), {
        sql: 'select text from blocks order by seq',
    })
    assert.equal(result.isError, undefined, result.text)
    assert.ok(result.text.length <= 41_000, `total output was ${result.text.length} chars`)
    assert.match(result.text, /more rows not shown \(output capped at 40000 chars\)/)
    // The per-cell truncation is still reported alongside it.
    assert.match(result.text, /cells truncated at 2000 chars/)
})

test('the read-only handle takes the injected busy_timeout', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'one', cwd: '/repo' })
    // Rollback-journal mode: an EXCLUSIVE lock then blocks readers, which is how the
    // lock wait becomes observable. WAL readers would just read the snapshot.
    scratch.db.exec('pragma journal_mode = delete')

    const blocker = new DatabaseSync(scratch.indexPath)
    blocker.exec('begin exclusive')
    const started = Date.now()
    let result
    try {
        result = await logQuery(
            { ...testDeps({ db: scratch.db, dbPath: scratch.indexPath }), busyTimeoutMs: 50 },
            { sql: 'select count(*) as n from sessions' }
        )
    } finally {
        blocker.exec('rollback')
        blocker.close()
    }
    const elapsed = Date.now() - started

    // §5.7: BUSY after busy_timeout is the retry message, not a raw SQLite error.
    assert.equal(result.isError, true, result.text)
    assert.equal(result.text, BUSY_MESSAGE)
    // The hardcoded 5000 ms would have held this call for five seconds.
    assert.ok(elapsed < 2000, `the injected busy_timeout was ignored (${elapsed} ms)`)
})

test('a SQL error is an error string, not a throw', async t => {
    const scratch = scratchIndex(t)
    const result = await logQuery(testDeps({ db: scratch.db, dbPath: scratch.indexPath }), {
        sql: 'select * from no_such_table',
    })
    assert.equal(result.isError, true)
    assert.match(result.text, /^log_query: .*no such table: no_such_table/)
    assert.doesNotMatch(result.text, /\n {4}at /)
})

test('an unopenable read-only handle is reported; there is no read-write fallback', async t => {
    const scratch = scratchIndex(t)
    const missing = path.join(scratch.dir, 'absent', 'index.db')
    const result = await logQuery(testDeps({ db: scratch.db, dbPath: missing }), {
        sql: 'select 1',
    })
    assert.equal(result.isError, true)
    assert.match(result.text, /cannot open the index read-only/)
    assert.match(result.text, /No read-write fallback/)
})

test('a warming index prefixes the query result', async t => {
    const scratch = scratchIndex(t)
    const result = await logQuery(
        testDeps({
            db: scratch.db,
            dbPath: scratch.indexPath,
            status: {
                state: 'warming',
                rebuilt: false,
                elapsedMs: 2,
                build: 'sync',
                progress: { done: 5, total: 8 },
            },
        }),
        { sql: 'select 1 as n;' }
    )
    assert.ok(result.text.startsWith('index warming (5/8)\n'))
})

test('a failed build returns the build error verbatim', async t => {
    const scratch = scratchIndex(t)
    const result = await logQuery(
        testDeps({
            db: scratch.db,
            dbPath: scratch.indexPath,
            status: {
                state: 'failed',
                rebuilt: false,
                elapsedMs: 0,
                build: 'none',
                error: 'disk I/O error',
            },
        }),
        { sql: 'select 1' }
    )
    assert.equal(result.isError, true)
    assert.equal(result.text, 'disk I/O error')
})
