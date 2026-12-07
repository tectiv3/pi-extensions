/**
 * §8 — pins: the two-root scan, refs parsing and resolution, listing and FTS
 * search.
 *
 * `pins` is the mutable table, so nothing here upserts. §4 verified that
 * `INSERT OR REPLACE` orphans the external-content FTS row (the next
 * `snippet()` fails with errcode 267 while `integrity_check` says ok), so a
 * rescan is always delete-by-path then insert inside one `begin immediate`,
 * with `pins_au` as belt and braces.
 *
 * The delete is root-qualified, because `pins` is one global table while a scan
 * covers one project: an unqualified `not in` would delete every other
 * project's pins. A root that is absent or only partly listable is a *failure*,
 * not an empty result — it contributes no delete at all, so a missing
 * `.serena/memories` cannot silently wipe the global tier (§8.1, §5.4).
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export type PinScope = 'project' | 'global'

export interface PinRoot {
    scope: PinScope
    /** '' for the global tier — the same `not null default ''` convention as `pins.project`. */
    project: string
    /** Absolute path of the `.serena/memories` directory. */
    dir: string
}

export interface PinRef {
    session: string
    seq: number
}

export interface PinRecord {
    scope: PinScope
    project: string
    /** Path relative to the memories root, `.md` stripped. */
    key: string
    path: string
    first_line: string
    /** Body with the trailing `refs:` line removed. */
    body: string
    /** Raw refs text as written, or null when absent. */
    refs: string | null
    mtime: number
}

export interface PinScanResult {
    pins: PinRecord[]
    /** Every root that was scanned, whether or not it exists. */
    roots: PinRoot[]
    /** Files skipped because they could not be read (§5.6: skip and count). */
    unreadable: number
}

/** `sharedRoot` defaults to the one cwd of §6: the user's global tier. */
const DEFAULT_SHARED_ROOT = '/home/ubuntu/code'
const MEMORY_DIR = '.serena/memories'

/**
 * §8.2: 8 hex chars collide (UUIDv7 puts a millisecond timestamp in the first
 * 32 bits), so a ref is only accepted from 12 hex chars up. A full id is 32.
 */
const MIN_REF_HEX = 12
const MAX_REF_HEX = 32
const DEFAULT_SEARCH_LIMIT = 10
const MAX_SEARCH_LIMIT = 50

const INSERT_PIN = `
insert into pins (scope, project, key, path, first_line, body, refs, mtime)
values (?, ?, ?, ?, ?, ?, ?, ?)
`

const SELECT_PIN = `
select scope, project, key, path, first_line, body, refs, mtime from pins
`

interface RootScan {
    root: PinRoot
    pins: PinRecord[]
    /** Every `.md` path found on disk, readable or not, for the out-of-scan delete. */
    listed: string[]
    /** False when the root is absent or any directory in it could not be listed. */
    complete: boolean
    unreadable: number
}

/**
 * §8.1: `<sharedRoot>/.serena/memories` is the user's global tier (`scope`
 * `global`, `project` `''`), `<toplevel>/.serena/memories` the project tier.
 * A `null` toplevel means no project root. When the toplevel *is* the shared
 * root the directory is returned once, as global, so the same pin cannot exist
 * twice under two scopes; `unique(scope, project, key)` would not catch that,
 * because the two rows differ in `scope`.
 */
export function resolvePinRoots(input: {
    cwd: string
    toplevel: string | null
    sharedRoot?: string
}): PinRoot[] {
    const sharedRoot = path.resolve(input.sharedRoot ?? DEFAULT_SHARED_ROOT)
    const roots: PinRoot[] = [
        { scope: 'global', project: '', dir: path.join(sharedRoot, MEMORY_DIR) },
    ]

    if (input.toplevel === null) return roots
    const toplevel = path.resolve(input.toplevel)
    if (toplevel === sharedRoot) return roots

    const dir = path.join(toplevel, MEMORY_DIR)
    if (roots.some(root => root.dir === dir)) return roots
    roots.push({ scope: 'project', project: toplevel, dir })
    return roots
}

/** §8.1: every `*.md` under both roots, recursively, body after any frontmatter. */
export function scanPins(roots: PinRoot[]): PinScanResult {
    const pins: PinRecord[] = []
    let unreadable = 0
    for (const root of roots) {
        const scan = scanRoot(root)
        pins.push(...scan.pins)
        unreadable += scan.unreadable
    }
    return { pins, roots, unreadable }
}

