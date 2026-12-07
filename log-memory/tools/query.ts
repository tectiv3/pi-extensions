/**
 * `log_query` (§6): read-only SQL over `sessions`, `blocks`, `pins`, `blocks_fts`
 * and `pins_fts`.
 *
 * Three layers, only one of which is security:
 *
 * - `prepareLogQuery` strips comments and a trailing `;`, requires one statement
 *   starting with SELECT or WITH, and refuses RECURSIVE / ATTACH / PRAGMA. That is
 *   **UX**: `WITH … INSERT` is legal SQLite, so the prefix rule cannot imply
 *   read-only.
 * - `wrapLogQuery` bounds rows (`LIMIT 201`) and `renderLogQueryRows` bounds cells
 *   (2 000 chars), which bounds the result, not the work.
 * - Enforcement is a **second handle** opened `{ readOnly: true }` with
 *   `PRAGMA query_only = 1`. It is never the process's read-write handle, and there
 *   is deliberately **no read-write fallback**: the open fails only when the
 *   directory is unwritable and `-shm` is absent, in which case a read-write handle
 *   would fail too — a fallback would be strictly worse than failing, because it
 *   would turn a refused write into a committed one.
 *
 * Accepted risk, stated in the description: `node:sqlite` is synchronous and has
 * no progress handler, so a pathological query blocks the process until it ends —
 * the same exposure `bash` already has.
 */

import { DatabaseSync } from 'node:sqlite'

import { prepareLogQuery, renderLogQueryRows, wrapLogQuery } from '../store/sanitize.ts'
import {
    type LogDeps,
    type ToolResult,
    enter,
    errorText,
    failure,
    reason,
    withNote,
} from './entry.ts'

export const QUERY_NAME = 'log_query'

/** §5.7 default when the caller injects no `busyTimeoutMs`. */
export const QUERY_BUSY_TIMEOUT_MS = 5000

export const QUERY_DESCRIPTION = `Run one read-only SQL statement over the log index.

Tables and columns:
sessions(id, path, corpus, cwd, project, toplevel, name, started, ended, parent, agent, bytes, mtime, offset, entries, tail_hash, blocks)
blocks(id, session, seq, blk, entry_id, role, kind, tool, ts, model, text)
pins(id, scope, project, key, path, first_line, body, refs, mtime)
blocks_fts(text) / pins_fts(body): FTS5 external content, join on rowid.

Only SELECT/WITH, one statement; no ATTACH/PRAGMA/RECURSIVE. At most 200 rows, 2 000 chars per cell and 40 000 chars of output are returned, on a connection that is deliberately **not** scope-filtered: the SQL names the rows it wants. FTS5 example:
select b.session, b.seq, b.role, snippet(blocks_fts, 0, '[', ']', '…', 10) from blocks_fts join blocks b on b.id = blocks_fts.rowid where blocks_fts match '"compaction"' order by rank limit 5

The statement runs on a read-only connection and blocks the process while it runs, so add your own filters and LIMIT.`

export const QUERY_PARAMETERS = {
    type: 'object',
    required: ['sql'],
    properties: {
        sql: {
            type: 'string',
            description:
                'A single SELECT or WITH statement. A trailing semicolon is allowed; comments, ATTACH, PRAGMA and RECURSIVE are not.',
        },
    },
} as const

export interface QueryInput {
    sql?: unknown
}

export async function logQuery(deps: LogDeps, input: QueryInput): Promise<ToolResult> {
    const source = typeof input.sql === 'string' ? input.sql : ''
    const prepared = prepareLogQuery(source)
    if (prepared.ok === false) return failure(`log_query: ${prepared.error}`)

    const entered = await enter(deps)
    if ('failure' in entered) return entered.failure

    const target = deps.dbPath()
    let db: DatabaseSync | undefined
    try {
        db = new DatabaseSync(target, { readOnly: true })
        db.exec('pragma query_only = 1')
        // The injected value, not a literal: a test that shortens the lock wait must
        // shorten it for this second connection too (§5.7).
        db.exec(
            `pragma busy_timeout = ${Math.max(0, Math.floor(deps.busyTimeoutMs ?? QUERY_BUSY_TIMEOUT_MS))}`
        )
    } catch (error) {
        // No read-write retry, by design (§6) — say which condition it was.
        return failure(
            `log_query: cannot open the index read-only (${target}): ${reason(error)}. ` +
                'No read-write fallback: a write through it would not be read-only at all.'
        )
    }

    try {
        const rows = db.prepare(wrapLogQuery(prepared.sql)).all()
        const rendered = renderLogQueryRows(rows)
        const notes = [`${rows.length} row${rows.length === 1 ? '' : 's'}`, ...rendered.notes]
        return { text: withNote(entered.note, `${rendered.text}\n\n(${notes.join('; ')})`) }
    } catch (error) {
        return errorText(QUERY_NAME, error)
    } finally {
        try {
            db.close()
        } catch {}
    }
}
