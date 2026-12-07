/**
 * §9.2 recall-eval run harness: arms, correctness rule, decision rule.
 *
 * Three details are load-bearing and easy to get subtly wrong:
 *
 * - `-ne` on **both** arms. With 12 extensions installed, `pi -e <repo>/log-memory` would load
 *   13 and the comparison would be "one extension vs twelve", not "with vs without".
 * - `cwd` = the question's project, because default scope is cwd-derived (§6). Launching from
 *   the harness' own directory makes most questions out of scope by construction.
 * - Corpus roots and the index are pinned per run. Without `LOGMEM_INDEX_PATH` the treatment arm
 *   would rebuild the *live* index from whichever corpus it was pointed at, destroying it.
 *   The index purposely lives outside `/tmp`: the `pi` on this box is a bwrap wrapper that
 *   mounts `--tmpfs /tmp`, so a `/tmp` index would be invisible to the pre-build and recreated
 *   empty on every one of the 72 runs.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type { EvalQuestion } from './gate.ts'

export type Arm = 'baseline' | 'treatment'

export const ARMS: Arm[] = ['baseline', 'treatment']

/** §9.2 decision rule: 3 samples per question per arm. */
export const DEFAULT_SAMPLES = 3

/** §9.2 hard floor: below this many paired questions nothing can reach significance. */
export const MIN_USABLE_QUESTIONS = 6

/** §9.2 decision threshold, exact two-sided McNemar. */
export const P_THRESHOLD = 0.1

export const DEFAULT_SESSION_DIR = '/tmp/log-memory-eval'

/** `pi` spawns a sandbox and a model call; 4 minutes covers a slow turn without hanging a matrix. */
const DEFAULT_TIMEOUT_MS = 240_000

/** Grace after the kill before the sample is settled anyway, so a wedged child cannot stall the run. */
const KILL_GRACE_MS = 10_000

const STDERR_LIMIT = 4000

export const DEFAULT_EXTENSION_PATH = path.join(repoRoot(), 'log-memory')

export interface SampleResult {
    question: string
    arm: 'baseline' | 'treatment'
    sample: number
    answer: string
    /** Every `required` present case-insensitively. */
    requiredFound: boolean
    /** Any `forbidden` present — makes the sample incorrect. */
    forbiddenFound: boolean
    correct: boolean
    elapsedMs: number
    exitCode: number
    error?: string
}

export interface QuestionScore {
    id: string
    /** Correct samples summed over the arms that ran (0..arms*samples). */
    correct: number
    wrong: number
    /**
     * §9.2's per-question verdict: passed the mechanical gate **and** the
     * baseline-fails warm-up. Only a gated question can be usable.
     */
    gated: boolean
    /** Correct by majority of 3. */
    baseline: boolean | null // null when the arm did not run
    treatment: boolean | null
}

/**
 * A question as the run sees it: the gate's shape plus the verdict §9.2 requires the question
 * to carry. `gated` is true only when the question passed both the mechanical gate and the
 * baseline-fails warm-up; absent means "never graded", which is **not** the same statement as
 * "graded and uninformative".
 */
export type RunQuestion = EvalQuestion & { gated?: boolean }

export interface EvalReport {
    scores: QuestionScore[]
    /** b = baseline-only correct, c = treatment-only correct over the paired usable questions. */
    discordant: { baselineOnly: number; treatmentOnly: number }
    /** Exact two-sided McNemar p, or null when < 6 usable questions. */
    p: number | null
    verdict: 'treatment-better' | 'no-evidence' | 'baseline-better' | 'eval-infeasible'
    usableQuestions: number
    samples: SampleResult[]
}

export interface ArmCommand {
    command: string
    args: string[]
    cwd: string
    env: Record<string, string>
}

/**
 * §9.2 correctness rule: every `required` present (case-insensitive) **and** no `forbidden`
 * present. Plain substring matching on the lowercased answer — `c++`, `a*b` and `--session-dir`
 * are literals here, not patterns.
 */