/**
 * Scan → root-qualified out-of-scan delete → delete-by-path → insert, all in one
 * `begin immediate`. `scanned` counts the `.md` files the scan enumerated
 * (including the unreadable ones), `inserted` the rows written, `deleted` the
 * rows dropped because their file is no longer on disk. The delete-by-path that
 * precedes each insert is churn, not loss, so it is not counted.
 *
 * A directory that could not be listed completely contributes no delete: a
 * failed scan is not an empty one. SQLite accepts `not in ()` and deletes every
 * row, and an unqualified `not in` would delete every other project's pins too,
 * with `pins_fts` still consistent and nothing looking wrong (§8.1, §5.4).
 * A root that *is* listable and simply holds no `.md` files is the legitimate
 * "every pin was deleted" case and does delete that root's rows — the two
 * cases are distinguished by the listing result, not by the pin count, which is
 * what `complete` carries.
 */
export function syncPins(
    db: DatabaseSync,
    input: { cwd: string; toplevel: string | null; sharedRoot?: string }
): {
    scanned: number
    inserted: number
    deleted: number
    unreadable: number
    dangling: string[]
} {
    const roots = resolvePinRoots(input)
    const scans = roots.map(scanRoot)
    const pins = scans.flatMap(scan => scan.pins)
    const unreadable = scans.reduce((total, scan) => total + scan.unreadable, 0)
    const scanned = scans.reduce((total, scan) => total + scan.listed.length, 0)

    // Ref resolution is a read of `sessions`, so it belongs outside the write
    // lock; nothing in this transaction changes that table.
    const dangling = resolveRefs(
        db,
        pins.flatMap(pin => parseRefs(pin.refs))
    ).dangling

    const insert = db.prepare(INSERT_PIN)
    const selectUnderRoot = db.prepare(
        "select id, path from pins where path like ? escape '\\'"
    )
    const deleteById = db.prepare('delete from pins where id = ?')
    const deleteByPath = db.prepare('delete from pins where path = ?')

    let inserted = 0
    let deleted = 0
    db.exec('begin immediate')
    try {
        for (const scan of scans) {
            if (!scan.complete) continue
            const keep = new Set(scan.listed)
            for (const row of selectUnderRoot.all(`${escapeLike(scan.root.dir)}/%`)) {
                if (keep.has(String(row['path']))) continue
                deleted += Number(deleteById.run(row['id'] as string).changes)
            }
        }
        for (const pin of pins) {
            deleteByPath.run(pin.path)
            insert.run(
                pin.scope,
                pin.project,
                pin.key,
                pin.path,
                pin.first_line,
                pin.body,
                pin.refs,
                pin.mtime
            )
            inserted += 1
        }
        db.exec('commit')
    } catch (error) {
        try {
            db.exec('rollback')
        } catch {}
        throw error
    }

    return { scanned, inserted, deleted, unreadable, dangling }
}

/**
 * §8.2: resolve by unique prefix against `sessions.id`. An ambiguous prefix is
 * reported with its candidates and never guessed; a prefix matching nothing is
 * `dangling`. Dashes are ignored on both sides, so a ref written from either the
 * dashed id or its hex digits resolves the same way.
 */
export function resolveRefs(
    db: DatabaseSync,
    refs: PinRef[]
): {
    resolved: Array<PinRef & { id: string }>
    ambiguous: Array<{ ref: string; candidates: string[] }>
    dangling: string[]
} {
    const resolved: Array<PinRef & { id: string }> = []
    const ambiguous: Array<{ ref: string; candidates: string[] }> = []
    const dangling: string[] = []

    // One full scan of `sessions` per ref: the table is ~10²–10⁴ rows and the
    // normalisation (`-` stripped, lowercased) is what makes a ref written either
    // way match, so it cannot be a prefix lookup on the indexed column.
    const lookup = db.prepare(
        "select id from sessions where replace(lower(id), '-', '') like ? escape '\\'"
    )

    for (const ref of refs) {
        const label = `${ref.session}@${ref.seq}`
        const hex = ref.session.replace(/-/g, '').toLowerCase()
        if (!isIdPrefix(hex)) {
            dangling.push(label)
            continue
        }
        const candidates = lookup
            .all(`${escapeLike(hex)}%`)
            .map(row => String(row['id']))
            .sort()
        if (candidates.length === 0) dangling.push(label)
        else if (candidates.length > 1) ambiguous.push({ ref: label, candidates })
        else resolved.push({ ...ref, id: candidates[0] })
    }

    return { resolved, ambiguous, dangling }
}

