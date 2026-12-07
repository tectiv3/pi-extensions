/**
 * §9.1 "Tools" row for `log_read`: verbatim L2 output, seq 0 = header, clamping
 * with a note, `maxChars`, the ambiguous-prefix candidate list and the corpus-scan
 * fallback when the index has no row.
 */

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import test from 'node:test'

import { logRead } from './read.ts'
import { type Scratch, scratchIndex, seedSession, tempDir, testDeps } from './testkit.ts'

const SECRET = 'sk-fixtureTOKEN0000000000000000000000'

function message(seq: number, role: string, text: string): string {
    return JSON.stringify({
        type: 'message',
        id: `m${seq}`,
        message: { role, content: [{ type: 'text', text }] },
    })
}

function writeSession(
    dir: string,
    file: string,
    id: string,
    extra: string[] = [],
    options: { trailingNewline?: boolean; cwd?: string } = {}
): string {
    const lines = [
        JSON.stringify({
            type: 'session',
            version: 3,
            id,
            timestamp: '2026-01-01T00:00:00.000Z',
            cwd: options.cwd ?? '/repo',
        }),
        ...extra,
    ]
    const target = path.join(dir, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(
        target,
        lines.join('\n') + (options.trailingNewline === false ? '' : '\n')
    )
    return target
}

function deps(
    scratch: Scratch,
    roots: { sessions: string; subagents?: string },
    extra: Record<string, unknown> = {}
) {
    return testDeps({
        db: scratch.db,
        sharedRoot: '/nowhere',
        cwd: '/repo',
        sessionsRoot: roots.sessions,
        subagentsRoot: roots.subagents ?? path.join(roots.sessions, '..', 'subagents'),
        ...extra,
    })
}

test('entries are verbatim, seq 0 is the header, and nothing is redacted', async t => {
    const dir = tempDir(t)
    const file = writeSession(dir, 's/a.jsonl', 'id-a', [
        message(1, 'user', `use the token ${SECRET} for the dry run`),
        message(2, 'assistant', 'acknowledged'),
    ])
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'id-a', path: file, cwd: '/repo' })

    const head = await logRead(deps(scratch, { sessions: dir }), {
        session: 'id-a',
        fromSeq: 0,
        toSeq: 0,
    })
    assert.equal(head.isError, undefined, head.text)
    const lines = head.text.split('\n')
    assert.equal(lines[0], `session id-a (path from index) — ${file}`)
    assert.equal(lines[1], 'entries 0..2, showing 0..0')
    assert.match(lines[2] ?? '', /^0\t\{"type":"session"/)

    const secret = await logRead(deps(scratch, { sessions: dir }), {
        session: 'id-a',
        fromSeq: 1,
        toSeq: 1,
    })
    assert.match(secret.text, new RegExp(`${SECRET} for the dry run`))
})

test('out-of-range seqs are clamped and the clamp is reported', async t => {
    const dir = tempDir(t)
    const file = writeSession(dir, 'b.jsonl', 'id-b', [
        message(1, 'user', 'one'),
        message(2, 'user', 'two'),
    ])
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'id-b', path: file, cwd: '/repo' })

    const result = await logRead(deps(scratch, { sessions: dir }), {
        session: 'id-b',
        fromSeq: -4,
        toSeq: 99,
    })
    assert.equal(result.isError, undefined, result.text)
    assert.match(result.text, /notes: fromSeq -4 clamped to 0; toSeq 99 clamped to 2/)
    assert.match(result.text, /showing 0\.\.2/)

    const beyond = await logRead(deps(scratch, { sessions: dir }), {
        session: 'id-b',
        fromSeq: 50,
        toSeq: 60,
    })
    assert.equal(beyond.isError, undefined, beyond.text)
    assert.match(beyond.text, /notes: fromSeq 50 clamped to 2; toSeq 60 clamped to 2/)
    assert.match(beyond.text, /showing 2\.\.2/)
    assert.match(beyond.text, /^2\t\{"type":"message"/m)

    const reversed = await logRead(deps(scratch, { sessions: dir }), {
        session: 'id-b',
        fromSeq: 2,
        toSeq: 1,
    })
    assert.equal(reversed.isError, true)
    assert.match(reversed.text, /toSeq 1 is before fromSeq 2/)
})

