/**
 * §5.2/§5.7 — index ownership, single-flight maintenance and the cold start.
 *
 * One handle per process, owned here. Every tool entry point calls
 * `ensureIndex()` (step 2 wires the calls); nothing else opens the index.
 *
 * The three §5.2 paths are distinguished before anything is written, because
 * confusing them is a 100× cost difference:
 *
 * | trigger                                        | path                |
 * |------------------------------------------------|---------------------|
 * | a cold DB (`sessions` empty)                    | whole-index rebuild |
 * | `user_version` ≠ `SCHEMA_VERSION`               | whole-index rebuild |
 * | explicit `/log reindex`                         | whole-index rebuild |
 * | everything else                                 | stat-only warm pass |
 *
 * A new session file is *not* on that list: it is one tail pass (§5.2).
 *
 * **Single flight.** One `ensureIndex` run at a time per process. Callers that
 * arrive while a run is in flight join it; a reindex request that arrives
 * behind a warm pass queues exactly one follow-up rebuild instead of starting a
 * second one. Cross-process races are not ours to serialize — they are resolved
 * by `begin immediate` plus the idempotent rebuild (§5.3, §5.7).
 *
 * **Nothing throws.** §5.6: after a successful open, every failure — a deleted
 * database, `SQLITE_BUSY` after `busy_timeout`, an unreadable corpus root —
 * comes back as a status with an `error` string, so a hook can never throw into
 * the host. `SQLITE_BUSY` surfaces as `BUSY_MESSAGE` (§5.7).
 */

import * as fs from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'

import { rebuildIndex, type RebuildResult } from './rebuild.ts'
import { defaultSessionsRoot, defaultSubagentsRoot, type ScanError } from './scan.ts'
import {
    defaultIndexPath,
    isBusyError,
    openIndex,
    SCHEMA_VERSION,
    storeDir,
} from './schema.ts'
import { syncCorpus, type CorpusSyncResult } from './tail.ts'
import {
    runBuildInWorker,
    WorkerUnavailableError,
    type BuildJob,
    type BuildProgress,
    type WorkerFactory,
} from './worker.ts'

/** §5.7: what a caller shows when the write lock did not come free. */
export const BUSY_MESSAGE = 'index busy, retry'

/**
 * §5.7: a per-file failure is worth retrying if it was tagged `busy` where it was
 * caught. The message test stays behind it only for errors that arrive from a
 * site that does not tag them.
 */
export function isBusyScanError(error: ScanError): boolean {
    return error.code === 'busy' || isBusyError(error.reason)
}

export type IndexState = 'ready' | 'warming' | 'failed'

/** How the last whole-index rebuild ran: `none` means only a warm pass did. */
export type BuildMode = 'worker' | 'sync' | 'none'

export interface WarmSummary {
    /** Files the stat-only pass looked at (a removed file is not one). */
    files: number
    /** Files it had to consume: appended tails and whole-file re-indexes. */
    changed: number
    removed: number
    skipped: number
    errors: number
    elapsedMs: number
}

export type RebuildCounts = Pick<
    RebuildResult,
    'sessions' | 'blocks' | 'sections' | 'conflicts' | 'skipped'
>

export interface IndexStatus {
    state: IndexState
    rebuilt: boolean
    elapsedMs: number
    /** `n/total` while a worker build runs — the §6 "index warming (n/total)" source. */
    progress?: BuildProgress
    error?: string
    build: BuildMode
    /** Present after a rebuild. */
    rebuild?: RebuildCounts
    /** Present after a warm pass. */
    warm?: WarmSummary
}

export interface EnsureIndexOptions {
    /** §5.2's `/log reindex` trigger. */
    reindex?: boolean
    /**
     * `false` starts the run without awaiting it and answers `warming` — for a
     * hook that must not hold the session. Defaults to joining (single flight).
     */
    wait?: boolean
    /** Test seams: an injected worker, and a shorter lock wait. */
    workerFactory?: WorkerFactory
    workerPath?: string
    busyTimeoutMs?: number
    /** Test seam: the §5.2 wall-clock bound on a worker build. */
    watchdogMs?: number
}

export interface Store {
    path: string
    db?: DatabaseSync
    error?: string
}

type RunKind = 'warm' | 'rebuild'

interface Run {
    kind: RunKind
    startedAt: number
    promise: Promise<IndexStatus>
}

let store: Store | undefined
/** When the last open failed, so a later call retries instead of giving up forever (§5.0). */
let openFailedAt: number | undefined
/**
 * A whole-index rebuild that settled in this process. §5.2's cold trigger is
 * "`sessions` is empty", which stays true forever on a corpus that indexes zero
 * sessions — without this, every tool call would rebuild.
 */
let rebuiltHere = false
let running: Run | undefined
let queued: Promise<IndexStatus> | undefined
let progress: BuildProgress | undefined
let last: IndexStatus | undefined

/** §5.0: how long a failed open is remembered before the next attempt. */
export const OPEN_RETRY_MS = 1000

