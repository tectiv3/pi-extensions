/**
 * `log_search` (§6): pin hits first, then block hits by bm25.
 *
 * Pins come first **unconditionally**: bm25 from `pins_fts` and bm25 from
 * `blocks_fts` are different statistics over different tables, so the two score
 * scales are not comparable and a merged ranking would be an invented one.
 *
 * Query handling is `toFtsQuery` (split on whitespace and `-`, strip FTS5
 * operator characters, quote every token, join with AND). Measured failures it
 * exists for: `c++` → `syntax error near "+"`, and `--session-dir` →
 * `session NOT dir` → `no such column: dir`. If the sanitized query still fails,
 * the raw input is retried once as a single quoted phrase, then the **first**
 * error is surfaced verbatim.
 */

import type { DatabaseSync } from 'node:sqlite'

import { searchPins } from '../store/pins.ts'
import { toFtsQuery } from '../store/sanitize.ts'
import {
    type LogDeps,
    type ToolResult,
    enter,
    errorText,
    failure,
    pinProject,
    reason,
    targets,
    withNote,
} from './entry.ts'
import { clampLimit, text, timeRange } from './params.ts'
import { parseScope, scopeFilter } from './scope.ts'

export const SEARCH_NAME = 'log_search'

const DEFAULT_LIMIT = 10
const MAX_LIMIT = 50
const SNIPPET_TOKENS = 12

export const SEARCH_DESCRIPTION = `Search the log full-text: pins first (labelled [pin]), then blocks by bm25 over blocks_fts.

Returns session id, seq, role, tool, ts, snippet and score; pass a hit's session and seq to log_read. scope 'project' (default) covers cwd, git toplevel and the shared root, 'all' does not filter. Filters role/kind/tool are exact (role: user|assistant|toolResult|compaction|custom). Table columns and an FTS5 example query are in log_query's description.`

export const SEARCH_PARAMETERS = {
    type: 'object',
    required: ['query'],
    properties: {
        query: {
            type: 'string',
            description:
                'Words to match (AND). FTS5 syntax is stripped: quotes, +, -, *, parentheses and colons are treated as separators.',
        },
        scope: {
            type: 'string',
            enum: ['project', 'all'],
            description:
                "'project' (default) or 'all'. Project scope is cwd, git toplevel, or the shared root.",
        },
        role: {
            type: 'string',
            description:
                "Exact role: user, assistant, toolResult, compaction, custom. 'system' is never indexed.",
        },
        kind: {
            type: 'string',
            description: 'Exact kind: text, thinking, toolCall, summary.',
        },
        tool: {
            type: 'string',
            description: 'Exact tool name, for toolCall arguments and toolResult output.',
        },
        since: {
            type: 'string',
            description: 'ISO 8601 date or timestamp; keeps blocks at or after it (block ts).',
        },
        until: {
            type: 'string',
            description:
                'ISO 8601 date or timestamp; a date includes that whole day (until < next day).',
        },
        limit: {
            type: 'number',
            minimum: 1,
            maximum: MAX_LIMIT,
            description: `Maximum block hits, 1-${MAX_LIMIT}. Default ${DEFAULT_LIMIT}; values outside the range are clamped.`,
        },
    },
} as const

export interface SearchInput {
    query?: unknown
    scope?: unknown
    role?: unknown
    kind?: unknown
    tool?: unknown
    since?: unknown
    until?: unknown
    limit?: unknown
}

const SQL = `select b.session as session,
       b.seq as seq,
       b.role as role,
       b.tool as tool,
       b.ts as ts,
       snippet(blocks_fts, 0, '[', ']', '…', ${SNIPPET_TOKENS}) as snippet,
       bm25(blocks_fts) as score
  from blocks_fts
  join blocks b on b.id = blocks_fts.rowid
  join sessions s on s.id = b.session`

interface BlockHit {
    session: string
    seq: number
    role: string
    tool: string | null
    ts: string
    snippet: string
    score: number
}