test('maxChars drops whole entries and says how many', async t => {
    const dir = tempDir(t)
    const file = writeSession(
        dir,
        'c.jsonl',
        'id-c',
        Array.from({ length: 20 }, (_, index) => message(index + 1, 'user', 'y'.repeat(200)))
    )
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'id-c', path: file, cwd: '/repo' })

    const result = await logRead(deps(scratch, { sessions: dir }), {
        session: 'id-c',
        fromSeq: 0,
        toSeq: 20,
        maxChars: 500,
    })
    assert.equal(result.isError, undefined, result.text)
    assert.match(result.text, /entries not shown \(maxChars 500\)/)
    const kept = result.text.split('\n').filter(line => /^\d+\t/.test(line))
    assert.ok(kept.length >= 1 && kept.length < 21, String(kept.length))
})

test('a single entry larger than the budget is cut mid-line instead of vanishing', async t => {
    const dir = tempDir(t)
    const file = writeSession(dir, 'd.jsonl', 'id-d', [message(1, 'user', 'z'.repeat(4000))])
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'id-d', path: file, cwd: '/repo' })

    const result = await logRead(deps(scratch, { sessions: dir }), {
        session: 'id-d',
        fromSeq: 1,
        toSeq: 1,
        maxChars: 500,
    })
    assert.match(result.text, /entry 1 truncated mid-line at 500 chars/)
    // The entry was shown, cut short; it is not also counted as dropped.
    assert.doesNotMatch(result.text, /not shown/)
})

test('a unique id prefix resolves and an ambiguous one lists the candidates', async t => {
    const dir = tempDir(t)
    const first = writeSession(dir, 'e1.jsonl', 'aaaa1111-0000-7000-8000-000000000001')
    const second = writeSession(dir, 'e2.jsonl', 'aaaa1111-0000-7000-8000-000000000002')
    const scratch = scratchIndex(t)
    seedSession(scratch.db, {
        id: 'aaaa1111-0000-7000-8000-000000000001',
        path: first,
        cwd: '/repo',
    })
    seedSession(scratch.db, {
        id: 'aaaa1111-0000-7000-8000-000000000002',
        path: second,
        cwd: '/repo',
    })

    const unique = await logRead(deps(scratch, { sessions: dir }), {
        session: 'aaaa1111-0000-7000-8000-000000000002',
        fromSeq: 0,
        toSeq: 0,
    })
    assert.equal(unique.isError, undefined, unique.text)

    const prefix = await logRead(deps(scratch, { sessions: dir }), {
        session: 'aaaa1111-0000-7000-8000-0000000000',
        fromSeq: 0,
        toSeq: 0,
    })
    assert.equal(prefix.isError, true)
    assert.match(
        prefix.text,
        /session 'aaaa1111-0000-7000-8000-0000000000' matches 2 sessions \(aaaa1111-0000-7000-8000-000000000001, aaaa1111-0000-7000-8000-000000000002\); pass the full id\./
    )
})

