/**
 * §5.2/§5.7 — the whole-index build, on a worker thread.
 *
 * A whole-index rebuild is ~4 s on today's corpus and scales with the log (§2,
 * §11). On the main thread that is 4 s of frozen event loop: the failure mode
 * this file exists to prevent. The worker opens **its own** connection, so WAL
 * readers on the main thread keep serving the last committed state and the
 * build reports `index warming (n/total)` from `postMessage` progress instead of
 * blocking anyone.
 *
 * Two properties are load-bearing:
 *
 * - **One `begin immediate` for the whole build.** Readers stay on the previous
 *   snapshot until the commit, and a crash mid-build rolls the old index back
 *   instead of leaving it half-filled. Progress is a UI counter, not a commit
 *   boundary, so it is posted per file *inside* the transaction.
 * - **A lost lock restarts the build, never resumes it** (§5.7). `begin
 *   immediate` either won the lock or wrote nothing, so the retry is the same
 *   idempotent rebuild from the first file.
 *
 * The row loop is **not** repeated here: `rebuild.ts` owns the §4 row shape and
 * the `entries`/`offset`/`tail_hash` cursor, and the build drives it through
 * `rebuildIndex`'s `RebuildHooks` progress seam. This file keeps the worker
 * connection, the retry, the message protocol and the progress posting.
 *
 * This module is both the worker entry and the main-thread client. The entry
 * block runs only where `parentPort` exists; the client half imports the same
 * helpers without starting anything.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { MessagePort } from 'node:worker_threads'
import { parentPort, Worker, workerData } from 'node:worker_threads'

import { rebuildIndex, type RebuildResult } from './rebuild.ts'
import type { ScanOptions } from './scan.ts'
import { isBusyError, openIndex } from './schema.ts'

/** §5.7: enough attempts to outlast a multi-file tail pass, not enough to hang. */
export const BUILD_ATTEMPTS = 3

/**
 * §5.2: the wall-clock bound on one worker build. A build is ~4 s on today's
 * corpus and scales with the log, so this is ~75× headroom — it exists to turn a
 * hung read (network mount, FIFO, filesystem stall) into an error string instead
 * of a tool call that never settles.
 */
export const BUILD_WATCHDOG_MS = 5 * 60_000

export interface BuildJob {
    indexPath: string
    sessionsRoot?: string
    subagentsRoot?: string
    /** Test seam: the worker's lock wait, so the busy-retry path stays testable. */
    busyTimeoutMs?: number
}

export interface BuildProgress {
    done: number
    total: number
}

export type BuildMessage =
    | ({ type: 'progress' } & BuildProgress)
    | { type: 'done'; result: RebuildResult }
    | { type: 'error'; message: string }

/** Injected by tests (and by a caller that knows where this file lives). */
export type WorkerFactory = (workerData: BuildJob, workerPath: string) => Worker

/**
 * The worker is unusable, not the build. The caller falls back to the
 * synchronous rebuild on the calling path (§5.2).
 */
export class WorkerUnavailableError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'WorkerUnavailableError'
    }
}

export interface WorkerBuildOptions {
    job: BuildJob
    /** Absolute path to this module; defaults to `__filename` (see below). */
    workerPath?: string
    workerFactory?: WorkerFactory
    onProgress?: (progress: BuildProgress) => void
    /** Wall-clock limit for the whole build; `BUILD_WATCHDOG_MS` when absent. */
    timeoutMs?: number
}

/**
 * Where the worker entry is. `__filename` is this module, because the module is
 * both halves; pi loads extensions through jiti, which transpiles to CommonJS
 * and provides `__filename`. Under Node's native ESM loader it is absent, and
 * `import.meta` is not available to this repository's CommonJS tsconfig — the
 * caller then injects a path or takes the synchronous fallback.
 */
export function resolveWorkerPath(): string | undefined {
    if (typeof __filename !== 'string') return undefined
    const entry = path.resolve(__filename)
    try {
        // Guards a loader-injected `__filename` that is not an entry file at all
        // (an eval'd module resolves it to the cwd).
        if (!fs.statSync(entry).isFile()) return undefined
    } catch {
        return undefined
    }
    return /\.[cm]?[jt]s$/.test(entry) ? entry : undefined
}

/**
 * Nothing is inherited: `process.execArgv` under `node --test` carries flags a
 * worker rejects outright, and Node 24 strips types without a flag. The one flag
 * we do want silences "Reparsing as ES module" for our own entry — this repo has
 * no `"type": "module"`, and three lines of that per build in pi's log is worse
 * than the information. A loader old enough to need a strip-types flag fails to
 * start the worker, which is the documented fallback (§5.2).
 */
const WORKER_EXEC_ARGV = ['--no-warnings']

/**
 * Runs one build on a worker thread and resolves with its result, calling
 * `onProgress` for every `postMessage` counter.
 *
 * Rejection is typed by cause, because the caller's response differs: a
 * `WorkerUnavailableError` means "no worker here, build synchronously"; any
 * other error is a real build failure (fatal scan error, busy after every
 * retry, or the watchdog expiring) that the caller surfaces as an error string.
 */
