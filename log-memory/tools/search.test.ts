/**
 * §9.1 "Tools" row for `log_search`: pins first, bm25 ordering, the 10/50 limits,
 * filters, and the sanitizer end-to-end (`c++`, `--session-dir`, `a*b`, unbalanced
 * quotes) plus the single phrase retry.
 */

import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'

import { logSearch } from './search.ts'
import {
    type Scratch,
    scratchIndex,
    seedBlock,
    seedPin,
    seedSession,
    testDeps,
} from './testkit.ts'

const NO_SHARED = '/nowhere'

function deps(
    scratch: Scratch,
    db: DatabaseSync = scratch.db,
    extra: Record<string, unknown> = {}
) {
    // The project pin tier is keyed by toplevel path, not by the cwd token.
    return testDeps({ db, sharedRoot: NO_SHARED, cwd: '/repo', toplevel: '/repo', ...extra })
}

function corpus(t: TestContext): Scratch {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'sess-a', cwd: '/repo', project: 'repo' })
    seedSession(scratch.db, { id: 'sess-b', cwd: '/elsewhere', project: 'elsewhere' })
    seedBlock(scratch.db, {
        session: 'sess-a',
        seq: 1,
        text: 'the session dir lives in cli flags',
        ts: '2026-01-01T10:00:00.000Z',
    })
    seedBlock(scratch.db, {
        session: 'sess-a',
        seq: 2,
        role: 'assistant',
        kind: 'toolCall',
        tool: 'bash',
        text: 'search for a c plus plus symbol',
        ts: '2026-01-02T10:00:00.000Z',
    })
    seedBlock(scratch.db, {
        session: 'sess-a',
        seq: 3,
        role: 'toolResult',
        tool: 'read',
        text: 'compaction summary text',
        ts: '2026-01-03T10:00:00.000Z',
    })
    seedBlock(scratch.db, { session: 'sess-b', seq: 1, text: 'session of another project' })
    return scratch
}

test('a hit carries session, seq, role, tool, ts, score and snippet', async t => {
    const scratch = corpus(t)
    const result = await logSearch(deps(scratch), { query: 'session', scope: 'all' })
    assert.equal(result.isError, undefined, result.text)
    const line = result.text.split('\n').find(entry => entry.startsWith('sess-a seq=1 '))
    assert.ok(line !== undefined, result.text)
    assert.match(line, /^sess-a seq=1 user 2026-01-01T10:00:00\.000Z score=-?\d+\.\d{3} :: /)
    assert.match(line, /\[session\]/)
    assert.match(result.text, /\d+ block hits, 0 pin hits, scope all/)
})

test('pin hits come first and are labelled [pin] regardless of score', async t => {
    const scratch = corpus(t)
    seedPin(scratch.db, {
        scope: 'project',
        project: '/repo',
        key: 'infra/tokens',
        body: 'the session token is rotated',
    })
    seedPin(scratch.db, {
        scope: 'global',
        key: 'global/sessions',
        body: 'sessions live in the agent dir',
    })
    const result = await logSearch(deps(scratch), { query: 'session' })
    const lines = result.text.split('\n')
    assert.ok(lines[0]?.startsWith('[pin] project/infra/tokens :: '), result.text)
    assert.ok(lines[1]?.startsWith('[pin] global/global/sessions :: '), result.text)
    assert.ok(lines[2]?.startsWith('sess-a seq=1 '), result.text)
})

test('pin hits follow the scope: all does not filter by project', async t => {
    const scratch = corpus(t)
    seedPin(scratch.db, {
        scope: 'project',
        project: 'elsewhere',
        key: 'other',
        body: 'session',
    })
    assert.doesNotMatch((await logSearch(deps(scratch), { query: 'session' })).text, /\[pin\]/)
    assert.match(
        (await logSearch(deps(scratch), { query: 'session', scope: 'all' })).text,
        /\[pin\] project\/other/
    )
})

test('sanitization end-to-end: c++, --session-dir, a*b, unbalanced quotes', async t => {
    const scratch = corpus(t)
    for (const query of ['c++', '--session-dir', 'a*b', '"session dir', '+++*()":']) {
        const result = await logSearch(deps(scratch), { query, scope: 'all' })
        if (query === '+++*()":') {
            assert.equal(result.isError, true, result.text)
            assert.match(result.text, /no searchable terms/)
            continue
        }
        assert.equal(result.isError, undefined, `${query}: ${result.text}`)
    }
    // The named case: splitting on `-` keeps `session AND dir` (deleting the dash
    // would produce `sessiondir` and zero hits).
    assert.match(
        (await logSearch(deps(scratch), { query: '--session-dir', scope: 'all' })).text,
        /sess-a seq=1 /
    )
})

test('limit defaults to 10 and clamps at 50', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'many', cwd: '/repo' })
    for (let i = 0; i < 60; i++)
        seedBlock(scratch.db, { session: 'many', seq: i, text: 'needle' })

    const byDefault = await logSearch(deps(scratch), { query: 'needle' })
    assert.equal(
        byDefault.text.split('\n').filter(line => line.startsWith('many seq=')).length,
        10
    )
    assert.match(byDefault.text, /block limit 10 reached/)

    const clamped = await logSearch(deps(scratch), { query: 'needle', limit: 500 })
    assert.equal(
        clamped.text.split('\n').filter(line => line.startsWith('many seq=')).length,
        50
    )

    const floored = await logSearch(deps(scratch), { query: 'needle', limit: -3 })
    assert.equal(
        floored.text.split('\n').filter(line => line.startsWith('many seq=')).length,
        1
    )
})