test('a missing row falls back to a first-line scan of both corpus roots', async t => {
    const dir = tempDir(t)
    const sessions = path.join(dir, 'sessions')
    const subagents = path.join(dir, 'subagents')
    writeSession(sessions, 'x/y.jsonl', 'scan-id-1', [message(1, 'user', 'hello')])
    writeSession(subagents, 'run.jsonl', 'scan-id-2', [message(1, 'user', 'sub')])
    const scratch = scratchIndex(t)

    const exact = await logRead(deps(scratch, { sessions, subagents }), {
        session: 'scan-id-2',
        fromSeq: 1,
        toSeq: 1,
    })
    assert.equal(exact.isError, undefined, exact.text)
    assert.match(exact.text, /found by corpus scan/)
    assert.match(exact.text, /^1\t\{"type":"message"/m)

    const prefix = await logRead(deps(scratch, { sessions, subagents }), {
        session: 'scan-id',
        fromSeq: 0,
        toSeq: 0,
    })
    assert.equal(prefix.isError, true)
    assert.match(prefix.text, /matches 2 sessions \(scan-id-1, scan-id-2\)/)

    const missing = await logRead(deps(scratch, { sessions, subagents }), {
        session: 'nope',
        fromSeq: 0,
        toSeq: 0,
    })
    assert.equal(missing.isError, true)
    assert.match(missing.text, /is not in the index and no corpus file starts with it/)
})

test('the scan reads a subagent .meta id, not just the transcript header', async t => {
    const dir = tempDir(t)
    const sessions = path.join(dir, 'sessions')
    const subagents = path.join(dir, 'subagents')
    const file = writeSession(subagents, 'run-9.jsonl', 'header-id-of-transcript')
    fs.writeFileSync(
        path.join(subagents, 'run-9.meta'),
        JSON.stringify({ sessionHeaderId: 'meta-id-9', parentSessionId: null })
    )
    const scratch = scratchIndex(t)

    const result = await logRead(deps(scratch, { sessions, subagents }), {
        session: 'meta-id-9',
        fromSeq: 0,
        toSeq: 0,
    })
    assert.equal(result.isError, undefined, result.text)
    assert.match(result.text, new RegExp(`^session meta-id-9 .* — ${file}$`, 'm'))
})

test('an unreadable corpus root is reported, not thrown', async t => {
    const dir = tempDir(t)
    const notADirectory = path.join(dir, 'sessions-file')
    fs.writeFileSync(notADirectory, 'not a directory')
    const scratch = scratchIndex(t)

    const result = await logRead(
        deps(scratch, { sessions: notADirectory, subagents: path.join(dir, 'subagents') }),
        { session: 'nope', fromSeq: 0, toSeq: 0 }
    )
    assert.equal(result.isError, true)
    assert.match(result.text, /corpus roots partly unreadable/)

    // A root that simply is not there is an unconfigured corpus, not a failure.
    const absent = await logRead(
        deps(scratch, {
            sessions: path.join(dir, 'no-such-dir'),
            subagents: path.join(dir, 'also-absent'),
        }),
        { session: 'nope', fromSeq: 0, toSeq: 0 }
    )
    assert.equal(absent.isError, true)
    assert.doesNotMatch(absent.text, /unreadable/)
})

test('a partial trailing line is not an entry, and a deleted file is an error string', async t => {
    const dir = tempDir(t)
    const file = writeSession(dir, 'f.jsonl', 'id-f', [message(1, 'user', 'one')], {
        trailingNewline: false,
    })
    const scratch = scratchIndex(t)
    seedSession(scratch.db, { id: 'id-f', path: file, cwd: '/repo' })

    const result = await logRead(deps(scratch, { sessions: dir }), {
        session: 'id-f',
        fromSeq: 0,
        toSeq: 5,
    })
    // Only the header line is complete, so the message line is not an entry.
    assert.match(result.text, /entries 0\.\.0, showing 0\.\.0/)
    assert.match(result.text, /toSeq 5 clamped to 0/)
    assert.doesNotMatch(result.text, /^1\t/m)

    fs.rmSync(file)
    const gone = await logRead(deps(scratch, { sessions: dir }), {
        session: 'id-f',
        fromSeq: 0,
        toSeq: 1,
    })
    assert.equal(gone.isError, true)
    assert.match(gone.text, /^log_read: ENOENT/)
    assert.doesNotMatch(gone.text, /\n {4}at /)
})