export function runBuildInWorker(options: WorkerBuildOptions): Promise<RebuildResult> {
    const entry = options.workerPath ?? resolveWorkerPath()
    if (entry === undefined) {
        return Promise.reject(
            new WorkerUnavailableError('no worker entry path for this loader')
        )
    }
    const factory =
        options.workerFactory ??
        ((data: BuildJob, file: string) =>
            new Worker(file, { workerData: data, execArgv: WORKER_EXEC_ARGV }))
    let worker: Worker
    try {
        worker = factory(options.job, entry)
    } catch (error) {
        return Promise.reject(
            new WorkerUnavailableError(`worker did not start: ${reason(error)}`)
        )
    }
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? BUILD_WATCHDOG_MS))

    return new Promise<RebuildResult>((resolve, reject) => {
        let settled = false
        let started = false
        // A holder, not a bare `let`: `finish` needs to clear a timer it does not create.
        const watchdog: { timer?: ReturnType<typeof setTimeout> } = {}
        const finish = (settle: () => void): void => {
            if (settled) return
            settled = true
            if (watchdog.timer !== undefined) clearTimeout(watchdog.timer)
            worker.removeAllListeners()
            // The build is over either way; a worker that kept a handle open would
            // otherwise outlive the promise.
            void worker.terminate().catch(() => undefined)
            settle()
        }
        // A plain `Error`, deliberately: `WorkerUnavailableError` would send the
        // caller to the synchronous rebuild on the main thread, which is the one
        // outcome a hung build must not produce (§5.2, §5.6).
        watchdog.timer = setTimeout(() => {
            finish(() =>
                reject(
                    new Error(
                        `build worker timed out after ${timeoutMs} ms ` +
                            `(no result; the worker was terminated)`
                    )
                )
            )
        }, timeoutMs)
        // A pending watchdog must not keep the process alive on its own.
        watchdog.timer.unref()
        worker.on('message', (message: unknown) => {
            if (!isBuildMessage(message)) return
            if (message.type === 'progress') {
                started = true
                options.onProgress?.({ done: message.done, total: message.total })
                return
            }
            if (message.type === 'done') {
                finish(() => resolve(message.result))
                return
            }
            finish(() => reject(new Error(message.message)))
        })
        // Before the first progress message the worker never got as far as the
        // build, so it is "cannot start" (§5.2) rather than a failed build.
        worker.on('error', (error: unknown) =>
            finish(() =>
                reject(
                    started
                        ? new Error(`build worker failed: ${reason(error)}`)
                        : new WorkerUnavailableError(
                              `worker failed to start: ${reason(error)}`
                          )
                )
            )
        )
        worker.on('exit', (code: number) =>
            finish(() =>
                reject(
                    started
                        ? new Error(
                              `build worker exited (code ${code}) before reporting a result`
                          )
                        : new WorkerUnavailableError(
                              `worker exited (code ${code}) before starting`
                          )
                )
            )
        )
    })
}

/** Node's `DatabaseSync` is synchronous, so the worker sleeps the thread, not a timer. */
const SLEEP = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
    Atomics.wait(SLEEP, 0, 0, ms)
}

function isBuildMessage(value: unknown): value is BuildMessage {
    if (value === null || typeof value !== 'object') return false
    const type = (value as { type?: unknown }).type
    return type === 'progress' || type === 'done' || type === 'error'
}

function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// worker entry
// ---------------------------------------------------------------------------

/**
 * Runs build + posts the outcome. Declared here, invoked from the bottom of the
 * module: the entry must not run before this file's own table and SQL constants
 * are initialised.
 */
async function buildForPort(port: MessagePort, job: BuildJob | undefined): Promise<void> {
    try {
        if (job === undefined) throw new Error('build worker started without a job')
        const result = buildWithRetry(job, progress => {
            const message: BuildMessage = {
                type: 'progress',
                done: progress.done,
                total: progress.total,
            }
            port.postMessage(message)
        })
        const message: BuildMessage = { type: 'done', result }
        port.postMessage(message)
    } catch (error) {
        const message: BuildMessage = { type: 'error', message: reason(error) }
        port.postMessage(message)
    }
}

function buildWithRetry(
    job: BuildJob,
    onProgress: (progress: BuildProgress) => void
): RebuildResult {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return buildOnce(job, onProgress)
        } catch (error) {
            if (!isBusyError(error) || attempt >= BUILD_ATTEMPTS) throw error
            sleepSync(200 * attempt)
        }
    }
}

/**
 * One attempt: open **this thread's** connection, then hand the whole rebuild to
 * `rebuild.ts` — scan outside the lock, deletes and inserts in one transaction —
 * and forward its per-file counter as it goes.
 */
function buildOnce(
    job: BuildJob,
    onProgress: (progress: BuildProgress) => void
): RebuildResult {
    const options: ScanOptions = {}
    if (job.sessionsRoot !== undefined) options.sessionsRoot = job.sessionsRoot
    if (job.subagentsRoot !== undefined) options.subagentsRoot = job.subagentsRoot

    const db = openIndex(job.indexPath)
    try {
        if (job.busyTimeoutMs !== undefined) {
            db.exec(`pragma busy_timeout = ${Math.max(0, Math.floor(job.busyTimeoutMs))}`)
        }
        return rebuildIndex(db, options, {
            // `done: 0` before the lock is attempted, so a retry after a lost
            // lock starts the counter at zero again — the counter restarting *is*
            // the evidence that the build restarted rather than resumed (§5.7).
            onStart: total => onProgress({ done: 0, total }),
            onFile: (done, total) => onProgress({ done, total }),
        })
    } finally {
        try {
            db.close()
        } catch {}
    }
}

// The worker entry: `parentPort` exists only in the spawned thread, so importing
// this module on the main thread (for `runBuildInWorker`) starts nothing.
if (parentPort !== null) {
    void buildForPort(parentPort, workerData as BuildJob | undefined)
}