/**
 * §5.0: the process's one handle. Opens (creating the schema if absent) on
 * first use, and reopens when the path changed or the file disappeared.
 *
 * A failed open is **not** permanent: the failure is remembered for
 * `OPEN_RETRY_MS` and retried after that, because one transient `SQLITE_BUSY`
 * while another process changed the journal mode must not disable the extension
 * for the life of the process.
 */
export function openStore(): Store {
    const target = defaultIndexPath()
    if (store !== undefined && store.path === target) {
        if (store.db !== undefined && fs.existsSync(target)) return store
        if (store.db === undefined) {
            if (openFailedAt !== undefined && Date.now() - openFailedAt < OPEN_RETRY_MS) {
                return store
            }
        }
    }
    return reopen(target)
}

/** The owned handle, or `undefined` when the store could not be opened. */
export function getDb(): DatabaseSync | undefined {
    return openStore().db
}

export function indexDbPath(): string {
    return store?.path ?? defaultIndexPath()
}

/** Test seam: drops the handle and every memoised status. */
export function closeStore(): void {
    const current = store
    store = undefined
    openFailedAt = undefined
    rebuiltHere = false
    last = undefined
    progress = undefined
    try {
        current?.db?.close()
    } catch {}
}

/** Opens (or reopens) the handle for `target`, recording a failure instead of throwing. */
function reopen(target: string): Store {
    closeStore()
    try {
        fs.mkdirSync(storeDir(), { recursive: true })
        store = { path: target, db: openIndex(target) }
    } catch (error) {
        store = { path: target, error: reason(error) }
        openFailedAt = Date.now()
    }
    return store
}

/**
 * What a tool reports right now without awaiting anything: `warming` with the
 * live `n/total` counter while a build runs, otherwise the last settled status.
 *
 * Before the first run in this process nothing has verified the index, so the
 * answer is `warming` — claiming `ready` would be a guess.
 */
export function indexStatus(): IndexStatus {
    if (running !== undefined) {
        const status: IndexStatus = {
            state: 'warming',
            rebuilt: false,
            elapsedMs: Date.now() - running.startedAt,
            build: progress === undefined ? 'none' : 'worker',
        }
        if (progress !== undefined) status.progress = progress
        return status
    }
    return last ?? { state: 'warming', rebuilt: false, elapsedMs: 0, build: 'none' }
}

/**
 * §5.2 one entry point: warm pass by default, whole-index rebuild only for the
 * three named triggers. Never rejects (§5.6).
 */
export function ensureIndex(options: EnsureIndexOptions = {}): Promise<IndexStatus> {
    return dispatch(options)
}

function dispatch(options: EnsureIndexOptions): Promise<IndexStatus> {
    const wantsRebuild = options.reindex === true
    const wait = options.wait !== false
    // Taken before `makePlan`, whose first open may wait on another writer.
    const startedAt = Date.now()

    if (running !== undefined) {
        if (!wantsRebuild || running.kind === 'rebuild') {
            // Single flight: join the run in progress instead of starting a second.
            return wait ? running.promise : Promise.resolve(indexStatus())
        }
        // A rebuild was asked for while a warm pass holds the slot: queue one
        // follow-up for every waiter rather than a rebuild each.
        queued ??= running.promise
            .then(
                () => start(options, startedAt),
                () => start(options, startedAt)
            )
            .finally(() => {
                queued = undefined
            })
        return wait ? queued : Promise.resolve(indexStatus())
    }

    if (!wait) {
        void start(options, startedAt)
        return Promise.resolve(indexStatus())
    }
    return start(options, startedAt)
}

function start(options: EnsureIndexOptions, startedAt: number): Promise<IndexStatus> {
    const plan = makePlan(options)
    // The `catch` is the outer guarantee that this promise cannot reject (§5.6):
    // every joiner receives this one promise, so a single guard covers them all.
    const promise = execute(plan, options, startedAt)
        .catch(error => failed(startedAt, reason(error)))
        .finally(() => {
            if (running?.promise === promise) running = undefined
            progress = undefined
        })
    running = { kind: plan.kind, startedAt, promise }
    return promise
}

interface Plan {
    kind: RunKind
    db?: DatabaseSync
    error?: string
}

/** The §5.2 trigger decision, taken before a single row is written. */
function makePlan(options: EnsureIndexOptions): Plan {
    try {
        let opened = openStore()
        if (opened.db === undefined) {
            return { kind: 'warm', error: opened.error ?? 'index unavailable' }
        }
        if (userVersion(opened.db) !== SCHEMA_VERSION) {
            // `openIndex` drops the tables of a version it does not recognise and
            // re-stamps the schema, so the mismatch is resolved by reopening (§5.5).
            closeStore()
            opened = openStore()
            if (opened.db === undefined) {
                return { kind: 'warm', error: opened.error ?? 'index unavailable' }
            }
            return { kind: 'rebuild', db: opened.db }
        }
        const cold = !rebuiltHere && countSessions(opened.db) === 0
        return { kind: options.reindex === true || cold ? 'rebuild' : 'warm', db: opened.db }
    } catch (error) {
        return { kind: 'warm', error: reason(error) }
    }
}

