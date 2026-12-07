import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'node:test'
import { prepareLogQuery, renderLogQueryRows, toFtsQuery, wrapLogQuery } from './sanitize.ts'

describe('toFtsQuery', () => {
    // The three measured failure modes from §6, plus their neighbors.
    test('c++ loses the operator characters instead of raising syntax error near "+"', () => {
        assert.equal(toFtsQuery('c++'), '"c"')
    })

    test('--session-dir splits on "-" rather than deleting it', () => {
        assert.equal(toFtsQuery('--session-dir'), '"session" AND "dir"')
        // Deleting the dashes instead is the measured regression: `sessiondir` → 0 hits.
        assert.notEqual(toFtsQuery('--session-dir'), '"sessiondir"')
    })

    test('a*b drops the prefix operator', () => {
        assert.equal(toFtsQuery('a*b'), '"ab"')
    })

    test('unbalanced quotes are dropped, not carried into the query', () => {
        assert.equal(toFtsQuery('a"b'), '"ab"')
        assert.equal(toFtsQuery('"unclosed'), '"unclosed"')
    })

    test('punctuation-only input yields null so the caller asks for terms', () => {
        assert.equal(toFtsQuery('+++ *** ::: ((( )))'), null)
        assert.equal(toFtsQuery(''), null)
        assert.equal(toFtsQuery('   \t\n  '), null)
        assert.equal(toFtsQuery('-'), null)
        assert.equal(toFtsQuery('---'), null)
    })

    test('multi-token input is joined with AND', () => {
        assert.equal(toFtsQuery('foo bar'), '"foo" AND "bar"')
        assert.equal(toFtsQuery('foo-bar baz'), '"foo" AND "bar" AND "baz"')
        assert.equal(toFtsQuery('(a b)'), '"a" AND "b"')
        assert.equal(toFtsQuery('tool:bash'), '"toolbash"')
    })

    test('unicode tokens survive intact', () => {
        assert.equal(toFtsQuery('héllo wörld 日本語'), '"héllo" AND "wörld" AND "日本語"')
    })

    test('every non-null result is a sequence of quoted tokens', () => {
        for (const input of [
            'c++',
            '--session-dir',
            'a"b',
            'AND OR NOT NEAR',
            '^boot',
            'x:y*z',
        ]) {
            const query = toFtsQuery(input)
            assert.ok(query !== null, input)
            assert.match(query, /^"[^"]*"(?: AND "[^"]*")*$/, input)
        }
    })
})

describe('toFtsQuery against real FTS5', () => {
    const openDb = () => {
        const db = new DatabaseSync(':memory:')
        db.exec('CREATE VIRTUAL TABLE blocks_fts USING fts5(text)')
        const insert = db.prepare('INSERT INTO blocks_fts(text) VALUES (?)')
        insert.run('session dir config uses c plus plus ab')
        return db
    }
    const count = (db: DatabaseSync, query: string) =>
        db.prepare('SELECT rowid FROM blocks_fts WHERE blocks_fts MATCH ?').all(query).length

    test('raw operator input fails on FTS5 but the sanitized form matches', () => {
        const db = openDb()
        assert.throws(() => count(db, 'c++'), /syntax error/)
        assert.equal(count(db, toFtsQuery('c++')!), 1)
        assert.throws(() => count(db, '--session-dir'), /(syntax error|no such column)/)
        assert.equal(count(db, toFtsQuery('--session-dir')!), 1)
        assert.throws(() => count(db, 'a"b'), /(syntax error|unterminated)/)
        assert.equal(count(db, toFtsQuery('a"b')!), 1)
    })

    test('deleting "-" instead of splitting returns zero hits', () => {
        const db = openDb()
        assert.equal(count(db, '"sessiondir"'), 0)
    })
})

