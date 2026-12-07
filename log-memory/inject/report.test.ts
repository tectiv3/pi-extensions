/**
 * `/log pins` output: the sync counts §7 asks for, the dangling refs §8.2 says are
 * listed, and the cap arithmetic of the block it just cached.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import type { RefreshedSection } from './cache.ts'
import { pinsReport } from './report.ts'
import { PROSE } from './section.ts'

function refreshed(extra: Partial<RefreshedSection> = {}): RefreshedSection {
    return {
        section: {
            text: `${PROSE}\n\nnotes/alpha — # Alpha`,
            stats: { project: 1, global: 0, lines: 1, chars: 18 },
            degraded: null,
        },
        sync: { scanned: 33, inserted: 32, deleted: 1, unreadable: 0, dangling: [] },
        syncError: null,
        ...extra,
    }
}

test('the report names every sync count and the cap arithmetic', () => {
    const report = pinsReport(refreshed())
    assert.ok(
        report.startsWith(
            'log-memory pins: scanned 33, inserted 32, deleted 1, unreadable 0, dangling 0'
        ),
        report
    )
    assert.ok(
        report.includes(
            'pins index: project 1/40 + global 0/20 = 1/60 lines, 18/2400 chars ' +
                '(project 1920, global 480)'
        ),
        report
    )
    const text = `${PROSE}\n\nnotes/alpha — # Alpha`
    assert.ok(
        report.includes(
            `section: ${PROSE.split('\n').length + 2} lines, ${text.length} chars, ` +
                `${Buffer.byteLength(text, 'utf8')} B`
        ),
        report
    )
})

test('dangling refs are listed one by one', () => {
    const report = pinsReport(
        refreshed({
            sync: {
                scanned: 2,
                inserted: 2,
                deleted: 0,
                unreadable: 1,
                dangling: ['01a0c11e-3f44@12', '01a0a080-c097@169'],
            },
        })
    )
    assert.ok(report.includes('dangling 2'), report)
    assert.ok(report.includes('dangling refs: 01a0c11e-3f44@12, 01a0a080-c097@169'), report)
})

test('a failed or skipped sync says so instead of reporting zeroes', () => {
    const failed = pinsReport(refreshed({ sync: null, syncError: 'index busy, retry' }))
    assert.ok(failed.includes('sync failed (index busy, retry)'), failed)

    const skipped = pinsReport(refreshed({ sync: null }))
    assert.ok(skipped.includes('sync skipped (the index is busy)'), skipped)
})

test('a degraded block and an unfinished index are both stated', () => {
    const report = pinsReport(
        refreshed({
            section: {
                text: PROSE,
                stats: { project: 0, global: 0, lines: 0, chars: 0 },
                degraded: 'no such table: pins',
            },
        }),
        'warming 3/104; pin refs may not resolve yet'
    )
    assert.ok(report.includes('section degraded: no such table: pins'), report)
    assert.ok(report.includes('index: warming 3/104; pin refs may not resolve yet'), report)
})