export function judgeAnswer(
    answer: string,
    q: EvalQuestion
): { requiredFound: boolean; forbiddenFound: boolean; correct: boolean } {
    const haystack = answer.toLowerCase()
    const requiredFound = q.required.every(fact => haystack.includes(fact.toLowerCase()))
    const forbiddenFound = (q.forbidden ?? []).some(fact =>
        haystack.includes(fact.toLowerCase())
    )
    return { requiredFound, forbiddenFound, correct: requiredFound && !forbiddenFound }
}

/**
 * Exact two-sided McNemar over `b`/`c` discordant pairs:
 * `p = min(1, 2 * Σ_{i=0}^{min(b,c)} C(b+c, i) / 2^(b+c))`, and `p = 1` when `b + c === 0`.
 *
 * The chi-square approximation is not good enough at the sizes this eval can reach: at
 * b+c = 5 it gives 0.025 where the exact value is 0.0625, i.e. it would call a 5-pair run
 * significant at a threshold the exact test does not.
 */
export function mcnemarExact(b: number, c: number): number {
    assertCount(b, 'b')
    assertCount(c, 'c')
    const discordant = b + c
    if (discordant === 0) return 1

    let tail = 0n
    for (let i = 0; i <= Math.min(b, c); i++) tail += binomial(discordant, i)

    // Kept as a rational until the last step so small counts (the only ones reachable here)
    // divide exactly: 5-0 lands on 0.0625, not 0.06250000000000001.
    const numerator = 2n * tail
    const denominator = 1n << BigInt(discordant)
    const divisor = greatestCommonDivisor(numerator, denominator)
    const reduced = [numerator / divisor, denominator / divisor]
    const p =
        reduced[1] <= 1n << 60n
            ? Number(reduced[0]) / Number(reduced[1])
            : Number((reduced[0] * 10n ** 18n) / reduced[1]) / 1e18
    return Math.min(1, p)
}

/**
 * §9.2 arms. Everything that is not the extension path is identical between the two sides, so
 * the only difference a run can see is whether log-memory is loaded.
 */
export function buildArmCommand(input: {
    arm: Arm
    question: EvalQuestion
    extensionPath: string
    sessionDir: string
    corpusRoots?: string[]
}): ArmCommand {
    const [sessions, subagents] = splitCorpusRoots(
        (input.corpusRoots ?? defaultCorpusRoots()).map(root => path.resolve(root))
    )
    const sessionDir = path.resolve(input.sessionDir)

    const args = ['--print', '-ne']
    if (input.arm === 'treatment') args.push('-e', path.resolve(input.extensionPath))
    // `--` ends option parsing: the prompt is a message, never a flag and never a shell word.
    args.push('--session-dir', sessionDir, '--', input.question.prompt)

    return {
        command: 'pi',
        args,
        cwd: path.resolve(input.question.project),
        env: {
            LOGMEM_SESSIONS_DIR: sessions,
            LOGMEM_SUBAGENTS_DIR: subagents,
            LOGMEM_INDEX_PATH: evalIndexPath(),
            PI_LOG_MEMORY_CORPUS_ROOTS: [sessions, subagents].join(path.delimiter),
        },
    }
}