/**
 * §8.1: `refs: <id>@<seq>, …` — malformed components are dropped, not fatal, and
 * a component below 12 hex chars is dropped because an 8-char ref cannot be
 * resolved unambiguously (§8.2). Identical pairs are kept once.
 */
export function parseRefs(refs: string | null | undefined): PinRef[] {
    if (!refs) return []
    const parsed: PinRef[] = []
    const seen = new Set<string>()
    for (const component of refs.split(',')) {
        const trimmed = component.trim()
        const at = trimmed.lastIndexOf('@')
        if (at <= 0) continue
        const session = trimmed.slice(0, at).trim().toLowerCase()
        const seqText = trimmed.slice(at + 1).trim()
        if (!/^[0-9a-f-]+$/.test(session)) continue
        const width = session.replace(/-/g, '').length
        if (width < MIN_REF_HEX || width > MAX_REF_HEX) continue
        if (!/^\d+$/.test(seqText)) continue
        const seq = Number(seqText)
        if (!Number.isSafeInteger(seq)) continue
        const key = `${session}@${seq}`
        if (seen.has(key)) continue
        seen.add(key)
        parsed.push({ session, seq })
    }
    return parsed
}

/** Project pins first, then global, each by key — the order §7 injects. */
export function listPins(
    db: DatabaseSync,
    opts: { scope?: PinScope; project?: string } = {}
): PinRecord[] {
    const filter = buildPinFilter(opts)
    const rows = db.prepare(
        `${SELECT_PIN}${filter.sql} order by case scope when 'project' then 0 else 1 end, key`
    )
    return rows.all(...filter.params).map(toPinRecord)
}

/**
 * §6/§8: pin hits are returned separately from block hits because bm25 across
 * two FTS tables is not comparable, and the scope filter is applied in SQL so a
 * limited result set cannot be starved by another scope's rows.
 */
export function searchPins(
    db: DatabaseSync,
    ftsQuery: string,
    opts: { scope?: PinScope; project?: string; limit?: number } = {}
): Array<{ key: string; scope: PinScope; snippet: string }> {
    const limit = Math.min(
        Math.max(Number(opts.limit ?? DEFAULT_SEARCH_LIMIT) || 1, 1),
        MAX_SEARCH_LIMIT
    )
    const filter = buildPinFilter(opts, 'p.')
    const where = ['pins_fts match ?', ...filter.where].join(' and ')
    const rows = db.prepare(
        `select p.key as key, p.scope as scope,
                snippet(pins_fts, 0, '[', ']', '…', 12) as snippet
           from pins_fts join pins p on p.id = pins_fts.rowid
          where ${where}
          order by rank limit ?`
    )
    return rows.all(ftsQuery, ...filter.params, limit).map(row => ({
        key: String(row['key']),
        scope: row['scope'] === 'global' ? 'global' : 'project',
        snippet: String(row['snippet']),
    }))
}

function buildPinFilter(
    opts: { scope?: PinScope; project?: string },
    prefix = ''
): { sql: string; where: string[]; params: Array<string | number> } {
    const where: string[] = []
    const params: Array<string | number> = []
    if (opts.scope !== undefined) {
        where.push(`${prefix}scope = ?`)
        params.push(opts.scope)
    }
    if (opts.project !== undefined) {
        where.push(`${prefix}project = ?`)
        params.push(opts.project)
    }
    return { sql: where.length > 0 ? ` where ${where.join(' and ')}` : '', where, params }
}

function toPinRecord(row: Record<string, unknown>): PinRecord {
    return {
        scope: row['scope'] === 'global' ? 'global' : 'project',
        project: String(row['project']),
        key: String(row['key']),
        path: String(row['path']),
        first_line: String(row['first_line']),
        body: String(row['body']),
        refs: row['refs'] === null || row['refs'] === undefined ? null : String(row['refs']),
        mtime: Number(row['mtime']),
    }
}

function scanRoot(root: PinRoot): RootScan {
    const listing = listMarkdown(root.dir)
    if (listing === null) {
        return { root, pins: [], listed: [], complete: false, unreadable: 0 }
    }

    const pins: PinRecord[] = []
    let unreadable = 0
    for (const file of listing.files.sort()) {
        const record = readPin(root, file)
        if (record === null) {
            unreadable += 1
            continue
        }
        pins.push(record)
    }
    return { root, pins, listed: listing.files, complete: listing.complete, unreadable }
}

