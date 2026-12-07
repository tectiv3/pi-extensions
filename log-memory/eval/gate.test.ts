import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import test from 'node:test'

import * as gate from './gate.ts'
import { type EvalQuestion, findCorpusRoots, gateQuestion, isDistinctiveFact } from './gate.ts'

function tempRoot(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'log-memory-gate-'))
}

function write(file: string, content: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
}

function question(project: string, required: string[]): EvalQuestion {
    return { id: 'q', topic: 'test topic', project, prompt: 'prompt', required }
}

function makeProject(root: string): string {
    const project = path.join(root, 'project')
    fs.mkdirSync(project, { recursive: true })
    return project
}

/** Hidden memories are the regression this rule exists for: plain `rg` never sees them. */
test('rule 1 catches a fact in a hidden .serena/memories file', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        write(
            path.join(project, '.serena', 'memories', 'risen.md'),
            'GPU ceiling is 240W when both agents run\n'
        )

        const result = await gateQuestion(question(project, ['240W']), { corpusRoots: [] })

        assert.equal(result.pass, false)
        assert.deepEqual(result.nonDistinctive, [])
        assert.equal(result.leaks.length, 1)
        assert.equal(result.leaks[0].fact, '240W')
        assert.equal(result.leaks[0].hits, 1)
        assert.match(result.leaks[0].firstMatch ?? '', /240W/)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('rule 1 ignores a fact that lives only under a corpus root inside the project', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        const corpus = path.join(project, '.pi', 'agent', 'sessions')
        write(path.join(corpus, 'session.jsonl'), 'vast-pearl was installed\n')

        const result = await gateQuestion(question(project, ['vast-pearl']), {
            corpusRoots: [corpus],
        })

        assert.equal(result.pass, true)
        assert.deepEqual(result.leaks, [])
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('rule 1 ignores a corpus root outside the project', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        const corpus = path.join(root, 'corpus', 'sessions')
        write(path.join(project, 'notes.md'), 'nothing interesting\n')
        write(path.join(corpus, 'session.jsonl'), 'vast-pearl was installed\n')

        const result = await gateQuestion(question(project, ['vast-pearl']), {
            corpusRoots: [corpus],
        })

        assert.equal(result.pass, true)
        assert.deepEqual(result.leaks, [])
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('rule 1 ignores .git and node_modules', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        write(path.join(project, '.git', 'config'), 'model = SHGP31\n')
        write(path.join(project, 'node_modules', 'pkg', 'index.js'), 'SHGP31\n')
        write(path.join(project, 'src', 'app.ts'), 'export const x = 1\n')

        const result = await gateQuestion(question(project, ['SHGP31']), { corpusRoots: [] })

        assert.equal(result.pass, true)
        assert.deepEqual(result.leaks, [])
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('rule 1 is case-insensitive', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        write(path.join(project, '.serena', 'memories', 'box.md'), 'drive is shgp31\n')

        const result = await gateQuestion(question(project, ['SHGP31']), { corpusRoots: [] })

        assert.equal(result.pass, false)
        assert.equal(result.leaks[0].hits, 1)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('a fact written only into docs/plans does not fail the gate', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        // The §9.2 pool table lists the literals it gates, so the spec file is a hit for
        // every candidate. Measured before the exclusion: q5_k_m and vast-pearl
        // first-matched docs/plans/log-memory-spec.md in this very repo.
        write(
            path.join(project, 'docs', 'plans', 'log-memory-spec.md'),
            '| quant that was not picked up | q5_k_m | pass |\n| vast-pearl install | vast-pearl | fail (1) |\n'
        )
        write(path.join(project, 'src', 'app.ts'), 'export const x = 1\n')

        const result = await gateQuestion(question(project, ['q5_k_m', 'vast-pearl']), {
            corpusRoots: [],
        })

        assert.equal(result.pass, true)
        assert.deepEqual(result.leaks, [])
        assert.deepEqual(result.nonDistinctive, [])
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('the docs/plans exclusion does not blind the gate to the rest of the tree', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        write(path.join(project, 'docs', 'plans', 'spec.md'), 'q5_k_m is a candidate\n')
        write(path.join(project, 'src', 'quant.ts'), "export const quant = 'q5_k_m'\n")

        const result = await gateQuestion(question(project, ['q5_k_m']), { corpusRoots: [] })

        assert.equal(result.pass, false)
        assert.equal(result.leaks.length, 1)
        assert.equal(result.leaks[0].fact, 'q5_k_m')
        assert.match(result.leaks[0].firstMatch ?? '', /src\/quant\.ts/)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('the docs/plans exclusion is nested and reproduced by the Node fallback', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        write(path.join(project, 'a', 'docs', 'plans', 'b', 'spec.md'), 'xterm-ghostty\n')

        const viaNode = await gateQuestion(question(project, ['xterm-ghostty']), {
            rgPath: path.join(root, 'no-such-rg'),
            corpusRoots: [],
        })
        assert.equal(gate.lastGateBackend, 'node')
        assert.equal(viaNode.pass, true)
        assert.deepEqual(viaNode.leaks, [])

        const viaRg = await gateQuestion(question(project, ['xterm-ghostty']), {
            corpusRoots: [],
        })
        assert.equal(gate.lastGateBackend, 'rg')
        assert.equal(viaRg.pass, true)

        // Same file with the plans segment renamed must be a hit, so the pass above is the
        // exclusion and not an unreadable or binary file.
        write(path.join(project, 'a', 'docs', 'planz', 'b', 'spec.md'), 'xterm-ghostty\n')
        const nested = await gateQuestion(question(project, ['xterm-ghostty']), {
            corpusRoots: [],
        })
        assert.equal(nested.pass, false)
        assert.match(nested.leaks[0].firstMatch ?? '', /docs\/planz/)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

/**
 * Pins the glob shape rather than the exclusion list: an absolute `!` glob silently excludes
 * nothing in ripgrep, so a corpus root nested deep inside the project is the case that
 * distinguishes a cwd-relative `!**` + separator glob from anything path-containing.
 *
 * Do not write a literal glob with two stars followed by a slash in here: the two stars and the
 * slash close this comment (it happened, and surfaced as a bogus "cannot find name" error).
 */
test('the corpus exclusion globs reach a nested corpus root (cwd-relative, not absolute)', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        const corpus = path.join(project, 'deep', 'agent', 'sessions')
        write(path.join(corpus, 'session.jsonl'), 'the drive is SHGP31\n')
        write(path.join(project, 'src', 'app.ts'), 'export const x = 1\n')

        const result = await gateQuestion(question(project, ['SHGP31']), {
            corpusRoots: [corpus],
        })

        assert.equal(gate.lastGateBackend, 'rg')
        assert.equal(result.pass, true)
        assert.deepEqual(result.leaks, [])
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('rule 1 searches fixed strings, not regexes', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        write(path.join(project, 'build.md'), 'the tool is c++ based\n')
        write(path.join(project, 'other.md'), 'only aXb appears here\n')

        const cxx = await gateQuestion(question(project, ['c++']), { corpusRoots: [] })
        assert.equal(cxx.pass, false)
        assert.equal(cxx.leaks[0].hits, 1)

        // `a.b` as a regex would match `aXb`; as a fixed string it must not.
        const dotted = await gateQuestion(question(project, ['a.b']), { corpusRoots: [] })
        assert.equal(dotted.pass, true)
        assert.deepEqual(dotted.leaks, [])
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('a missing project directory is an error, not a pass', async () => {
    const root = tempRoot()
    try {
        const missing = path.join(root, 'does-not-exist')
        await assert.rejects(
            gateQuestion(question(missing, ['SHGP31']), { corpusRoots: [] }),
            /project directory is missing/
        )

        const file = path.join(root, 'a-file')
        write(file, 'not a directory\n')
        await assert.rejects(
            gateQuestion(question(file, ['SHGP31']), { corpusRoots: [] }),
            /not a directory/
        )
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('the Node fallback reproduces the leak rules when rg is not resolvable', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        const corpus = path.join(project, '.pi', 'agent', 'sessions')
        write(path.join(project, '.serena', 'memories', 'quant.md'), 'picked q5_k_m\n')
        write(path.join(project, 'node_modules', 'pkg', 'index.js'), 'q5_k_m\n')
        write(path.join(corpus, 'session.jsonl'), 'q5_k_m\n')

        const result = await gateQuestion(question(project, ['Q5_K_M']), {
            rgPath: path.join(root, 'no-such-rg'),
            corpusRoots: [corpus],
        })

        assert.equal(gate.lastGateBackend, 'node')
        assert.equal(result.pass, false)
        assert.equal(result.leaks.length, 1)
        assert.equal(result.leaks[0].hits, 1)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('rule 2 accepts identifiers, unit-bearing numbers and multi-word phrases', () => {
    const distinctive = [
        '240W',
        'q5_k_m',
        'xterm-ghostty',
        'unprivileged_userns',
        'vast-pearl',
        'LibreHardwareMonitor',
        'SHGP31',
        '64k',
        '2.3ms',
        '--session-dir',
        'unprivileged userns knob',
    ]
    for (const fact of distinctive) {
        assert.equal(isDistinctiveFact(fact), true, fact)
    }
})

test('rule 2 rejects bare numbers and common reasoning words', () => {
    const nonDistinctive = [
        '240',
        '5',
        '2.3',
        'killed',
        'failed',
        'error',
        'missing',
        'slow',
        'switchbot',
        'Host key verification failed',
        'error code',
        '',
        '   ',
    ]
    for (const fact of nonDistinctive) {
        assert.equal(isDistinctiveFact(fact), false, fact)
    }
})

test('non-distinctive facts fail the gate even with zero hits', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        const result = await gateQuestion(question(project, ['240', 'killed']), {
            corpusRoots: [],
        })

        assert.equal(result.pass, false)
        assert.deepEqual(result.leaks, [])
        assert.deepEqual(result.nonDistinctive, ['240', 'killed'])
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('the pool row SHGP31 fails through the leak rule with the measured count', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        write(
            path.join(project, 'box.md'),
            'SHGP31 is the drive\nother SHGP31 mention\nthird shgp31\n'
        )

        const result = await gateQuestion(question(project, ['SHGP31']), {
            corpusRoots: [],
        })

        assert.equal(result.pass, false)
        assert.deepEqual(result.nonDistinctive, [])
        assert.equal(result.leaks[0].hits, 3)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('the pool row switchbot fails through both the leak and distinctive rules', async () => {
    const root = tempRoot()
    try {
        const project = makeProject(root)
        write(path.join(project, 'hardening.md'), 'switchbot\nswitchbot\n')

        const result = await gateQuestion(question(project, ['switchbot']), {
            corpusRoots: [],
        })

        assert.equal(result.pass, false)
        assert.equal(result.leaks[0].hits, 2)
        assert.deepEqual(result.nonDistinctive, ['switchbot'])
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('findCorpusRoots discovers session stores under the agent home', () => {
    const root = tempRoot()
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR
    const previousCorpusRoots = process.env.PI_LOG_MEMORY_CORPUS_ROOTS
    try {
        const agent = path.join(root, 'agent')
        const sessions = path.join(agent, 'sessions')
        const subagents = path.join(agent, 'subagents')
        write(path.join(sessions, '--home--', 'session.jsonl'), '{}\n')
        write(path.join(subagents, 'run.meta'), '{}\n')
        write(path.join(subagents, 'run.async', 'transcript.jsonl'), '{}\n')
        write(path.join(agent, 'notes', 'readme.md'), 'not session data\n')

        delete process.env.PI_LOG_MEMORY_CORPUS_ROOTS
        process.env.PI_CODING_AGENT_DIR = agent
        assert.deepEqual(findCorpusRoots(), [sessions, subagents])
    } finally {
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir
        if (previousCorpusRoots === undefined) delete process.env.PI_LOG_MEMORY_CORPUS_ROOTS
        else process.env.PI_LOG_MEMORY_CORPUS_ROOTS = previousCorpusRoots
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('findCorpusRoots honours the explicit corpus-root override', () => {
    const root = tempRoot()
    const previous = process.env.PI_LOG_MEMORY_CORPUS_ROOTS
    try {
        const first = path.join(root, 'fixture-corpus')
        const second = path.join(root, 'other-corpus')
        fs.mkdirSync(first, { recursive: true })
        fs.mkdirSync(second, { recursive: true })
        process.env.PI_LOG_MEMORY_CORPUS_ROOTS = [first, second].join(path.delimiter)

        assert.deepEqual(findCorpusRoots(), [first, second])
    } finally {
        if (previous === undefined) delete process.env.PI_LOG_MEMORY_CORPUS_ROOTS
        else process.env.PI_LOG_MEMORY_CORPUS_ROOTS = previous
        fs.rmSync(root, { recursive: true, force: true })
    }
})
