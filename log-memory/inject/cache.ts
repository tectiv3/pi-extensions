/**
 * The per-session cache of the injected section.
 *
 * §7: the block is computed **lazily on the first `before_agent_start`** and then
 * re-inserted verbatim. Re-reading the pins per turn would change the system
 * prompt on every turn and invalidate the provider's prompt cache from the first
 * section onward, so a cache hit must not touch the store at all — that is what
 * `reads()` counts and what the caching test asserts.
 *
 * It does not depend on `session_start` for the *build*: that hook is unreliable
 * in `--print`/rpc modes. `reset()` on `session_start` only forgets a previous
 * session's snapshot; a process that never sees the hook still builds on its first
 * turn. The cwd is part of the cache key because a replaced session can move the
 * project pin tier (§8.1 keys it by toplevel).
 *
 * A reader that throws degrades to the prose alone and is **not** retried on the
 * next turn: retrying would fail again and, worse, could change the prompt if it
 * did not. `/log pins` is the retry.
 */

import { createHash } from 'node:crypto'

import {
    type PinIndexSource,
    type PinIndexStats,
    PROSE,
    SECTION_KEY,
    buildSection,
} from './section.ts'

export { SECTION_KEY }

/** §8.1's sync result, as `/log pins` reports it. */
export interface PinSyncCounts {
    scanned: number
    inserted: number
    deleted: number
    unreadable: number
    dangling: string[]
}

/**
 * `defer` never waits for the index write lock (the first turn can run while a
 * cold rebuild holds it); `wait` is `/log pins`, an explicit command that can.
 */
export type PinSyncMode = 'defer' | 'wait'

export interface PinRead {
    source: PinIndexSource
    sync: PinSyncCounts | null
    /** A `wait` sync that could not run. The block itself is unaffected. */
    syncError: string | null
}

export type InjectionReader = (cwd: string, mode: PinSyncMode) => PinRead

export interface InjectionSection {
    /** Never empty: the prose is always sent. */
    text: string
    stats: PinIndexStats
    /** Set when the block could not be built; `text` is then the prose alone. */
    degraded: string | null
}

export interface RefreshedSection {
    section: InjectionSection
    sync: PinSyncCounts | null
    syncError: string | null
}

export interface Injection {
    /** The session's snapshot, built on the first call and reused verbatim after. */
    section(cwd: string): InjectionSection
    /** `/log pins`: rebuild now, wait for the lock, swap the cache. */
    refresh(cwd: string): RefreshedSection
    /** `session_start`: forget the snapshot so the next session rebuilds. */
    reset(): void
    /** Reader calls, i.e. builds. A cache hit does not count. */
    reads(): number
}

/** `PI_LOG_MEMORY_DEBUG=1` dumps every build and every cache hit to stderr. */
export const DEBUG_ENV = 'PI_LOG_MEMORY_DEBUG'

const EMPTY_STATS: PinIndexStats = { project: 0, global: 0, lines: 0, chars: 0 }

export function createInjection(read: InjectionReader): Injection {
    let current: { cwd: string; section: InjectionSection } | undefined
    let reads = 0

    const build = (cwd: string, mode: PinSyncMode, label: string): RefreshedSection => {
        reads += 1
        let section: InjectionSection
        let sync: PinSyncCounts | null = null
        let syncError: string | null = null
        try {
            const read_ = read(cwd, mode)
            const built = buildSection(read_.source)
            section = { text: built.text, stats: built.stats, degraded: null }
            sync = read_.sync
            syncError = read_.syncError
        } catch (error) {
            section = { text: PROSE, stats: EMPTY_STATS, degraded: reason(error) }
        }
        current = { cwd, section }
        debug(label, section, reads)
        return { section, sync, syncError }
    }

    return {
        section(cwd: string): InjectionSection {
            if (current !== undefined && current.cwd === cwd) {
                debug('cached', current.section, reads)
                return current.section
            }
            return build(cwd, 'defer', 'computed').section
        },
        refresh(cwd: string): RefreshedSection {
            return build(cwd, 'wait', 'refreshed')
        },
        reset(): void {
            current = undefined
        },
        reads(): number {
            return reads
        },
    }
}

function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

/**
 * The debug seam: one digest line per build and per hit, so a two-turn run proves
 * the second insertion was byte-identical without reading a session file.
 */
function debug(label: string, section: InjectionSection, reads: number): void {
    if (!process.env[DEBUG_ENV]) return
    const digest = createHash('sha256').update(section.text, 'utf8').digest('hex').slice(0, 8)
    const lines = section.text.split('\n').length
    const bytes = Buffer.byteLength(section.text, 'utf8')
    console.error(
        `[log-memory] section ${label} sha256:${digest} ${bytes}B ${lines}L ` +
            `pins ${section.stats.lines} (project ${section.stats.project}, ` +
            `global ${section.stats.global}) index ${section.stats.chars} chars reads ${reads}` +
            (section.degraded === null ? '' : ` degraded ${section.degraded}`)
    )
    console.error(section.text)
}
