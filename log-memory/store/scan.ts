/**
 * §5 — the corpus scan: which files exist, and what a `sessions` row needs.
 *
 * Three rules shape this file:
 *
 * - **Corpus roots are configuration, not the live session dir** (§5). They
 *   default to `~/.pi/agent/sessions` and `~/.pi/agent/subagents` and are
 *   overridable through `LOGMEM_SESSIONS_DIR` / `LOGMEM_SUBAGENTS_DIR` so the
 *   §9 eval's throwaway sessions never enter the corpus.
 * - **A failed scan is not an empty one** (§5.4). `errors` is reserved for the one
 *   genuinely fatal case — a configured root that cannot be stat'd or listed — and
 *   `store/rebuild.ts` refuses to delete anything on the strength of it.
 * - **A data anomaly is not a failed scan.** A duplicate id, a header-less file and
 *   an unreadable file or nested directory are reported in `conflicts`/`skipped`
 *   and the rest of the corpus is still indexed; one bad file must not make every
 *   tool unavailable.
 *
 * Two passes over the same walk exist on purpose: `scanCorpus` reads each file
 * completely (but parses only the lines it needs — header, `session_info`, system
 * messages) because a cold build needs that metadata, and `scanPaths` stops at
 * `stat` because a warm pass only needs the signature. Line iteration is shared
 * with the rebuild so `seq`, `entries` and `offset` cannot drift apart.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { agentDir } from './schema.ts'

export type Corpus = 'session' | 'subagent'

export interface SessionRecord {
    /** Header session id — not the filename stem (they differ on every subagent). */
    id: string
    path: string
    corpus: Corpus
    cwd: string
    /** Session-dir token for the session corpus; parent's token, else encoded cwd. */
    project: string
    toplevel: string | null
    name: string | null
    started: string | null
    ended: string | null
    /** Fork `parentSession` path resolved to an id, or `.meta.parentSessionId`. */
    parent: string | null
    agent: string | null
    bytes: number
    mtime: number
}

/**
 * Why an error is worth acting on, where the reason string alone would have to
 * be pattern-matched. `busy` is the only one a caller currently branches on
 * (§5.7), and `tail.ts` is where it is set.
 */
export type ScanErrorCode = 'busy'

export interface ScanError {
    path: string
    reason: string
    /** Set where the error is caught or forwarded; absent when unclassified. */
    code?: ScanErrorCode
}

/**
 * Two files carrying one session id. §5.4's policy is to keep the fresher file,
 * index it and report the pair rather than refuse to build the index.
 */
export interface SessionConflict {
    id: string
    /** Path whose rows are in the index. */
    kept: string
    /** Path whose rows were dropped, and which a later pass will not re-add. */
    dropped: string
}

/** A per-file anomaly that leaves the index buildable (§5.4, §5.6). */
export interface ScanSkip {
    path: string
    reason: string
}

/** One wording for a header-less session file, shared with the tail pass's skip result. */
export const NO_HEADER_REASON = 'no session header (first line is not {"type":"session"})'

export interface ScanCounts {
    /** `<runId>.meta` with no `<runId>.jsonl` — normal, counted, not an error (§5). */
    metaWithoutJsonl: number
    /** `<runId>.async` with no `transcript.jsonl` — normal, counted, not an error (§5). */
    asyncWithoutJsonl: number
    /** System messages carrying a non-empty `sections` map; ~64 on the live corpus (§7). */
    sections: number
    /**
     * Files this pass could not consume: no complete line yet (a session being
     * created), vanished mid-walk, or unreadable. Never an error (§5.4).
     */
    skipped: number
}

export interface ScanRoot {
    path: string
    corpus: Corpus
    present: boolean
}

export interface ScanResult {
    sessions: SessionRecord[]
    /**
     * **Fatal, root-level errors only**: a configured root could not be stat'd or
     * listed. Non-empty means the corpus is incomplete; callers must not treat it
     * as empty and must not build an index from it.
     */
    errors: ScanError[]
    /** Duplicate session ids: the fresher file was kept, the other was dropped. */
    conflicts: SessionConflict[]
    /** Per-file anomalies (no header, unreadable file or nested directory). */
    skipped: ScanSkip[]
    counts: ScanCounts
    roots: ScanRoot[]
}

