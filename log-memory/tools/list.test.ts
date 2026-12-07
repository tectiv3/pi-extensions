/**
 * §9.1 "Tools" row for `log_list`: newest first, the §6 field list, the 30/100
 * limits, corpus and time filters, and the warming/failed entry-point states.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { logList } from './list.ts'
import { type Scratch, scratchIndex, seedBlock, seedSession, testDeps } from './testkit.ts'

const NO_SHARED = '/nowhere'

function deps(scratch: Scratch, extra: Record<string, unknown> = {}) {
    return testDeps({ db: scratch.db, sharedRoot: NO_SHARED, cwd: '/repo', ...extra })
}

function rows(text: string): string[] {
    return text.split('\n').filter(line => !line.startsWith('(') && !line.startsWith('id |'))
}

test('sessions come newest first with the §6 fields', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, {
        id: 'older-session',
        cwd: '/repo',
        started: '2026-01-01T00:00:00.000Z',
        name: 'older',
        blocks: 3,
        entries: 9,
    })
    seedSession(scratch.db, {
        id: 'newer-session',
        cwd: '/repo',
        started: '2026-02-01T00:00:00.000Z',
        blocks: 1,
        entries: 2,
    })
    seedBlock(scratch.db, { session: 'older-session', seq: 4, text: 'first user line' })
    seedBlock(scratch.db, {
        session: 'older-session',
        seq: 11,
        role: 'assistant',
        text: 'reply',
    })
    seedBlock(scratch.db, {
        session: 'newer-session',
        seq: 1,
        text: 'second session question',
    })

    const result = await logList(deps(scratch), {})
    assert.equal(result.isError, undefined, result.text)
    const lines = rows(result.text)
    assert.equal(lines.length, 2)
    assert.match(lines[0] ?? '', /^newer-session \| 2026-02-01T00:00:00\.000Z \| 1 \| 1 \| /)
    assert.match(lines[0] ?? '', /\| - \| second session question$/)
    // maxSeq is the highest indexed seq (11), not entries-1 (8): skipped entries
    // advance `entries` without inserting a block (§5.3).
    assert.equal(
        lines[1],
        'older-session | 2026-01-01T00:00:00.000Z | 3 | 11 | repo | older | first user line'
    )
    assert.match(result.text, /\(2 sessions, scope project\)$/)
})

test('the first user line is capped at 80 characters', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'long', cwd: '/repo' })
    seedBlock(scratch.db, {
        session: 'long',
        seq: 1,
        text: `  ${'x'.repeat(200)}\nsecond line  `,
    })
    const result = await logList(deps(scratch), {})
    const line = rows(result.text)[0] ?? ''
    const firstUser = line.split(' | ')[6] ?? ''
    assert.equal(firstUser.length, 81)
    assert.ok(firstUser.endsWith('…'))
})

test('a session with no user block renders a dash, and no blocks means no maxSeq', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'empty', cwd: '/repo' })
    const result = await logList(deps(scratch), {})
    assert.equal(
        rows(result.text)[0],
        'empty | 2026-01-01T00:00:00.000Z | 0 | - | repo | - | -'
    )
})

test('limit defaults to 30 and clamps at 100', async t => {
    const scratch = scratchIndex(t)
    for (let i = 0; i < 35; i++) {
        seedSession(scratch.db, {
            id: `s-${String(i).padStart(2, '0')}`,
            cwd: '/repo',
            started: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        })
    }
    const byDefault = await logList(deps(scratch), {})
    assert.equal(rows(byDefault.text).length, 30)
    assert.match(byDefault.text, /limit 30 reached/)

    const clamped = await logList(deps(scratch), { limit: 500 })
    assert.equal(rows(clamped.text).length, 35)
    assert.doesNotMatch(clamped.text, /limit/)

    const floored = await logList(deps(scratch), { limit: 0 })
    assert.equal(rows(floored.text).length, 1)
})

test('corpus filters sessions from subagent transcripts', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'main', cwd: '/repo', corpus: 'session' })
    seedSession(scratch.db, { id: 'sub', cwd: '/repo', corpus: 'subagent' })

    assert.equal(rows((await logList(deps(scratch), {})).text).length, 2)
    assert.deepEqual(
        rows((await logList(deps(scratch), { corpus: 'subagent' })).text).map(
            line => line.split(' | ')[0]
        ),
        ['sub']
    )
    const bad = await logList(deps(scratch), { corpus: 'nonsense' })
    assert.equal(bad.isError, true)
    assert.match(bad.text, /corpus must be 'session' or 'subagent'/)
})

test('since/until are inclusive and a date-only until covers the whole day', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'jan-2', cwd: '/repo', started: '2026-01-02T00:00:00.000Z' })
    seedSession(scratch.db, {
        id: 'jan-2-late',
        cwd: '/repo',
        started: '2026-01-02T23:59:59.000Z',
    })
    seedSession(scratch.db, { id: 'jan-3', cwd: '/repo', started: '2026-01-03T00:00:00.000Z' })

    const day = rows(
        (await logList(deps(scratch), { since: '2026-01-02', until: '2026-01-02' })).text
    )
    assert.deepEqual(
        day.map(line => line.split(' | ')[0]),
        ['jan-2-late', 'jan-2']
    )

    const since = rows(
        (await logList(deps(scratch), { since: '2026-01-02T23:00:00.000Z' })).text
    )
    assert.deepEqual(
        since.map(line => line.split(' | ')[0]),
        ['jan-3', 'jan-2-late']
    )
})

test('an empty scope says so instead of returning nothing', async t => {
    const scratch = scratchIndex(t)
    const result = await logList(deps(scratch), {})
    assert.equal(result.isError, undefined)
    assert.equal(result.text, '(no sessions in scope project)')
})

test('a warming index proceeds and prefixes the result', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'warm', cwd: '/repo' })
    const result = await logList(
        deps(scratch, {
            status: {
                state: 'warming',
                rebuilt: false,
                elapsedMs: 5,
                build: 'worker',
                progress: { done: 3, total: 9 },
            },
        }),
        {}
    )
    assert.equal(result.isError, undefined)
    assert.ok(result.text.startsWith('index warming (3/9)\n'))
    assert.match(result.text, /^index warming \(3\/9\)\nid \| started \|.*\nwarm \|/)

    const noProgress = await logList(
        deps(scratch, {
            status: { state: 'warming', rebuilt: false, elapsedMs: 5, build: 'none' },
        }),
        {}
    )
    assert.ok(noProgress.text.startsWith('index warming\n'))
})

test('a failed build returns its error verbatim and nothing else', async t => {
    const scratch = scratchIndex(t)
    const result = await logList(
        deps(scratch, {
            status: {
                state: 'failed',
                rebuilt: false,
                elapsedMs: 0,
                build: 'none',
                error: 'SQLITE_CANTOPEN: unable to open /root/index.db',
            },
        }),
        {}
    )
    assert.equal(result.isError, true)
    assert.equal(result.text, 'SQLITE_CANTOPEN: unable to open /root/index.db')
})

test('a lost lock is reported as the §5.7 retry string, not a stack', async t => {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'busy', cwd: '/repo' })
    const busy = new Proxy(scratch.db, {
        get(target, property) {
            if (property === 'prepare') {
                return () => {
                    throw Object.assign(new Error('database is locked'), { errcode: 5 })
                }
            }
            const value = Reflect.get(target, property, target)
            return typeof value === 'function' ? value.bind(target) : value
        },
    }) as typeof scratch.db

    const result = await logList(deps(scratch, { db: busy }), {})
    assert.equal(result.isError, true)
    assert.equal(result.text, 'index busy, retry')
})

test('the truncation note only appears when rows were actually cut', async t => {
    const scratch = scratchIndex(t)
    for (let i = 0; i < 3; i++) {
        seedSession(scratch.db, {
            id: `s-${i}`,
            cwd: '/repo',
            started: `2026-01-0${i + 1}T00:00:00.000Z`,
        })
    }
    const exact = await logList(deps(scratch), { limit: 3 })
    assert.equal(rows(exact.text).length, 3)
    assert.doesNotMatch(exact.text, /limit 3 reached/)

    const cut = await logList(deps(scratch), { limit: 2 })
    assert.equal(rows(cut.text).length, 2)
    assert.match(cut.text, /limit 2 reached/)
})
