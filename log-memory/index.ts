/**
 * log-memory — §5.0 bootstrap, the lazy cold start, the four §6 tools, §7's
 * injected section and `/log stats` / `/log pins` / `/log reindex`.
 *
 * Registration must not depend on a *completed* build, only on the **open**:
 * §5.2 starts a build from a tool call, so requiring an index before registering
 * the way to build it would deadlock exactly the print/rpc modes this design
 * exists for. `mkdir -p` is part of that open — without it a genuine first-ever
 * run is the `SQLITE_CANTOPEN` case §5.0 exists to prevent, not a cold DB.
 *
 * The build itself starts on `session_start` (fire and forget: the session never
 * waits for it) and lazily on the first `ensureIndex()` from a tool. Both go
 * through `store/db.ts`, so there is one rebuild per process, not one per entry
 * point. `/log reindex` is the same single-flight path with the explicit trigger.
 *
 * If the store cannot be opened, nothing registers and one warning line is
 * emitted from `session_start`, the first hook where `ctx.ui` exists (§5.6).
 * Nothing throws out of a hook.
 *
 * §7's section is the one part that is registered **only** when the store opened:
 * the prose names the four tools, so injecting it beside no tools would point the
 * model at calls that do not exist. `/log pins` is that section's explicit refresh
 * as well as §8.1's DB sync.
 */

import type { DatabaseSync } from 'node:sqlite'

import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'

import {
    ensureIndex,
    getDb,
    indexDbPath,
    indexStatus,
    openStore,
    type IndexStatus,
} from './store/db.ts'
import { SCHEMA_VERSION } from './store/schema.ts'
import { scanCorpus } from './store/scan.ts'
import { createInjection } from './inject/cache.ts'
import { installSection } from './inject/install.ts'
import { readPins } from './inject/reader.ts'
import { pinsReport } from './inject/report.ts'
import { registerLogTools } from './tools/register.ts'

export const LOG_COMMAND = 'log'
export const LOG_USAGE = 'usage: /log stats | /log reindex | /log pins'

export default function logMemory(pi: ExtensionAPI): void {
    // §5.0: the open is what registration depends on — milliseconds, no build.
    const opened = openStore()
    const openError = opened.error

    // §7: one section, built lazily on the first turn and cached for the session.
    // Created before the gate because nothing in it touches the store until a
    // build, and `/log pins` is the explicit refresh.
    const injection = createInjection((cwd, mode) => readPins(cwd, mode))
    let resetSection: (() => void) | undefined

    if (opened.db !== undefined) {
        // §6: "Registered only when the DB opens." The tools call `ensureIndex()`
        // themselves, so a cold (empty or absent) index still registers and builds
        // from the first tool call — the reason registration cannot wait for a build.
        registerLogTools(pi)
        // The guidance names the tools, so it is only injected when they exist.
        resetSection = installSection(pi, injection)

        pi.registerCommand(LOG_COMMAND, {
            description: 'log-memory index: /log stats, /log pins, /log reindex',
            getArgumentCompletions: prefix =>
                ['stats', 'pins', 'reindex']
                    .filter(verb => verb.startsWith(prefix.trim()))
                    .map(verb => ({
                        value: verb,
                        label: verb,
                        description:
                            verb === 'stats'
                                ? 'counts for the index and the corpus'
                                : verb === 'pins'
                                  ? 'rescan the pin stores, report and re-inject'
                                  : 'rebuild the whole index in place',
                    })),
            handler: async (args: string, ctx: ExtensionCommandContext) => {
                const verb = args.trim().split(/\s+/)[0] ?? ''
                try {
                    if (verb === 'stats') {
                        const db = getDb()
                        if (db === undefined) {
                            report(ctx, 'log-memory: index unavailable', 'warning')
                            return
                        }
                        report(ctx, statsText(db))
                        return
                    }
                    if (verb === 'pins') {
                        // §7: the explicit recompute. The build runs first because
                        // §8.2 resolves pin refs against `sessions`, and a cold
                        // index would report every ref as dangling.
                        const status = await ensureIndex()
                        const refreshed = injection.refresh(ctx.cwd)
                        report(ctx, pinsReport(refreshed, indexNote(status)))
                        return
                    }
                    if (verb === 'reindex') {
                        // §5.2: the explicit trigger, through the same single-flight
                        // path a tool call uses — never a second concurrent rebuild.
                        const status = await ensureIndex({ reindex: true })
                        if (status.state === 'failed') {
                            report(
                                ctx,
                                `log-memory: /log reindex failed: ${status.error}`,
                                'warning'
                            )
                            return
                        }
                        report(ctx, reindexText(status))
                        return
                    }
                    report(ctx, LOG_USAGE)
                } catch (error) {
                    report(ctx, `log-memory: /log ${verb} failed: ${reason(error)}`, 'warning')
                }
            },
        })
    }

    let warned = false
    pi.on('session_start', (_event: unknown, ctx: ExtensionCommandContext) => {
        // §7: a new session rebuilds the block on its first turn; the hook itself
        // never depends on this, so a mode without `session_start` still injects.
        resetSection?.()
        if (openError !== undefined) {
            if (warned) return
            warned = true
            warn(ctx, `log-memory: index unavailable (${openError}); no log tools registered`)
            return
        }
        // §5.2 cold start: fire and forget. Awaiting here would make opening a
        // session wait for a multi-second build, which is the blocking this step
        // exists to remove; tools report "index warming (n/total)" meanwhile.
        void ensureIndex()
    })
}

