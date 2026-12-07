/**
 * §5.2/§5.3/§5.4 — the per-file pass: tail, re-index, gone.
 *
 * Three rules from §5.3 shape this file, and each is a bug if dropped:
 *
 * - **The cursor is `sessions.entries`, never a row count.** `model_change`,
 *   `thinking_level_change`, `session_info`, `context_edit`, `custom` without a
 *   string `data.content`, empty content arrays, image-only messages and
 *   unparsable lines all consume a `seq` without producing a row. A row-derived
 *   cursor would restart too low and `insert or ignore` would silently discard
 *   the new rows instead of merely mislabelling them.
 * - **`offset` is bytes through the last complete `\n`, never `stat.size`.** A
 *   multi-MB tool result is not written atomically, so the bytes after that
 *   boundary are left for the next pass rather than parsed twice.
 * - **One `begin immediate` per writing pass, and the cursor is re-read inside
 *   it before the bytes are parsed.** Parsing first would leave the start offset
 *   unguarded against a rebuild that committed in between. The `update … where
 *   offset < ?` guard makes the cursor monotonic even then. A pass that
 *   concludes the file is unchanged writes nothing, so it takes no lock.
 *
 * Blocks are inserted with `insert or ignore` against `blocks_pos` and written
 * before the cursor in the same transaction, so a crash re-parses the same
 * bytes and converges instead of duplicating.
 *
 * §5.4's "a failed scan is not an empty one" lives in `syncCorpus`: a scan that
 * could not list a root must not turn every row under it into a deletion.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

import { parseEntry, type ParsedBlock } from './parse.ts'
import {
    completeLines,
    scanCorpus,
    tailHash,
    type ScanOptions,
    type SessionRecord,
} from './scan.ts'

export type FileSyncStatus = 'appended' | 'unchanged' | 'reindexed' | 'removed'

export interface FileSyncResult {
    id: string
    status: FileSyncStatus
    blocksAdded: number
    /** The cursor after this pass. */
    entries: number
    offset: number
}

export interface CorpusSyncResult {
    files: FileSyncResult[]
    removed: number
    /** Files the scan could not read this pass — not the same thing as removed (§5.4). */
    skipped: number
    elapsedMs: number
}

/** Column order is `rebuild.ts`'s, because both write the same row shape. */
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

/** `tail_hash` is check-and-set in spirit: a newer cursor must win (§5.3). */
const UPDATE_CURSOR = `
update sessions
   set offset = ?, entries = ?, bytes = ?, mtime = ?, tail_hash = ?, blocks = ?
 where id = ? and offset < ?
`

const SELECT_CURSOR = `
select id, offset, entries, mtime, tail_hash from sessions where path = ?
`

interface StoredCursor {
    id: string
    offset: number
    entries: number
    mtime: number
    tail_hash: string | null
}

interface ParsedTail {
    rows: ParsedBlock[]
    /** Cursor after the last complete line. */
    entries: number
    /** Offset into `buffer` after the last complete line. */
    localOffset: number
    /** sha1 of the ≤256 bytes before `localOffset` (the global `tail_hash`). */
    tail: string
}

/**
 * Consumes one file that the caller says belongs in the index.
 *
 * Decision tree, from `stat` plus the stored cursor:
 *
 * | condition                                   | action                    |
 * |---------------------------------------------|---------------------------|
 * | no `sessions` row                           | tail from offset 0, insert |
 * | `size < offset`                             | whole-file re-index       |
 * | `size == offset`, `mtime` moved             | whole-file re-index       |
 * | `size == offset`, `mtime` unchanged         | unchanged                 |
 * | `size > offset`, tail hash matches           | tail from offset          |
 * | `size > offset`, tail hash differs           | whole-file re-index       |
 *
 * The stat-only decision is §5.3 verbatim: `bytes` is not part of it, because a
 * file with a partial trailing line has `size > offset` and must still have its
 * 256-byte tail checked on every pass.
 */
export function syncFile(db: DatabaseSync, record: SessionRecord): FileSyncResult {
    return syncRecord(db, record, true)
}

/**
 * `removeWhenMissing` is the one behavioural difference between a direct
 * `syncFile` call and the corpus pass. Directly, a missing file means its rows
 * are gone. Inside `syncCorpus`, the scan read the file moments ago, so an
 * `ENOENT` now is an append/rotation race and the pass skips it instead.
 */
