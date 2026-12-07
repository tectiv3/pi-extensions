/**
 * §9.2 question gate — mechanical, applied before a recall-eval question is accepted.
 *
 * Rule 1 (leak check): a `required` fact must not already be written anywhere in the
 * question's project tree. The important part is `--hidden`: plain `rg` skips `.serena/`,
 * which is exactly where the project's own notes live, so dropping the flag makes the gate
 * pass everything it exists to reject. `--no-ignore` is required for the same reason: a
 * project `.gitignore` must not be able to hide a leak.
 *
 * Corpus roots are excluded because `/home/ubuntu` (the home project) *contains*
 * `~/.pi/agent/sessions` and `~/.pi/agent/subagents`. Those are the agent's own transcript
 * corpus; without the exclusion every question about that machine is "leaked" by the log it
 * is supposed to be answered from, which makes the home row ungateable by construction.
 *
 * `docs/plans/**` is excluded for a different reason than `.git`: the §9.2 candidate pool
 * table lives in `docs/plans/log-memory-spec.md`, i.e. inside the tree a question about this
 * repo is scanned against, and the table lists the very literals it gates. Measured: a pool
 * row first-matched the spec file itself (`q5_k_m`, `vast-pearl`), so the document poisons
 * its own gate. Design documents are also the one tree location whose literal mentions are a
 * *candidate list*, not the project's own facts — but the exclusion does mean a fact written
 * only into a plan doc no longer fails the gate, which is why the baseline-fails warm-up is
 * mandatory: the baseline can still read those files.
 *
 * Rule 2 (distinctive fact): the string test alone is too weak. The spec measured `240` and
 * `killed` passing rule 1 while a model answers both without memory; rarity of the literal is
 * not evidence that the log is necessary. So each fact must also be something a model is
 * unlikely to emit from general reasoning: an identifier, a number with a unit, or a
 * multi-token phrase that is not built only from common reasoning words.
 */
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export interface EvalQuestion {
    id: string
    topic: string
    /** Absolute path of the project the question belongs to; also the cwd the arms launch in. */
    project: string
    prompt: string
    /** Every one must appear in a correct answer, case-insensitive. */
    required: string[]
    forbidden?: string[]
}

export interface GateHit {
    fact: string
    hits: number
    firstMatch?: string
}

export interface GateResult {
    id: string
    /** true only when both rule 1 (no hits) and rule 2 (distinctive) pass for every required fact. */
    pass: boolean
    leaks: GateHit[]
    nonDistinctive: string[]
}

export type GateBackend = 'rg' | 'node'

/**
 * Backend used by the most recent `gateQuestion` call. `GateResult` is frozen at three
 * fields, so the backend is recorded out of band; the report needs it to know whether an
 * rg and a fallback run are comparable.
 */
export let lastGateBackend: GateBackend | undefined

/** Path-delimiter-separated override, used by the eval arms to pin a fixture corpus. */
const CORPUS_ROOTS_ENV = 'PI_LOG_MEMORY_CORPUS_ROOTS'
const AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR'
const SESSION_DIR_ENV = 'PI_CODING_AGENT_SESSION_DIR'

/** Files a session/subagent store leaves behind. */
const SESSION_FILE_RE = /\.(?:jsonl|meta|async|pid)$/

/** Directories excluded by name at any depth, in both backends. */
const EXCLUDED_DIR_NAMES = new Set(['.git', 'node_modules'])

/** Project-relative path prefixes excluded at any depth, in both backends. */
const EXCLUDED_PATH_PREFIXES: ReadonlyArray<ReadonlyArray<string>> = [['docs', 'plans']]

const MAX_FIRST_MATCH = 200

/**
 * Deliberately small: generic verbs, adjectives and nouns an agent emits while reasoning.
 * The structural rules in `isDistinctiveFact` catch the rest; this list only names the
 * frequent words that would otherwise look like "a name" because they are single tokens.
 */
