/**
 * The entry point every log tool goes through (§6, §5.2, §5.6).
 *
 * `ensureIndex()` runs first on **every** call, so a cold process builds the
 * index from the tool call that needs it instead of deadlocking on a store that
 * a tool is supposed to create. Its three states map straight to the contract:
 *
 * - `failed` → the error string verbatim as the tool result; nothing throws.
 * - `warming` → proceed on the last committed WAL state and say so
 *   (`index warming (n/total)`), because the reader sees a consistent snapshot.
 * - `ready` → proceed.
 *
 * The handle itself is `getDb()`, never a second `openIndex()`: one process, one
 * read-write owner (`store/db.ts`). The only other connection this extension
 * ever opens is `log_query`'s read-only one, which owns nothing.
 */

import * as path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

import {
    BUSY_MESSAGE,
    ensureIndex,
    getDb,
    indexDbPath,
    openStore,
    type IndexStatus,
} from '../store/db.ts'
import { defaultSessionsRoot, defaultSubagentsRoot, gitToplevel } from '../store/scan.ts'
import { isBusyError } from '../store/schema.ts'
import { DEFAULT_SHARED_ROOT, resolveTargets, type ScopeTargets } from './scope.ts'

export interface ToolResult {
    text: string
    isError?: boolean
    details?: Record<string, unknown>
}

export interface LogDeps {
    /** The process handle; `undefined` when the store could not be opened. */
    db(): DatabaseSync | undefined
    dbPath(): string
    /** §5.2's warm/rebuild pass. Injected by the tests, `ensureIndex` in pi. */
    ensure(): Promise<IndexStatus>
    cwd: string
    sharedRoot: string
    /** §5.7 lock wait for the tools' own connections; the production default applies when absent. */
    busyTimeoutMs?: number
    /** `gitToplevel` is a subprocess; the pi wiring memoises it (see below). */
    toplevel(cwd: string): string | null
    sessionsRoot(): string
    subagentsRoot(): string
}

/** `git -C <cwd> rev-parse --show-toplevel` costs a subprocess and cannot change
 * mid-session, so the production resolver answers per cwd once per process. */
const toplevelCache = new Map<string, string | null>()

export function cachedToplevel(cwd: string): string | null {
    if (!toplevelCache.has(cwd)) toplevelCache.set(cwd, gitToplevel(cwd))
    return toplevelCache.get(cwd) ?? null
}

/** Production wiring: every seam points at the store's own accessors. */
export function logDeps(cwd: string, sharedRoot = DEFAULT_SHARED_ROOT): LogDeps {
    const dir = typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
    return {
        db: getDb,
        dbPath: indexDbPath,
        // Joins the single-flight run rather than polling it: a build a hook
        // started is waited for once (a cold first call then returns real rows
        // instead of an empty page), and the steady-state warm pass costs a stat
        // of the corpus. `warmingNote` still covers any status snapshot that
        // says warming — that is the report a `wait: false` caller gets.
        ensure: () => ensureIndex(),
        cwd: dir,
        sharedRoot,
        toplevel: cachedToplevel,
        sessionsRoot: defaultSessionsRoot,
        subagentsRoot: defaultSubagentsRoot,
    }
}

export function failure(text: string): ToolResult {
    return { text, isError: true }
}

export function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

/**
 * §5.6: after a successful open, every failure is a tool-result error string.
 * `tool` names the caller so a file that vanished mid-session reads as
 * `log_read: ENOENT …` rather than as an anonymous SQLite code.
 */
export function errorText(tool: string, error: unknown): ToolResult {
    // §5.7: one busy predicate for both the thrown and the reported form.
    if (isBusyError(error)) return failure(BUSY_MESSAGE)
    return failure(`${tool}: ${reason(error)}`)
}

/** Warming prefix, or nothing. Kept as a prefix so it cannot be missed. */
export function warmingNote(status: IndexStatus): string | null {
    if (status.state !== 'warming') return null
    const progress = status.progress
    if (progress === undefined) return 'index warming'
    return `index warming (${progress.done}/${progress.total})`
}

export function withNote(note: string | null, text: string): string {
    return note === null ? text : `${note}\n${text}`
}

export type Entered = { db: DatabaseSync; note: string | null } | { failure: ToolResult }

/** §6.1: `ensureIndex()` at every entry point, then the process handle. */
export async function enter(deps: LogDeps): Promise<Entered> {
    let status: IndexStatus
    try {
        status = await deps.ensure()
    } catch (error) {
        return { failure: errorText('log-memory', error) }
    }
    // Verbatim, per §6: the reason the build failed is the message the model sees.
    if (status.state === 'failed') {
        return { failure: failure(status.error ?? 'log-memory: index unavailable') }
    }
    const db = deps.db()
    if (db === undefined) return { failure: unavailable() }
    return { db, note: warmingNote(status) }
}

export function unavailable(): ToolResult {
    const opened = openStore()
    const detail = opened.error === undefined ? 'the store is not open' : opened.error
    return failure(`log-memory: index unavailable (${detail})`)
}

export function targets(deps: LogDeps): ScopeTargets {
    return resolveTargets(deps.cwd, deps.sharedRoot, deps.toplevel)
}

/**
 * §8.1: the project pin tier is keyed by the **toplevel path**, and a toplevel
 * that is the shared root (or absent) has no project tier at all — those pins are
 * the global tier, stored once.
 */
export function pinProject(deps: LogDeps): string | null {
    const toplevel = deps.toplevel(deps.cwd)
    if (toplevel === null) return null
    const resolved = path.resolve(toplevel)
    return resolved === path.resolve(deps.sharedRoot) ? null : resolved
}
