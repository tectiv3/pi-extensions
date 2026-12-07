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
import { isBusyError } from './schema.ts'
import {
    completeLines,
    gitToplevel,
    NO_HEADER_REASON,
    readBody,
    recordFromBody,
    scanPaths,
    tailHash,
    type PathEntry,
    type PathScanResult,
    type ScanError,
    type ScanOptions,
    type ScanSkip,
    type SessionConflict,
    type SessionRecord,
} from './scan.ts'

export type FileSyncStatus = 'appended' | 'unchanged' | 'reindexed' | 'removed' | 'skipped'

export interface FileSyncResult {
    id: string
    status: FileSyncStatus
    blocksAdded: number
    /** The cursor after this pass. */
    entries: number
    offset: number
    /** Why a file was skipped; only set with `status: 'skipped'`. */
    reason?: string
    /** Set when this file took part in a duplicate-id conflict (§5.4). */
    conflict?: SessionConflict
}

export interface CorpusSyncResult {
    files: FileSyncResult[]
    removed: number
    /** Files this pass did not consume — not the same thing as removed (§5.4). */
    skipped: number
    /** Per-file failures that are not an `ENOENT` race: surfaced, not swallowed (§5.6). */
    errors: ScanError[]
    /** Two files, one id: the fresher was indexed, the other is reported. */
    conflicts: SessionConflict[]
    /** One entry per file counted in `skipped`, with its reason. */
    skippedFiles: ScanSkip[]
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

/** Column order matches the table, so `storedRecord` reads positionally by name. */
const SELECT_RECORD = `
select id, corpus, cwd, project, toplevel, name, started, ended, parent, agent, bytes, mtime
  from sessions where path = ?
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
        if (cursor === null) return insertNew(db, record, mtime)
        return advance(db, record, cursor, stat.size, mtime)
    })
}

/**
 * §5.1/§5.2: the per-file pass over a **stat-only** entry.
 *
 * Same decision tree as `syncFile`, with one addition: the record's metadata is
 * looked up in `sessions` by path instead of being re-derived from the body. That
 * is what makes a warm pass over an unchanged corpus read nothing at all. Only a
 * file with no row (or one that must be re-indexed) is opened, and then exactly
 * once.
 *
 * Locking, for callers: the unchanged case takes no transaction and no lock; every
 * other case is one `begin immediate` with the cursor re-read inside it, and the
 * body read happens *inside* that lock (as `syncFile` already did), so a big file
 * can hold the write lock for its read.
 *
 * A session file with no header cannot be indexed — it has no id — so it returns
 * `status: 'skipped'` with a `reason` rather than throwing.
 */
export function syncPath(
    db: DatabaseSync,
    entry: PathEntry,
    options: Pick<ScanOptions, 'toplevel'> = {}
): FileSyncResult {
    const current = readCursor(db, entry.path)
    if (current !== null && entry.size === current.offset && entry.mtime === current.mtime) {
        return unchanged(current)
    }

    return transaction(db, () => {
        const cursor = readCursor(db, entry.path)
        const stored = cursor === null ? null : storedRecord(db, entry.path)
        if (stored === null) return insertFromPath(db, entry, options)
        return advance(db, stored, cursor, entry.size, entry.mtime)
    })
}

/**
 * A file with no `sessions` row: the one case where the warm pass must read the
 * body to learn the id, cwd, project and parent (§5.1's fallback).
 */
function insertFromPath(
    db: DatabaseSync,
    entry: PathEntry,
    options: Pick<ScanOptions, 'toplevel'>
): FileSyncResult {
    const buffer = readBody(entry.path)
    const parts = recordFromBody(entry, buffer, {
        size: buffer.length,
        mtimeMs: entry.mtime,
    })
    if (parts === null) {
        return {
            id: '',
            status: 'skipped',
            blocksAdded: 0,
            entries: 0,
            offset: 0,
            reason: NO_HEADER_REASON,
        }
    }
    const record = parts.record
    // The same two resolutions the full scan's `finish` applies, so a file indexed
    // here cannot disagree with the same file after a rebuild.
    inheritParent(db, record)
    record.toplevel =
        record.cwd.length > 0 ? (options.toplevel ?? gitToplevel)(record.cwd) : null

    return insertRows(db, record, buffer, entry.mtime, 'appended')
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
 *
 * The scan is `scanPaths`, so a warm pass over an unchanged corpus stats every
 * file and reads none of them (§5.1's ~5 ms budget).
 */
export function syncCorpus(db: DatabaseSync, options: ScanOptions = {}): CorpusSyncResult {
    const started = Date.now()
    const scan = scanPaths(options)
    const files: FileSyncResult[] = []
    // §5.6: a per-file failure is surfaced in the result, never thrown out of a hook.
    const errors: ScanError[] = [...scan.errors]
    const conflicts: SessionConflict[] = []
    const skippedFiles: ScanSkip[] = [...scan.skipped]
    // A failed root hides every file under it, which is one un-consumed file set.
    let skipped = scan.counts.skipped + scan.skipped.length + scan.errors.length

    for (const entry of scan.files) {
        try {
            const result = syncPath(db, entry, options)
            files.push(result)
            if (result.conflict !== undefined) conflicts.push(result.conflict)
            if (result.status === 'skipped') {
                skipped += 1
                skippedFiles.push({ path: entry.path, reason: result.reason ?? 'skipped' })
            }
        } catch (error) {
            // An ENOENT now is an append/rotation race, not evidence of deletion
            // (§5.3): skip it and let the next pass's §5.4 removal decide.
            if (isMissing(error)) {
                skipped += 1
                skippedFiles.push({ path: entry.path, reason: 'vanished during the pass' })
                continue
            }
            errors.push({
                path: entry.path,
                reason: reason(error),
                // §5.7: tag it here, where the `errcode` still exists. Callers
                // classify on the code instead of re-deriving it from the text.
                code: isBusyError(error) ? 'busy' : undefined,
            })
            skipped += 1
        }
    }

    const removed = removeGone(db, scan, files)
    return {
        files,
        removed,
        skipped,
        errors,
        conflicts,
        skippedFiles,
        elapsedMs: Date.now() - started,
    }
}

function advance(
    db: DatabaseSync,
    record: SessionRecord,
    cursor: StoredCursor,
    size: number,
    mtime: number
): FileSyncResult {
    if (size < cursor.offset) return reindexInside(db, record, mtime)
    // No growth but the mtime moved: an in-place rewrite we cannot see from the
    // tail, so the whole file is re-read (§5.3). Reaching here with equal size
    // means the mtime check above already failed.
    if (size === cursor.offset) return reindexInside(db, record, mtime)

    const start = Math.max(0, cursor.offset - 256)
    const buffer = readRange(record.path, start, size - start)
    const base = cursor.offset - start
    // The file shrank between stat and read; the tail hash would cover bytes
    // that no longer exist in the position the cursor assumes.
    if (base > buffer.length) return reindexInside(db, record, mtime)

    if (cursor.tail_hash === null || tailHash(buffer, base) !== cursor.tail_hash) {
        return reindexInside(db, record, mtime)
    }
    return appendTail(db, cursor, buffer, start, mtime)
}

/** §5.3 new-file path: consume from offset 0 by the same line loop. */
function insertNew(db: DatabaseSync, record: SessionRecord, mtime: number): FileSyncResult {
    return insertRows(db, record, readBody(record.path), mtime, 'appended')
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
    return insertRows(db, record, readBody(record.path), mtime, 'reindexed')
}

/** The one insert path: both a brand-new file and a whole-file re-index write here. */
function insertRows(
    db: DatabaseSync,
    record: SessionRecord,
    buffer: Buffer,
    mtime: number,
    status: 'appended' | 'reindexed'
): FileSyncResult {
    // §5.4's duplicate-id policy belongs here, not on the new-file path alone: every
    // whole-file insert reaches this point, so it is the one place that can take
    // another session's rows away with `delete ... where path = ? or id = ?`. The
    // claim is decided from **this** stat's mtime, never a caller's stale copy.
    const conflict = claimId(db, { ...record, mtime })
    if (conflict !== null && conflict.kept !== record.path) {
        // Only this path's own stale row goes: the id belongs to a fresher file.
        deletePathRows(db, record.path)
        return {
            id: record.id,
            status: 'skipped',
            blocksAdded: 0,
            entries: 0,
            offset: 0,
            reason: `duplicate session id ${record.id} (kept ${conflict.kept})`,
            conflict,
        }
    }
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
        status,
        blocksAdded: added,
        entries: parsed.entries,
        offset: parsed.localOffset,
        ...(conflict === null ? {} : { conflict }),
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
function removeGone(db: DatabaseSync, scan: PathScanResult, files: FileSyncResult[]): number {
    const roots = scan.roots
    // A root that could not be listed makes every row under it look gone. §5.4:
    // skip removal entirely rather than treat "errors" as "nothing is there".
    const rootFailed = scan.errors.some(error => roots.some(root => root.path === error.path))
    if (rootFailed) return 0
    // §5.4/§8.1: an **absent** root is not an empty one. A root that vanished (an
    // unmounted volume, an NFS blip, a `mv` during a backup) reports no error, so
    // every row under it would otherwise be deleted — and the next warm pass would
    // then re-read the whole corpus on the main thread.
    const absentRoots = roots.filter(root => !root.present).map(root => root.path)

    const seen = new Set(scan.files.map(entry => entry.path))
    // Rows under an unreadable directory are protected too; without that, a
    // nested permission error would still delete the files it hid.
    const protectedPaths = [...scan.errors, ...scan.skipped].map(error => error.path)
    let removed = 0

    for (const row of db.prepare('select id, path from sessions').all()) {
        const sessionPath = String(row['path'])
        if (seen.has(sessionPath)) continue
        if (!roots.some(root => isUnder(sessionPath, root.path))) continue
        // "Nothing was found there" is not "nothing is there".
        if (absentRoots.some(root => isUnder(sessionPath, root))) continue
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

/**
 * Deletes one path's rows and nothing else. The `or id = ?` form is wrong here:
 * the id is the one another, fresher file owns (§5.4).
 */
function deletePathRows(db: DatabaseSync, filePath: string): void {
    const stale = db.prepare('select id from sessions where path = ?').all(filePath)
    const removeBlocks = db.prepare('delete from blocks where session = ?')
    for (const row of stale) removeBlocks.run(String(row['id']))
    db.prepare('delete from sessions where path = ?').run(filePath)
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

/**
 * The stored metadata of an indexed file, by path. This is why a warm pass can
 * append without re-deriving anything from the body: the row is the derivation,
 * and it is only refreshed when the file is re-indexed.
 */
function storedRecord(db: DatabaseSync, filePath: string): SessionRecord | null {
    const row = db.prepare(SELECT_RECORD).get(filePath)
    if (row === undefined) return null
    return {
        id: String(row['id']),
        path: filePath,
        corpus: String(row['corpus']) === 'subagent' ? 'subagent' : 'session',
        cwd: String(row['cwd'] ?? ''),
        project: String(row['project'] ?? ''),
        toplevel: typeof row['toplevel'] === 'string' ? row['toplevel'] : null,
        name: typeof row['name'] === 'string' ? row['name'] : null,
        started: typeof row['started'] === 'string' ? row['started'] : null,
        ended: typeof row['ended'] === 'string' ? row['ended'] : null,
        parent: typeof row['parent'] === 'string' ? row['parent'] : null,
        agent: typeof row['agent'] === 'string' ? row['agent'] : null,
        bytes: numberOf(row['bytes']),
        mtime: numberOf(row['mtime']),
    }
}

/**
 * §5.4's duplicate-id policy, on the per-file path. Two files, one id: keep the
 * fresher regardless of which pass saw it first, and report the pair.
 */
function claimId(db: DatabaseSync, record: SessionRecord): SessionConflict | null {
    const row = db.prepare('select path, mtime from sessions where id = ?').get(record.id)
    if (row === undefined) return null
    const kept = String(row['path'])
    if (kept === record.path) return null
    return record.mtime > numberOf(row['mtime'])
        ? { id: record.id, kept: record.path, dropped: kept }
        : { id: record.id, kept, dropped: record.path }
}

/**
 * §4/§11: a subagent inherits its parent's cwd and project, which is why some
 * subagents are visible from the shared root. `finish` does this for the full
 * scan; a file indexed on its own must resolve it the same way.
 */
function inheritParent(db: DatabaseSync, record: SessionRecord): void {
    if (record.corpus !== 'subagent' || record.parent === null) return
    const row = db.prepare('select cwd, project from sessions where id = ?').get(record.parent)
    if (row === undefined) return
    record.cwd = String(row['cwd'] ?? '')
    record.project = String(row['project'] ?? '')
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

function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

function numberOf(value: unknown): number {
    const valueAsNumber = Number(value ?? 0)
    return Number.isFinite(valueAsNumber) ? valueAsNumber : 0
}
