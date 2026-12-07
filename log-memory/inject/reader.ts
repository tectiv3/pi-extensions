/**
 * The production pin reader for the injected block.
 *
 * **The block is built from the pin files, not from the `pins` table.** The files
 * are the source of truth (§8.1), the scan is two directory walks, and — the
 * decisive part — the first `before_agent_start` of a cold process runs while the
 * §5.2 rebuild holds the DB write lock for seconds. A `syncPins` there would block
 * the first turn for up to `busy_timeout` (5 s) or fail, and a plain read would
 * inject whatever the last `/log pins` left behind, which on a fresh store is
 * nothing. Reading the files is lock-free, current, and independent of whether the
 * index has been built at all.
 *
 * The `pins` table is still synced on that first read, in `defer` mode: the pin
 * FTS rows exist for `log_search` (§6), and nothing else refreshes them. The sync
 * sets `busy_timeout = 0` for its one attempt, so a rebuild holding the lock costs
 * an instant skip rather than a stalled turn; `/log pins` is the `wait` mode that
 * reports what it did.
 */

import type { DatabaseSync } from 'node:sqlite'

import { type LogDeps, logDeps, pinProject } from '../tools/entry.ts'
import { DEFAULT_SHARED_ROOT } from '../tools/scope.ts'
import { type PinRecord, resolvePinRoots, scanPins, syncPins } from '../store/pins.ts'

import type { InjectionReader, PinRead, PinSyncCounts, PinSyncMode } from './cache.ts'
import type { PinLine } from './section.ts'

/** The pi wiring behind `index.ts`, keyed by the caller's cwd. */
export function readPins(
    cwd: string,
    mode: PinSyncMode,
    sharedRoot = DEFAULT_SHARED_ROOT
): PinRead {
    return readPinsWith(logDeps(cwd, sharedRoot), mode)
}

/** Test seam: the same reader over an injected `LogDeps`. */
export function pinIndexReader(deps: LogDeps): InjectionReader {
    return (_cwd: string, mode: PinSyncMode) => readPinsWith(deps, mode)
}

export function readPinsWith(deps: LogDeps, mode: PinSyncMode): PinRead {
    const toplevel = deps.toplevel(deps.cwd)
    const roots = resolvePinRoots({
        cwd: deps.cwd,
        toplevel,
        sharedRoot: deps.sharedRoot,
    })
    const scan = scanPins(roots)
    const project = pinProject(deps)
    const source = {
        project: tier(scan.pins, pin => pin.scope === 'project' && pin.project === project),
        global: tier(scan.pins, pin => pin.scope === 'global'),
    }

    const db = deps.db()
    if (db === undefined) return { source, sync: null, syncError: null }
    const input = { cwd: deps.cwd, toplevel, sharedRoot: deps.sharedRoot }
    return { source, ...sync(db, mode, input) }
}

/**
 * Each tier is ordered by key, the same order `listPins` produces: the block must
 * not depend on the order `readdir` happened to return.
 */
function tier(pins: readonly PinRecord[], select: (pin: PinRecord) => boolean): PinLine[] {
    return pins
        .filter(select)
        .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
        .map(pin => ({ key: pin.key, firstLine: pin.first_line }))
}

function sync(
    db: DatabaseSync,
    mode: PinSyncMode,
    input: { cwd: string; toplevel: string | null; sharedRoot: string }
): { sync: PinSyncCounts | null; syncError: string | null } {
    if (mode === 'wait') {
        try {
            return { sync: counts(syncPins(db, input)), syncError: null }
        } catch (error) {
            return { sync: null, syncError: reason(error) }
        }
    }
    const previous = busyTimeout(db)
    try {
        // Per-connection state, so this is a property of the attempt, not of the handle.
        db.exec('pragma busy_timeout = 0')
        return { sync: counts(syncPins(db, input)), syncError: null }
    } catch {
        // Expected while a rebuild owns the write lock; the block came from the
        // files, and `/log pins` is the explicit retry that reports the counts.
        return { sync: null, syncError: null }
    } finally {
        try {
            db.exec(`pragma busy_timeout = ${Math.max(0, Math.floor(previous ?? 0))}`)
        } catch {}
    }
}

function counts(result: {
    scanned: number
    inserted: number
    deleted: number
    unreadable: number
    dangling: string[]
}): PinSyncCounts {
    return {
        scanned: result.scanned,
        inserted: result.inserted,
        deleted: result.deleted,
        unreadable: result.unreadable,
        dangling: result.dangling,
    }
}

function busyTimeout(db: DatabaseSync): number | undefined {
    try {
        const value = db.prepare('pragma busy_timeout').get()?.['timeout']
        const timeout = typeof value === 'number' ? value : Number(value)
        return Number.isFinite(timeout) ? timeout : undefined
    } catch {
        return undefined
    }
}

function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}