/** §9.2 decision rule: majority per question, then exact McNemar on the paired outcomes. */
export function scoreRun(samples: SampleResult[], questions: RunQuestion[]): EvalReport {
    const scores: QuestionScore[] = questions.map(q => {
        const forQuestion = samples.filter(s => s.question === q.id)
        const correct = forQuestion.filter(s => s.correct).length
        return {
            id: q.id,
            correct,
            wrong: forQuestion.length - correct,
            gated: q.gated === true,
            baseline: majority(forQuestion.filter(s => s.arm === 'baseline')),
            treatment: majority(forQuestion.filter(s => s.arm === 'treatment')),
        }
    })

    let baselineOnly = 0
    let treatmentOnly = 0
    let usable = 0
    for (const score of scores) {
        // The §9.2 floor is "questions that passed the gate and the warm-up **and** were
        // graded in both arms", not "questions that were run": a set the baseline already
        // answers produces zero discordant pairs and would otherwise read "no evidence"
        // where the spec demands "eval infeasible".
        if (!score.gated) continue
        if (score.baseline === null || score.treatment === null) continue
        usable += 1
        if (score.baseline && !score.treatment) baselineOnly += 1
        if (score.treatment && !score.baseline) treatmentOnly += 1
    }

    const report: EvalReport = {
        scores,
        discordant: { baselineOnly, treatmentOnly },
        p: null,
        verdict: 'eval-infeasible',
        usableQuestions: usable,
        samples,
    }

    // Below the floor the run is not performed: "eval infeasible on this corpus", not "no
    // evidence the tools help". That is what keeps the gate honest — shrinking the question
    // set is allowed, loosening the gate is not.
    if (usable < MIN_USABLE_QUESTIONS) return report

    report.p = mcnemarExact(baselineOnly, treatmentOnly)
    if (report.p > P_THRESHOLD) report.verdict = 'no-evidence'
    else report.verdict = treatmentOnly > baselineOnly ? 'treatment-better' : 'baseline-better'
    return report
}

/**
 * Runs the matrix serially — each sample is a model call inside a sandbox, so parallel runs
 * would contend for both. A crashed or timed-out run is an incorrect sample, never a skipped
 * one: dropping it would silently un-pair the question and flatter whichever arm failed.
 */
export async function runEval(opts: {
    questions: RunQuestion[]
    extensionPath: string
    sessionDir?: string
    samples?: number
    dryRun?: boolean
    onSample?: (s: SampleResult) => void
}): Promise<EvalReport> {
    const samples = opts.samples ?? DEFAULT_SAMPLES
    const sessionDir = opts.sessionDir ?? DEFAULT_SESSION_DIR
    const timeoutMs = resolveTimeoutMs()
    const taken: SampleResult[] = []

    for (const question of opts.questions) {
        for (const arm of ARMS) {
            for (let index = 0; index < samples; index++) {
                const command = buildArmCommand({
                    arm,
                    question,
                    extensionPath: opts.extensionPath,
                    sessionDir,
                })
                if (opts.dryRun) {
                    console.log(describeSample(arm, question.id, index, samples, command))
                    continue
                }
                const result = await takeSample(question, arm, index, command, timeoutMs)
                taken.push(result)
                opts.onSample?.(result)
            }
        }
    }

    if (opts.dryRun) return emptyReport()
    return scoreRun(taken, opts.questions)
}

/**
 * §9.2 precondition: fixed prompt overhead, measured separately from the graded run. One
 * empty-prompt sample per arm; the delta is what log-memory's injection itself costs.
 */
export async function measurePromptOverhead(opts: {
    extensionPath: string
    sessionDir?: string
    corpusRoots?: string[]
    cwd?: string
}): Promise<{
    baselineMs: number
    treatmentMs: number
    overheadMs: number
    samples: SampleResult[]
}> {
    const sessionDir = opts.sessionDir ?? DEFAULT_SESSION_DIR
    const timeoutMs = resolveTimeoutMs()
    // An empty message, so the run measures startup plus a minimal model turn per arm.
    const probe: EvalQuestion = {
        id: 'prompt-overhead',
        topic: 'fixed prompt overhead',
        project: opts.cwd ?? process.cwd(),
        prompt: '',
        required: [],
    }

    const samples: SampleResult[] = []
    for (const arm of ARMS) {
        const command = buildArmCommand({
            arm,
            question: probe,
            extensionPath: opts.extensionPath,
            sessionDir,
            corpusRoots: opts.corpusRoots,
        })
        samples.push(await takeSample(probe, arm, 0, command, timeoutMs))
    }

    const [baseline, treatment] = samples
    return {
        baselineMs: baseline.elapsedMs,
        treatmentMs: treatment.elapsedMs,
        overheadMs: treatment.elapsedMs - baseline.elapsedMs,
        samples,
    }
}