test('role, kind and tool filters are exact', async t => {
    const scratch = corpus(t)
    const tool = await logSearch(deps(scratch), { query: 'search', tool: 'bash' })
    assert.match(tool.text, /sess-a seq=2 assistant \(bash\)/)

    const wrongTool = await logSearch(deps(scratch), { query: 'search', tool: 'read' })
    assert.match(wrongTool.text, /\(no hits\)/)

    const kind = await logSearch(deps(scratch), { query: 'compaction', kind: 'text' })
    assert.match(kind.text, /sess-a seq=3 toolResult \(read\)/)

    const role = await logSearch(deps(scratch), { query: 'session', role: 'toolResult' })
    assert.match(role.text, /\(no hits\)/)
})

test('since/until filter on the block timestamp', async t => {
    const scratch = corpus(t)
    const jan2 = await logSearch(deps(scratch), {
        query: 'session',
        scope: 'all',
        since: '2026-01-02',
        until: '2026-01-02',
    })
    assert.match(jan2.text, /\(no hits\)/)
    const jan1 = await logSearch(deps(scratch), {
        query: 'session',
        scope: 'all',
        until: '2026-01-01',
    })
    assert.match(jan1.text, /sess-a seq=1 /)
    assert.doesNotMatch(jan1.text, /sess-a seq=2 /)
})

test('scope excludes blocks from sessions outside it', async t => {
    const scratch = corpus(t)
    const project = await logSearch(deps(scratch), { query: 'session' })
    assert.match(project.text, /sess-a seq=1 /)
    assert.doesNotMatch(project.text, /sess-b/)
})

test('an FTS5 error retries once as one quoted phrase, then surfaces the error', async t => {
    const scratch = corpus(t)
    const calls: Array<Record<string, unknown>> = []
    let failed = false
    const flaky = proxyDb(scratch.db, sql => {
        if (!sql.includes('blocks_fts')) return null
        return statement => ({
            all(params: Record<string, unknown>) {
                calls.push(params)
                if (!failed) {
                    failed = true
                    throw new Error('fts5: syntax error near "x"')
                }
                return statement.all(params)
            },
        })
    })

    const result = await logSearch(deps(scratch, flaky), { query: 'session dir' })
    assert.equal(result.isError, undefined, result.text)
    assert.equal(calls.length, 2)
    assert.equal(calls[0]?.['match'], '"session" AND "dir"')
    assert.equal(calls[1]?.['match'], '"session dir"')
    assert.match(result.text, /sess-a seq=1 /)

    const broken = proxyDb(scratch.db, sql =>
        sql.includes('blocks_fts')
            ? () => ({
                  all() {
                      throw new Error('fts5: syntax error near "x"')
                  },
              })
            : null
    )
    const failedResult = await logSearch(deps(scratch, broken), { query: 'session' })
    assert.equal(failedResult.isError, true)
    assert.match(failedResult.text, /log_search: fts5: syntax error near "x"/)
})

test('a pin scan error is a result-level error, not a throw', async t => {
    const scratch = corpus(t)
    const broken = proxyDb(scratch.db, sql =>
        sql.includes('pins_fts')
            ? () => ({
                  all() {
                      throw new Error('database disk image is malformed')
                  },
              })
            : null
    )
    const result = await logSearch(deps(scratch, broken), { query: 'session' })
    assert.equal(result.isError, true)
    assert.match(result.text, /sess-a seq=1 /)
    assert.match(result.text, /pin search failed: database disk image is malformed/)
})

test('a warming index prefixes the search result', async t => {
    const scratch = corpus(t)
    const result = await logSearch(
        deps(scratch, undefined, {
            status: {
                state: 'warming',
                rebuilt: false,
                elapsedMs: 1,
                build: 'worker',
                progress: { done: 1, total: 4 },
            },
        }),
        { query: 'session', scope: 'all' }
    )
    assert.ok(result.text.startsWith('index warming (1/4)\n'))
})

/** A `DatabaseSync` whose `prepare` can be intercepted per statement. */
function proxyDb(
    db: DatabaseSync,
    handler: (
        sql: string
    ) =>
        | null
        | ((statement: { all(params: any): unknown[] }) => { all(params: any): unknown[] })
): DatabaseSync {
    return new Proxy(db, {
        get(target, property) {
            if (property === 'prepare') {
                return (sql: string) => {
                    const replacement = handler(sql)
                    if (replacement === null) return target.prepare(sql)
                    return replacement(target.prepare(sql) as any)
                }
            }
            const value = Reflect.get(target, property, target)
            return typeof value === 'function' ? value.bind(target) : value
        },
    }) as unknown as DatabaseSync
}

test('the block truncation note only appears when hits were actually cut', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'three', cwd: '/repo' })
    for (let i = 0; i < 3; i++)
        seedBlock(scratch.db, { session: 'three', seq: i, text: 'needle' })

    const exact = await logSearch(deps(scratch), { query: 'needle', limit: 3 })
    assert.equal(
        exact.text.split('\n').filter(line => line.startsWith('three seq=')).length,
        3
    )
    assert.doesNotMatch(exact.text, /block limit/)

    const cut = await logSearch(deps(scratch), { query: 'needle', limit: 2 })
    assert.match(cut.text, /block limit 2 reached/)
})
