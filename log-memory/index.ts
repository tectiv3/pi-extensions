/**
 * log-memory — §5.0 bootstrap, plus `/log stats` and `/log reindex` (step 1a).
 *
 * Registration must not depend on a *completed* build, only on the **open**:
 * §5.2 starts a build from a tool call, so requiring an index before registering
 * the way to build it would deadlock exactly the print/rpc modes this design
 * exists for. `mkdir -p` is part of that open — without it a genuine first-ever
 * run is the `SQLITE_CANTOPEN` case §5.0 exists to prevent, not a cold DB.
 *
 * If the store cannot be opened, nothing registers and one warning line is
 * emitted from `session_start`, the first hook where `ctx.ui` exists (§5.6).
 * Nothing throws out of a hook.
 */

import * as fs from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'

import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'

import { rebuildIndex } from './store/rebuild.ts'
import { defaultIndexPath, openIndex, SCHEMA_VERSION, storeDir } from './store/schema.ts'
import { scanCorpus } from './store/scan.ts'

export const LOG_COMMAND = 'log'
export const LOG_USAGE = 'usage: /log stats | /log reindex'

export default function logMemory(pi: ExtensionAPI): void {
    let db: DatabaseSync | undefined
    let openError: string | undefined
    try {
        fs.mkdirSync(storeDir(), { recursive: true })
        db = openIndex()
    } catch (error) {
        openError = reason(error)
    }

    if (db !== undefined) {
        const handle = db
        pi.registerCommand(LOG_COMMAND, {
            description: 'log-memory index: /log stats, /log reindex',
            getArgumentCompletions: prefix =>
                ['stats', 'reindex']
                    .filter(verb => verb.startsWith(prefix.trim()))
                    .map(verb => ({
                        value: verb,
                        label: verb,
                        description:
                            verb === 'stats'
                                ? 'counts for the index and the corpus'
                                : 'rebuild the whole index in place',
                    })),
            handler: async (args: string, ctx: ExtensionCommandContext) => {
                const verb = args.trim().split(/\s+/)[0] ?? ''
                try {
                    if (verb === 'stats') {
                        report(ctx, statsText(handle))
                        return
                    }
                    if (verb === 'reindex') {
                        const result = rebuildIndex(handle)
                        const notes = [
                            result.conflicts > 0 ? `${result.conflicts} id conflicts` : '',
                            result.skipped > 0 ? `${result.skipped} skipped` : '',
                        ].filter(part => part.length > 0)
                        report(
                            ctx,
                            `log-memory: reindexed ${result.sessions} sessions, ${result.blocks} blocks in ${result.elapsedMs} ms` +
                                (notes.length > 0
                                    ? ` (${notes.join(', ')}; /log stats shows which)`
                                    : '')
                        )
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
        if (openError === undefined || warned) return
        warned = true
        const line = `log-memory: index unavailable (${openError}); no /log command registered`
        try {
            if (ctx?.ui) ctx.ui.notify(line, 'warning')
            else console.warn(line)
        } catch {
            console.warn(line)
        }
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

function statsText(db: DatabaseSync): string {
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
        `log-memory index: ${defaultIndexPath()} (schema v${SCHEMA_VERSION})`,
        `sessions ${sessions}, blocks ${blocks}, pins ${pins}`,
        `corpus sessions: ${corpora(perCorpus)}`,
        `corpus blocks: ${corpora(blocksPerCorpus)}`,
        `system sections ${scan.counts.sections} (not indexed, §7)`,
        `subagents: ${scan.counts.metaWithoutJsonl} .meta without .jsonl, ${scan.counts.asyncWithoutJsonl} .async without transcript.jsonl`,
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

function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}
