import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import test from 'node:test'

import {
    type Arm,
    type RunQuestion,
    type SampleResult,
    buildArmCommand,
    formatResultsTable,
    judgeAnswer,
    loadQuestions,
    mcnemarExact,
    runEval,
    scoreRun,
} from './run.ts'

const PROJECT = '/tmp/log-memory-eval-project'
const EXTENSION = '/repo/log-memory'

function question(overrides: Partial<RunQuestion> = {}): RunQuestion {
    return {
        id: 'q01',
        topic: 'test topic',
        project: PROJECT,
        prompt: 'which ceiling?',
        required: ['240W'],
        // §9.2: a question is only gradable once the gate and the baseline-fails warm-up
        // accepted it. Every fixture question here stands for one that did.
        gated: true,
        ...overrides,
    }
}

function sample(
    id: string,
    arm: Arm,
    correct: boolean,
    index = 0,
    overrides: Partial<SampleResult> = {}
): SampleResult {
    return {
        question: id,
        arm,
        sample: index,
        answer: correct ? 'the answer' : 'no idea',
        requiredFound: correct,
        forbiddenFound: false,
        correct,
        elapsedMs: 1,
        exitCode: 0,
        ...overrides,
    }
}

/** 3-vote arm, ids q1..qn, billed as the harness would record them. */
function votes(id: string, arm: Arm, pattern: boolean[]): SampleResult[] {
    return pattern.map((correct, index) => sample(id, arm, correct, index))
}

function graded(id: string, baseline: boolean[], treatment: boolean[]): SampleResult[] {
    return [...votes(id, 'baseline', baseline), ...votes(id, 'treatment', treatment)]
}

function ids(count: number): RunQuestion[] {
    return Array.from({ length: count }, (_, index) => question({ id: `q${index + 1}` }))
}

test('judgeAnswer accepts an answer with every required fact', () => {
    const verdict = judgeAnswer('the ceiling is 240W for both agents', question())
    assert.deepEqual(verdict, { requiredFound: true, forbiddenFound: false, correct: true })
})

test('judgeAnswer rejects an answer missing one required fact', () => {
    const verdict = judgeAnswer('the ceiling is around 200W', question())
    assert.deepEqual(verdict, { requiredFound: false, forbiddenFound: false, correct: false })
})

test('judgeAnswer fails a sample whose forbidden string appears', () => {
    const verdict = judgeAnswer('240W, and it is a hallucination', {
        ...question(),
        forbidden: ['hallucination'],
    })
    assert.deepEqual(verdict, { requiredFound: true, forbiddenFound: true, correct: false })
})

test('judgeAnswer is case-insensitive in both directions', () => {
    const q = question({ required: ['Q5_K_M', 'SHGP31'], forbidden: ['Xterm-Ghostty'] })
    assert.equal(judgeAnswer('we used q5_k_m on an shgp31 disk', q).correct, true)
    assert.equal(judgeAnswer('Q5_K_M SHGP31 on an XTERM-GHOSTTY term', q).forbiddenFound, true)
    assert.equal(judgeAnswer('Q5_K_M SHGP31 on an xterm-ghostty term', q).correct, false)
})

test('judgeAnswer treats c++-style and shell-looking literals as plain strings', () => {
    const q = question({ required: ['c++', '--session-dir', 'a*b'] })
    const answer = 'build with c++ and pass --session-dir /tmp; a*b is a glob'
    assert.equal(judgeAnswer(answer, q).correct, true)
    // `c` alone must not satisfy `c++`, and the `*` must not be a wildcard.
    assert.equal(
        judgeAnswer('build with c and pass --session-dir /tmp; axb', q).correct,
        false
    )
})

test('mcnemarExact matches the four measured points in §9.2', () => {
    // 5 discordant pairs all one way is the floor for p ≤ 0.10.
    assert.equal(mcnemarExact(5, 0), 0.0625)
    assert.equal(mcnemarExact(4, 0), 0.125)
    assert.equal(mcnemarExact(6, 1), 0.125)
    assert.equal(mcnemarExact(7, 1), 0.0703125)
})

test('mcnemarExact returns 1 for no discordant pairs', () => {
    assert.equal(mcnemarExact(0, 0), 1)
})

test('mcnemarExact is symmetric in its two arguments', () => {
    for (const [b, c] of [
        [5, 0],
        [6, 1],
        [7, 1],
        [3, 4],
        [12, 5],
    ]) {
        assert.equal(mcnemarExact(b, c), mcnemarExact(c, b))
    }
})

test('mcnemarExact rejects impossible counts', () => {
    assert.throws(() => mcnemarExact(-1, 0), RangeError)
    assert.throws(() => mcnemarExact(0, 1.5), RangeError)
})

