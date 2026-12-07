/**
 * §7's cache: built lazily on the first call, re-inserted verbatim after that, and
 * swapped only by `/log pins`. The `reads()` counter is the proxy for "did this
 * turn re-read the store" — a cache hit must not touch it, because a changed block
 * would invalidate the provider's prompt cache from the first section onward.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { type PinRead, type PinSyncMode, createInjection } from './cache.ts'
import { PROSE, type PinIndexSource } from './section.ts'

function source(project: number, global: number): PinIndexSource {
    return {
        project: Array.from({ length: project }, (_, index) => ({
            key: `project/${index}`,
            firstLine: `project pin ${index}`,
        })),
        global: Array.from({ length: global }, (_, index) => ({
            key: `global/${index}`,
            firstLine: `global pin ${index}`,
        })),
    }
}

function read(pins: PinIndexSource, extra: Partial<PinRead> = {}): PinRead {
    return { source: pins, sync: null, syncError: null, ...extra }
}

test('nothing is read until the first call, and the block is then cached', () => {
    let calls = 0
    const injection = createInjection(() => {
        calls += 1
        return read(source(2, 1))
    })

    assert.equal(injection.reads(), 0, 'registration must not compute the block')

    const first = injection.section('/repo')
    assert.equal(calls, 1)
    assert.ok(first.text.startsWith(PROSE))
    assert.deepEqual(first.stats, { project: 2, global: 1, lines: 3, chars: 75 })

    // §7: a second turn re-inserts the identical string and does not re-read.
    const second = injection.section('/repo')
    assert.equal(calls, 1, 'a cache hit must not touch the store')
    assert.equal(second.text, first.text)
    assert.deepEqual(second.stats, first.stats)
})

test('a block that could not be built degrades to the prose and is not retried', () => {
    let calls = 0
    const injection = createInjection(() => {
        calls += 1
        throw new Error('no such table: pins')
    })

    const section = injection.section('/repo')
    assert.equal(section.text, PROSE)
    assert.equal(section.degraded, 'no such table: pins')
    assert.deepEqual(section.stats, { project: 0, global: 0, lines: 0, chars: 0 })

    // Retrying per turn would fail again and could change the prompt if it did not.
    assert.equal(injection.section('/repo').degraded, 'no such table: pins')
    assert.equal(calls, 1)
})

test('a replaced session rebuilds after reset', () => {
    let calls = 0
    const injection = createInjection(() => {
        calls += 1
        return read(source(1, 0))
    })

    injection.section('/repo')
    injection.reset()
    injection.section('/repo')
    assert.equal(calls, 2)
})

test('the cwd is part of the key: another project rebuilds the snapshot', () => {
    const seen: string[] = []
    const injection = createInjection(cwd => {
        seen.push(cwd)
        return read(source(cwd === '/a' ? 1 : 2, 0))
    })

    assert.equal(injection.section('/a').stats.project, 1)
    assert.equal(injection.section('/a').stats.project, 1)
    assert.equal(injection.section('/b').stats.project, 2)
    assert.deepEqual(seen, ['/a', '/b'])
})

test('section() does not wait for the lock, refresh() does', () => {
    const modes: PinSyncMode[] = []
    const injection = createInjection((_cwd, mode) => {
        modes.push(mode)
        return read(source(1, 1))
    })

    injection.section('/repo')
    injection.refresh('/repo')
    assert.deepEqual(modes, ['defer', 'wait'])
})

test('/log pins swaps the cached block when the pins changed', () => {
    let version = 1
    const injection = createInjection(() => read(source(version, 0)))

    const before = injection.section('/repo').text
    version = 2
    assert.equal(injection.section('/repo').text, before, 'a turn must not see the change')

    const refreshed = injection.refresh('/repo')
    assert.notEqual(refreshed.section.text, before)
    // The cache now holds the refreshed bytes, so the next turn re-inserts them.
    assert.equal(injection.section('/repo').text, refreshed.section.text)
})

test('/log pins leaves an unchanged block byte-identical', () => {
    const injection = createInjection(() => read(source(3, 2)))
    const first = injection.section('/repo').text
    const refreshed = injection.refresh('/repo')
    assert.equal(refreshed.section.text, first)
    assert.equal(injection.section('/repo').text, first)
})

test('the refresh reports the sync counts and a sync error without degrading the block', () => {
    const counts = {
        scanned: 33,
        inserted: 32,
        deleted: 1,
        unreadable: 0,
        dangling: ['01a0c11e-3f44@12'],
    }
    const injection = createInjection(() =>
        read(source(1, 1), { sync: counts, syncError: 'index busy, retry' })
    )

    const refreshed = injection.refresh('/repo')
    assert.deepEqual(refreshed.sync, counts)
    assert.equal(refreshed.syncError, 'index busy, retry')
    // The block came from the pin files, so a failed sync says nothing about it.
    assert.equal(refreshed.section.degraded, null)
    assert.ok(refreshed.section.text.includes('project/0 — project pin 0'))
})