const STOPWORDS = new Set([
    'added',
    'again',
    'all',
    'allow',
    'allowed',
    'also',
    'amount',
    'and',
    'answer',
    'any',
    'are',
    'available',
    'bad',
    'before',
    'broken',
    'build',
    'by',
    'can',
    'cause',
    'change',
    'changes',
    'client',
    'code',
    'config',
    'configuration',
    'could',
    'crash',
    'crashed',
    'default',
    'disabled',
    'does',
    'empty',
    'enabled',
    'error',
    'errors',
    'expected',
    'fail',
    'failed',
    'failing',
    'failure',
    'false',
    'fast',
    'file',
    'files',
    'first',
    'fix',
    'fixed',
    'for',
    'found',
    'from',
    'good',
    'had',
    'has',
    'have',
    'high',
    'ignore',
    'input',
    'install',
    'installed',
    'issue',
    'just',
    'kill',
    'killed',
    'large',
    'last',
    'less',
    'like',
    'limit',
    'line',
    'low',
    'may',
    'memory',
    'might',
    'missing',
    'more',
    'must',
    'new',
    'next',
    'none',
    'not',
    'null',
    'old',
    'one',
    'only',
    'output',
    'path',
    'per',
    'previous',
    'problem',
    'quick',
    'reason',
    'remove',
    'removed',
    'required',
    'result',
    'results',
    'retry',
    'run',
    'running',
    'server',
    'session',
    'should',
    'slow',
    'small',
    'some',
    'start',
    'started',
    'status',
    'still',
    'stop',
    'stopped',
    'success',
    'test',
    'tests',
    'than',
    'that',
    'the',
    'then',
    'this',
    'timeout',
    'true',
    'two',
    'unable',
    'unknown',
    'update',
    'updated',
    'use',
    'used',
    'using',
    'value',
    'via',
    'warn',
    'warning',
    'was',
    'were',
    'when',
    'will',
    'with',
    'working',
    'would',
])

/**
 * Rule 2. Accepted shapes:
 * - mixed letters + digits (`SHGP31`, `q5_k_m`, `64k`, `2.3ms`) — a number with a unit
 *   always lands here because the unit is alphabetic;
 * - separators between non-stopword segments (`xterm-ghostty`, `unprivileged_userns`);
 * - CamelCase names (`LibreHardwareMonitor`);
 * - multi-token phrases with a token of six or more characters and no stopword.
 *
 * Everything else is rejected, including bare integers (`240`), bare decimals (`2.3`) and
 * single lowercase words with no digit or separator (`killed`, `switchbot`). That last
 * rejection is the point of the rule: `killed` passes the literal-string test because the
 * word happens to be rare in this tree, yet a model answers it from general reasoning.
 */
export function isDistinctiveFact(fact: string): boolean {
    const trimmed = fact.trim()
    if (!trimmed) return false

    const tokens = trimmed.split(/\s+/)
    if (tokens.length > 1) {
        const lowered = tokens.map(token => token.toLowerCase())
        if (lowered.some(token => !token || STOPWORDS.has(token))) return false
        return tokens.some(token => token.length >= 6)
    }

    const token = tokens[0]
    const lower = token.toLowerCase()
    if (STOPWORDS.has(lower)) return false

    const hasLetter = /[a-z]/i.test(token)
    const hasDigit = /\d/.test(token)
    if (!hasLetter) return false
    if (hasDigit) return true
    if (/[a-z][A-Z]/.test(token)) return true

    if (/[-_.:/]/.test(token)) {
        const segments = lower.split(/[-_.:/]+/).filter(Boolean)
        if (segments.length < 2) return false
        return segments.some(segment => !STOPWORDS.has(segment))
    }

    return false
}