function syncRecord(
    db: DatabaseSync,
    record: SessionRecord,
    removeWhenMissing: boolean
): FileSyncResult {
    let stat: fs.Stats
    try {
        stat = fs.statSync(record.path)
    } catch (error) {
        if (!isMissing(error) || !removeWhenMissing) throw error
        return removeFile(db, record.id, record.path)
    }

    const mtime = Math.floor(stat.mtimeMs)
    const current = readCursor(db, record.path)
    if (current !== null && stat.size === current.offset && mtime === current.mtime) {
        return unchanged(current)
    }

    return transaction(db, () => {
        // Re-read inside the lock: a rebuild may have committed since the cheap
        // check above, and every parse below must start from *this* cursor.
        const cursor = readCursor(db, record.path)
        if (cursor === null) return insertNew(db, record, stat, mtime)
        return advance(db, record, cursor, stat, mtime)
    })
}

/**
 * Forced whole-file re-index for one session. Used by the warm pass when the
 * cursor cannot be trusted (shrink, mtime-only change, tail mismatch) and
 * available to later steps as the per-file counterpart of `/log reindex`.
 */
export function reindexFile(db: DatabaseSync, record: SessionRecord): FileSyncResult {
    let stat: fs.Stats
    try {
        stat = fs.statSync(record.path)
    } catch (error) {
        if (isMissing(error)) return removeFile(db, record.id, record.path)
        throw error
    }
    const mtime = Math.floor(stat.mtimeMs)
    return transaction(db, () => reindexInside(db, record, mtime))
}

/**
 * §5.2/§5.4: sync every scanned file, then remove sessions whose files are
 * really gone. Never calls `rebuildIndex`: a new session file is a tail pass,
 * not a rebuild. `files` carries one result per scanned file plus one `removed`
 * result per deleted session; `removed` is the count of the latter.
 */
export function syncCorpus(db: DatabaseSync, options: ScanOptions = {}): CorpusSyncResult {
    const started = Date.now()
    const scan = scanCorpus(options)
    const files: FileSyncResult[] = []

    // §5.4: a file the scan could not open is skipped and counted, never
    // mistaken for a deletion. `scanCorpus` already counts its own ENOENT races
    // and zero-line files in `counts.skipped`; its hard errors are skipped files
    // too, from the pass's point of view.
    let skipped = scan.counts.skipped + scan.errors.length

    for (const record of scan.sessions) {
        try {
            // The scan read the file a moment ago, so an ENOENT now is an
            // append/rotation race, not evidence of deletion (§5.3): skip it and
            // let the next scan's §5.4 pass decide.
            files.push(syncRecord(db, record, false))
        } catch {
            // §5.6: one unreadable file must not abort the corpus pass. It is
            // surfaced as a skip rather than thrown out of a hook.
            skipped += 1
        }
    }

    const removed = removeGone(db, scan, files)
    return { files, removed, skipped, elapsedMs: Date.now() - started }
}

function advance(
    db: DatabaseSync,
    record: SessionRecord,
    cursor: StoredCursor,
    stat: fs.Stats,
    mtime: number
): FileSyncResult {
    if (stat.size < cursor.offset) return reindexInside(db, record, mtime)
    // No growth but the mtime moved: an in-place rewrite we cannot see from the
    // tail, so the whole file is re-read (§5.3). Reaching here with equal size
    // means the mtime check above already failed.
    if (stat.size === cursor.offset) return reindexInside(db, record, mtime)

    const start = Math.max(0, cursor.offset - 256)
    const buffer = readRange(record.path, start, stat.size - start)
    const base = cursor.offset - start
    // The file shrank between stat and read; the tail hash would cover bytes
    // that no longer exist in the position the cursor assumes.
    if (base > buffer.length) return reindexInside(db, record, mtime)

    if (cursor.tail_hash === null || tailHash(buffer, base) !== cursor.tail_hash) {
        return reindexInside(db, record, mtime)
    }
    return appendTail(db, cursor, buffer, start, mtime)
}

/**
 * §5.3 new-file path: consume from offset 0 by the same line loop, then insert
 * the cursor row. Deleting by id first keeps `sessions.id` authoritative if the
 * same session id was previously indexed from another path.
 */
