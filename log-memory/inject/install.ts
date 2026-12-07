/**
 * §7's injection point: the cached block as the system-prompt section `log-memory`.
 *
 * The section is written into **`event.systemPromptOptions.sections`**, which the
 * host normalizes into a fresh mutable object per run. Returning `{ systemPrompt }`
 * instead sets `forceSystemPrompt`, which replaces the whole prompt and discards
 * every section another extension contributed, so this hook returns nothing and
 * mutates in place. The section is written on **every** run because the host's
 * fresh options object starts without it; the string comes from the cache, so the
 * bytes do not change (a changed section would be a prompt-cache miss, §7).
 *
 * Nothing throws out of the hook. A build that failed is reported once per session
 * — never once per turn — and degrades the section to the prose alone.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import type { Injection } from './cache.ts'
import { SECTION_KEY } from './section.ts'

/** The part of the host's `BeforeAgentStartEvent` this hook depends on. */
export interface BeforeAgentStartLike {
    systemPromptOptions?: {
        sections?: Record<string, string>
    }
}

export interface SectionHookOptions {
    /** `ctx.cwd` in the host; the project pin tier is derived from it. */
    cwd?: (ctx: unknown) => string
    /** A degraded build is reported here once per session. */
    notify?: (ctx: unknown, line: string) => void
}

/**
 * Registers the section hook and returns the new-session reset. `session_start`
 * stays the caller's single handler: registering a second one would be harmless in
 * the host but replaces the first wherever `on` records one handler per event, and
 * the reset is not important enough to risk the build's hook.
 */
export function installSection(
    pi: ExtensionAPI,
    injection: Injection,
    options: SectionHookOptions = {}
): () => void {
    const cwdOf = options.cwd ?? contextCwd
    const notify = options.notify ?? contextNotify
    let reported = false

    pi.on('before_agent_start', (event: BeforeAgentStartLike, ctx: unknown) => {
        try {
            const section = injection.section(cwdOf(ctx))
            if (section.degraded !== null && !reported) {
                reported = true
                notify(
                    ctx,
                    `log-memory: pin index unavailable (${section.degraded}); ` +
                        'injecting the tool guidance only'
                )
            }
            const sections = event?.systemPromptOptions?.sections
            // The host always normalizes `sections` in; this guards a host that
            // stops doing so, where the throw would fail another extension's turn.
            if (sections === undefined) return
            sections[SECTION_KEY] = section.text
        } catch {
            // §5.6: this hook runs inside the shared `before_agent_start` loop.
        }
    })

    // A new session rebuilds on its first turn: the pins may have changed, and a
    // replaced session can move the project tier. The build does not *depend* on
    // this — `session_start` is unreliable in `--print`/rpc modes — so it only
    // forgets a previous session's snapshot.
    return () => {
        injection.reset()
        reported = false
    }
}

function contextCwd(ctx: unknown): string {
    const cwd = (ctx as { cwd?: unknown } | undefined)?.cwd
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

function contextNotify(ctx: unknown, line: string): void {
    try {
        const ui = (
            ctx as { ui?: { notify?: (text: string, severity?: string) => void } } | undefined
        )?.ui
        if (ui?.notify !== undefined) ui.notify(line, 'warning')
        else console.warn(line)
    } catch {
        console.warn(line)
    }
}