/**
 * Every directory under the agent home that holds transcript data, so rule 1 can exclude
 * it. The two known roots are always checked; other directories are discovered by looking
 * for session artifacts (`.jsonl`/`.meta`/`.async`/`.pid`, including the
 * `<id>.async/transcript.jsonl` layout) so a future store location is not missed.
 */
export function findCorpusRoots(): string[] {
    const override = process.env[CORPUS_ROOTS_ENV]
    if (override) {
        return unique(
            override
                .split(path.delimiter)
                .filter(Boolean)
                .map(root => path.resolve(root))
        )
    }

    const agentDir = path.resolve(
        process.env[AGENT_DIR_ENV] ?? path.join(os.homedir(), '.pi', 'agent')
    )
    const roots: string[] = []

    for (const name of ['sessions', 'subagents']) {
        const candidate = path.join(agentDir, name)
        if (isDirectory(candidate)) roots.push(candidate)
    }

    try {
        for (const entry of fs.readdirSync(agentDir, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.isSymbolicLink()) continue
            const candidate = path.join(agentDir, entry.name)
            if (roots.includes(candidate)) continue
            if (holdsSessionData(candidate)) roots.push(candidate)
        }
    } catch {
        // A missing/unreadable agent home simply yields the known roots that exist.
    }

    const customSessionDir = process.env[SESSION_DIR_ENV]
    if (customSessionDir) {
        const resolved = path.resolve(customSessionDir)
        if (isDirectory(resolved)) roots.push(resolved)
    }

    return unique(roots)
}

interface ScanResult {
    hits: number
    firstMatch?: string
}

/**
 * Rule 1 for one fact. The project tree already contains `.serena/memories`, and the walk
 * is hidden-inclusive, so one scan covers both paths the spec names; passing the memories
 * directory a second time would double-count every hit inside it.
 */
export async function gateQuestion(
    q: EvalQuestion,
    opts: { rgPath?: string; corpusRoots?: string[] } = {}
): Promise<GateResult> {
    const project = path.resolve(q.project)
    assertProjectDirectory(project)

    const corpusRoots = (opts.corpusRoots ?? findCorpusRoots()).map(root => path.resolve(root))
    const rgPath = resolveRgPath(opts.rgPath)
    lastGateBackend = rgPath ? 'rg' : 'node'

    const leaks: GateHit[] = []
    const nonDistinctive: string[] = []

    for (const fact of q.required) {
        if (!isDistinctiveFact(fact)) nonDistinctive.push(fact)

        // An empty fact is not a leak; it is already reported above as non-distinctive.
        if (!fact.trim()) continue

        const scan = rgPath
            ? await scanWithRg(rgPath, project, fact, corpusRoots)
            : scanWithNode(project, fact, corpusRoots)

        if (scan.hits > 0) {
            const hit: GateHit = { fact, hits: scan.hits }
            if (scan.firstMatch !== undefined) hit.firstMatch = scan.firstMatch
            leaks.push(hit)
        }
    }

    return {
        id: q.id,
        pass: leaks.length === 0 && nonDistinctive.length === 0,
        leaks,
        nonDistinctive,
    }
}

