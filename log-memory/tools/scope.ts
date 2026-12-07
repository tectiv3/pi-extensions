/**
 * §6 scope resolution: the one predicate every tool filters sessions by.
 *
 * The predicate is a function of three values precomputed at index time
 * (`sessions.cwd`, `.toplevel`) plus the caller's cwd:
 *
 *     cwd = :cwd  OR  (:toplevel is not null AND toplevel = :toplevel)  OR  cwd = :sharedRoot
 *
 * There is deliberately no descendant clause. A `LIKE :cwd || '/%'` prefix rule
 * wildcard-bleeds — `/home/ubuntu/myXproj/x` matches `/home/ubuntu/my_proj` —
 * and a plain descendant rule at a non-repo cwd such as `/home/ubuntu` pulls in
 * 101 of 104 sessions, which is not a project scope at all. Toplevel equality
 * already covers monorepos and sessions started in a subdirectory of a repo.
 *
 * `sharedRoot` matches its own cwd **exactly**, never its descendants: sessions
 * started in `/home/ubuntu/code` are the subagent transcripts that inherit that
 * cwd (§5, subagent specifics), and pulling in every project beneath it would
 * turn the scope into "everything".
 */

export type LogScope = 'project' | 'all'

/** §6: shared-root cwd, exact match only, 21 sessions on the measured corpus. */
export const DEFAULT_SHARED_ROOT = '/home/ubuntu/code'

export interface ScopeTargets {
    cwd: string
    /** `git -C <cwd> rev-parse --show-toplevel`, null for a non-repository. */
    toplevel: string | null
    sharedRoot: string
}

/** Unknown or absent scope is the default, never an error: `project`. */
export function parseScope(value: unknown): LogScope {
    return typeof value === 'string' && value.trim().toLowerCase() === 'all'
        ? 'all'
        : 'project'
}

export function resolveTargets(
    cwd: string,
    sharedRoot: string,
    toplevel: (cwd: string) => string | null
): ScopeTargets {
    return { cwd, sharedRoot, toplevel: toplevel(cwd) }
}

export interface SqlFilter {
    where: string
    params: Record<string, string | null>
}

/**
 * `alias` is the `sessions` alias in the statement. `all` is `1 = 1` rather than
 * an omitted clause so every caller can concatenate the fragment positionally.
 */
export function scopeFilter(scope: LogScope, targets: ScopeTargets, alias = 's'): SqlFilter {
    if (scope === 'all') return { where: '1 = 1', params: {} }
    return {
        where:
            `(${alias}.cwd = :cwd ` +
            `or (:toplevel is not null and ${alias}.toplevel = :toplevel) ` +
            `or ${alias}.cwd = :sharedRoot)`,
        params: {
            cwd: targets.cwd,
            toplevel: targets.toplevel,
            sharedRoot: targets.sharedRoot,
        },
    }
}
