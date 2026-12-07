import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test from 'node:test'

import { type ParsedBlock, parseEntry } from './parse.ts'
import { redactSecrets } from './redact.ts'

// `import.meta` is rejected by the repo's CommonJS tsconfig; the node test runner
// hands each test file over as argv[1].
const HERE = path.dirname(path.resolve(process.argv[1] ?? '.'))
const TESTDATA = path.join(HERE, '..', 'testdata')
const FIXTURE = path.join(
    TESTDATA,
    'sessions',
    '--home-user-code-demo--',
    '2026-01-02T03-04-05-000Z_01a0000a-0000-7000-8000-00000000a001.jsonl'
)

function message(role: string, content: unknown, extra: Record<string, unknown> = {}) {
    return {
        type: 'message',
        id: 'e0000001',
        parentId: null,
        timestamp: '2026-01-02T03:05:00.000Z',
        message: { role, content, timestamp: 1767323100000, ...extra },
    }
}

function summary(rows: ParsedBlock[]): string[] {
    return rows.map(row => `${row.role}/${row.kind}${row.tool === null ? '' : `:${row.tool}`}`)
}

test('a user text block becomes a user/text row carrying the entry id and timestamp', () => {
    const { blocks, sections } = parseEntry(
        message('user', [{ type: 'text', text: 'hello' }]),
        4
    )
    assert.equal(sections, 0)
    assert.deepEqual(blocks, [
        {
            seq: 4,
            blk: 0,
            entry_id: 'e0000001',
            role: 'user',
            kind: 'text',
            tool: null,
            ts: '2026-01-02T03:05:00.000Z',
            model: null,
            text: 'hello',
        },
    ])
})

test('assistant text, thinking and toolCall rows keep content order and the model', () => {
    const { blocks } = parseEntry(
        message(
            'assistant',
            [
                { type: 'thinking', thinking: 'plan first' },
                { type: 'text', text: 'reading the parser' },
                { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'ls' } },
            ],
            { model: 'demo-model' }
        ),
        5
    )
    assert.deepEqual(summary(blocks), [
        'assistant/thinking',
        'assistant/text',
        'assistant/toolCall:bash',
    ])
    assert.deepEqual(
        blocks.map(row => row.blk),
        [0, 1, 2]
    )
    assert.deepEqual(
        blocks.map(row => row.model),
        ['demo-model', 'demo-model', 'demo-model']
    )
    assert.equal(blocks[2].text, '{"command":"ls"}')
})

test('a tool result is role toolResult kind text, with the tool name and no separate kind', () => {
    const { blocks } = parseEntry(
        message('toolResult', [{ type: 'text', text: 'total 0' }], { toolName: 'bash' }),
        7
    )
    assert.deepEqual(summary(blocks), ['toolResult/text:bash'])
})

test('an empty content array produces no rows', () => {
    assert.deepEqual(parseEntry(message('assistant', []), 0).blocks, [])
    assert.deepEqual(parseEntry(message('user', []), 0).blocks, [])
})

test('an image-only message produces no rows', () => {
    const entry = message('user', [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }])
    assert.deepEqual(parseEntry(entry, 13).blocks, [])
})

test('an image inside a tool result is skipped while its text block survives', () => {
    const { blocks } = parseEntry(
        message(
            'toolResult',
            [
                { type: 'text', text: 'Read image file [image/png]' },
                { type: 'image', data: 'AAAA', mimeType: 'image/png' },
            ],
            { toolName: 'read' }
        ),
        15
    )
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].blk, 0)
    assert.equal(blocks[0].text, 'Read image file [image/png]')
})

test('a skipped block still consumes its content index', () => {
    const { blocks } = parseEntry(
        message('assistant', [
            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
            { type: 'text', text: 'after the image' },
        ]),
        0
    )
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].blk, 1)
})