function insertNew(
    db: DatabaseSync,
    record: SessionRecord,
    stat: fs.Stats,
    mtime: number
): FileSyncResult {
    const buffer = fs.readFileSync(record.path)
    deleteRows(db, record.path, record.id)
    const parsed = parseComplete(buffer, 0, 0)
    const added = insertBlocks(db, record.id, parsed.rows)
    const blocks = countBlocks(db, record.id)
    db.prepare(INSERT_SESSION).run(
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
        buffer.length,
        mtime,
        parsed.localOffset,
        parsed.entries,
        parsed.tail,
        blocks
    )
    return {
        id: record.id,
        status: 'appended',
        blocksAdded: added,
        entries: parsed.entries,
        offset: parsed.localOffset,
    }
}

function appendTail(
    db: DatabaseSync,
    cursor: StoredCursor,
    buffer: Buffer,
    start: number,
    mtime: number
): FileSyncResult {
    const parsed = parseComplete(buffer, cursor.offset - start, cursor.entries)
    const offset = start + parsed.localOffset
    const bytes = start + buffer.length
    const added = insertBlocks(db, cursor.id, parsed.rows)
    db.prepare(UPDATE_CURSOR).run(
        offset,
        parsed.entries,
        bytes,
        mtime,
        parsed.tail,
        countBlocks(db, cursor.id),
        cursor.id,
        offset
    )
    return {
        id: cursor.id,
        status: 'appended',
        blocksAdded: added,
        entries: parsed.entries,
        offset,
    }
}

/**
 * Delete-by-path then insert, never an upsert: a rewrite can change the header
 * id, and the old blocks must leave through `blocks_ad` so `blocks_fts` stays
 * consistent (§4). Assumes the caller holds `begin immediate`.
 */
function reindexInside(
    db: DatabaseSync,
    record: SessionRecord,
    mtime: number
): FileSyncResult {
    const buffer = fs.readFileSync(record.path)
    deleteRows(db, record.path, record.id)
    const parsed = parseComplete(buffer, 0, 0)
    const added = insertBlocks(db, record.id, parsed.rows)
    const blocks = countBlocks(db, record.id)
    db.prepare(INSERT_SESSION).run(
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
        buffer.length,
        mtime,
        parsed.localOffset,
        parsed.entries,
        parsed.tail,
        blocks
    )
    return {
        id: record.id,
        status: 'reindexed',
        blocksAdded: added,
        entries: parsed.entries,
        offset: parsed.localOffset,
    }
}

/**
 * Parses every complete line from `buffer[base]` onward. `seq` is the global
 * line index (header is 0), so it starts at the cursor's `entries`; every line
 * advances it, including empty and unparsable ones (§5.3).
 */
function parseComplete(buffer: Buffer, base: number, seqStart: number): ParsedTail {
    const slice = buffer.subarray(base)
    const rows: ParsedBlock[] = []
    let entries = seqStart
    let localOffset = base

    for (const line of completeLines(slice)) {
        const seq = seqStart + line.seq
        entries += 1
        localOffset = base + line.end + 1
        if (line.end === line.start) continue
        let entry: unknown
        try {
            entry = JSON.parse(slice.toString('utf8', line.start, line.end))
        } catch {
            // §5.3: the cursor counts lines, not rows, so an unparsable line is
            // consumed like any other; anything else shifts every later `seq`.
            continue
        }
        rows.push(...parseEntry(entry, seq).blocks)
    }

    // `tailHash` clamps at the buffer start, which is ≤ 256 bytes before the
    // cursor, so this is exactly the §4 hash of the bytes preceding the offset.
    return { rows, entries, localOffset, tail: tailHash(buffer, localOffset) }
}