describe('prepareLogQuery', () => {
    test('strips a trailing semicolon so the wrap stays a valid statement', () => {
        assert.deepEqual(prepareLogQuery('SELECT 1;'), { ok: true, sql: 'SELECT 1' })
        assert.deepEqual(prepareLogQuery('  select 1 ;  '), { ok: true, sql: 'select 1' })
        assert.deepEqual(prepareLogQuery('SELECT 1; -- done'), { ok: true, sql: 'SELECT 1' })
    })

    test('the wrapped form of a semicolon-terminated query actually runs', () => {
        const prepared = prepareLogQuery('select 1 as n;')
        assert.equal(prepared.ok, true)
        if (!prepared.ok) return
        const db = new DatabaseSync(':memory:')
        const rows = db.prepare(wrapLogQuery(prepared.sql)).all()
        // node:sqlite hands back null-prototype objects; compare on plain copies.
        assert.deepEqual(
            rows.map(row => ({ ...row })),
            [{ n: 1 }]
        )
    })

    test('a semicolon inside a string literal is not a statement separator', () => {
        assert.deepEqual(prepareLogQuery("SELECT ';'"), { ok: true, sql: "SELECT ';'" })
        assert.deepEqual(prepareLogQuery("SELECT 'a;b' AS s"), {
            ok: true,
            sql: "SELECT 'a;b' AS s",
        })
        assert.deepEqual(prepareLogQuery('SELECT "a;b" FROM t'), {
            ok: true,
            sql: 'SELECT "a;b" FROM t',
        })
    })

    test('a dash-dash inside a string literal is not a comment', () => {
        assert.deepEqual(prepareLogQuery("SELECT '--', 1"), {
            ok: true,
            sql: "SELECT '--', 1",
        })
    })

    test('rejects two statements', () => {
        const prepared = prepareLogQuery('SELECT 1; SELECT 2')
        assert.equal(prepared.ok, false)
        if (prepared.ok) return
        assert.match(prepared.error, /Only one statement/)
    })

    test('rejects a non-SELECT prefix', () => {
        for (const sql of [
            'insert into t values (1)',
            'delete from t',
            'UPDATE t SET a = 1',
            '(SELECT 1)',
        ]) {
            const prepared = prepareLogQuery(sql)
            assert.equal(prepared.ok, false, sql)
            if (prepared.ok) continue
            assert.match(prepared.error, /start with SELECT or WITH/)
        }
    })

    test('accepts WITH … INSERT and documents why enforcement lives elsewhere', () => {
        // Legal SQLite that writes; the prefix rule cannot imply read-only. This is
        // why the read-only handle, not this gate, is the enforcement point (§6).
        const sql = 'WITH x AS (SELECT 1 AS n) INSERT INTO t SELECT n FROM x'
        assert.deepEqual(prepareLogQuery(sql), { ok: true, sql })

        // The real write is rejected by a `query_only` handle, not by the gate.
        const db = new DatabaseSync(':memory:')
        db.exec('CREATE TABLE t(n)')
        db.exec('PRAGMA query_only = 1')
        assert.throws(() => db.exec(sql), /(readonly|read-only|not authorized)/i)
    })

    test('rejects ATTACH, PRAGMA and RECURSIVE as keywords', () => {
        const attach = prepareLogQuery("SELECT 1 WHERE 1 = 1 ATTACH DATABASE 'x' AS y")
        assert.equal(attach.ok, false)
        if (!attach.ok) assert.match(attach.error, /ATTACH/)

        const pragma = prepareLogQuery('SELECT * FROM (SELECT 1) WHERE pragma = 1')
        assert.equal(pragma.ok, false)
        if (!pragma.ok) assert.match(pragma.error, /PRAGMA/)

        const recursive = prepareLogQuery('WITH RECURSIVE c(x) AS (SELECT 1) SELECT * FROM c')
        assert.equal(recursive.ok, false)
        if (!recursive.ok) assert.match(recursive.error, /RECURSIVE/)
    })

    test('keyword bans are word-boundary only', () => {
        assert.equal(prepareLogQuery('SELECT attacker FROM t').ok, true)
        assert.equal(prepareLogQuery('SELECT pragmatics FROM t').ok, true)
        assert.equal(prepareLogQuery('SELECT attaches FROM t').ok, true)
    })

    test('keyword bans do not see inside string literals', () => {
        assert.equal(prepareLogQuery("SELECT 'attach', 'pragma', 'recursive'").ok, true)
    })

    test('comments before SELECT are allowed and stripped', () => {
        assert.deepEqual(prepareLogQuery('-- leading note\nSELECT 1'), {
            ok: true,
            sql: 'SELECT 1',
        })
        assert.deepEqual(prepareLogQuery('/* leading */ SELECT 1'), {
            ok: true,
            sql: 'SELECT 1',
        })
        assert.deepEqual(prepareLogQuery('SELECT 1 /* trailing */'), {
            ok: true,
            sql: 'SELECT 1',
        })
    })

    test('comments are stripped before the single-statement check', () => {
        assert.equal(prepareLogQuery('SELECT 1; /* bye */').ok, true)
        assert.equal(prepareLogQuery('SELECT 1 /* ; */').ok, true)
    })

    test('empty or comment-only input is rejected', () => {
        for (const sql of ['', '   ', '\n\t ', '-- nothing here', '/* nothing */', ';']) {
            const prepared = prepareLogQuery(sql)
            assert.equal(prepared.ok, false, JSON.stringify(sql))
            if (prepared.ok) continue
            assert.match(prepared.error, /Empty statement/)
        }
    })

    test('the prepared SQL is comment-free so the wrap cannot break on it', () => {
        const prepared = prepareLogQuery('SELECT 1 -- tail\n')
        assert.deepEqual(prepared, { ok: true, sql: 'SELECT 1' })
    })
})