/** Plain-text results table; the JSON report is the `--out` deliverable. */
export function formatResultsTable(report: EvalReport): string {
    const rows: string[][] = [['question', 'baseline', 'treatment', 'discordance']]
    for (const score of report.scores) {
        rows.push([
            score.id,
            mark(score.baseline),
            mark(score.treatment),
            discordanceLabel(score),
        ])
    }

    const widths = rows[0].map((_, column) => Math.max(...rows.map(row => row[column].length)))
    const lines = rows.map(row =>
        row
            .map((cell, column) => cell.padEnd(widths[column]))
            .join('  ')
            .trimEnd()
    )
    // A rule under the header keeps the ✓/✗ columns readable without box drawing.
    lines.splice(1, 0, widths.map(width => '-'.repeat(width)).join('  '))

    lines.push(
        '',
        `samples      : ${report.samples.length}`,
        `usable pairs : ${report.usableQuestions}`,
        `discordant   : baseline-only ${report.discordant.baselineOnly}, ` +
            `treatment-only ${report.discordant.treatmentOnly}`,
        `p (exact)    : ${report.p === null ? 'n/a' : report.p}`,
        `verdict      : ${report.verdict}`
    )
    return lines.join('\n')
}

/** Loads a `questions.json`; the shape here is the gate's acceptance contract. */
export function loadQuestions(file: string): RunQuestion[] {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    const list = Array.isArray(raw)
        ? raw
        : ((raw as { questions?: unknown } | null)?.questions ?? undefined)
    if (!Array.isArray(list)) throw new Error(`${file}: expected an array of questions`)

    const seen = new Set<string>()
    return list.map((entry, index) => validateQuestion(entry, index, file, seen))
}

/** Committed fixture corpus: the arms never read the live corpus. */
export function defaultCorpusRoots(): string[] {
    const testdata = path.join(repoRoot(), 'log-memory', 'testdata')
    return [path.join(testdata, 'sessions'), path.join(testdata, 'subagents')]
}

/**
 * `~/.pi/agent/log-memory-eval/index.db` — deliberately a *different* file from the live
 * `log-memory/index.db`, and deliberately not under `/tmp`, which the sandbox masks with a
 * fresh tmpfs per run.
 */
export function evalIndexPath(): string {
    const override = process.env.LOGMEM_EVAL_INDEX_PATH
    if (override) return path.resolve(override)
    return path.join(agentDir(), 'log-memory-eval', 'index.db')
}

interface SpawnResult {
    answer: string
    exitCode: number
    elapsedMs: number
    error?: string
}

async function takeSample(
    question: EvalQuestion,
    arm: Arm,
    index: number,
    command: ArmCommand,
    timeoutMs: number
): Promise<SampleResult> {
    const result = await spawnArm(command, timeoutMs)
    const judged = judgeAnswer(result.answer, question)
    return {
        question: question.id,
        arm,
        sample: index,
        answer: result.answer,
        requiredFound: judged.requiredFound,
        forbiddenFound: judged.forbiddenFound,
        correct: judged.correct,
        elapsedMs: result.elapsedMs,
        exitCode: result.exitCode,
        ...(result.error === undefined ? {} : { error: result.error }),
    }
}