function scanWithRg(
    rgPath: string,
    project: string,
    fact: string,
    corpusRoots: string[]
): Promise<ScanResult> {
    const args = [
        '-iF',
        '--hidden',
        '--no-ignore',
        '--json',
        '--color=never',
        ...excludeArgs(project, corpusRoots),
        '--',
        fact,
        '.',
    ]

    return new Promise<ScanResult>((resolve, reject) => {
        const child = spawn(rgPath, args, { cwd: project, stdio: ['ignore', 'pipe', 'pipe'] })
        let buffer = ''
        let stderr = ''
        let hits = 0
        let firstMatch: string | undefined
        let settled = false

        const settle = (error?: Error) => {
            if (settled) return
            settled = true
            if (error) reject(error)
            else resolve({ hits, firstMatch })
        }

        child.stdout.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => {
            buffer += chunk
            let newline = buffer.indexOf('\n')
            while (newline >= 0) {
                const line = buffer.slice(0, newline)
                buffer = buffer.slice(newline + 1)
                newline = buffer.indexOf('\n')
                if (line) consumeRgEvent(line)
            }
        })
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (chunk: string) => {
            stderr += chunk
        })
        child.on('error', error => settle(error))
        child.on('close', code => {
            if (buffer) consumeRgEvent(buffer)
            if (code === 0 || code === 1) {
                settle()
                return
            }
            const detail = stderr.trim().split('\n').slice(-3).join(' | ')
            settle(
                new Error(
                    `gate: rg failed for ${JSON.stringify(fact)} in ${project}` +
                        ` (exit ${code})${detail ? `: ${detail}` : ''}`
                )
            )
        })

        function consumeRgEvent(line: string) {
            let event: any
            try {
                event = JSON.parse(line)
            } catch {
                return
            }
            if (event?.type !== 'match') return
            const submatches = event.data?.submatches
            hits += Array.isArray(submatches) && submatches.length > 0 ? submatches.length : 1
            if (firstMatch === undefined) {
                firstMatch = formatFirstMatch(
                    event.data?.path?.text,
                    event.data?.lines?.text ?? ''
                )
            }
        }
    })
}

/**
 * Fallback used when `rg` is not resolvable. Same semantics as the rg call: hidden files
 * included, `.git`/`node_modules`/corpus roots excluded, fixed-string, case-insensitive.
 * Symlinks are skipped, matching ripgrep's default (no `-L`).
 */
function scanWithNode(project: string, fact: string, corpusRoots: string[]): ScanResult {
    const needle = fact.toLowerCase()
    let hits = 0
    let firstMatch: string | undefined
    const stack = [project]

    while (stack.length > 0) {
        const dir = stack.pop() as string
        let entries: fs.Dirent[]
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true })
        } catch {
            continue
        }

        for (const entry of entries) {
            const abs = path.join(dir, entry.name)
            if (entry.isSymbolicLink()) continue

            if (entry.isDirectory()) {
                if (EXCLUDED_DIR_NAMES.has(entry.name)) continue
                if (isExcludedRelative(path.relative(project, abs))) continue
                if (corpusRoots.some(root => isInside(abs, root))) continue
                stack.push(abs)
                continue
            }

            if (!entry.isFile()) continue
            if (isExcludedRelative(path.relative(project, abs))) continue
            if (corpusRoots.some(root => isInside(abs, root))) continue

            const fileResult = scanFile(abs, needle, project)
            if (!fileResult) continue
            hits += fileResult.hits
            if (firstMatch === undefined) firstMatch = fileResult.firstMatch
        }
    }

    return { hits, firstMatch }
}

function scanFile(
    abs: string,
    needle: string,
    project: string
): { hits: number; firstMatch: string } | undefined {
    let buffer: Buffer
    try {
        buffer = fs.readFileSync(abs)
    } catch {
        return undefined
    }
    // ripgrep treats a NUL in the first block as binary and does not search it.
    if (buffer.subarray(0, 8192).indexOf(0) !== -1) return undefined

    const text = buffer.toString('utf8')
    const haystack = text.toLowerCase()
    let from = 0
    let hits = 0
    let firstIndex = -1

    while (from <= haystack.length) {
        const found = haystack.indexOf(needle, from)
        if (found < 0) break
        if (hits === 0) firstIndex = found
        hits++
        from = found + needle.length
    }

    if (hits === 0) return undefined

    const lineStart = text.lastIndexOf('\n', firstIndex) + 1
    const newline = text.indexOf('\n', firstIndex)
    const lineEnd = newline < 0 ? text.length : newline
    return {
        hits,
        firstMatch: formatFirstMatch(
            path.relative(project, abs),
            text.slice(lineStart, lineEnd)
        ),
    }
}

