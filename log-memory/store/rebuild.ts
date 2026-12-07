/**
 * §4/§5.4 — whole-index rebuild.
 *
 * The rebuild is **always in place**: `BEGIN IMMEDIATE; DELETE FROM blocks; …
 * INSERT …; COMMIT`, never `rm index.db` and never a file swap. A WAL swap
 * replays a stale `-wal` over the new database while `integrity_check` still
 * says ok, which is a silent corruption the tests cannot catch after the fact
 * (§4). Deleting the file is a user action, and only while pi is not running.
 *
 * The FTS delete is left to `blocks_ad`: an external-content FTS5 table does not
 * maintain itself, and the `'delete'` command needs the old text, which only the
 * trigger has (§4).
 *
 * The scan happens *before* the transaction and aborts it, but only a failed
 * **scan** — an unreadable configured root — is fatal. A duplicate id, a
 * header-less file or one unreadable file is a per-file anomaly: it is reported
 * in `conflicts`/`skipped` and the rest of the corpus is indexed, because
 * refusing to build makes every tool unavailable for one bad file (§5.4).
 */

import type { DatabaseSync } from 'node:sqlite'

import { parseEntry, type ParsedBlock } from './parse.ts'
import {
    completeLines,
    readBody,
    scanCorpus,
    tailHash,
    type ScanError,
    type ScanOptions,
    type SessionRecord,
} from './scan.ts'

export interface RebuildResult {
    sessions: number
    blocks: number
    /** System messages with a non-empty `sections` map — §7's tripwire, from the scan. */
    sections: number
    elapsedMs: number
    /** Duplicate session ids: the fresher file's rows are the ones in the index. */
    conflicts: number
    /** Files the scan had to leave out (no header, unreadable) — §5.4's soft failures. */
    skipped: number
}

export class IncompleteCorpusError extends Error {
    errors: ScanError[]

    constructor(errors: ScanError[]) {
        const first = errors[0]
        super(
            `corpus scan incomplete (${errors.length} error${errors.length === 1 ? '' : 's'}), index left untouched` +
                (first ? `; first: ${first.path}: ${first.reason}` : '')
        )
        this.name = 'IncompleteCorpusError'
        this.errors = errors
    }
}

const INSERT_SESSION = `
insert into sessions (
  id, path, corpus, cwd, project, toplevel, name, started, ended, parent, agent,
  bytes, mtime, offset, entries, tail_hash, blocks
) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`

const INSERT_BLOCK = `
insert or ignore into blocks (session, seq, blk, entry_id, role, kind, tool, ts, model, text)
values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`

/**
 * The progress seam §5.2's worker needs. Without it the worker carried a second
 * copy of the row loop, which is one maintenance bug away from writing a
 * different §4 row shape than this file (§5.2).
 */
export interface RebuildHooks {
    /**
     * After the scan, before the write lock is taken: the file count is known and
     * nothing has been written. A retried rebuild reports 0 again here, which is
     * exactly the evidence that it restarted rather than resumed (§5.7).
     */
    onStart?: (total: number) => void
    /** After each file's blocks and cursor row, still inside the transaction. */
    onFile?: (done: number, total: number) => void
}

/**
 * Rebuilds every derived row from the corpus. Idempotent: a second rebuild
 * leaves the same row content (ids advance, because rowids must never be
 * reused, §4) and `blocks_fts` still renders snippets.
 */
export function rebuildIndex(
    db: DatabaseSync,
    options: ScanOptions = {},
    hooks: RebuildHooks = {}
): RebuildResult {
    const started = Date.now()
    const scan = scanCorpus(options)
    if (scan.errors.length > 0) throw new IncompleteCorpusError(scan.errors)
    const insertSession = db.prepare(INSERT_SESSION)
    const insertBlock = db.prepare(INSERT_BLOCK)
    const total = scan.sessions.length
    let blocks = 0
    let done = 0

    hooks.onStart?.(total)
    db.exec('begin immediate')
    try {
        db.exec('delete from blocks')
        db.exec('delete from sessions')
        for (const record of scan.sessions) {
            const { rows, bytes, offset, entries, tail } = readRows(record)
            for (const row of rows) {
                insertBlock.run(
                    record.id,
                    row.seq,
                    row.blk,
                    row.entry_id,
                    row.role,
                    row.kind,
                    row.tool,
                    row.ts,
                    row.model,
                    row.text
                )
            }
            // The cursor row is written after its blocks, in the same transaction, so
            // a crash re-parses the same bytes and `insert or ignore` absorbs it (§5.3).
            insertSession.run(
                record.id,
                record.path,
                record.corpus,
                record.cwd,
                record.project,
                record.toplevel,
                record.name,
                record.started,
                record.ended,
                record.parent,
                record.agent,
                // `bytes` comes from the same read as `offset`, so the pair is
                // self-consistent even if the file grew between scan and rebuild.
                bytes,
                record.mtime,
                offset,
                entries,
                tail,
                rows.length
            )
            blocks += rows.length
            done += 1
            hooks.onFile?.(done, total)
        }
        db.exec('commit')
    } catch (error) {
        try {
            db.exec('rollback')
        } catch {}
        throw error
    }

    return {
        sessions: total,
        blocks,
        sections: scan.counts.sections,
        elapsedMs: Date.now() - started,
        conflicts: scan.conflicts.length,
        skipped: scan.skipped.length + scan.counts.skipped,
    }
}

/**
 * Parses every complete line; a partial trailing line is left for the next pass.
 * The cursor is computed from the same buffer for the same reason `seq` is: it
 * must agree with the line loop, and a second read could see a grown file.
 */
function readRows(record: SessionRecord): {
    rows: ParsedBlock[]
    bytes: number
    offset: number
    entries: number
    tail: string
} {
    const buf = readBody(record.path)
    const rows: ParsedBlock[] = []
    let offset = 0
    let entries = 0
    for (const line of completeLines(buf)) {
        entries += 1
        offset = line.end + 1
        if (line.end === line.start) continue
        let entry: unknown
        try {
            entry = JSON.parse(buf.toString('utf8', line.start, line.end))
        } catch {
            // §5.3: an unparsable line still consumes its `seq`; the cursor counts
            // lines, not rows, and the scan already validated the header.
            continue
        }
        rows.push(...parseEntry(entry, line.seq).blocks)
    }
    // `tail_hash` covers the 256 bytes preceding `offset` (§4, §5.3).
    return { rows, bytes: buf.length, offset, entries, tail: tailHash(buf, offset) }
}
