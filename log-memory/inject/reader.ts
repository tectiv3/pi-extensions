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
 *
 * That attempt loses the race it exists to lose — a rebuild holds the write lock
 * for the whole build, and `session_start` starts it in the async gap before the
 * first turn — so a skipped sync is **re-deferred**, not abandoned: a bounded,
 * unref'd timer re-attempts it after the turn with `busy_timeout = 0` again. The
 * injected section is unaffected either way (it is built from the files), which
 * is what makes a silently stale pin index so easy to miss.
 */

import type { DatabaseSync } from 'node:sqlite'

import { isBusyError } from '../store/schema.ts'
import { type PinRecord, resolvePinRoots, scanPins, syncPins } from '../store/pins.ts'
import { type LogDeps, logDeps, pinProject } from '../tools/entry.ts'
import { DEFAULT_SHARED_ROOT } from '../tools/scope.ts'

import type { InjectionReader, PinRead, PinSyncCounts, PinSyncMode } from './cache.ts'
import type { PinLine } from './section.ts'

/** The §4 default `openIndex` sets, restored when the pre-attempt read fails. */
const DEFAULT_BUSY_TIMEOUT_MS = 5000

/**
 * §8.1: how long the deferred sync keeps re-deferring after a rebuild beat it.
 * Bounded, because an index that is still locked after ~13 s wants `/log pins`,
 * not a background loop.
 */
export const DEFERRED_SYNC_RETRY_DELAYS_MS: readonly number[] = [2000, 4000, 8000]

/** Test seams: shorter delays, and visibility of each scheduled re-attempt. */
export interface DeferredSyncOptions {
    retryDelaysMs?: readonly number[]
    onRetry?: (attempt: number) => void
}

interface SyncInput {
    cwd: string
    toplevel: string | null
    sharedRoot: string
}

/** One pending re-attempt per (cwd, toplevel, sharedRoot); timers are unref'd. */
const pendingSyncs = new Map<string, { timer: ReturnType<typeof setTimeout> }>()

/** The pi wiring behind `index.ts`, keyed by the caller's cwd. */
export function readPins(
    cwd: string,
    mode: PinSyncMode,
    sharedRoot = DEFAULT_SHARED_ROOT
): PinRead {
    return readPinsWith(logDeps(cwd, sharedRoot), mode)
}

/** Test seam: the same reader over an injected `LogDeps`. */
export function pinIndexReader(
    deps: LogDeps,
    options: DeferredSyncOptions = {}
): InjectionReader {
    return (_cwd: string, mode: PinSyncMode) => readPinsWith(deps, mode, options)
}

export function readPinsWith(
    deps: LogDeps,
    mode: PinSyncMode,
    options: DeferredSyncOptions = {}
): PinRead {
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
    return { source, ...sync(deps, db, mode, input, options) }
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
    deps: LogDeps,
    db: DatabaseSync,
    mode: PinSyncMode,
    input: SyncInput,
    options: DeferredSyncOptions
): { sync: PinSyncCounts | null; syncError: string | null } {
    // A call that gets here is the freshest information available, so it replaces
    // any pending re-attempt instead of racing it.
    cancelRetry(keyOf(input))
    if (mode === 'wait') {
        try {
            return { sync: counts(syncPins(db, input)), syncError: null }
        } catch (error) {
            return { sync: null, syncError: reason(error) }
        }
    }
    const result = attemptSync(db, input)
    if (result.counts !== null) return { sync: result.counts, syncError: null }
    if (result.busy) scheduleRetry(deps, input, options, 0)
    // Expected while a rebuild owns the write lock; the block came from the files,
    // and `/log pins` is the explicit retry that reports the counts.
    return { sync: null, syncError: null }
}

interface SyncAttempt {
    counts: PinSyncCounts | null
    /** The attempt lost the lock and is worth re-attempting (§5.7). */
    busy: boolean
}

/** One `defer`-mode attempt: never waits for the lock, never throws. */
function attemptSync(db: DatabaseSync, input: SyncInput): SyncAttempt {
    const previous = busyTimeout(db)
    try {
        // Per-connection state, so this is a property of the attempt, not of the handle.
        db.exec('pragma busy_timeout = 0')
        return { counts: counts(syncPins(db, input)), busy: false }
    } catch (error) {
        return { counts: null, busy: isBusyError(error) }
    } finally {
        restoreBusyTimeout(db, previous)
    }
}

function scheduleRetry(
    deps: LogDeps,
    input: SyncInput,
    options: DeferredSyncOptions,
    attempt: number
): void {
    const delays = options.retryDelaysMs ?? DEFERRED_SYNC_RETRY_DELAYS_MS
    const delay = delays[attempt]
    if (delay === undefined) return
    const key = keyOf(input)
    const timer = setTimeout(() => {
        pendingSyncs.delete(key)
        const db = deps.db()
        // A closed store is not a locked one: nothing to re-defer to.
        if (db === undefined) return
        const result = attemptSync(db, input)
        if (result.counts !== null) return
        if (result.busy) scheduleRetry(deps, input, options, attempt + 1)
    }, delay)
    // The re-attempt must never be the reason the process stays alive.
    timer.unref()
    pendingSyncs.set(key, { timer })
    options.onRetry?.(attempt + 1)
}

function cancelRetry(key: string): void {
    const pending = pendingSyncs.get(key)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    pendingSyncs.delete(key)
}

function keyOf(input: SyncInput): string {
    return [input.cwd, input.toplevel ?? '', input.sharedRoot].join('\u0000')
}

/**
 * Restores the pre-attempt `busy_timeout`. An unreadable value falls back to the
 * §4 default, never to 0: leaving 0 on the process handle would turn every later
 * write in the session into an instant BUSY.
 */
function restoreBusyTimeout(db: DatabaseSync, previous: number | undefined): void {
    const value = previous ?? DEFAULT_BUSY_TIMEOUT_MS
    try {
        db.exec(`pragma busy_timeout = ${Math.max(0, Math.floor(value))}`)
    } catch {}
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
