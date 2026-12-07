/**
 * `/log pins` output (§7, §8.2).
 *
 * The sync counts are what the command exists for; the second line is the cap
 * arithmetic on the block it just cached, because "≤60 lines / ≤2 400 chars with a
 * 20/480 global reservation" is only meaningful next to the numbers it produced.
 * Dangling refs are listed one by one — §8.2 requires it — and a failed sync says
 * so rather than reporting zeroes.
 */

import type { RefreshedSection } from './cache.ts'
import {
    GLOBAL_CHARS,
    GLOBAL_LINES,
    MAX_INDEX_CHARS,
    MAX_INDEX_LINES,
    PROJECT_CHARS,
    PROJECT_LINES,
} from './section.ts'

export function pinsReport(refreshed: RefreshedSection, indexNote?: string | null): string {
    const lines: string[] = []
    const sync = refreshed.sync
    if (sync !== null) {
        lines.push(
            `log-memory pins: scanned ${sync.scanned}, inserted ${sync.inserted}, ` +
                `deleted ${sync.deleted}, unreadable ${sync.unreadable}, ` +
                `dangling ${sync.dangling.length}`
        )
        if (sync.dangling.length > 0) {
            lines.push(`dangling refs: ${sync.dangling.join(', ')}`)
        }
    } else {
        lines.push(
            refreshed.syncError === null
                ? 'log-memory pins: sync skipped (the index is busy)'
                : `log-memory pins: sync failed (${refreshed.syncError})`
        )
    }

    const stats = refreshed.section.stats
    lines.push(
        `pins index: project ${stats.project}/${PROJECT_LINES} + global ` +
            `${stats.global}/${GLOBAL_LINES} = ${stats.lines}/${MAX_INDEX_LINES} lines, ` +
            `${stats.chars}/${MAX_INDEX_CHARS} chars ` +
            `(project ${PROJECT_CHARS}, global ${GLOBAL_CHARS})`
    )

    const text = refreshed.section.text
    lines.push(
        `section: ${text.split('\n').length} lines, ${text.length} chars, ` +
            `${Buffer.byteLength(text, 'utf8')} B (prose + index)`
    )

    if (refreshed.section.degraded !== null) {
        lines.push(
            `section degraded: ${refreshed.section.degraded}; injecting the guidance only`
        )
    }
    if (indexNote !== null && indexNote !== undefined) lines.push(`index: ${indexNote}`)
    return lines.join('\n')
}