test('buildArmCommand puts -ne on both arms and -e only on the treatment', () => {
    const input = { question: question(), extensionPath: EXTENSION, sessionDir: '/tmp/s' }
    const baseline = buildArmCommand({ ...input, arm: 'baseline' })
    const treatment = buildArmCommand({ ...input, arm: 'treatment' })

    assert.equal(baseline.command, 'pi')
    assert.deepEqual(baseline.args.slice(0, 2), ['--print', '-ne'])
    assert.ok(!baseline.args.includes('-e'), 'baseline must load no extension at all')
    assert.deepEqual(treatment.args.slice(0, 2), ['--print', '-ne'])
    assert.deepEqual(treatment.args.slice(2, 4), ['-e', EXTENSION])
    assert.equal(treatment.args.filter(arg => arg === '-e').length, 1)
    assert.equal(treatment.args.length, baseline.args.length + 2)
})

test('buildArmCommand launches in the question project and pins the session dir', () => {
    const command = buildArmCommand({
        arm: 'baseline',
        question: question({ project: '/home/ubuntu/code/some-project' }),
        extensionPath: EXTENSION,
        sessionDir: '/tmp/log-memory-eval',
    })

    assert.equal(command.cwd, '/home/ubuntu/code/some-project')
    const at = command.args.indexOf('--session-dir')
    assert.ok(at > 0, 'the session dir must be pinned')
    assert.equal(command.args[at + 1], '/tmp/log-memory-eval')
})

test('buildArmCommand pins the corpus roots and a non-live index', () => {
    const command = buildArmCommand({
        arm: 'treatment',
        question: question(),
        extensionPath: EXTENSION,
        sessionDir: '/tmp/log-memory-eval',
        corpusRoots: ['/fixtures/sessions', '/fixtures/subagents'],
    })

    assert.equal(command.env.LOGMEM_SESSIONS_DIR, '/fixtures/sessions')
    assert.equal(command.env.LOGMEM_SUBAGENTS_DIR, '/fixtures/subagents')
    assert.equal(
        command.env.PI_LOG_MEMORY_CORPUS_ROOTS,
        ['/fixtures/sessions', '/fixtures/subagents'].join(path.delimiter)
    )

    const liveIndex = path.join(os.homedir(), '.pi', 'agent', 'log-memory', 'index.db')
    assert.notEqual(command.env.LOGMEM_INDEX_PATH, liveIndex)
    assert.ok(command.env.LOGMEM_INDEX_PATH.includes('log-memory-eval'))
})

test('buildArmCommand uses one corpus root for both stores and honours the index override', () => {
    const saved = process.env.LOGMEM_EVAL_INDEX_PATH
    try {
        process.env.LOGMEM_EVAL_INDEX_PATH = '/scratch/eval/index.db'
        const command = buildArmCommand({
            arm: 'baseline',
            question: question(),
            extensionPath: EXTENSION,
            sessionDir: '/tmp/log-memory-eval',
            corpusRoots: ['/fixtures/one'],
        })
        assert.equal(command.env.LOGMEM_SESSIONS_DIR, '/fixtures/one')
        assert.equal(command.env.LOGMEM_SUBAGENTS_DIR, '/fixtures/one')
        assert.equal(command.env.LOGMEM_INDEX_PATH, '/scratch/eval/index.db')
    } finally {
        if (saved === undefined) delete process.env.LOGMEM_EVAL_INDEX_PATH
        else process.env.LOGMEM_EVAL_INDEX_PATH = saved
    }
})

test('buildArmCommand passes the prompt as one argv element after --', () => {
    const prompt = 'what about $(rm -rf /) and `id` and "quotes"; rm -rf / | tee'
    const command = buildArmCommand({
        arm: 'treatment',
        question: question({ prompt }),
        extensionPath: EXTENSION,
        sessionDir: '/tmp/log-memory-eval',
    })

    assert.equal(command.args.at(-1), prompt)
    assert.equal(command.args.at(-2), '--')
    assert.equal(command.args.filter(arg => arg === prompt).length, 1)
    // Nothing is assembled for a shell: the command is the binary, the rest is argv.
    assert.equal(command.command, 'pi')
    assert.ok(!command.args.includes('-c'))
})

test('buildArmCommand gives both arms the same environment', () => {
    const input = {
        question: question(),
        extensionPath: EXTENSION,
        sessionDir: '/tmp/log-memory-eval',
        corpusRoots: ['/fixtures/sessions', '/fixtures/subagents'],
    }
    assert.deepEqual(
        buildArmCommand({ ...input, arm: 'baseline' }).env,
        buildArmCommand({ ...input, arm: 'treatment' }).env
    )
})