function spawnArm(command: ArmCommand, timeoutMs: number): Promise<SpawnResult> {
    return new Promise(resolve => {
        const startedAt = Date.now()
        const child = spawn(command.command, command.args, {
            cwd: command.cwd,
            env: { ...process.env, ...command.env },
            stdio: ['ignore', 'pipe', 'pipe'],
            // Own process group, so a timeout kills the sandbox wrapper *and* pi under it.
            detached: process.platform !== 'win32',
        })

        let stdout = ''
        let stderr = ''
        let timedOut = false
        let settled = false
        let escalation: ReturnType<typeof setTimeout> | undefined

        const finish = (exitCode: number, error?: string): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (escalation !== undefined) clearTimeout(escalation)
            resolve({
                answer: stdout.trim(),
                exitCode,
                elapsedMs: Date.now() - startedAt,
                ...(error === undefined ? {} : { error }),
            })
        }

        const timer = setTimeout(() => {
            timedOut = true
            killGroup(child)
            escalation = setTimeout(
                () =>
                    finish(
                        -1,
                        `timed out after ${timeoutMs}ms and would not exit${stderrTail(stderr)}`
                    ),
                KILL_GRACE_MS
            )
        }, timeoutMs)

        child.stdout?.setEncoding('utf8')
        child.stderr?.setEncoding('utf8')
        child.stdout?.on('data', (chunk: string) => {
            stdout += chunk
        })
        child.stderr?.on('data', (chunk: string) => {
            stderr += chunk
        })

        child.on('error', error => finish(-1, `spawn failed: ${reason(error)}`))
        child.on('close', code => {
            const detail = stderrTail(stderr)
            if (timedOut) return finish(-1, `timed out after ${timeoutMs}ms${detail}`)
            if (code === null) return finish(-1, `killed by a signal${detail}`)
            if (code !== 0) return finish(code, `exit ${code}${detail}`)
            return finish(code)
        })
    })
}

function killGroup(child: ChildProcess): void {
    if (child.pid === undefined) return
    try {
        if (process.platform === 'win32') child.kill('SIGKILL')
        else process.kill(-child.pid, 'SIGKILL')
    } catch {
        try {
            child.kill('SIGKILL')
        } catch {
            // The process is already gone; the close handler settles the promise.
        }
    }
}

/**
 * "Correct by majority of 3": strictly more correct than incorrect samples. A tie has no
 * majority and is therefore not correct — with an odd sample count that can only happen when
 * samples went missing, which is itself a reason not to credit the arm.
 */
function majority(armSamples: SampleResult[]): boolean | null {
    if (armSamples.length === 0) return null
    const correct = armSamples.filter(s => s.correct).length
    return correct * 2 > armSamples.length
}

function mark(value: boolean | null): string {
    if (value === null) return '-'
    return value ? '✓' : '✗'
}

function discordanceLabel(score: QuestionScore): string {
    // Never counted, whatever the samples say: visible here so a question set that lost its
    // gate is not silently read as a run with no effect.
    if (!score.gated) return 'ungated'
    if (score.baseline === null || score.treatment === null) return 'unpaired'
    if (score.baseline === score.treatment) {
        return score.baseline ? 'agree-correct' : 'agree-wrong'
    }
    return score.baseline ? 'baseline-only' : 'treatment-only'
}

function emptyReport(): EvalReport {
    return {
        scores: [],
        discordant: { baselineOnly: 0, treatmentOnly: 0 },
        p: null,
        verdict: 'eval-infeasible',
        usableQuestions: 0,
        samples: [],
    }
}

function describeSample(
    arm: Arm,
    question: string,
    index: number,
    samples: number,
    command: ArmCommand
): string {
    const rendered = [command.command, ...command.args.map(quoteArg)].join(' ')
    return (
        `dry-run arm=${arm} question=${question} sample=${index + 1}/${samples} ` +
        `cwd=${command.cwd} cmd=${rendered}`
    )
}