export interface ScanOptions {
    sessionsRoot?: string
    subagentsRoot?: string
    /** Injectable so the derivation is testable without a real repository. */
    toplevel?: (cwd: string) => string | null
}

/** One corpus file as the `stat`-only pass sees it (§5.1's signature). */
export interface PathEntry {
    path: string
    /** The configured corpus root this file was found under. */
    root: string
    corpus: Corpus
    size: number
    mtime: number
}

/** `scanPaths`'s result: the file set and its signature, with nothing derived from a body. */
export interface PathScanResult {
    files: PathEntry[]
    /** Fatal, root-level only (see `ScanResult.errors`). */
    errors: ScanError[]
    /** Files that vanished between the walk and the stat, or could not be stat'd. */
    skipped: ScanSkip[]
    counts: ScanCounts
    roots: ScanRoot[]
}

/** §5's roots, deliberately independent of `ctx.sessionManager.getSessionDir()`. */
export function defaultSessionsRoot(): string {
    const override = process.env.LOGMEM_SESSIONS_DIR
    return override ? path.resolve(override) : path.join(agentDir(), 'sessions')
}

export function defaultSubagentsRoot(): string {
    const override = process.env.LOGMEM_SUBAGENTS_DIR
    return override ? path.resolve(override) : path.join(agentDir(), 'subagents')
}

/**
 * The session-dir token pi uses for a cwd: `/home/ubuntu/code/x` is the directory
 * `--home-ubuntu-code-x--`, so the token is `home-ubuntu-code-x` (§4).
 */
export function encodeProject(cwd: string): string {
    return cwd.replace(/^\/+/, '').replace(/\/+/g, '-')
}

/** One `\n`-terminated line. A partial trailing line is never yielded (§5.3). */
export interface LineRef {
    seq: number
    start: number
    end: number
}

export function* completeLines(buf: Buffer): Generator<LineRef> {
    let start = 0
    let seq = 0
    while (start < buf.length) {
        const end = buf.indexOf(0x0a, start)
        if (end === -1) return
        yield { seq, start, end }
        seq += 1
        start = end + 1
    }
}

/** sha1 of the ≤256 bytes preceding `offset` (§4 `tail_hash`, §5.3). */
export function tailHash(buf: Buffer, offset: number): string {
    return createHash('sha1')
        .update(buf.subarray(Math.max(0, offset - 256), offset))
        .digest('hex')
}

export interface FileScan {
    header: Record<string, unknown> | null
    /** Last `session_info` name in the file, if any. */
    name: string | null
    /** Timestamp of the last complete line. */
    ended: string | null
    /** System messages with a non-empty `sections` map (§7's tripwire). */
    sections: number
    /** Bytes consumed through the last complete `\n`; 0 for a file with none. */
    offset: number
    /** Complete lines through `offset`; the next `seq` (§5.3 `entries`). */
    entries: number
    tailHash: string
    bytes: number
    mtime: number
}

const NEEDLE_SYSTEM = Buffer.from('"role":"system"')
const NEEDLE_INFO = Buffer.from('"session_info"')
/** The entry timestamp is an early field on every entry type, well within this. */
const TIMESTAMP_HEAD = 512

/**
 * Reads one corpus file once and derives everything `sessions` needs. Only the
 * lines that can contribute (header, `session_info`, system messages, the last
 * line) are JSON-parsed; the rest are only searched for the two needles.
 */
export function readSessionFile(filePath: string): FileScan {
    return scanBody(readBody(filePath), fs.statSync(filePath))
}

let bodyReads = 0

/** §5.1's budget, measurable: every full-file body read in the warm path counts. */
export function bodyReadCount(): number {
    return bodyReads
}

export function resetBodyReadCount(): void {
    bodyReads = 0
}

/** The only way a corpus file body is opened, so `bodyReadCount` cannot undercount. */
export function readBody(file: string): Buffer {
    bodyReads += 1
    return fs.readFileSync(file)
}