async function execute(
    plan: Plan,
    options: EnsureIndexOptions,
    started: number
): Promise<IndexStatus> {
    if (plan.db === undefined) return failed(started, plan.error ?? 'index unavailable')
    if (options.busyTimeoutMs !== undefined) {
        try {
            plan.db.exec(
                `pragma busy_timeout = ${Math.max(0, Math.floor(options.busyTimeoutMs))}`
            )
        } catch {}
    }
    try {
        const status =
            plan.kind === 'warm'
                ? warmPass(plan.db, started)
                : await build(plan.db, started, options)
        // Only a settled rebuild satisfies §5.2's cold trigger; a failed one must
        // still be retried by the next call.
        if (plan.kind === 'rebuild' && status.state === 'ready' && status.rebuilt) {
            rebuiltHere = true
        }
        last = status
        return status
    } catch (error) {
        // §5.6 belt and braces: no path out of here may reject.
        last = failed(started, isBusyError(error) ? BUSY_MESSAGE : reason(error))
        return last
    }
}

/** §5.1/§5.3: stat-only. A new session file is one tail pass, never a rebuild. */
function warmPass(db: DatabaseSync, started: number): IndexStatus {
    let result: CorpusSyncResult
    try {
        result = syncCorpus(db)
    } catch (error) {
        return failed(started, isBusyError(error) ? BUSY_MESSAGE : reason(error))
    }
    // A per-file `SQLITE_BUSY` hides in the soft error list; it is the one error
    // the caller is told to retry (§5.7).
    if (result.errors.some(error => isBusyScanError(error))) {
        return failed(started, BUSY_MESSAGE)
    }
    return {
        state: 'ready',
        rebuilt: false,
        elapsedMs: Date.now() - started,
        build: 'none',
        warm: {
            files: result.files.filter(file => file.status !== 'removed').length,
            changed: result.files.filter(
                file => file.status === 'appended' || file.status === 'reindexed'
            ).length,
            removed: result.removed,
            skipped: result.skipped,
            errors: result.errors.length,
            elapsedMs: result.elapsedMs,
        },
    }
}

/**
 * The rebuild: on a worker thread when one can start, synchronously on this
 * call when it cannot (§5.2's fallback — it reports elapsed time instead of
 * progress, because a blocking build cannot be observed while it runs).
 */
async function build(
    db: DatabaseSync,
    started: number,
    options: EnsureIndexOptions
): Promise<IndexStatus> {
    try {
        const result = await runBuildInWorker({
            job: buildJob(options),
            workerPath: options.workerPath,
            workerFactory: options.workerFactory,
            timeoutMs: options.watchdogMs,
            onProgress: next => {
                progress = next
            },
        })
        return {
            state: 'ready',
            rebuilt: true,
            elapsedMs: Date.now() - started,
            build: 'worker',
            rebuild: counts(result),
        }
    } catch (error) {
        if (!(error instanceof WorkerUnavailableError)) {
            return failed(started, isBusyError(error) ? BUSY_MESSAGE : reason(error))
        }
    } finally {
        progress = undefined
    }
    return syncBuild(db, started)
}

function syncBuild(db: DatabaseSync, started: number): IndexStatus {
    try {
        // Built before the status literal: object properties evaluate in order, so
        // computing `elapsedMs` first reported the build as milliseconds (§5.2).
        const rebuild = counts(rebuildIndex(db))
        return {
            state: 'ready',
            rebuilt: true,
            elapsedMs: Date.now() - started,
            build: 'sync',
            rebuild,
        }
    } catch (error) {
        return failed(started, isBusyError(error) ? BUSY_MESSAGE : reason(error))
    }
}

function buildJob(options: EnsureIndexOptions): BuildJob {
    return {
        indexPath: indexDbPath(),
        sessionsRoot: defaultSessionsRoot(),
        subagentsRoot: defaultSubagentsRoot(),
        busyTimeoutMs: options.busyTimeoutMs,
    }
}

function counts(result: RebuildResult): RebuildCounts {
    return {
        sessions: result.sessions,
        blocks: result.blocks,
        sections: result.sections,
        conflicts: result.conflicts,
        skipped: result.skipped,
    }
}

function failed(started: number, error: string): IndexStatus {
    return {
        state: 'failed',
        rebuilt: false,
        elapsedMs: Date.now() - started,
        build: 'none',
        error,
    }
}

function countSessions(db: DatabaseSync): number {
    const row = db.prepare('select count(*) as n from sessions').get()
    return Number(row?.['n'] ?? 0)
}

function userVersion(db: DatabaseSync): number {
    const row = db.prepare('pragma user_version').get()
    const value = row?.['user_version']
    return typeof value === 'number' ? value : Number(value ?? 0)
}

function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}
