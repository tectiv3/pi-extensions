/**
 * §7's tripwire, end to end: the injected block must never reach the index.
 *
 * The block is persisted the way the host persists it — inside the system
 * message's `sections` map, with `content` empty — then the real parser and
 * rebuild index it. Reading `parse.ts` and assuming it ignores `sections` would
 * not catch a regression that starts indexing them; this runs the bytes through
 * `rebuildIndex` and `statsText`, which is where such a regression would show.
 */

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'

import { statsText } from '../index.ts'
import { parseEntry } from '../store/parse.ts'
import { rebuildIndex } from '../store/rebuild.ts'
import { scanCorpus } from '../store/scan.ts'
import { scratchIndex, tempDir, useEnv } from '../tools/testkit.ts'
import { type PinRead, createInjection } from './cache.ts'
import { installSection } from './install.ts'
import { PROSE, SECTION_KEY } from './section.ts'

type Handler = (event: unknown, ctx?: unknown) => unknown

function fakePi(): {
    api: Parameters<typeof installSection>[0]
    emit(event: string, payload: unknown, ctx?: unknown): unknown
} {
    const handlers = new Map<string, Handler[]>()
    const api = {
        on(event: string, handler: Handler) {
            const list = handlers.get(event) ?? []
            list.push(handler)
            handlers.set(event, list)
            return () => {}
        },
    } as unknown as Parameters<typeof installSection>[0]
    return {
        api,
        emit(event, payload, ctx) {
            let result: unknown
            for (const handler of handlers.get(event) ?? []) result = handler(payload, ctx)
            return result
        },
    }
}

/** The section exactly as the host would hand it to the request and the session file. */
function injectedSection(): string {
    const pi = fakePi()
    const read: PinRead = {
        source: {
            project: [{ key: 'notes/alpha', firstLine: '# Alpha fact' }],
            global: [{ key: 'reference/pi5', firstLine: '# pi5 fact' }],
        },
        sync: null,
        syncError: null,
    }
    installSection(
        pi.api,
        createInjection(() => read)
    )
    const event: { systemPromptOptions: { sections: Record<string, string> } } = {
        systemPromptOptions: { sections: { preamble: 'You are an expert coding assistant.' } },
    }
    pi.emit('before_agent_start', event, { cwd: '/home/user/code/demo' })
    const section = event.systemPromptOptions.sections[SECTION_KEY]
    assert.ok(section !== undefined)
    return section
}

/** A one-session corpus in the host's own layout, with the block in `sections`. */
function writeSession(
    t: TestContext,
    section: string
): { sessions: string; subagents: string; file: string } {
    const root = tempDir(t, 'logmem-injection-')
    const sessions = path.join(root, 'sessions')
    const project = path.join(sessions, '--home-user-code-demo--')
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(path.join(root, 'subagents'), { recursive: true })

    const timestamp = '2026-01-02T03:04:05.000Z'
    const entries = [
        {
            type: 'session',
            version: 3,
            id: '01a0000a-0000-7000-8000-00000000b001',
            timestamp,
            cwd: '/home/user/code/demo',
        },
        {
            type: 'message',
            id: 's1',
            parentId: null,
            timestamp,
            message: {
                role: 'system',
                content: '',
                sections: {
                    preamble: 'You are an expert coding assistant.',
                    [SECTION_KEY]: section,
                },
                toolsAdded: [{ name: 'bash', description: 'Execute bash commands' }],
                timestamp: Date.parse(timestamp),
            },
        },
        {
            type: 'message',
            id: 'u1',
            parentId: 's1',
            timestamp,
            message: {
                role: 'user',
                content: [{ type: 'text', text: 'Add a --dry-run flag to the widget CLI.' }],
                timestamp: Date.parse(timestamp),
            },
        },
        {
            type: 'message',
            id: 'a1',
            parentId: 'u1',
            timestamp,
            message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'I will inspect the argument parser first.' }],
                timestamp: Date.parse(timestamp),
            },
        },
    ]
    const file = path.join(
        project,
        '2026-01-02T03-04-05-000Z_01a0000a-0000-7000-8000-00000000b001.jsonl'
    )
    fs.writeFileSync(file, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`)
    return { sessions, subagents: path.join(root, 'subagents'), file }
}

test('the injected section is persisted as `sections`, never indexed as a block', t => {
    const section = injectedSection()
    const { sessions, subagents, file } = writeSession(t, section)
    const scratch = scratchIndex(t)
    useEnv(t, { sessions, subagents, indexPath: scratch.indexPath })

    const rebuilt = rebuildIndex(scratch.db, {
        sessionsRoot: sessions,
        subagentsRoot: subagents,
        toplevel: () => null,
    })

    assert.equal(rebuilt.sessions, 1)
    assert.equal(rebuilt.blocks, 2, 'only the user and assistant texts are content')
    assert.equal(rebuilt.sections, 1, 'the system entry is counted, once')

    // The persistence is real: the block is in the file, in `sections`, with no content.
    const first = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[1]) as {
        message: { content: string; sections: Record<string, string> }
    }
    assert.equal(first.message.content, '')
    assert.equal(first.message.sections[SECTION_KEY], section)

    // No block carries any part of the block: prose or pin lines.
    const rows = scratch.db.prepare('select text from blocks').all()
    for (const row of rows) {
        const text = String(row['text'])
        assert.equal(text.includes('Your own past sessions are searchable'), false)
        assert.equal(text.includes('notes/alpha'), false)
        assert.equal(text.includes('reference/pi5'), false)
    }
    const leak = (needle: string): number =>
        Number(
            scratch.db
                .prepare('select count(*) as n from blocks where text like ?')
                .get(`%${needle}%`)?.['n'] ?? 0
        )
    assert.equal(leak('compaction removed'), 0)
    assert.equal(leak('# Alpha fact'), 0)
    // FTS sees what `blocks` sees, so the same text is not searchable either.
    assert.equal(
        Number(
            scratch.db
                .prepare(
                    "select count(*) as n from blocks_fts where blocks_fts match 'compaction'"
                )
                .get()?.['n'] ?? 0
        ),
        0
    )

    // §7's `/log stats` tripwire: one section-bearing entry counted, nothing indexed.
    const stats = statsText(scratch.db)
    assert.ok(stats.includes('system sections 1 (not indexed, §7)'), stats)
    assert.ok(stats.includes('sessions 1, blocks 2, pins 0'), stats)
    assert.equal(stats.includes(PROSE.split('\n')[0]), false)
})

test('the `sections` counter counts entries, not keys in the map', t => {
    const { sessions, subagents } = writeSession(t, injectedSection())

    // The fixture's system message carries two sections before the injection's third.
    // A regression that counted map keys (or indexed them) breaks both numbers.
    const scan = scanCorpus({
        sessionsRoot: sessions,
        subagentsRoot: subagents,
        toplevel: () => null,
    })
    assert.equal(scan.counts.sections, 1)

    const parsed = parseEntry(
        {
            type: 'message',
            message: {
                role: 'system',
                content: '',
                sections: { preamble: 'p', rules: 'r', [SECTION_KEY]: PROSE },
            },
        },
        1
    )
    assert.deepEqual(parsed.blocks, [], 'a system message contributes no content block')
    assert.equal(parsed.sections, 1)
})