/** The body-derivable part of a `sessions` record, from a buffer already in hand. */
export function scanBody(buf: Buffer, info: { size: number; mtimeMs: number }): FileScan {
    let header: Record<string, unknown> | null = null
    let name: string | null = null
    let ended: string | null = null
    let sections = 0
    let entries = 0
    let offset = 0
    let last: LineRef | null = null

    for (const line of completeLines(buf)) {
        entries += 1
        offset = line.end + 1
        last = line
        if (line.end === line.start) continue
        const slice = buf.subarray(line.start, line.end)
        if (header === null) {
            const parsed = parseLine(slice)
            if (parsed?.type === 'session') header = parsed
        }
        if (slice.includes(NEEDLE_SYSTEM)) {
            const parsed = parseLine(slice)
            const message = isRecord(parsed?.message) ? parsed.message : null
            if (message?.role === 'system' && hasSections(message.sections)) sections += 1
        }
        if (slice.includes(NEEDLE_INFO)) {
            const parsed = parseLine(slice)
            if (parsed?.type === 'session_info' && typeof parsed.name === 'string') {
                name = parsed.name
            }
        }
    }

    if (last !== null) {
        ended = timestampOf(buf, last)
    }
    return {
        header,
        name,
        ended,
        sections,
        offset,
        entries,
        tailHash: tailHash(buf, offset),
        bytes: info.size,
        mtime: Math.floor(info.mtimeMs),
    }
}

/**
 * `git -C <cwd> rev-parse --show-toplevel`, or `null` for a non-repository, a
 * missing cwd or a machine without git. Bounded: a hung git must not hang a scan.
 */
export function gitToplevel(cwd: string): string | null {
    if (!cwd || !fs.existsSync(cwd)) return null
    const result = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (result.error || result.status !== 0) return null
    const top = result.stdout.trim()
    return top.length > 0 ? top : null
}

export function scanCorpus(options: ScanOptions = {}): ScanResult {
    const sessionsRoot = path.resolve(options.sessionsRoot ?? defaultSessionsRoot())
    const subagentsRoot = path.resolve(options.subagentsRoot ?? defaultSubagentsRoot())
    const resolveToplevel = memoise(options.toplevel ?? gitToplevel)
    const errors: ScanError[] = []
    const conflicts: SessionConflict[] = []
    const skipped: ScanSkip[] = []
    const counts = blankCounts()
    const roots: ScanRoot[] = []

    const sessionFiles = collectRoot(sessionsRoot, 'session', roots, errors, skipped)
    const subagentFiles = collectRoot(subagentsRoot, 'subagent', roots, errors, skipped)

    const records: SessionRecord[] = []
    // A fork records its parent as a *path*; ids are what `parent` means, so the
    // path is resolved in a second pass once every id is known.
    const forkParents: RecordParts[] = []

    for (const file of sessionFiles?.jsonl ?? []) {
        const scan = readFile(file, counts, skipped)
        if (scan === null) continue
        const parts = buildRecord(
            { path: file, root: sessionsRoot, corpus: 'session' },
            scan,
            null,
            skipped
        )
        if (parts === null) continue
        records.push(parts.record)
        forkParents.push(parts)
    }

    for (const file of subagentFiles?.jsonl ?? []) {
        const scan = readFile(file, counts, skipped)
        if (scan === null) continue
        const parts = buildRecord(
            { path: file, root: subagentsRoot, corpus: 'subagent' },
            scan,
            subagentFiles?.meta ?? null,
            skipped
        )
        if (parts === null) continue
        records.push(parts.record)
    }

    countOrphans(subagentFiles, counts)

    return {
        sessions: finish(records, forkParents, resolveToplevel, conflicts),
        errors,
        conflicts,
        skipped,
        counts,
        roots,
    }
}

/**
 * §5.1's signature pass: the same walk as `scanCorpus`, `stat` only. No body is
 * opened and no header is parsed, because the metadata a body read would derive
 * is what the `sessions` row already holds — re-deriving it is the 300 ms warm
 * pass this exists to remove.
 *
 * `options.toplevel` is deliberately unused: it is a per-record derivation, and
 * this pass derives no records. `counts.sections` is likewise always 0 here — §7's
 * tripwire is a body fact and only `scanCorpus` can count it.
 */