/**
 * Globs are matched against paths relative to the search root (the project). An absolute
 * `!` glob does not exclude anything in ripgrep — it silently no-ops — so every glob here is
 * cwd-relative and `**`-prefixed to reach nested directories too.
 */
function excludeArgs(project: string, corpusRoots: string[]): string[] {
    const globs = ['!**/.git/**', '!**/node_modules/**', '!**/docs/plans/**']
    for (const root of corpusRoots) {
        const relative = path.relative(project, root)
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue
        const glob = relative.split(path.sep).join('/')
        globs.push(`!${escapeGlob(glob)}/**`)
    }
    return globs.flatMap(glob => ['-g', glob])
}

function escapeGlob(value: string): string {
    return value.replace(/[\\*?[\]{}]/g, match => `\\${match}`)
}

/** Same exclusions as `excludeArgs`, expressed as a path test for the Node fallback. */
function isExcludedRelative(relative: string): boolean {
    const segments = relative.split(path.sep).filter(Boolean)
    return EXCLUDED_PATH_PREFIXES.some(prefix =>
        segments.some(
            (segment, index) =>
                segment === prefix[0] &&
                prefix.every((part, offset) => segments[index + offset] === part)
        )
    )
}

function resolveRgPath(explicit?: string): string | undefined {
    const name = explicit ?? 'rg'
    if (path.isAbsolute(name) || name.includes(path.sep)) {
        return isExecutableFile(name) ? name : undefined
    }

    const searchPath = process.env.PATH ?? ''
    for (const dir of searchPath.split(path.delimiter)) {
        if (!dir) continue
        const candidate = path.join(dir, name)
        if (isExecutableFile(candidate)) return candidate
    }

    // Pi ships its managed binaries under the agent home. Non-interactive shells (eval arms,
    // subagents) do not always have that directory on PATH, so fall back to it explicitly.
    const agentDir = path.resolve(
        process.env[AGENT_DIR_ENV] ?? path.join(os.homedir(), '.pi', 'agent')
    )
    const managed = path.join(agentDir, 'bin', name)
    if (isExecutableFile(managed)) return managed

    return undefined
}

function isExecutableFile(candidate: string): boolean {
    try {
        if (!fs.statSync(candidate).isFile()) return false
        fs.accessSync(candidate, fs.constants.X_OK)
        return true
    } catch {
        return false
    }
}

function assertProjectDirectory(project: string): void {
    let stat: fs.Stats
    try {
        stat = fs.statSync(project)
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(
            `gate: project directory is missing or unreadable: ${project} (${reason})`,
            { cause: error }
        )
    }
    if (!stat.isDirectory()) {
        throw new Error(`gate: project path is not a directory: ${project}`)
    }
}

function formatFirstMatch(relativePath: unknown, text: string): string {
    const line = text.replace(/\r?\n$/, '').trim()
    const prefix =
        typeof relativePath === 'string' && relativePath.length > 0
            ? `${relativePath.replace(/^\.\//, '')}: `
            : ''
    const combined = `${prefix}${line}`
    return combined.length > MAX_FIRST_MATCH
        ? `${combined.slice(0, MAX_FIRST_MATCH)}…`
        : combined
}

function holdsSessionData(dir: string, depth = 0): boolean {
    let entries: fs.Dirent[]
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
        return false
    }

    for (const entry of entries) {
        if (entry.isFile() && SESSION_FILE_RE.test(entry.name)) return true
        if (depth < 2 && entry.isDirectory() && !entry.isSymbolicLink()) {
            if (holdsSessionData(path.join(dir, entry.name), depth + 1)) return true
        }
    }
    return false
}

function isDirectory(candidate: string): boolean {
    try {
        return fs.statSync(candidate).isDirectory()
    } catch {
        return false
    }
}

function isInside(child: string, parent: string): boolean {
    const relative = path.relative(parent, child)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function unique(values: string[]): string[] {
    return [...new Set(values)]
}