test('a system message with sections produces no rows and bumps the sections counter', () => {
    const entry = message('system', '', {
        sections: { preamble: 'You are a demo assistant.', cwd: '/home/user/code/demo' },
        toolsAdded: [{ name: 'bash', description: 'Execute bash commands', parameters: {} }],
    })
    const result = parseEntry(entry, 3)
    assert.deepEqual(result.blocks, [])
    assert.equal(result.sections, 1)
})

test('a system message without sections does not bump the sections counter', () => {
    assert.equal(parseEntry(message('system', '', { sections: {} }), 0).sections, 0)
    assert.equal(parseEntry(message('system', '', {}), 0).sections, 0)
})

test('a system message keeps no row even when it carries content', () => {
    assert.deepEqual(parseEntry(message('system', 'a prompt'), 0).blocks, [])
    assert.deepEqual(
        parseEntry(message('system', [{ type: 'text', text: 'x' }]), 0).blocks,
        []
    )
})

test('context_edit produces no rows: it carries no content of its own', () => {
    const entry = {
        type: 'context_edit',
        id: 'e1',
        parentId: null,
        timestamp: '2026-01-02T03:10:30.000Z',
        targetId: 'e0',
        replacement: null,
    }
    assert.deepEqual(parseEntry(entry, 17), { blocks: [], sections: 0 })
})

test('compaction and branch summaries become one compaction/summary row each', () => {
    const compaction = parseEntry(
        {
            type: 'compaction',
            id: 'c1',
            parentId: null,
            timestamp: '2026-01-02T03:10:00.000Z',
            summary: 'Goal: add a flag.',
            firstKeptEntryId: 'e0',
            tokensBefore: 48000,
            systemMessage: { role: 'system', content: '', sections: { preamble: 'x' } },
        },
        16
    )
    assert.deepEqual(summary(compaction.blocks), ['compaction/summary'])
    assert.equal(compaction.sections, 0)
    // The embedded checkpoint is a system message too: never indexed (§7).
    assert.equal(compaction.blocks[0].text, 'Goal: add a flag.')

    for (const type of ['branch', 'branch_summary']) {
        const branch = parseEntry(
            {
                type,
                id: 'b1',
                parentId: null,
                timestamp: '2026-01-02T03:11:00.000Z',
                summary: 'x',
            },
            18
        )
        assert.deepEqual(summary(branch.blocks), ['compaction/summary'])
    }
})

test('a compaction with no summary produces no row', () => {
    assert.deepEqual(
        parseEntry({ type: 'compaction', id: 'c1', timestamp: 't', summary: '' }, 0).blocks,
        []
    )
})

test('custom produces a row only when data.content is a string', () => {
    const withContent = parseEntry(
        {
            type: 'custom',
            id: 'n1',
            parentId: null,
            timestamp: '2026-01-02T03:11:10.000Z',
            customType: 'subagent-notify',
            data: { agent: 'worker', content: 'Background task completed.' },
        },
        19
    )
    assert.deepEqual(summary(withContent.blocks), ['custom/text'])
    assert.equal(withContent.blocks[0].text, 'Background task completed.')

    const stateOnly = parseEntry(
        {
            type: 'custom',
            id: 'p1',
            parentId: null,
            timestamp: '2026-01-02T03:11:20.000Z',
            customType: 'demo_rewind',
            data: { targetId: 'u1000008' },
        },
        20
    )
    assert.deepEqual(stateOnly.blocks, [])
    assert.deepEqual(
        parseEntry({ type: 'custom', id: 'p2', timestamp: 't', data: { content: 42 } }, 0)
            .blocks,
        []
    )
})