export function scanPaths(options: ScanOptions = {}): PathScanResult {
    const sessionsRoot = path.resolve(options.sessionsRoot ?? defaultSessionsRoot())
    const subagentsRoot = path.resolve(options.subagentsRoot ?? defaultSubagentsRoot())
    const errors: ScanError[] = []
    const skipped: ScanSkip[] = []
    const counts = blankCounts()
    const roots: ScanRoot[] = []
    const files: PathEntry[] = []

    const collect = (root: string, corpus: Corpus): CollectedFiles | null => {
        const found = collectRoot(root, corpus, roots, errors, skipped)
        for (const file of found?.jsonl ?? []) {
            const entry = statEntry(file, root, corpus, skipped)
            // A file listed a moment ago and gone now is an append/rotation race
            // (`readFile`'s ENOENT rule), not an error worth reporting.
            if (entry === null) counts.skipped += 1
            else files.push(entry)
        }
        return found
    }

    collect(sessionsRoot, 'session')
    const subagentFiles = collect(subagentsRoot, 'subagent')
    // §5's orphans are counted from the file set alone, so the stat pass counts
    // them exactly as the full scan does.
    countOrphans(subagentFiles, counts)

    return { files, errors, skipped, counts, roots }
}

/** The record plus the fork parent path that `finish` resolves once every id is known. */
interface RecordParts {
    record: SessionRecord
    /** A fork's `parentSession` path, resolved to an id by `finish`. */
    parentSession: string | null
}

interface CorpusFile {
    path: string
    root: string
    corpus: Corpus
}

/**
 * Derives one `sessions` record from a body that has already been read. Shared by
 * the full scan and the per-file fallback in `tail.ts`, so a file indexed by the
 * warm pass cannot disagree with the same file after a rebuild.
 *
 * Returns `null` for a session file with no header: it has no id, so it is a
 * per-file anomaly the caller reports as skipped, not a failed scan (§5.4).
 */
export function recordFromBody(
    file: CorpusFile,
    buf: Buffer,
    info: { size: number; mtimeMs: number },
    metas: Set<string> | null = null
): RecordParts | null {
    return buildRecord(file, scanBody(buf, info), metas, [])
}

function buildRecord(
    file: CorpusFile,
    scan: FileScan,
    metas: Set<string> | null,
    skipped: ScanSkip[]
): RecordParts | null {
    const header = scan.header

    if (file.corpus === 'session') {
        if (header === null) {
            skipped.push({ path: file.path, reason: NO_HEADER_REASON })
            return null
        }
        const cwd = typeof header.cwd === 'string' ? header.cwd : ''
        return {
            record: {
                id: headerId(header) ?? idFromFileStem(file.path),
                path: file.path,
                corpus: 'session',
                cwd,
                project: projectFromDir(file.root, file.path) ?? encodeProject(cwd),
                toplevel: null,
                name: scan.name,
                started: typeof header.timestamp === 'string' ? header.timestamp : null,
                ended: scan.ended,
                parent: null,
                agent: null,
                bytes: scan.bytes,
                mtime: scan.mtime,
            },
            parentSession:
                typeof header.parentSession === 'string' ? header.parentSession : null,
        }
    }

    const async = asyncDirOf(file.path)
    const meta = async === null ? readMeta(file.path, metas, skipped) : null
    // §5's other join. Every `.async` dir on this box lacks a `status.json`, so the
    // read is best-effort and contributes an id fallback only: the transcript header
    // already carries cwd/project, and no parent id is recorded here at all.
    const status = async === null ? null : readJson(path.join(async, 'status.json'))
    const cwd = typeof header?.cwd === 'string' ? header.cwd : ''
    return {
        record: {
            // §5: the header id comes from `.meta.sessionHeaderId` when present,
            // else the file's own first line. The filename stem is wrong on all 8.
            id:
                stringOrNull(meta?.sessionHeaderId) ??
                headerId(header) ??
                stringOrNull(status?.runId) ??
                idFromFileStem(file.path),
            path: file.path,
            corpus: 'subagent',
            cwd,
            project: encodeProject(cwd),
            toplevel: null,
            name: scan.name,
            started:
                typeof header?.timestamp === 'string'
                    ? header.timestamp
                    : stringOrNull(meta?.startedAt),
            ended: scan.ended,
            // No parent id is recorded next to an async transcript, so only the
            // classic `.meta` join can supply one (§5).
            parent: async === null ? stringOrNull(meta?.parentSessionId) : null,
            agent: async === null ? stringOrNull(meta?.agent) : null,
            bytes: scan.bytes,
            mtime: scan.mtime,
        },
        parentSession: null,
    }
}