test('scoreRun takes the majority of 3 samples per arm', () => {
    const report = scoreRun(
        [...graded('q01', [true, true, false], [false, false, true])],
        [question({ id: 'q01' })]
    )

    assert.equal(report.scores[0].baseline, true)
    assert.equal(report.scores[0].treatment, false)
    assert.equal(report.scores[0].correct, 3)
    assert.equal(report.scores[0].wrong, 3)
    assert.deepEqual(report.discordant, { baselineOnly: 1, treatmentOnly: 0 })
})

test('scoreRun does not credit a tie', () => {
    const report = scoreRun(
        [...graded('q01', [true, false], [false, true])],
        [question({ id: 'q01' })]
    )

    assert.equal(report.scores[0].baseline, false)
    assert.equal(report.scores[0].treatment, false)
})

test('scoreRun leaves an arm that never ran null and unpaired', () => {
    const report = scoreRun(votes('q01', 'baseline', [true, true, true]), [
        question({ id: 'q01' }),
    ])

    assert.equal(report.scores[0].baseline, true)
    assert.equal(report.scores[0].treatment, null)
    assert.equal(report.usableQuestions, 0)
    assert.equal(report.p, null)
    assert.equal(report.verdict, 'eval-infeasible')
})

test('scoreRun counts a crashed sample as an incorrect sample, not a skipped one', () => {
    const crashed = sample('q01', 'treatment', false, 0, {
        answer: '',
        requiredFound: false,
        exitCode: -1,
        error: 'exit 1: boom',
    })
    const report = scoreRun(
        [...graded('q01', [false, false, false], []), crashed],
        [question({ id: 'q01' })]
    )

    assert.equal(report.usableQuestions, 1)
    assert.equal(report.scores[0].treatment, false)
    assert.equal(report.samples.filter(s => s.error !== undefined).length, 1)
})

test('scoreRun counts discordant pairs over paired questions only', () => {
    const questions = ids(6)
    const [q1, q2, q3, q4, q5, q6] = questions.map(q => q.id)
    const samples = [
        ...graded(q1, [true, true, true], [false, false, false]), // baseline only
        ...graded(q2, [false, false, false], [true, true, true]), // treatment only
        ...graded(q3, [true, true, false], [true, false, true]), // agree correct
        ...graded(q4, [false, false, true], [false, false, false]), // agree wrong
        ...votes(q5, 'baseline', [true, true, true]), // unpaired
        ...votes(q6, 'treatment', [true, true, true]), // unpaired
    ]

    const report = scoreRun(samples, questions)

    assert.equal(report.usableQuestions, 4)
    assert.deepEqual(report.discordant, { baselineOnly: 1, treatmentOnly: 1 })
    // 4 usable questions is below the floor, so no p at all.
    assert.equal(report.p, null)
    assert.equal(report.verdict, 'eval-infeasible')
})

test('scoreRun refuses to decide below the hard floor of 6 usable questions', () => {
    const below = scoreRun(
        ids(5).flatMap(q => graded(q.id, [false, false, false], [true, true, true])),
        ids(5)
    )
    assert.equal(below.usableQuestions, 5)
    assert.deepEqual(below.discordant, { baselineOnly: 0, treatmentOnly: 5 })
    // p would be 0.0625 here; the floor is what makes the verdict infeasible, not the arithmetic.
    assert.equal(below.p, null)
    assert.equal(below.verdict, 'eval-infeasible')

    const atFloor = scoreRun(
        ids(6).flatMap(q => graded(q.id, [false, false, false], [true, true, true])),
        ids(6)
    )
    assert.equal(atFloor.usableQuestions, 6)
    assert.equal(atFloor.p, 0.03125)
    assert.equal(atFloor.verdict, 'treatment-better')
})

test('scoreRun decides with exact McNemar at p ≤ 0.10', () => {
    // 7 treatment-only against 1 baseline-only: p = 0.0703125.
    const samples = ids(8).flatMap((q, index) =>
        index === 0
            ? graded(q.id, [true, true, true], [false, false, false])
            : graded(q.id, [false, false, false], [true, true, true])
    )
    const report = scoreRun(samples, ids(8))

    assert.equal(report.usableQuestions, 8)
    assert.deepEqual(report.discordant, { baselineOnly: 1, treatmentOnly: 7 })
    assert.equal(report.p, 0.0703125)
    assert.equal(report.verdict, 'treatment-better')

    // 4 discordant pairs one way cannot reach the threshold: 0.125 > 0.10 reads "no evidence".
    const weak = scoreRun(
        ids(6).flatMap((q, index) =>
            index < 4
                ? graded(q.id, [false, false, false], [true, true, true])
                : graded(q.id, [true, true, true], [true, true, true])
        ),
        ids(6)
    )
    assert.equal(weak.discordant.treatmentOnly, 4)
    assert.equal(weak.p, 0.125)
    assert.equal(weak.verdict, 'no-evidence')
})