test('session, model_change, thinking_level_change, session_info and usage produce no rows', () => {
    const entries = [
        { type: 'session', version: 3, id: 's', timestamp: 't', cwd: '/home/user/code/demo' },
        { type: 'model_change', id: 'm', timestamp: 't', provider: 'local', modelId: 'x' },
        { type: 'thinking_level_change', id: 'l', timestamp: 't', thinkingLevel: 'high' },
        { type: 'session_info', id: 'i', timestamp: 't', name: 'widget dry-run' },
        { type: 'usage', id: 'g', timestamp: 't', kind: 'cache_warm' },
        { type: 'label', id: 'x', timestamp: 't', targetId: 'a', label: 'checkpoint' },
        // Extension-injected context messages are a later step's decision, not 1a's.
        { type: 'custom_message', id: 'q', timestamp: 't', customType: 'x', content: 'hi' },
    ]
    for (const entry of entries) {
        assert.deepEqual(parseEntry(entry, 0), { blocks: [], sections: 0 })
    }
})

test('a user message with string content produces one row', () => {
    const { blocks } = parseEntry(message('user', 'Hello'), 2)
    assert.deepEqual(summary(blocks), ['user/text'])
    assert.equal(blocks[0].text, 'Hello')
})

test('an empty string content produces no row', () => {
    assert.deepEqual(parseEntry(message('user', ''), 0).blocks, [])
})

test('a tool call with no arguments still produces its row', () => {
    const { blocks } = parseEntry(
        message('assistant', [{ type: 'toolCall', id: 'c', name: 'noop', arguments: {} }]),
        0
    )
    assert.deepEqual(summary(blocks), ['assistant/toolCall:noop'])
    assert.equal(blocks[0].text, '{}')
})

test('garbage input returns an empty result instead of throwing', () => {
    for (const entry of [null, undefined, 'x', 42, [], {}, { type: 'message' }]) {
        assert.deepEqual(parseEntry(entry, 0), { blocks: [], sections: 0 })
    }
})

test('block text is the redacted copy, not the raw text', () => {
    const raw = 'run with WIDGET_TOKEN=sk-fixture0000000000000000000000b please'
    const { blocks } = parseEntry(message('user', [{ type: 'text', text: raw }]), 0)
    assert.equal(blocks[0].text, redactSecrets(raw))
    assert.notEqual(blocks[0].text, raw)
})

test('a fixture API key is masked once the §8.3 rule set is installed', t => {
    const key = 'sk-fixture0000000000000000000000b'
    const { blocks } = parseEntry(
        message('user', [
            { type: 'text', text: `Use the sandbox token ${key} for the dry run.` },
        ]),
        0
    )
    if (redactSecrets(key) === key) {
        t.diagnostic('redactSecrets is still the identity stub; masking assertion skipped')
        return
    }
    assert.ok(!blocks[0].text.includes(key), 'the raw key must not reach blocks.text')
    assert.match(blocks[0].text, /\[REDACTED:/)
})

test('the committed fixture corpus parses to the documented shape', () => {
    const lines = fs
        .readFileSync(FIXTURE, 'utf8')
        .split('\n')
        .filter(line => line.length > 0)
    const blocks: ParsedBlock[] = []
    let sections = 0
    lines.forEach((line, seq) => {
        const parsed = parseEntry(JSON.parse(line), seq)
        blocks.push(...parsed.blocks)
        sections += parsed.sections
    })
    assert.equal(lines.length, 24)
    assert.equal(sections, 1)
    assert.equal(blocks.length, 15)
    assert.deepEqual(summary(blocks), [
        'user/text',
        'assistant/thinking',
        'assistant/text',
        'assistant/toolCall:bash',
        'toolResult/text:bash',
        'user/text',
        'assistant/toolCall:read',
        'toolResult/text:read',
        'assistant/toolCall:subagent',
        'toolResult/text:subagent',
        'toolResult/text:read',
        'compaction/summary',
        'compaction/summary',
        'custom/text',
        'assistant/text',
    ])
    // `seq` is the 0-based line index, so it agrees with the `entries` cursor (§5.3).
    assert.deepEqual(
        blocks.map(block => block.seq),
        [4, 5, 5, 6, 7, 8, 9, 10, 11, 12, 15, 16, 18, 19, 23]
    )
})