/** One message per invocation: consecutive status notifications replace each other. */
function report(ctx: ExtensionCommandContext, text: string, severity = 'info'): void {
    try {
        ctx.ui.notify(text, severity)
    } catch {
        console.log(text)
    }
}

function warn(ctx: ExtensionCommandContext | undefined, line: string): void {
    try {
        if (ctx?.ui) ctx.ui.notify(line, 'warning')
        else console.warn(line)
    } catch {
        console.warn(line)
    }
}

function reindexText(status: IndexStatus): string {
    const rebuild = status.rebuild
    if (rebuild === undefined) return `log-memory: reindexed nothing (${status.build} build)`
    const notes = [
        status.build,
        rebuild.conflicts > 0 ? `${rebuild.conflicts} id conflicts` : '',
        rebuild.skipped > 0 ? `${rebuild.skipped} skipped` : '',
    ].filter(part => part.length > 0)
    return (
        `log-memory: reindexed ${rebuild.sessions} sessions, ${rebuild.blocks} blocks in ` +
        `${status.elapsedMs} ms (${notes.join(', ')})` +
        (rebuild.conflicts > 0 || rebuild.skipped > 0 ? '; /log stats shows which' : '')
    )
}

/**
 * The `/log pins` index note: the section does not depend on the index, but the
 * ref resolution in the sync does, so a build that did not finish is stated
 * rather than hidden behind a `dangling` count that reads as real.
 */
function indexNote(status: IndexStatus): string | null {
    if (status.state === 'failed') {
        return `unavailable (${status.error ?? 'unknown error'}); pin refs not resolved`
    }
    if (status.state === 'warming') {
        const progress = status.progress
        return progress === undefined
            ? 'warming; pin refs may not resolve yet'
            : `warming ${progress.done}/${progress.total}; pin refs may not resolve yet`
    }
    return null
}

/** Exported for the §7 tripwire test: `/log stats` must count sections, not index them. */
export function statsText(db: DatabaseSync): string {
    const count = (sql: string): number => {
        const row = db.prepare(sql).get()
        const value = row?.['n']
        return typeof value === 'number' ? value : Number(value ?? 0)
    }
    const sessions = count('select count(*) as n from sessions')
    const blocks = count('select count(*) as n from blocks')
    const pins = count('select count(*) as n from pins')
    const perCorpus = db
        .prepare('select corpus, count(*) as n from sessions group by corpus order by corpus')
        .all()
    const blocksPerCorpus = db
        .prepare(
            'select s.corpus as corpus, count(*) as n from blocks b join sessions s on s.id = b.session group by s.corpus order by s.corpus'
        )
        .all()

    // The section count is not derivable from the index — §7 forbids indexing it —
    // so stats re-reads the corpus. That is the point: it is the regression
    // tripwire, not a stored counter that a buggy parser could also corrupt.
    const scan = scanCorpus()
    const corpora = (rows: Record<string, unknown>[]): string =>
        rows.length === 0
            ? 'none'
            : rows.map(row => `${String(row['corpus'])} ${Number(row['n'] ?? 0)}`).join(', ')

    const lines = [
        `log-memory index: ${indexDbPath()} (schema v${SCHEMA_VERSION})`,
        `sessions ${sessions}, blocks ${blocks}, pins ${pins}`,
        `corpus sessions: ${corpora(perCorpus)}`,
        `corpus blocks: ${corpora(blocksPerCorpus)}`,
        `system sections ${scan.counts.sections} (not indexed, §7)`,
        `subagents: ${scan.counts.metaWithoutJsonl} .meta without .jsonl, ${scan.counts.asyncWithoutJsonl} .async without transcript.jsonl`,
        `last run: ${runText(indexStatus())}`,
    ]
    const missing = scan.roots.filter(root => !root.present)
    if (missing.length > 0) {
        lines.push(`corpus roots not present: ${missing.map(root => root.path).join(', ')}`)
    }
    // §5.4's soft failures: reported, never fatal, so the counts above are read as
    // "what was indexed", not "what exists".
    if (scan.conflicts.length > 0) {
        lines.push(`session id conflicts: ${scan.conflicts.length}`)
        for (const conflict of scan.conflicts) {
            lines.push(`  ${conflict.id}: kept ${conflict.kept}, dropped ${conflict.dropped}`)
        }
    }
    if (scan.skipped.length > 0) {
        lines.push(`skipped files: ${scan.skipped.length}`)
        for (const skip of scan.skipped) {
            lines.push(`  ${skip.path}: ${skip.reason}`)
        }
    }
    if (scan.errors.length > 0) {
        const first = scan.errors[0]
        lines.push(
            `corpus scan errors: ${scan.errors.length} (fatal; first: ${first.path}: ${first.reason})`
        )
    }
    return lines.join('\n')
}

/** §5.2: a warm pass is the steady state, so `/log stats` says which one ran. */
function runText(status: IndexStatus): string {
    if (status.state === 'failed') return `failed (${status.error ?? 'unknown error'})`
    if (status.state === 'warming') {
        const progress = status.progress
        return progress === undefined
            ? `warming (${status.elapsedMs} ms)`
            : `warming ${progress.done}/${progress.total} (${status.elapsedMs} ms)`
    }
    if (status.rebuild !== undefined) {
        return (
            `${status.build} rebuild, ${status.rebuild.sessions} sessions, ` +
            `${status.rebuild.blocks} blocks, ${status.elapsedMs} ms`
        )
    }
    if (status.warm !== undefined) {
        return (
            `warm pass, ${status.warm.files} files, ${status.warm.changed} changed, ` +
            `${status.warm.removed} removed, ${status.elapsedMs} ms`
        )
    }
    return 'ready (no run in this process)'
}

function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}