/** Resolution pass: parent links, inherited cwd/project, git toplevel, dedup. */
function finish(
    records: SessionRecord[],
    forkParents: RecordParts[],
    resolveToplevel: (cwd: string) => string | null,
    conflicts: SessionConflict[]
): SessionRecord[] {
    const byId = new Map<string, SessionRecord>()
    const byPath = new Map<string, string>()
    const unique: SessionRecord[] = []
    for (const record of records) {
        const previous = byId.get(record.id)
        if (previous !== undefined) {
            // Two files, one id: keep the newer one and surface the conflict. A
            // silent pick would make `/log` answer from a stale copy forever, and
            // refusing to build at all (§5.4) makes every tool unavailable.
            const keep = record.mtime > previous.mtime ? record : previous
            const drop = keep === record ? previous : record
            conflicts.push({ id: record.id, kept: keep.path, dropped: drop.path })
            if (keep === record) {
                unique[unique.indexOf(previous)] = record
                byId.set(record.id, record)
                byPath.set(record.path, record.id)
            }
            continue
        }
        byId.set(record.id, record)
        byPath.set(record.path, record.id)
        unique.push(record)
    }

    for (const { record, parentSession } of forkParents) {
        if (parentSession === null) continue
        const parentPath = path.resolve(parentSession)
        record.parent = byPath.get(parentPath) ?? null
    }

    for (const record of unique) {
        if (record.corpus !== 'subagent' || record.parent === null) continue
        const parent = byId.get(record.parent)
        if (parent === undefined) continue
        // §4/§11: a subagent inherits the parent session's cwd and project, which is
        // why 4 of 8 measured subagents are visible from the shared root.
        record.cwd = parent.cwd
        record.project = parent.project
    }

    for (const record of unique) {
        record.toplevel = record.cwd.length > 0 ? resolveToplevel(record.cwd) : null
    }
    return unique
}

interface CollectedFiles {
    jsonl: string[]
    meta: Set<string>
    async: string[]
}

/** Walks one corpus root; a missing root is normal, an unreadable one is fatal. */
function collectRoot(
    root: string,
    corpus: Corpus,
    roots: ScanRoot[],
    errors: ScanError[],
    skipped: ScanSkip[]
): CollectedFiles | null {
    const found: CollectedFiles = { jsonl: [], meta: new Set(), async: [] }
    let present = true
    try {
        fs.statSync(root)
    } catch (error) {
        present = false
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            errors.push({ path: root, reason: reason(error) })
        }
    }
    roots.push({ path: root, corpus, present })
    if (!present) return null
    walk(root, found, errors, skipped, true)
    return found
}

function walk(
    dir: string,
    found: CollectedFiles,
    errors: ScanError[],
    skipped: ScanSkip[],
    isRoot: boolean
): void {
    let entries: fs.Dirent[]
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
        // A directory that cannot be listed hides its files. On a **nested**
        // directory that is a per-file anomaly and the rest of the corpus is still
        // indexable; on the root itself nothing under it can be trusted, so it
        // stays fatal (§5.4: a failed scan is not an empty one).
        const record = { path: dir, reason: reason(error) }
        if (isRoot) errors.push(record)
        else skipped.push(record)
        return
    }
    for (const entry of entries) {
        const target = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            if (entry.name.endsWith('.async')) found.async.push(target)
            walk(target, found, errors, skipped, false)
        } else if (entry.isFile()) {
            if (entry.name.endsWith('.jsonl')) found.jsonl.push(target)
            else if (entry.name.endsWith('.meta')) found.meta.add(target)
        }
    }
}

/** One `stat` per jsonl, nothing else — the whole point of the warm pass. */
function statEntry(
    file: string,
    root: string,
    corpus: Corpus,
    skipped: ScanSkip[]
): PathEntry | null {
    try {
        const info = fs.statSync(file)
        return { path: file, root, corpus, size: info.size, mtime: Math.floor(info.mtimeMs) }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        skipped.push({ path: file, reason: reason(error) })
        return null
    }
}

