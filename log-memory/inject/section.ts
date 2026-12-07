/**
 * §7's section content: the fixed prose plus the pin index.
 *
 * The index is the only variable part. Its caps are **per tier**, and the tier
 * budgets sum to the documented total exactly (40 + 20 = 60 lines, 1 920 + 480 =
 * 2 400 chars). That is what "20 lines / 480 chars reserved for the global tier"
 * means: the project tier cannot spend the reservation, and a global-only store
 * still gets its 20 lines because the budget is the tier's own, not what a
 * preceding tier left over. The newline that joins the tiers is charged to the
 * global tier, so 1 920 + 480 renders as 2 400 characters rather than 2 401.
 *
 * There is deliberately no tier label and no "+N more" marker: §7 fixes the format
 * to `key — first line` lines, the prose already describes the list as a cache
 * rather than a complete one, and every extra line is prompt cost on every turn.
 *
 * A single rendered line is clamped: a pin whose body starts with a paragraph
 * would otherwise spend a whole tier on one entry. Clamping is the only place this
 * file goes beyond §7, and it cannot change a line that fits.
 */

/** The section key, which the host also uses as the XML tag name. */
export const SECTION_KEY = 'log-memory'

/**
 * §7 verbatim, line breaks included — the spec's own wrapping is part of the
 * bytes, so a test can compare this string to the spec's fenced block directly.
 */
export const PROSE = `Your own past sessions are searchable, including the part of this session that compaction removed.
log_search finds snippets, log_read returns verbatim turns, log_query runs SQL, log_list lists
sessions. Pins below are a cache of frequently used facts and carry refs into the log: trust them
for orientation, verify against the log when the answer matters. Search before asking the user to
repeat context, and before asserting project history.`

/** §7's totals. They are the two tier budgets added up, not a second clamp. */
export const MAX_INDEX_LINES = 60
export const MAX_INDEX_CHARS = 2400

/** The project tier's budget: the total minus the global reservation. */
export const PROJECT_LINES = 40
export const PROJECT_CHARS = 1920

/** The global tier's reservation, kept for it even when the project tier is huge. */
export const GLOBAL_LINES = 20
export const GLOBAL_CHARS = 480

/** A rendered line is capped so one pathological first line cannot starve a tier. */
export const MAX_LINE_CHARS = 160

export interface PinLine {
    /** Path relative to the memories root, without `.md` (§8.1). */
    key: string
    /** The body's first non-empty line, already single-line. */
    firstLine: string
}

export interface PinIndexSource {
    /** Project pins first, then the global tier (§7). */
    project: PinLine[]
    global: PinLine[]
}

export interface PinIndexStats {
    project: number
    global: number
    lines: number
    /** Characters in the rendered pin index, separators included. */
    chars: number
}

export interface BuiltSection {
    text: string
    stats: PinIndexStats
}

/** The pin index alone. Empty when there are no pins — §7. */
export function buildPinIndex(source: PinIndexSource): { text: string; stats: PinIndexStats } {
    // Every tier is budgeted independently, so a global-only store still gets 20 lines.
    const project = takeLines(source.project, PROJECT_LINES, PROJECT_CHARS, 0)
    const global = takeLines(
        source.global,
        GLOBAL_LINES,
        GLOBAL_CHARS,
        // The joining newline belongs to the global tier's budget; see the header.
        project.length > 0 ? 1 : 0
    )
    const text = [...project, ...global].join('\n')
    return {
        text,
        stats: {
            project: project.length,
            global: global.length,
            lines: project.length + global.length,
            chars: text.length,
        },
    }
}

/**
 * The whole section. The prose is always present: it names the tools, and the log
 * is still searchable with no pins at all. Only the pin index can be empty.
 */
export function buildSection(source: PinIndexSource): BuiltSection {
    const index = buildPinIndex(source)
    return {
        text: index.text === '' ? PROSE : `${PROSE}\n\n${index.text}`,
        stats: index.stats,
    }
}

/**
 * `key — first line` (em dash, §7). An empty first line renders as the bare key
 * rather than as a dangling separator; `firstLine` is already single-line because
 * the store takes the first non-empty line of the body.
 */
export function renderPinLine(pin: PinLine): string {
    const key = pin.key.trim()
    const first = pin.firstLine.trim()
    const line = first === '' ? key : `${key} — ${first}`
    if (line.length <= MAX_LINE_CHARS) return line
    return `${line.slice(0, MAX_LINE_CHARS - 1)}…`
}

/**
 * Greedy fill of one tier: a line is never split, so the budget can only stop
 * between lines. `joinCost` is the separator this tier owes an earlier one.
 */
function takeLines(
    pins: readonly PinLine[],
    maxLines: number,
    maxChars: number,
    joinCost: number
): string[] {
    const lines: string[] = []
    let used = joinCost
    for (const pin of pins) {
        if (lines.length >= maxLines) break
        const line = renderPinLine(pin)
        const cost = line.length + (lines.length === 0 ? 0 : 1)
        if (used + cost > maxChars) break
        used += cost
        lines.push(line)
    }
    return lines
}