/** §5.4 gone-removal. Returns the number of rows deleted. */
function removeGone(
    db: DatabaseSync,
    scan: ReturnType<typeof scanCorpus>,
    files: FileSyncResult[]
): number {
    // A root that could not be listed makes every row under it look gone. §5.4:
    // skip removal entirely rather than treat "errors" as "nothing is there".
    const rootFailed = scan.errors.some(error =>
        scan.roots.some(root => root.path === error.path)
    )
    if (rootFailed) return 0

    const roots = scan.roots.map(root => root.path)
    const seen = new Set(scan.sessions.map(record => record.path))
    // Rows under an unreadable directory are protected too; without that, a
    // nested permission error would still delete the files it hid.
    const protectedPaths = scan.errors.map(error => error.path)
    let removed = 0

    for (const row of db.prepare('select id, path from sessions').all()) {
        const sessionPath = String(row['path'])
        if (seen.has(sessionPath)) continue
        if (!roots.some(root => isUnder(sessionPath, root))) continue
        // Still on disk but missed by the scan: a scan error, not a deletion.
        if (fs.existsSync(sessionPath)) continue
        if (protectedPaths.some(prefix => isUnder(sessionPath, prefix))) continue
        const result = removeFile(db, String(row['id']), sessionPath)
        files.push(result)
        removed += 1
    }
    return removed
}

/** Deletes one session and its blocks. Triggers keep `blocks_fts` correct. */
function removeFile(db: DatabaseSync, id: string, filePath: string): FileSyncResult {
    return transaction(db, () => {
        const cursor = readCursor(db, filePath)
        const sessionId = cursor?.id ?? id
        deleteRows(db, filePath, sessionId)
        return {
            id: sessionId,
            status: 'removed',
            blocksAdded: 0,
            entries: 0,
            offset: 0,
        }
    })
}

/** Blocks must go through the delete trigger before their session row does. */
function deleteRows(db: DatabaseSync, filePath: string, id: string): void {
    const stale = db
        .prepare('select id from sessions where path = ? or id = ?')
        .all(filePath, id)
    const removeBlocks = db.prepare('delete from blocks where session = ?')
    for (const row of stale) removeBlocks.run(String(row['id']))
    db.prepare('delete from sessions where path = ? or id = ?').run(filePath, id)
}

function insertBlocks(db: DatabaseSync, session: string, rows: ParsedBlock[]): number {
    const insert = db.prepare(INSERT_BLOCK)
    let added = 0
    for (const row of rows) {
        const info = insert.run(
            session,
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
        added += Number(info.changes)
    }
    return added
}

function countBlocks(db: DatabaseSync, session: string): number {
    const row = db.prepare('select count(*) as n from blocks where session = ?').get(session)
    return numberOf(row?.['n'])
}

function readCursor(db: DatabaseSync, filePath: string): StoredCursor | null {
    const row = db.prepare(SELECT_CURSOR).get(filePath)
    if (row === undefined) return null
    return {
        id: String(row['id']),
        offset: numberOf(row['offset']),
        entries: numberOf(row['entries']),
        mtime: numberOf(row['mtime']),
        tail_hash: typeof row['tail_hash'] === 'string' ? row['tail_hash'] : null,
    }
}

function unchanged(cursor: StoredCursor): FileSyncResult {
    return {
        id: cursor.id,
        status: 'unchanged',
        blocksAdded: 0,
        entries: cursor.entries,
        offset: cursor.offset,
    }
}

/** Reads `[start, start+length)` with a bounded loop; a short read is truncated. */
function readRange(file: string, start: number, length: number): Buffer {
    if (length <= 0) return Buffer.alloc(0)
    const fd = fs.openSync(file, 'r')
    try {
        const buffer = Buffer.allocUnsafe(length)
        let filled = 0
        while (filled < length) {
            const read = fs.readSync(fd, buffer, filled, length - filled, start + filled)
            if (read === 0) break
            filled += read
        }
        return filled === length ? buffer : buffer.subarray(0, filled)
    } finally {
        fs.closeSync(fd)
    }
}

function transaction<T>(db: DatabaseSync, body: () => T): T {
    db.exec('begin immediate')
    try {
        const value = body()
        db.exec('commit')
        return value
    } catch (error) {
        try {
            db.exec('rollback')
        } catch {}
        throw error
    }
}

function isUnder(target: string, prefix: string): boolean {
    if (target === prefix) return true
    const base = prefix.endsWith(path.sep) ? prefix : `${prefix}${path.sep}`
    return target.startsWith(base)
}

function isMissing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

function numberOf(value: unknown): number {
    const valueAsNumber = Number(value ?? 0)
    return Number.isFinite(valueAsNumber) ? valueAsNumber : 0
}
