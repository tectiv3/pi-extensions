/**
 * `registerLogTools` — the four §6 tools mapped onto `pi.registerTool`.
 *
 * Two host facts shape this file:
 *
 * - `registerTool` runs at load time and gets no context, while `cwd` (the whole
 *   basis of scope resolution) is per call, so deps are built inside `execute`.
 * - A tool result is `{ content, details, isError }`; the definitions return
 *   `{ text, details, isError }`, so `toAgentResult` is the single conversion point.
 *
 * Parameters are plain JSON Schema rather than TypeBox builders: `typebox` is a
 * host-provided runtime dependency, so a static import would work inside pi but
 * not under this repo's plain `node --test` runner. `Type.Object` emits exactly
 * these three keys, and the host has a first-class non-TypeBox validation path.
 *
 * Every `execute` is wrapped: §5.6 says no failure leaves a tool as a throw, and
 * the deps factory itself (a store reopen) is allowed to fail.
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import { type LogDeps, type ToolResult, errorText, logDeps } from './entry.ts'
import { LIST_DESCRIPTION, LIST_NAME, LIST_PARAMETERS, logList } from './list.ts'
import { QUERY_DESCRIPTION, QUERY_NAME, QUERY_PARAMETERS, logQuery } from './query.ts'
import { READ_DESCRIPTION, READ_NAME, READ_PARAMETERS, logRead } from './read.ts'
import { SEARCH_DESCRIPTION, SEARCH_NAME, SEARCH_PARAMETERS, logSearch } from './search.ts'

/** The four §6 tools, in the order the model should hear about them. */
export const LOG_TOOL_NAMES = [LIST_NAME, SEARCH_NAME, READ_NAME, QUERY_NAME] as const

export interface RegisterOptions {
    /** Test seam: swap the production wiring for an injected one. */
    deps?: (ctx: ExtensionContext) => LogDeps
}

export function registerLogTools(pi: ExtensionAPI, options: RegisterOptions = {}): void {
    const depsFor =
        options.deps ?? ((ctx: ExtensionContext) => logDeps(ctx?.cwd ?? process.cwd()))

    pi.registerTool({
        name: LIST_NAME,
        label: 'Log List',
        description: LIST_DESCRIPTION,
        // Read-only and independent per call.
        executionMode: 'parallel',
        parameters: LIST_PARAMETERS,
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            return toAgentResult(
                await guarded(LIST_NAME, () =>
                    logList(depsFor(ctx), {
                        scope: params.scope,
                        corpus: params.corpus,
                        since: params.since,
                        until: params.until,
                        limit: params.limit,
                    })
                )
            )
        },
    })

    pi.registerTool({
        name: SEARCH_NAME,
        label: 'Log Search',
        description: SEARCH_DESCRIPTION,
        executionMode: 'parallel',
        parameters: SEARCH_PARAMETERS,
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            return toAgentResult(
                await guarded(SEARCH_NAME, () =>
                    logSearch(depsFor(ctx), {
                        query: params.query,
                        scope: params.scope,
                        role: params.role,
                        kind: params.kind,
                        tool: params.tool,
                        since: params.since,
                        until: params.until,
                        limit: params.limit,
                    })
                )
            )
        },
    })

    pi.registerTool({
        name: READ_NAME,
        label: 'Log Read',
        description: READ_DESCRIPTION,
        executionMode: 'parallel',
        parameters: READ_PARAMETERS,
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            return toAgentResult(
                await guarded(READ_NAME, () =>
                    logRead(depsFor(ctx), {
                        session: params.session,
                        fromSeq: params.fromSeq,
                        toSeq: params.toSeq,
                        maxChars: params.maxChars,
                    })
                )
            )
        },
    })

    pi.registerTool({
        name: QUERY_NAME,
        label: 'Log Query',
        description: QUERY_DESCRIPTION,
        // The statement blocks the process while it runs; two at once would stack that.
        executionMode: 'sequential',
        parameters: QUERY_PARAMETERS,
        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            return toAgentResult(
                await guarded(QUERY_NAME, () => logQuery(depsFor(ctx), { sql: params.sql }))
            )
        },
    })
}

async function guarded(tool: string, run: () => Promise<ToolResult>): Promise<ToolResult> {
    try {
        return await run()
    } catch (error) {
        return errorText(tool, error)
    }
}

function toAgentResult(result: ToolResult): {
    content: Array<{ type: string; text: string }>
    details?: unknown
    isError?: boolean
} {
    return {
        content: [{ type: 'text', text: result.text }],
        ...(result.details === undefined ? {} : { details: result.details }),
        ...(result.isError === true ? { isError: true } : {}),
    }
}
