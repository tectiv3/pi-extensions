/**
 * §7's block format: the prose byte-for-byte, `key — first line`, project pins
 * before global ones, and the cap arithmetic (60/2 400 total, 40/1 920 project,
 * 20/480 global reserved for the global tier).
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
    GLOBAL_CHARS,
    GLOBAL_LINES,
    MAX_INDEX_CHARS,
    MAX_INDEX_LINES,
    MAX_LINE_CHARS,
    PROJECT_CHARS,
    PROJECT_LINES,
    PROSE,
    SECTION_KEY,
    buildPinIndex,
    buildSection,
    renderPinLine,
    type PinLine,
} from './section.ts'

/** §7's fenced block, copied by hand so the test fails if the constant drifts. */
const SPEC_PROSE =
    'Your own past sessions are searchable, including the part of this session that compaction removed.\n' +
    'log_search finds snippets, log_read returns verbatim turns, log_query runs SQL, log_list lists\n' +
    'sessions. Pins below are a cache of frequently used facts and carry refs into the log: trust them\n' +
    'for orientation, verify against the log when the answer matters. Search before asking the user to\n' +
    'repeat context, and before asserting project history.'

function pins(prefix: string, count: number, firstLine = 'x'): PinLine[] {
    return Array.from({ length: count }, (_, index) => ({
        key: `${prefix}${String(index).padStart(3, '0')}`,
        firstLine,
    }))
}

test('the prose is §7 byte-for-byte and the section key is `log-memory`', () => {
    assert.equal(PROSE, SPEC_PROSE)
    assert.equal(SECTION_KEY, 'log-memory')
    // The spec's own wrapping is part of the bytes: five lines, no trailing newline.
    assert.equal(PROSE.split('\n').length, 5)
    assert.equal(PROSE.endsWith('\n'), false)
})

test('the tier budgets add up to the totals, so there is no second clamp', () => {
    assert.equal(PROJECT_LINES + GLOBAL_LINES, MAX_INDEX_LINES)
    assert.equal(PROJECT_CHARS + GLOBAL_CHARS, MAX_INDEX_CHARS)
})

test('no pins means an empty pin index and a prose-only section', () => {
    const index = buildPinIndex({ project: [], global: [] })
    assert.equal(index.text, '')
    assert.deepEqual(index.stats, { project: 0, global: 0, lines: 0, chars: 0 })

    const section = buildSection({ project: [], global: [] })
    assert.equal(section.text, PROSE, 'the guidance still applies with no pins')
})

test('one line per pin: `key — first line`, project pins first', () => {
    const section = buildSection({
        project: [
            { key: 'alpha', firstLine: 'project one' },
            { key: 'beta', firstLine: 'project two' },
        ],
        global: [{ key: 'gamma', firstLine: 'global one' }],
    })
    assert.equal(
        section.text,
        `${PROSE}\n\nalpha — project one\nbeta — project two\ngamma — global one`
    )
    assert.deepEqual(section.stats, { project: 2, global: 1, lines: 3, chars: 57 })
})

test('an empty first line renders as the bare key, not a dangling separator', () => {
    assert.equal(renderPinLine({ key: 'k', firstLine: '' }), 'k')
    assert.equal(renderPinLine({ key: ' k ', firstLine: '  first  ' }), 'k — first')
})

test('a line is clamped so one long paragraph cannot spend a whole tier', () => {
    const clamped = renderPinLine({ key: 'k', firstLine: 'x'.repeat(5000) })
    assert.equal(clamped.length, MAX_LINE_CHARS)
    assert.ok(clamped.endsWith('…'))
    // A key longer than the clamp alone is still clamped, first line or not.
    assert.equal(renderPinLine({ key: 'k'.repeat(400), firstLine: '' }).length, MAX_LINE_CHARS)
})

test('the project tier stops at 40 lines and the global tier still gets 20', () => {
    const section = buildSection({ project: pins('p', 200), global: pins('g', 200) })
    assert.equal(section.stats.project, PROJECT_LINES)
    assert.equal(section.stats.global, GLOBAL_LINES)
    assert.equal(section.stats.lines, MAX_INDEX_LINES)
    assert.ok(section.stats.chars <= MAX_INDEX_CHARS)
    // Project lines come first: the 41st project key is absent, the last global one present.
    assert.ok(section.text.includes('p039 — x'))
    assert.ok(!section.text.includes('p040 — x'))
    assert.ok(section.text.includes('g019 — x'))
    assert.ok(!section.text.includes('g020 — x'))
})

test('a global-only store still gets its full 20-line reservation', () => {
    const section = buildSection({ project: [], global: pins('g', 200) })
    assert.equal(section.stats.global, GLOBAL_LINES)
    assert.equal(section.stats.project, 0)
    assert.ok(section.text.includes('g019 — x'))
})

test('a project-only store may not spend the global reservation', () => {
    const section = buildSection({ project: pins('p', 200), global: [] })
    assert.equal(section.stats.project, PROJECT_LINES)
    assert.equal(section.stats.lines, PROJECT_LINES)
})

test('long lines hit the character caps, and the tiers add up to the totals', () => {
    const long = 'y'.repeat(120)
    const section = buildSection({
        project: pins('p', 200, long),
        global: pins('g', 200, long),
    })
    assert.ok(section.stats.chars <= MAX_INDEX_CHARS, `chars ${section.stats.chars}`)
    assert.equal(section.text.length, PROSE.length + 2 + section.stats.chars)
    assert.equal(
        section.text.split('\n').length,
        PROSE.split('\n').length + 1 + section.stats.lines
    )
    // 127-char lines: the project tier's char budget stops it at 15 lines, well under 40.
    assert.equal(section.stats.project, 15)
    assert.ok(section.stats.project < PROJECT_LINES, 'the char cap bit before the line cap')
    // The global tier gets 3 lines: 1 + 127, then +128, then +128 = 384 of its 480.
    assert.equal(section.stats.global, 3)
})