describe('wrapLogQuery', () => {
    test('bounds rows with the outer limit', () => {
        assert.equal(
            wrapLogQuery('SELECT * FROM sessions'),
            'SELECT * FROM (SELECT * FROM sessions) LIMIT 201'
        )
    })
})

describe('renderLogQueryRows', () => {
    test('renders a header line plus one line per row', () => {
        const { text, notes } = renderLogQueryRows([
            { session: 'abc', seq: 1 },
            { session: 'def', seq: 2 },
        ])
        assert.equal(text, 'session|seq\nabc|1\ndef|2')
        assert.deepEqual(notes, [])
    })

    test('caps rows and notes exactly how many were hidden', () => {
        const rows = Array.from({ length: 5 }, (_, i) => ({ n: i }))
        const { text, notes } = renderLogQueryRows(rows, { maxRows: 2 })
        assert.equal(text, 'n\n0\n1')
        assert.deepEqual(notes, ['3 more rows not shown'])
    })

    test('caps cells and counts truncations', () => {
        const { text, notes } = renderLogQueryRows([{ a: 'x'.repeat(10) }], {
            maxCellChars: 4,
        })
        assert.equal(text, 'a\nxxxx…')
        assert.deepEqual(notes, ['1 cell truncated at 4 chars'])
    })

    test('counts each truncated cell separately and pluralizes', () => {
        const { notes } = renderLogQueryRows([{ a: 'x'.repeat(10), b: 'y'.repeat(10) }], {
            maxCellChars: 4,
        })
        assert.deepEqual(notes, ['2 cells truncated at 4 chars'])
    })

    test('reports the row cap before the cell note', () => {
        const rows = [{ a: 'x'.repeat(10) }, { a: 'y'.repeat(10) }, { a: 'z'.repeat(10) }]
        const { notes } = renderLogQueryRows(rows, { maxRows: 1, maxCellChars: 5 })
        assert.deepEqual(notes, ['2 more rows not shown', '1 cell truncated at 5 chars'])
    })

    test('renders NULL distinctly from the string "NULL" and the empty string', () => {
        const { text } = renderLogQueryRows([{ a: null, b: 'NULL', c: '' }])
        assert.equal(text, 'a|b|c\nNULL|"NULL"|')
    })

    test('JSON-stringifies non-string cells', () => {
        const { text } = renderLogQueryRows([
            {
                num: 42,
                flag: true,
                obj: { a: 1 },
                arr: [1, 2],
                big: 9007199254740993n,
                blob: new Uint8Array([1, 2, 3]),
            },
        ])
        assert.equal(
            text,
            'num|flag|obj|arr|big|blob\n42|true|{"a":1}|[1,2]|9007199254740993|<blob 3 bytes>'
        )
    })

    test('missing keys render as NULL', () => {
        const { text } = renderLogQueryRows([{ a: 1 }, { b: 2 }])
        assert.equal(text, 'a\n1\nNULL')
    })

    test('no rows', () => {
        assert.deepEqual(renderLogQueryRows([]), { text: '(no rows)', notes: [] })
    })

    test('maxRows 0 hides everything', () => {
        const { text, notes } = renderLogQueryRows([{ n: 1 }, { n: 2 }], { maxRows: 0 })
        assert.equal(text, 'n')
        assert.deepEqual(notes, ['2 more rows not shown'])
    })
})
