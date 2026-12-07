/**
 * `log_list` (§6): the orientation tool — which sessions exist, in scope, newest
 * first. Deliberately cheap: one row per session, no snippets, `maxSeq` so the
 * model can hand a `seq` range straight to `log_read`.
 *
 * `maxSeq` is the highest `blocks.seq` with an indexed row, which is not always
 * `sessions.entries - 1`: entries that produce no block (model changes, images,
 * empty content) advance `entries` but insert nothing (§5.3).
 */

import {
    type LogDeps,
    type ToolResult,
    enter,
    errorText,
    failure,
    targets,
    withNote,
} from './entry.ts'
import { clampLimit, oneLine, text, timeRange } from './params.ts'
import { parseScope, scopeFilter } from './scope.ts'

export const LIST_NAME = 'log_list'

const DEFAULT_LIMIT = 30
const MAX_LIMIT = 100

export const LIST_DESCRIPTION = `List indexed sessions, newest first: full id, project, started, blocks, maxSeq (highest indexed entry seq), name, first user line (80 chars).

scope 'project' (default) covers this cwd, its git toplevel, and sessions started in the shared root; 'all' applies no filter. Session/block/pin columns and an FTS5 example query are in log_query's description.`

export const LIST_PARAMETERS = {
    type: 'object',
    required: [],
    properties: {
        scope: {
            type: 'string',
            enum: ['project', 'all'],
            description:
                "'project' (default) or 'all'. Project scope is cwd, git toplevel, or the shared root — never a path prefix.",
        },
        corpus: {
            type: 'string',
            enum: ['session', 'subagent'],
            description: 'Restrict to interactive sessions or subagent transcripts.',
        },
        since: {
            type: 'string',
            description: 'ISO 8601 date or timestamp; keeps sessions started at or after it.',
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
            description: `Maximum sessions, 1-${MAX_LIMIT}. Default ${DEFAULT_LIMIT}; values outside the range are clamped.`,
        },
    },
} as const

export interface ListInput {
    scope?: unknown
    corpus?: unknown
    since?: unknown
    until?: unknown
    limit?: unknown
}

const SQL = `select s.id as id,
       s.project as project,
       s.started as started,
       s.blocks as blocks,
       (select max(b.seq) from blocks b where b.session = s.id) as maxSeq,
       s.name as name,
       (select b.text from blocks b where b.session = s.id and b.role = 'user'
         order by b.seq, b.blk limit 1) as firstUser
  from sessions s`

export async function logList(deps: LogDeps, input: ListInput = {}): Promise<ToolResult> {
    const entered = await enter(deps)
    if ('failure' in entered) return entered.failure

    const corpus = text(input.corpus)
    if (corpus !== null && corpus !== 'session' && corpus !== 'subagent') {
        return failure(`log_list: corpus must be 'session' or 'subagent', got '${corpus}'`)
    }

    try {
        const scope = parseScope(input.scope)
        const limit = clampLimit(input.limit, DEFAULT_LIMIT, MAX_LIMIT)
        const filter = scopeFilter(scope, targets(deps))
        const time = timeRange('s.started', input.since, input.until)
        const where = [filter.where, ...time.where]
        const params: Record<string, string | number | null> = {
            ...filter.params,
            ...time.params,
            // One extra row is the truncation test: `count === limit` alone cannot
            // tell "exactly the cap" from "more than the cap".
            limit: limit + 1,
        }
        if (corpus !== null) {
            where.push('s.corpus = :corpus')
            params['corpus'] = corpus
        }
        const rows = entered.db
            .prepare(
                `${SQL}\n where ${where.join(' and ')}\n order by s.started desc, s.id\n limit :limit`
            )
            .all(params)

        return {
            text: withNote(
                entered.note,
                render(rows.slice(0, limit), scope, limit, rows.length > limit)
            ),
        }
    } catch (error) {
        return errorText(LIST_NAME, error)
    }
}

function render(
    rows: Array<Record<string, unknown>>,
    scope: string,
    limit: number,
    capped: boolean
): string {
    if (rows.length === 0) return `(no sessions in scope ${scope})`

    const lines = ['id | started | blocks | maxSeq | project | name | first user']
    for (const row of rows) {
        lines.push(
            [
                String(row['id']),
                optional(row['started']),
                String(row['blocks'] ?? 0),
                optional(row['maxSeq']),
                String(row['project'] ?? ''),
                optional(row['name']),
                oneLine(String(row['firstUser'] ?? ''), 80) || '-',
            ].join(' | ')
        )
    }
    const more = capped ? `, limit ${limit} reached` : ''
    lines.push(
        `(${rows.length} session${rows.length === 1 ? '' : 's'}, scope ${scope}${more})`
    )
    return lines.join('\n')
}

function optional(value: unknown): string {
    return value === null || value === undefined || value === '' ? '-' : String(value)
}