/** Display only: the harness itself never passes a command line through a shell. */
function quoteArg(arg: string): string {
    if (arg === '') return "''"
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg
    return `'${arg.replaceAll("'", `'\\''`)}'`
}

function assertCount(value: number, name: string): void {
    if (!Number.isInteger(value) || value < 0) {
        throw new RangeError(`${name} must be a non-negative integer, got ${value}`)
    }
}

function binomial(n: number, k: number): bigint {
    let result = 1n
    for (let i = 1; i <= k; i++) {
        result = (result * BigInt(n - k + i)) / BigInt(i)
    }
    return result
}

function greatestCommonDivisor(a: bigint, b: bigint): bigint {
    let [x, y] = a < b ? [b, a] : [a, b]
    while (y > 0n) [x, y] = [y, x % y]
    return x
}

/** `corpusRoots` is in `LOGMEM_*` order; a single root serves both stores. */
function splitCorpusRoots(roots: string[]): [string, string] {
    if (roots.length === 0) {
        const fallback = defaultCorpusRoots()
        return [fallback[0], fallback[1]]
    }
    const sessions = roots[0]
    return [sessions, roots[1] ?? sessions]
}

/**
 * The repo anchor. `import.meta.url` is rejected by the repo's CommonJS tsconfig, so the root
 * is found by walking up to the directory that holds this file's path — correct for the CLI
 * (argv[1] is run.ts) and for a step-5 driver script run from anywhere inside the repo.
 */
function repoRoot(): string {
    const override = process.env.LOGMEM_EVAL_REPO_ROOT
    if (override) return path.resolve(override)

    const starts = [
        path.dirname(path.resolve(process.argv[1] ?? process.cwd())),
        process.cwd(),
    ]
    for (const start of starts) {
        for (let dir = start; ; dir = path.dirname(dir)) {
            if (fs.existsSync(path.join(dir, 'log-memory', 'eval', 'run.ts'))) return dir
            if (dir === path.dirname(dir)) break
        }
    }
    return process.cwd()
}

function agentDir(): string {
    const override = process.env.PI_CODING_AGENT_DIR
    if (override) return path.resolve(override)
    return path.join(os.homedir(), '.pi', 'agent')
}

function resolveTimeoutMs(): number {
    const fromEnv = Number(process.env.LOGMEM_EVAL_TIMEOUT_MS)
    return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_TIMEOUT_MS
}

function stderrTail(stderr: string): string {
    const trimmed = stderr.trim()
    if (!trimmed) return ''
    const kept =
        trimmed.length > STDERR_LIMIT
            ? `…${trimmed.slice(trimmed.length - STDERR_LIMIT)}`
            : trimmed
    return `: ${kept}`
}

function reason(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

function validateQuestion(
    entry: unknown,
    index: number,
    file: string,
    seen: Set<string>
): RunQuestion {
    const where = `${file}: question ${index}`
    if (typeof entry !== 'object' || entry === null)
        throw new Error(`${where} is not an object`)
    const raw = entry as Record<string, unknown>

    const id = requireString(raw.id, `${where}: id`)
    if (seen.has(id)) throw new Error(`${where}: duplicate id ${id}`)
    seen.add(id)

    const project = requireString(raw.project, `${where}: project`)
    if (!path.isAbsolute(project)) throw new Error(`${where}: project must be absolute`)

    const required = raw.required
    if (!Array.isArray(required) || required.length === 0) {
        throw new Error(`${where}: required must be a non-empty array`)
    }

    return {
        id,
        topic: typeof raw.topic === 'string' ? raw.topic : '',
        project,
        prompt: requireString(raw.prompt, `${where}: prompt`),
        required: required.map((fact, at) => requireString(fact, `${where}: required[${at}]`)),
        // §9.2: required, not defaulted. A question file without the verdict is the
        // exact state that made the floor decorative — the harness has no proof the
        // gate and the warm-up ran, so it must not accept the question as graded.
        gated: requireBoolean(raw.gated, `${where}: gated`),
        ...(Array.isArray(raw.forbidden)
            ? {
                  forbidden: raw.forbidden.map((fact, at) =>
                      requireString(fact, `${where}: forbidden[${at}]`)
                  ),
              }
            : {}),
    }
}

function requireBoolean(value: unknown, where: string): boolean {
    if (typeof value !== 'boolean') {
        throw new Error(
            `${where} must be a boolean: true only when the question passed both the ` +
                'search gate and the baseline-fails warm-up (§9.2)'
        )
    }
    return value
}

function requireString(value: unknown, where: string): string {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`${where} must be a non-empty string`)
    }
    return value
}

interface CliOptions {
    questions: string
    extension: string
    sessionDir: string
    samples: number
    out?: string
    dryRun: boolean
    overhead: boolean
    help: boolean
}

const USAGE = `usage: node --experimental-strip-types log-memory/eval/run.ts [options]

  --questions <file>   question set (default: log-memory/eval/questions.json)
  --extension <path>   extension loaded by the treatment arm (default: log-memory/)
  --session-dir <dir>  session storage for eval runs (default: ${DEFAULT_SESSION_DIR})
  --samples <n>        samples per question per arm (default: ${DEFAULT_SAMPLES})
  --dry-run            print one line per planned sample and execute nothing
  --overhead           measure fixed prompt overhead: one empty-prompt run per arm
  --out <file>         write the JSON report (never written by default)
  --help`

function parseArgs(argv: string[]): CliOptions {
    const options: CliOptions = {
        questions: path.join(repoRoot(), 'log-memory', 'eval', 'questions.json'),
        extension: DEFAULT_EXTENSION_PATH,
        sessionDir: DEFAULT_SESSION_DIR,
        samples: DEFAULT_SAMPLES,
        dryRun: false,
        overhead: false,
        help: false,
    }

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index]
        const value = (): string => {
            const next = argv[++index]
            if (next === undefined) throw new Error(`${arg} needs a value`)
            return next
        }
        switch (arg) {
            case '--questions':
                options.questions = value()
                break
            case '--extension':
                options.extension = value()
                break
            case '--session-dir':
                options.sessionDir = value()
                break
            case '--samples':
                options.samples = Number(value())
                break
            case '--out':
                options.out = value()
                break
            case '--dry-run':
                options.dryRun = true
                break
            case '--overhead':
                options.overhead = true
                break
            case '--help':
            case '-h':
                options.help = true
                break
            default:
                throw new Error(`unknown argument: ${arg}`)
        }
    }
    return options
}

async function main(argv: string[]): Promise<number> {
    const options = parseArgs(argv)
    if (options.help) {
        console.log(USAGE)
        return 0
    }
    if (!Number.isInteger(options.samples) || options.samples < 1) {
        throw new Error(`--samples must be a positive integer, got ${options.samples}`)
    }

    if (options.overhead) {
        const measured = await measurePromptOverhead({
            extensionPath: options.extension,
            sessionDir: options.sessionDir,
        })
        console.log('prompt overhead (one empty-prompt run per arm)')
        console.log(`  baseline : ${measured.baselineMs} ms`)
        console.log(`  treatment: ${measured.treatmentMs} ms`)
        console.log(`  overhead : ${measured.overheadMs} ms`)
        return 0
    }

    const questions = loadQuestions(options.questions)
    const report = await runEval({
        questions,
        extensionPath: options.extension,
        sessionDir: options.sessionDir,
        samples: options.samples,
        dryRun: options.dryRun,
    })
    if (options.dryRun) return 0

    console.log(formatResultsTable(report))
    if (options.out !== undefined) {
        fs.writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`)
        console.log(`report written to ${options.out}`)
    }
    return 0
}

/** argv[1] is this file — not the test next to it — when Node was handed it directly. */
function invokedDirectly(): boolean {
    const script = process.argv[1]
    if (script === undefined) return false
    const resolved = path.resolve(script)
    if (path.basename(resolved) !== 'run.ts') return false
    return path.dirname(resolved) === path.join(repoRoot(), 'log-memory', 'eval')
}

if (invokedDirectly()) {
    main(process.argv.slice(2)).then(
        code => {
            process.exitCode = code
        },
        error => {
            console.error(`log-memory eval: ${reason(error)}`)
            process.exitCode = 1
        }
    )
}
