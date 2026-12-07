/**
 * `log_read` (§6): verbatim entries from **L2**, the session JSONL file itself,
 * never from the index. The index copy is secret-redacted at write time (§8.3),
 * so it is the wrong source whenever the caller wants what was actually said.
 *
 * `seq` is the 0-based **line** index with the session header at line 0 — the
 * same numbering `blocks.seq` and `sessions.entries` use (§4 as amended), so a
 * `log_search` hit can be read directly with `fromSeq = toSeq = seq`.
 *
 * Path resolution is a primary-key lookup on `sessions.path` by id or unique id
 * prefix. When no row exists (cold index, or a session file the index has never
 * seen) both corpus roots are scanned and each file's **first line** is read: the
 * filename stem is not the session id, so the stem cannot be matched. Measured
 * 2.3 ms for 104 files, which is the O(files) worst case this fallback accepts.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

import { type LogDeps, type ToolResult, enter, errorText, failure, withNote } from './entry.ts'
import { escapeLike, text } from './params.ts'

export const READ_NAME = 'log_read'

const DEFAULT_MAX_CHARS = 20_000
const MIN_MAX_CHARS = 500
/** A header line is well under this; the cap keeps the fallback O(files), not O(bytes). */
const HEAD_BYTES = 8192

export const READ_DESCRIPTION = `Read verbatim entries from the session's JSONL file (not the index): one line per entry, prefixed with "seq<TAB>".

seq is the 0-based line index with the session header at 0 — the same numbering as blocks.seq and sessions.entries, so a search hit reads with fromSeq = toSeq = seq. Out-of-range seqs are clamped and reported. 'session' takes a full id or a unique prefix; if the id is not indexed, both corpus roots are scanned by header id (a prefix matching several sessions returns the candidates instead of guessing). No redaction: secrets appear as written. Not scope-filtered: an id resolves against the whole index, because a read tool that silently hides the id it was handed would lie. Output is cut with a note past maxChars (default ${DEFAULT_MAX_CHARS}).`

export const READ_PARAMETERS = {
    type: 'object',
    required: ['session', 'fromSeq', 'toSeq'],
    properties: {
        session: {
            type: 'string',
            description: 'Full session id, or a unique prefix of one.',
        },
        fromSeq: {
            type: 'number',
            minimum: 0,
            description: 'First line index, 0 = session header.',
        },
        toSeq: {
            type: 'number',
            minimum: 0,
            description: 'Last line index, inclusive.',
        },
        maxChars: {
            type: 'number',
            minimum: MIN_MAX_CHARS,
            description: `Character budget for the result. Default ${DEFAULT_MAX_CHARS}; a smaller value is raised to ${MIN_MAX_CHARS}.`,
        },
    },
} as const

export interface ReadInput {
    session?: unknown
    fromSeq?: unknown
    toSeq?: unknown
    maxChars?: unknown
}

interface Found {
    id: string
    path: string
    via: 'index' | 'scan'
}

type Resolution =
    | { kind: 'found'; found: Found }
    | { kind: 'ambiguous'; candidates: string[] }
    | { kind: 'missing'; unreadable: string[] }
    | { kind: 'error'; text: string }

export async function logRead(deps: LogDeps, input: ReadInput): Promise<ToolResult> {
    const ref = text(input.session)
    if (ref === null)
        return failure('log_read: session is required (full id or unique prefix)')

    const entered = await enter(deps)
    if ('failure' in entered) return entered.failure

    let resolution: Resolution
    try {
        resolution = resolve(entered.db, deps, ref)
    } catch (error) {
        return errorText(READ_NAME, error)
    }

    switch (resolution.kind) {
        case 'error':
            return failure(resolution.text)
        case 'ambiguous':
            return failure(
                `log_read: session '${ref}' matches ${resolution.candidates.length} sessions ` +
                    `(${resolution.candidates.join(', ')}); pass the full id.`
            )
        case 'missing':
            return failure(
                `log_read: session '${ref}' is not in the index and no corpus file starts with it` +
                    unreadableSuffix(resolution.unreadable)
            )
    }

    try {
        const rendered = render(resolution.found, input)
        return { ...rendered, text: withNote(entered.note, rendered.text) }
    } catch (error) {
        return errorText(READ_NAME, error)
    }
}

function unreadableSuffix(unreadable: string[]): string {
    if (unreadable.length === 0) return ''
    return ` (corpus roots partly unreadable: ${unreadable.join('; ')})`
}

function resolve(db: DatabaseSync, deps: LogDeps, ref: string): Resolution {
    const exact = db.prepare('select id, path from sessions where id = ?').get(ref)
    if (exact !== undefined) return { kind: 'found', found: asFound(exact, 'index') }

    const like = `${escapeLike(ref)}%`
    const rows = db
        .prepare(
            "select id, path from sessions where id like ? escape '\\' order by id limit 32"
        )
        .all(like)
    if (rows.length === 1 && rows[0] !== undefined) {
        return { kind: 'found', found: asFound(rows[0], 'index') }
    }
    if (rows.length > 1)
        return { kind: 'ambiguous', candidates: rows.map(row => String(row['id'])) }

    return scanRoots(deps, ref)
}

function asFound(row: Record<string, unknown>, via: Found['via']): Found {
    return { id: String(row['id']), path: String(row['path']), via }
}

