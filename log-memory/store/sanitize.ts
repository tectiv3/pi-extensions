/**
 * §6 — query handling for `log_search` (FTS5 matching) and `log_query` (raw SQL).
 *
 * The `log_query` gate below is **UX only**. Enforcement is the read-only handle
 * (`{readOnly: true}` + `PRAGMA query_only = 1`) documented in §6: the prefix rule
 * cannot imply read-only, because `WITH … INSERT` is legal SQLite and starts with
 * `WITH`. Every rejection here exists so the caller gets an actionable message
 * instead of a SQLite syntax error, not to make the statement safe.
 */

/** FTS5 operator/injection characters dropped from each token after splitting. */
const FTS5_OPERATOR_CHARS = /[*()":+]/g

/**
 * §6: split on whitespace AND `-`, strip remaining FTS5 operator chars, quote each
 * token, join with AND. null when nothing usable remains.
 *
 * The split on `-` is deliberate, not a deletion: `--session-dir` measured as
 * `session NOT dir` → `no such column: dir`, while deleting the dashes yields the
 * single token `sessiondir` → 0 hits. Splitting keeps `"session" AND "dir"`.
 */
export function toFtsQuery(input: string): string | null {
    const tokens = input
        .split(/[\s-]+/)
        .map(token => token.replace(FTS5_OPERATOR_CHARS, ''))
        .filter(token => token.length > 0)
    if (tokens.length === 0) return null
    // Every surviving token is quoted, so FTS5 keywords (AND/NOT/OR/NEAR) and
    // leftovers such as `^` are literals rather than operators.
    return tokens.map(token => `"${token}"`).join(' AND ')
}

export type PreparedLogQuery = { ok: true; sql: string } | { ok: false; error: string }

/**
 * Comments removed; string literals and quoted identifiers kept verbatim.
 * `code` is the same text with literal bodies blanked to spaces, so keyword and
 * `;` scanning cannot be fooled by `SELECT '-- not a comment'`.
 */
type Scanned = { sql: string; code: string }

function scanQuery(input: string): Scanned {
    let sql = ''
    let code = ''
    const push = (verbatim: string, masked: string) => {
        sql += verbatim
        code += masked
    }
    const blank = (n: number) => ' '.repeat(n)

    let i = 0
    while (i < input.length) {
        const char = input[i]
        const next = input[i + 1]

        if (char === '-' && next === '-') {
            while (i < input.length && input[i] !== '\n') i++
            continue
        }

        if (char === '/' && next === '*') {
            i += 2
            while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++
            i = Math.min(i + 2, input.length)
            // A single space, so `SELECT/*c*/1` does not fuse into `SELECT1`.
            push(' ', ' ')
            continue
        }

        if (char === "'" || char === '"' || char === '`' || char === '[') {
            const close = char === '[' ? ']' : char
            const doubling = char !== '[' && char !== '`'
            let body = ''
            let j = i + 1
            let closed = false
            while (j < input.length) {
                if (input[j] === close) {
                    if (doubling && input[j + 1] === close) {
                        body += close + close
                        j += 2
                        continue
                    }
                    closed = true
                    break
                }
                body += input[j]
                j++
            }
            push(
                char + body + (closed ? close : ''),
                char + blank(body.length) + (closed ? close : '')
            )
            i = closed ? j + 1 : j
            continue
        }

        push(char, char)
        i++
    }

    return { sql, code }
}

const EMPTY_QUERY_ERROR = 'Empty statement: provide a SELECT or WITH query.'
const PREFIX_ERROR = 'Statement must start with SELECT or WITH.'
const MULTI_STATEMENT_ERROR =
    'Only one statement is allowed: remove the ";" and everything after it.'

/** Keyword bans, matched on the masked text so string/identifier contents are exempt. */
const BANNED_KEYWORDS: Array<{ pattern: RegExp; error: string }> = [
    {
        pattern: /\brecursive\b/i,
        error: 'RECURSIVE is not allowed: recursive CTEs are unbounded work.',
    },
    {
        pattern: /\battach\b/i,
        error: 'ATTACH is not allowed: only the log database is queryable.',
    },
    { pattern: /\bpragma\b/i, error: 'PRAGMA is not allowed.' },
]

/**
 * §6: strip comments and a trailing `;`, require a single statement starting with
 * SELECT or WITH, reject RECURSIVE / ATTACH / PRAGMA.
 *
 * See the module comment: this is UX only. `WITH x AS (…) INSERT …` passes the
 * prefix rule by design; the read-only handle is what stops it.
 */
export function prepareLogQuery(sql: string): PreparedLogQuery {
    const { sql: stripped, code } = scanQuery(sql)

    const start = stripped.search(/\S/)
    if (start < 0) return { ok: false, error: EMPTY_QUERY_ERROR }

    let end = stripped.length
    while (end > start && /\s/.test(stripped[end - 1])) end--

    // Offsets are shared between `stripped` and `code`; comments are removed from
    // both and every other character is masked in place.
    let body = stripped.slice(start, end)
    let bodyCode = code.slice(start, end)

    const lastIndex = bodyCode.length - 1
    if (bodyCode[lastIndex] === ';') {
        // `SELECT * FROM (select 1;) LIMIT 201` is a syntax error, so the wrap must
        // never receive the terminating semicolon.
        body = body.slice(0, lastIndex)
        bodyCode = bodyCode.slice(0, lastIndex)
        while (body.length > 0 && /\s/.test(body[body.length - 1])) {
            body = body.slice(0, -1)
            bodyCode = bodyCode.slice(0, -1)
        }
    }

    if (body.length === 0) return { ok: false, error: EMPTY_QUERY_ERROR }
    if (bodyCode.includes(';')) return { ok: false, error: MULTI_STATEMENT_ERROR }

    const head = /^\s*([A-Za-z_][A-Za-z0-9_$]*)/.exec(bodyCode)
    if (!head) return { ok: false, error: PREFIX_ERROR }
    const keyword = head[1].toLowerCase()
    if (keyword !== 'select' && keyword !== 'with') return { ok: false, error: PREFIX_ERROR }

    for (const banned of BANNED_KEYWORDS) {
        if (banned.pattern.test(bodyCode)) return { ok: false, error: banned.error }
    }

    return { ok: true, sql: body }
}

/**
 * §6: `SELECT * FROM (<sql>) LIMIT 201` — the outer limit bounds rows, not work.
 * Expects the semicolon-free body from `prepareLogQuery`.
 */
export function wrapLogQuery(sql: string): string {
    return `SELECT * FROM (${sql}) LIMIT 201`
}

/**
 * Appends `…` after the kept characters, so a truncated cell renders as
 * `maxCellChars + 1` characters.
 */
function truncateCell(
    text: string,
    maxCellChars: number
): { text: string; truncated: boolean } {
    if (text.length <= maxCellChars) return { text, truncated: false }
    return { text: text.slice(0, maxCellChars) + '…', truncated: true }
}

function renderCell(value: unknown): string {
    if (value === null || value === undefined) return 'NULL'
    // A rendered `NULL` is reserved for SQL NULL, so a bare string spelling it is
    // quoted; every other string stays verbatim.
    if (typeof value === 'string') return value === 'NULL' ? '"NULL"' : value
    if (typeof value === 'bigint') return value.toString()
    if (value instanceof Uint8Array) return `<blob ${value.length} bytes>`
    const json = JSON.stringify(value)
    return json === undefined ? String(value) : json
}

/**
 * §6: 200 rows max, each cell truncated to 2 000 chars, truncation notes collected.
 *
 * `maxTotalChars` bounds the **product**: 200 rows × 3 cells × 2 000 chars is
 * ~1.2 MB of tool result for one call, which is a context cost the per-cell cap
 * cannot see. The row loop stops at the budget and the rows it did not render are
 * reported by the same note the row cap uses.
 */
export function renderLogQueryRows(
    rows: Array<Record<string, unknown>>,
    opts?: { maxRows?: number; maxCellChars?: number; maxTotalChars?: number }
): { text: string; notes: string[] } {
    const maxRows = opts?.maxRows ?? 200
    const maxCellChars = opts?.maxCellChars ?? 2000
    const maxTotalChars = opts?.maxTotalChars ?? 40_000
    if (rows.length === 0) return { text: '(no rows)', notes: [] }

    const columns = Object.keys(rows[0])
    const shown = rows.slice(0, Math.max(0, maxRows))
    const lines = [columns.join('|')]

    let truncatedCells = 0
    let budgetHit = false
    let used = lines[0].length
    for (const row of shown) {
        const cells = columns.map(column => {
            const cell = truncateCell(renderCell(row[column]), maxCellChars)
            if (cell.truncated) truncatedCells++
            return cell.text
        })
        const line = cells.join('|')
        // One row is always rendered, so a result is never reported as empty by
        // the budget alone; the cap bounds the row loop, not a single row's width.
        if (lines.length > 1 && used + line.length + 1 > maxTotalChars) {
            budgetHit = true
            break
        }
        lines.push(line)
        used += line.length + 1
    }

    const notes: string[] = []
    const hidden = rows.length - (lines.length - 1)
    if (hidden > 0) {
        notes.push(
            budgetHit
                ? `${hidden} more rows not shown (output capped at ${maxTotalChars} chars)`
                : `${hidden} more rows not shown`
        )
    }
    if (truncatedCells > 0) {
        notes.push(
            `${truncatedCells} cell${truncatedCells === 1 ? '' : 's'} truncated at ${maxCellChars} chars`
        )
    }

    return { text: lines.join('\n'), notes }
}