/**
 * `complete` is false when the root itself (or any directory inside it) cannot
 * be listed: the caller then skips this root's delete rather than treating the
 * unlisted files as removed.
 */
function listMarkdown(dir: string): { files: string[]; complete: boolean } | null {
    const files: string[] = []
    let complete = true
    let rootReadable = false

    const walk = (current: string): void => {
        let entries: fs.Dirent[]
        try {
            entries = fs.readdirSync(current, { withFileTypes: true })
        } catch {
            complete = false
            return
        }
        if (current === dir) rootReadable = true
        for (const entry of entries) {
            const full = path.join(current, entry.name)
            if (entry.isDirectory()) walk(full)
            // Symlinks are not `isFile()`, so anything non-directory ending in
            // `.md` is taken as a candidate: a dangling link is then counted as
            // unreadable instead of disappearing from the scan set.
            else if (entry.name.endsWith('.md')) files.push(full)
        }
    }

    walk(dir)
    return rootReadable ? { files, complete } : null
}

/** `null` for a file that could not be read: §5.6 skip and count. */
function readPin(root: PinRoot, file: string): PinRecord | null {
    let stat: fs.Stats
    let content: string
    try {
        stat = fs.statSync(file)
        content = fs.readFileSync(file, 'utf8')
    } catch {
        return null
    }

    const relative = path.relative(root.dir, file).split(path.sep).join('/')
    const key = relative.endsWith('.md') ? relative.slice(0, -'.md'.length) : relative
    const { body, refs } = splitRefs(stripFrontmatter(content))

    return {
        scope: root.scope,
        project: root.project,
        key,
        path: file,
        first_line: firstLine(body),
        body,
        refs,
        mtime: Math.floor(stat.mtimeMs),
    }
}

/**
 * §8.1 (rev 8): frontmatter is known to exist in the live store — serena writes
 * `access: gated` and the user's own notes carry YAML — so a leading `---`
 * block is metadata, not body. Left in, it makes `---` the pin title and indexes
 * `access: gated` as content.
 *
 * Only a block that **opens on line 1 and closes** is frontmatter. A `---`
 * further down is a horizontal rule, and an unterminated opener is treated as
 * body: losing a whole note to a stray rule would be worse than keeping a
 * delimiter in it. The text is trimmed to the content after the closing
 * delimiter, so leading blank lines do not become the first line.
 *
 * The file itself is never rewritten; this is a read-side split.
 */
function stripFrontmatter(content: string): string {
    const lines = content.replace(/\r\n/g, '\n').split('\n')
    if (!isFrontmatterDelimiter(lines[0])) return content
    const close = lines.findIndex((line, index) => index > 0 && isFrontmatterDelimiter(line))
    if (close < 0) return content

    const body = lines.slice(close + 1)
    while (body.length > 0 && body[0].trim() === '') body.shift()
    return body.join('\n')
}

/** A delimiter line is `---` alone, tolerating trailing whitespace and CRLF. */
function isFrontmatterDelimiter(line: string | undefined): boolean {
    return line !== undefined && /^---[ \t]*$/.test(line)
}

/**
 * The refs line is the **trailing** line of the body (`refs: <id>@<seq>, …`), so
 * a `refs:` line anywhere else is ordinary body text. Anything after the last
 * non-empty line is dropped: it is either a newline or a refs line.
 */
function splitRefs(content: string): { body: string; refs: string | null } {
    const lines = content.replace(/\r\n/g, '\n').split('\n')
    let last = lines.length - 1
    while (last >= 0 && lines[last].trim() === '') last -= 1
    if (last < 0) return { body: '', refs: null }

    const match = /^refs\s*:(.*)$/i.exec(lines[last].trim())
    if (match === null) return { body: lines.join('\n').trimEnd(), refs: null }

    const refs = match[1].trim()
    return {
        body: lines.slice(0, last).join('\n').trimEnd(),
        refs: refs.length > 0 ? refs : null,
    }
}

function firstLine(body: string): string {
    for (const line of body.split('\n')) {
        const trimmed = line.trim()
        if (trimmed.length > 0) return trimmed
    }
    return ''
}

const ID_PREFIX = new RegExp(`^[0-9a-f]{1,${MAX_REF_HEX}}$`)

function isIdPrefix(hex: string): boolean {
    return ID_PREFIX.test(hex)
}

/** `like … escape '\'`: a root containing `_` or `%` must not wildcard-bleed (§6). */
function escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, character => `\\${character}`)
}