/** §6's fallback: both roots, recursively, first line of every `*.jsonl`. */
function scanRoots(deps: LogDeps, ref: string): Resolution {
    const unreadable: string[] = []
    const matches = new Map<string, Found>()

    for (const root of [deps.sessionsRoot(), deps.subagentsRoot()]) {
        walk(root, unreadable, file => {
            const id = headerIdOfFile(file)
            if (id === null) return
            if (id !== ref && !id.startsWith(ref)) return
            matches.set(id, { id, path: file, via: 'scan' })
        })
    }

    if (matches.size === 1) return { kind: 'found', found: [...matches.values()][0]! }
    if (matches.size > 1) return { kind: 'ambiguous', candidates: [...matches.keys()].sort() }
    return { kind: 'missing', unreadable }
}

function walk(dir: string, unreadable: string[], onFile: (file: string) => void): void {
    let entries: fs.Dirent[]
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
        // A root that does not exist is an unconfigured corpus, not a failure.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        unreadable.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`)
        return
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full, unreadable, onFile)
        else if (entry.name.endsWith('.jsonl')) onFile(full)
    }
}

/**
 * A subagent's id lives in `<runId>.meta` (`sessionHeaderId`) when that file
 * exists; otherwise the transcript's own header line is authoritative (§5).
 */
function headerIdOfFile(file: string): string | null {
    const meta = readMetaId(file)
    return meta ?? readHeaderId(file)
}

function readMetaId(file: string): string | null {
    if (!file.endsWith('.jsonl')) return null
    const meta = `${file.slice(0, -'.jsonl'.length)}.meta`
    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(meta, 'utf8'))
        if (parsed === null || typeof parsed !== 'object') return null
        const id = (parsed as Record<string, unknown>)['sessionHeaderId']
        return typeof id === 'string' && id.length > 0 ? id : null
    } catch {
        return null
    }
}

function readHeaderId(file: string): string | null {
    let fd: number | undefined
    try {
        fd = fs.openSync(file, 'r')
        const buffer = Buffer.alloc(HEAD_BYTES)
        const read = fs.readSync(fd, buffer, 0, HEAD_BYTES, 0)
        const slice = buffer.subarray(0, read)
        const end = slice.indexOf(0x0a)
        const line = slice.subarray(0, end === -1 ? slice.length : end).toString('utf8')
        const parsed: unknown = JSON.parse(line)
        if (parsed === null || typeof parsed !== 'object') return null
        const record = parsed as Record<string, unknown>
        if (record['type'] !== 'session') return null
        const id = record['id']
        return typeof id === 'string' && id.length > 0 ? id : null
    } catch {
        return null
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd)
            } catch {}
        }
    }
}

function render(found: Found, input: ReadInput): ToolResult {
    const lines = completeLines(fs.readFileSync(found.path, 'utf8'))
    const last = lines.length - 1
    if (last < 0) return failure(`log_read: ${found.id} (${found.path}) has no complete lines`)

    const notes: string[] = []
    const from = clampSeq(input.fromSeq, 0, last, notes, 'fromSeq')
    const to = clampSeq(input.toSeq, from, last, notes, 'toSeq')
    if (to < from) return failure(`log_read: toSeq ${to} is before fromSeq ${from}`)

    const body = bodyLines(lines, from, to, input.maxChars, notes)
    const head = [
        `session ${found.id} (${found.via === 'index' ? 'path from index' : 'found by corpus scan'}) — ${found.path}`,
        `entries 0..${last}, showing ${from}..${to}`,
    ]
    if (notes.length > 0) head.push(`notes: ${notes.join('; ')}`)
    return { text: [...head, ...body].join('\n') }
}

/**
 * §6: "Clamps out-of-range seqs and says so." Both ends are clamped into
 * `0..last` and every clamp is reported, never applied silently; a missing or
 * non-numeric value falls back to the other end of the range.
 */
function clampSeq(
    value: unknown,
    fallback: number,
    last: number,
    notes: string[],
    name: 'fromSeq' | 'toSeq'
): number {
    const raw = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(raw)) return fallback
    const n = Math.trunc(raw)
    if (n < 0) {
        notes.push(`${name} ${n} clamped to 0`)
        return 0
    }
    if (n > last) {
        notes.push(`${name} ${n} clamped to ${last}`)
        return last
    }
    return n
}

/**
 * Budgeted at line granularity: a partial entry is worse than a missing one, so
 * whole entries are dropped and counted. A single entry larger than the budget is
 * cut mid-line rather than returned empty.
 */
function bodyLines(
    lines: string[],
    from: number,
    to: number,
    maxChars: unknown,
    notes: string[]
): string[] {
    const budget = Math.max(
        MIN_MAX_CHARS,
        Math.trunc(
            typeof maxChars === 'number' ? maxChars : Number(maxChars ?? DEFAULT_MAX_CHARS)
        )
    )
    const kept: string[] = []
    let used = 0
    let next = from
    for (; next <= to; next++) {
        const line = `${next}\t${lines[next]}`
        if (used + line.length + 1 > budget && kept.length > 0) break
        if (used + line.length + 1 > budget) {
            kept.push(line.slice(0, Math.max(0, budget - used)))
            notes.push(`entry ${next} truncated mid-line at ${budget} chars`)
            next++
            break
        }
        kept.push(line)
        used += line.length + 1
    }
    const dropped = to - next + 1
    if (dropped > 0) {
        notes.push(
            `${dropped} entr${dropped === 1 ? 'y' : 'ies'} not shown (maxChars ${budget})`
        )
    }
    return kept
}

/** Complete `\n`-terminated lines; a partial trailing line is not an entry (§5.3). */
function completeLines(text: string): string[] {
    const lines: string[] = []
    let start = 0
    while (start < text.length) {
        const end = text.indexOf('\n', start)
        if (end === -1) break
        lines.push(text.slice(start, end))
        start = end + 1
    }
    return lines
}
