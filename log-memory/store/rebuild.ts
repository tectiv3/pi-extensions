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
 * The scan happens *before* the transaction and aborts it. §8.1's invariant
 * (a failed scan is not an empty one) would otherwise delete the whole index and
 * replace it with rows from a corpus that was only half readable.
 */

import * as fs from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'

import { parseEntry, type ParsedBlock } from './parse.ts'
import {
    completeLines,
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
 * Rebuilds every derived row from the corpus. Idempotent: a second rebuild
 * leaves the same row content (ids advance, because rowids must never be
 * reused, §4) and `blocks_fts` still renders snippets.
 */
export function rebuildIndex(db: DatabaseSync, options: ScanOptions = {}): RebuildResult {
    const started = Date.now()
    const scan = scanCorpus(options)
    if (scan.errors.length > 0) throw new IncompleteCorpusError(scan.errors)

    const insertSession = db.prepare(INSERT_SESSION)
    const insertBlock = db.prepare(INSERT_BLOCK)
    let blocks = 0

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
        }
        db.exec('commit')
    } catch (error) {
        try {
            db.exec('rollback')
        } catch {}
        throw error
    }

    return {
        sessions: scan.sessions.length,
        blocks,
        sections: scan.counts.sections,
        elapsedMs: Date.now() - started,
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
    const buf = fs.readFileSync(record.path)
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