function readFile(file: string, counts: ScanCounts, skipped: ScanSkip[]): FileScan | null {
    try {
        const scan = readSessionFile(file)
        counts.sections += scan.sections
        if (scan.entries === 0) {
            counts.skipped += 1
            return null
        }
        return scan
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            // Listed a moment ago and gone now: a normal append/rotation race, not
            // evidence that the corpus is broken.
            counts.skipped += 1
            return null
        }
        // §5.4: an unreadable file is a per-file anomaly. It must be visible, but
        // it must not make the whole index unbuildable.
        counts.skipped += 1
        skipped.push({ path: file, reason: reason(error) })
        return null
    }
}

function blankCounts(): ScanCounts {
    return { metaWithoutJsonl: 0, asyncWithoutJsonl: 0, sections: 0, skipped: 0 }
}

function countOrphans(found: CollectedFiles | null, counts: ScanCounts): void {
    if (found === null) return
    const jsonl = new Set(found.jsonl)
    for (const meta of found.meta) {
        const stem = meta.slice(0, -'.meta'.length)
        if (!jsonl.has(`${stem}.jsonl`)) counts.metaWithoutJsonl += 1
    }
    for (const dir of found.async) {
        if (!jsonl.has(path.join(dir, 'transcript.jsonl'))) counts.asyncWithoutJsonl += 1
    }
}

/** `<runId>.async` when `file` is a transcript inside one, else `null`. */
function asyncDirOf(file: string): string | null {
    const dir = path.dirname(file)
    return path.basename(dir).endsWith('.async') ? dir : null
}

function readMeta(
    file: string,
    metas: Set<string> | null,
    skipped: ScanSkip[]
): Record<string, unknown> | null {
    const stem = file.slice(0, -'.jsonl'.length)
    const metaPath = `${stem}.meta`
    // A `.meta` without a `.jsonl` is normal (§5); the reverse is what we read.
    // `metas` is the set the walk collected; the warm pass has no walk to consult.
    if (metas === null ? !fs.existsSync(metaPath) : !metas.has(metaPath)) return null
    const parsed = readJson(metaPath)
    if (parsed === null) {
        skipped.push({ path: metaPath, reason: 'unreadable subagent metadata' })
    }
    return parsed
}

/** Best-effort JSON object read: `null` when absent or unparsable. */
function readJson(file: string): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
        return isRecord(parsed) ? parsed : null
    } catch {
        return null
    }
}

/** The session-dir token for a file inside `<root>/<token>/…`, else `null`. */
function projectFromDir(root: string, file: string): string | null {
    const relative = path.relative(root, file)
    const segments = relative.split(path.sep)
    if (segments.length < 2) return null
    const token = segments[0].replace(/^-+/, '').replace(/-+$/, '')
    return token.length > 0 ? token : null
}

function headerId(header: Record<string, unknown> | null): string | null {
    return stringOrNull(header?.id)
}

/**
 * Fallback only, for a header-less file: `2026-09-14T16-08-45-036Z_<uuid>.jsonl`
 * carries the id after the last underscore.
 */
function idFromFileStem(file: string): string {
    const stem = path.basename(file, '.jsonl')
    const underscore = stem.lastIndexOf('_')
    return underscore === -1 ? stem : stem.slice(underscore + 1)
}

function hasSections(value: unknown): boolean {
    return isRecord(value) && Object.keys(value).length > 0
}

function parseLine(slice: Buffer): Record<string, unknown> | null {
    try {
        const parsed: unknown = JSON.parse(slice.toString('utf8'))
        return isRecord(parsed) ? parsed : null
    } catch {
        return null
    }
}

function timestampOf(buf: Buffer, line: LineRef): string | null {
    const head = buf.toString(
        'utf8',
        line.start,
        Math.min(line.end, line.start + TIMESTAMP_HEAD)
    )
    const match = /"timestamp":"([^"]+)"/.exec(head)
    if (match !== null) return match[1]
    const parsed = parseLine(buf.subarray(line.start, line.end))
    return typeof parsed?.timestamp === 'string' ? parsed.timestamp : null
}

function memoise(fn: (cwd: string) => string | null): (cwd: string) => string | null {
    const cache = new Map<string, string | null>()
    return cwd => {
        if (cache.has(cwd)) return cache.get(cwd) ?? null
        const value = fn(cwd)
        cache.set(cwd, value)
        return value
    }
}

function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

function stringOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}
