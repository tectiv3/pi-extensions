/**
 * §9.1 "Scope" row: exact cwd, toplevel equality, a subdirectory of a repo, a
 * non-repo cwd, shared-root exact match, `all`.
 */

import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import { logList } from './list.ts'
import { DEFAULT_SHARED_ROOT, parseScope, resolveTargets, scopeFilter } from './scope.ts'
import { type Scratch, scratchIndex, seedSession, testDeps } from './testkit.ts'

const SHARED = '/home/user/code'

function corpus(t: TestContext): Scratch {
    const scratch = scratchIndex(t)
    seedSession(scratch.db, {
        id: 'shared-root',
        cwd: SHARED,
        started: '2026-01-05T00:00:00.000Z',
    })
    seedSession(scratch.db, {
        id: 'shared-child',
        cwd: `${SHARED}/demo`,
        toplevel: `${SHARED}/demo`,
        started: '2026-01-04T00:00:00.000Z',
    })
    seedSession(scratch.db, {
        id: 'repo-root',
        cwd: '/repo',
        toplevel: '/repo',
        started: '2026-01-03T00:00:00.000Z',
    })
    seedSession(scratch.db, {
        id: 'repo-sub',
        cwd: '/repo/sub',
        toplevel: '/repo',
        started: '2026-01-02T00:00:00.000Z',
    })
    seedSession(scratch.db, {
        id: 'unrelated',
        cwd: '/elsewhere',
        started: '2026-01-01T00:00:00.000Z',
    })
    seedSession(scratch.db, {
        id: 'wildcard-bleed',
        cwd: '/home/user/myXproj/x',
        started: '2025-12-31T00:00:00.000Z',
    })
    return scratch
}

async function ids(
    scratch: Scratch,
    cwd: string,
    toplevel: string | null,
    scope?: string
): Promise<string[]> {
    const result = await logList(
        testDeps({ db: scratch.db, cwd, toplevel, sharedRoot: SHARED }),
        { scope }
    )
    assert.equal(result.isError, undefined, result.text)
    return result.text
        .split('\n')
        .slice(1)
        .filter(line => !line.startsWith('('))
        .map(line => line.split(' | ')[0] ?? '')
}

test('project scope matches the exact cwd at a non-repository cwd', async t => {
    const scratch = corpus(t)
    // The shared root is in every project's default scope by design (§5, §6).
    assert.deepEqual(await ids(scratch, '/elsewhere', null), ['shared-root', 'unrelated'])
})

test('project scope includes every session of the same git toplevel', async t => {
    const scratch = corpus(t)
    assert.deepEqual(await ids(scratch, '/repo/sub', '/repo'), [
        'shared-root',
        'repo-root',
        'repo-sub',
    ])
    assert.deepEqual(await ids(scratch, '/repo', '/repo'), [
        'shared-root',
        'repo-root',
        'repo-sub',
    ])
})

test('a non-repo cwd does not pull in descendants through a string prefix', async t => {
    const scratch = corpus(t)
    assert.deepEqual(await ids(scratch, '/home/user/my_proj', null), ['shared-root'])
})

test('the shared root matches its own cwd exactly, never its descendants', async t => {
    const scratch = corpus(t)
    assert.deepEqual(await ids(scratch, SHARED, null), ['shared-root'])
})

test('all has no filter', async t => {
    const scratch = corpus(t)
    assert.deepEqual(await ids(scratch, '/elsewhere', null, 'all'), [
        'shared-root',
        'shared-child',
        'repo-root',
        'repo-sub',
        'unrelated',
        'wildcard-bleed',
    ])
})

test('an unknown scope is the default, not an error', async t => {
    const scratch = corpus(t)
    assert.deepEqual(await ids(scratch, '/elsewhere', null, 'nonsense'), [
        'shared-root',
        'unrelated',
    ])
    assert.equal(parseScope(undefined), 'project')
    assert.equal(parseScope('ALL'), 'all')
    assert.equal(parseScope(' project '), 'project')
})

test('the predicate has no LIKE and binds the three §6 values', () => {
    const targets = resolveTargets(SHARED, DEFAULT_SHARED_ROOT, () => '/repo')
    const filter = scopeFilter('project', targets)
    assert.doesNotMatch(filter.where, /like/i)
    assert.equal(
        filter.where,
        '(s.cwd = :cwd or (:toplevel is not null and s.toplevel = :toplevel) ' +
            'or s.cwd = :sharedRoot)'
    )
    assert.deepEqual(filter.params, {
        cwd: SHARED,
        toplevel: '/repo',
        sharedRoot: DEFAULT_SHARED_ROOT,
    })
    assert.deepEqual(scopeFilter('all', targets), { where: '1 = 1', params: {} })
    assert.equal(DEFAULT_SHARED_ROOT, '/home/ubuntu/code')
})