export async function logSearch(deps: LogDeps, input: SearchInput): Promise<ToolResult> {
    const raw = typeof input.query === 'string' ? input.query : ''
    const fts = toFtsQuery(raw)
    if (fts === null) {
        return failure(
            `log_search: no searchable terms in '${raw.trim()}'; provide words or identifiers, not only FTS5 operator characters.`
        )
    }

    const entered = await enter(deps)
    if ('failure' in entered) return entered.failure
    const { db } = entered

    try {
        const scope = parseScope(input.scope)
        const limit = clampLimit(input.limit, DEFAULT_LIMIT, MAX_LIMIT)
        const filter = scopeFilter(scope, targets(deps))
        const time = timeRange('b.ts', input.since, input.until)
        const where = ['blocks_fts match :match', filter.where, ...time.where]
        const params: Record<string, string | number | null> = {
            match: fts,
            ...filter.params,
            ...time.params,
            // +1: `count === limit` cannot distinguish "exactly the cap" from
            // "more than the cap", which is the only case worth a note.
            limit: limit + 1,
        }
        for (const [column, value] of [
            ['b.role', text(input.role)],
            ['b.kind', text(input.kind)],
            ['b.tool', text(input.tool)],
        ] as const) {
            if (value === null) continue
            where.push(`${column} = :${column.replace('.', '_')}`)
            params[column.replace('.', '_')] = value
        }

        let hits: BlockHit[]
        let used = fts
        try {
            hits = runSearch(db, where, params)
        } catch (first) {
            const phrase = onePhrase(raw)
            if (phrase === null) return errorText(SEARCH_NAME, first)
            try {
                used = phrase
                hits = runSearch(db, where, { ...params, match: phrase })
            } catch {
                // The caller needs the failure they can act on, not the retry's.
                return errorText(SEARCH_NAME, first)
            }
        }

        let pins: Array<{ key: string; scope: string; snippet: string }> = []
        let pinError: string | null = null
        try {
            pins = pinHits(db, used, deps, scope, limit)
        } catch (error) {
            pinError = reason(error)
        }

        const body = render(
            hits.slice(0, limit),
            pins,
            scope,
            limit,
            hits.length > limit,
            pinError
        )
        return pinError === null
            ? { text: withNote(entered.note, body) }
            : { text: withNote(entered.note, body), isError: true }
    } catch (error) {
        return errorText(SEARCH_NAME, error)
    }
}

function runSearch(
    db: DatabaseSync,
    where: string[],
    params: Record<string, string | number | null>
): BlockHit[] {
    const rows = db
        .prepare(
            `${SQL}\n where ${where.join(' and ')}\n order by bm25(blocks_fts)\n limit :limit`
        )
        .all(params)
    return rows.map(row => ({
        session: String(row['session']),
        seq: Number(row['seq']),
        role: String(row['role']),
        tool: row['tool'] === null || row['tool'] === undefined ? null : String(row['tool']),
        ts: String(row['ts']),
        snippet: String(row['snippet']),
        score: Number(row['score']),
    }))
}

/**
 * Project scope means this project's pins *and* the global tier — §7 injects both,
 * so search must not hide half of what the prompt advertises.
 */
function pinHits(
    db: DatabaseSync,
    fts: string,
    deps: LogDeps,
    scope: string,
    limit: number
): Array<{ key: string; scope: string; snippet: string }> {
    if (scope === 'all') return searchPins(db, fts, { limit })
    const project = pinProject(deps)
    return [
        ...(project === null ? [] : searchPins(db, fts, { project, limit })),
        ...searchPins(db, fts, { scope: 'global', limit }),
    ]
}

/**
 * The retry form: the whole input as one FTS5 phrase. Quotes doubled, so a lone
 * `"` in the input cannot terminate the phrase early.
 */
function onePhrase(raw: string): string | null {
    const trimmed = raw.trim()
    if (!/\p{L}|\p{N}/u.test(trimmed)) return null
    return `"${trimmed.replace(/"/g, '""')}"`
}

function render(
    hits: BlockHit[],
    pins: Array<{ key: string; scope: string; snippet: string }>,
    scope: string,
    limit: number,
    capped: boolean,
    pinError: string | null
): string {
    const lines: string[] = []
    for (const pin of pins) lines.push(`[pin] ${pin.scope}/${pin.key} :: ${pin.snippet}`)
    for (const hit of hits) {
        const tool = hit.tool === null ? '' : ` (${hit.tool})`
        lines.push(
            `${hit.session} seq=${hit.seq} ${hit.role}${tool} ${hit.ts} ` +
                `score=${hit.score.toFixed(3)} :: ${hit.snippet}`
        )
    }
    if (lines.length === 0) lines.push('(no hits)')
    if (pinError !== null) lines.push(`pin search failed: ${pinError}`)
    const more = capped ? `, block limit ${limit} reached` : ''
    lines.push(
        `(${hits.length} block hit${hits.length === 1 ? '' : 's'}, ` +
            `${pins.length} pin hit${pins.length === 1 ? '' : 's'}, scope ${scope}${more})`
    )
    return lines.join('\n')
}
