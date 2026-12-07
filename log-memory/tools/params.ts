/**
 * Small parameter helpers shared by the four tools: limits, `since`/`until`
 * ranges and the one-line renderings the tool results are made of.
 */

/**
 * §6 caps are clamped, never rejected: a model that asks for 500 rows gets the
 * maximum and a note, which keeps the tool usable in one turn.
 */
export function clampLimit(value: unknown, fallback: number, max: number): number {
    const n = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(Math.max(Math.trunc(n), 1), max)
}

/** A trimmed non-empty string, or null. */
export function text(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length === 0 ? null : trimmed
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

export interface TimeFilter {
    where: string[]
    params: Record<string, string>
}

/**
 * §6's `since`/`until` on an ISO-8601 timestamp column. A date-only `until`
 * includes that whole day (`col < next-day`), because `<= '2026-01-02'` would
 * exclude every entry after midnight of the day the caller named.
 */
export function timeRange(column: string, since: unknown, until: unknown): TimeFilter {
    const where: string[] = []
    const params: Record<string, string> = {}

    const from = text(since)
    if (from !== null) {
        where.push(`${column} >= :since`)
        params['since'] = from
    }

    const to = text(until)
    if (to !== null) {
        const end = DATE_ONLY.test(to) ? nextDay(to) : null
        if (end === null) {
            where.push(`${column} <= :until`)
            params['until'] = to
        } else {
            where.push(`${column} < :untilEnd`)
            params['untilEnd'] = end
        }
    }

    return { where, params }
}

/** `YYYY-MM-DD` + 1 day, or null when the input is not a real date. */
function nextDay(date: string): string | null {
    const parsed = Date.parse(`${date}T00:00:00.000Z`)
    if (Number.isNaN(parsed)) return null
    // `Date.parse` rolls `2026-02-31` over to March; a caller's typo should not
    // silently widen the range, so require the calendar to agree with the input.
    if (new Date(parsed).toISOString().slice(0, 10) !== date) return null
    return new Date(parsed + 86_400_000).toISOString()
}

/** Whitespace collapsed, trimmed and capped with `…`. */
export function oneLine(value: string, max: number): string {
    const flat = value.replace(/\s+/g, ' ').trim()
    return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}

/** LIKE metacharacters escaped so a session ref cannot widen the prefix match. */
export function escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, char => `\\${char}`)
}