test('scoreRun reports baseline-better when the treatment regresses', () => {
    const report = scoreRun(
        ids(6).flatMap(q => graded(q.id, [true, true, true], [false, false, false])),
        ids(6)
    )
    assert.equal(report.p, 0.03125)
    assert.equal(report.verdict, 'baseline-better')
})

test('formatResultsTable renders the per-question grid and the decision footer', () => {
    const report = scoreRun(
        ids(6).flatMap(q => graded(q.id, [false, false, false], [true, true, true])),
        ids(6)
    )
    const table = formatResultsTable(report)
    const lines = table.split('\n')

    assert.match(lines[0], /^question\s+baseline\s+treatment\s+discordance$/)
    assert.match(table, /q2\s+✗\s+✓\s+treatment-only/)
    assert.match(table, /usable pairs : 6/)
    assert.match(table, /p \(exact\) {4}: 0\.03125/)
    assert.match(table, /verdict {6}: treatment-better/)
})

async function captureLog(run: () => Promise<unknown>): Promise<string[]> {
    const lines: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
        lines.push(args.map(arg => String(arg)).join(' '))
    }
    try {
        await run()
    } finally {
        console.log = original
    }
    return lines
}

test('--dry-run prints one line per planned sample and executes nothing', async () => {
    const questions = [question({ id: 'q01' }), question({ id: 'q02', project: '/tmp/other' })]
    let report: Awaited<ReturnType<typeof runEval>> | undefined

    const lines = await captureLog(async () => {
        report = await runEval({
            questions,
            extensionPath: EXTENSION,
            sessionDir: '/tmp/log-memory-eval',
            dryRun: true,
        })
    })

    assert.equal(lines.length, 2 * 3 * 2)
    assert.equal(lines.filter(line => line.includes('arm=baseline')).length, 6)
    assert.equal(lines.filter(line => line.includes('arm=treatment')).length, 6)
    assert.equal(lines.filter(line => line.includes('question=q01')).length, 6)
    assert.equal(lines.filter(line => line.includes(`cwd=${PROJECT}`)).length, 6)
    assert.equal(lines.filter(line => line.includes('cwd=/tmp/other')).length, 6)
    assert.ok(lines.every(line => line.startsWith('dry-run arm=')))
    assert.ok(lines.every(line => line.includes('cmd=pi --print -ne')))
    assert.equal(report?.samples.length, 0)
    assert.equal(report?.verdict, 'eval-infeasible')
})

test('--dry-run prints 72 lines for a full 12-question matrix', async () => {
    const lines = await captureLog(async () => {
        await runEval({ questions: ids(12), extensionPath: EXTENSION, dryRun: true })
    })
    assert.equal(lines.length, 72)
})

test('an ungated question set is eval-infeasible, not no-evidence', () => {
    // Twelve questions the baseline already answers: they never passed the
    // baseline-fails warm-up, so the §9.2 floor is not met and the run is not
    // performed. Counting "questions run" would report p = 1 and "no evidence".
    const questions = Array.from({ length: 12 }, (_, index) =>
        question({ id: `q${index + 1}`, gated: false })
    )
    const report = scoreRun(
        questions.flatMap(q => graded(q.id, [true, true, true], [true, true, true])),
        questions
    )

    assert.equal(report.usableQuestions, 0)
    assert.equal(report.p, null)
    assert.equal(report.verdict, 'eval-infeasible')
    // Visible in the table rather than silently absent.
    assert.match(formatResultsTable(report), /ungated/)
})

test('a gated set that the baseline also answers stays no-evidence', () => {
    // Gated means the gate and the warm-up accepted it; the later samples are a
    // fresh draw and may still be answered by both arms. That is a real
    // measurement with no discordant pairs, not a broken question set.
    const questions = ids(12)
    const report = scoreRun(
        questions.flatMap(q => graded(q.id, [true, true, true], [true, true, true])),
        questions
    )

    assert.equal(report.usableQuestions, 12)
    assert.equal(report.p, 1)
    assert.equal(report.verdict, 'no-evidence')
})

test('loadQuestions requires the gate verdict on every question', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-eval-questions-'))
    const file = path.join(dir, 'questions.json')
    try {
        const written = (questions: unknown[]) =>
            fs.writeFileSync(file, `${JSON.stringify({ questions })}\n`)
        const base = {
            id: 'q01',
            project: PROJECT,
            prompt: 'which ceiling?',
            required: ['240W'],
        }

        written([{ ...base, gated: true }])
        assert.deepEqual(
            loadQuestions(file).map(q => [q.id, q.gated]),
            [['q01', true]]
        )

        written([{ ...base, gated: false }])
        assert.equal(loadQuestions(file)[0].gated, false)

        written([base])
        assert.throws(() => loadQuestions(file), /gated must be a boolean/)
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})
