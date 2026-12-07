/**
 * §7's injection point: mutate `event.systemPromptOptions.sections` and return
 * nothing. A returned `systemPrompt` would force the prompt and throw away every
 * other extension's sections, so "returns undefined" is an assertion, not a style
 * preference — and the second turn must re-insert the cached bytes without a read.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { type PinRead, createInjection } from './cache.ts'
import { installSection } from './install.ts'
import { PROSE, SECTION_KEY, type PinIndexSource } from './section.ts'

type Handler = (event: unknown, ctx?: unknown) => unknown

function fakePi(): {
    api: ExtensionAPI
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
    } as unknown as ExtensionAPI
    return {
        api,
        emit(event, payload, ctx) {
            let result: unknown
            for (const handler of handlers.get(event) ?? []) result = handler(payload, ctx)
            return result
        },
    }
}

function options(sections: Record<string, string> = {}): {
    systemPromptOptions: { sections: Record<string, string> }
} {
    return { systemPromptOptions: { sections } }
}

function pins(): PinIndexSource {
    return {
        project: [{ key: 'notes/alpha', firstLine: '# Alpha' }],
        global: [{ key: 'reference/pi5', firstLine: '# pi5' }],
    }
}

function read(source: PinIndexSource = pins()): PinRead {
    return { source, sync: null, syncError: null }
}

test('the section is written in place on every run and nothing is returned', () => {
    const pi = fakePi()
    const injection = createInjection(() => read())
    installSection(pi.api, injection)

    const event = options()
    assert.equal(pi.emit('before_agent_start', event, { cwd: '/repo' }), undefined)

    const text = event.systemPromptOptions.sections[SECTION_KEY]
    assert.ok(text.startsWith(PROSE))
    assert.ok(text.endsWith('notes/alpha — # Alpha\nreference/pi5 — # pi5'))
    // Explicitly not `{ systemPrompt }`: the host turns that into `forceSystemPrompt`.
    assert.equal('systemPrompt' in event, false)
})

test('a second turn re-inserts the identical string without re-reading the store', () => {
    const pi = fakePi()
    let calls = 0
    const injection = createInjection(() => {
        calls += 1
        return read()
    })
    installSection(pi.api, injection)

    const first = options()
    pi.emit('before_agent_start', first, { cwd: '/repo' })
    // The host normalizes a fresh options object per run: the section from the
    // previous one is gone, so the hook writes it again.
    const second = options({ preamble: 'other extension' })
    pi.emit('before_agent_start', second, { cwd: '/repo' })

    assert.equal(calls, 1)
    assert.equal(
        second.systemPromptOptions.sections[SECTION_KEY],
        first.systemPromptOptions.sections[SECTION_KEY]
    )
    assert.equal(second.systemPromptOptions.sections['preamble'], 'other extension')
})

test('other sections and the options object itself are left alone', () => {
    const pi = fakePi()
    installSection(
        pi.api,
        createInjection(() => read())
    )

    const sections = { preamble: 'p', skills: '<skills>\nx\n</skills>' }
    const event = options(sections)
    pi.emit('before_agent_start', event, { cwd: '/repo' })
    assert.deepEqual(Object.keys(event.systemPromptOptions.sections), [
        'preamble',
        'skills',
        SECTION_KEY,
    ])
})

test('a missing sections map is skipped rather than thrown', () => {
    const pi = fakePi()
    installSection(
        pi.api,
        createInjection(() => read())
    )

    // A host that stops normalizing `sections` must not fail another extension's turn.
    assert.equal(
        pi.emit('before_agent_start', { systemPromptOptions: {} }, { cwd: '/repo' }),
        undefined
    )
    assert.equal(pi.emit('before_agent_start', {}, { cwd: '/repo' }), undefined)
    assert.equal(pi.emit('before_agent_start', {}, undefined), undefined)
})

test('a block that cannot be built reports the degradation once and injects the prose', () => {
    const pi = fakePi()
    const notes: string[] = []
    const injection = createInjection(() => {
        throw new Error('no such table: pins')
    })
    installSection(pi.api, injection, {
        notify: (_ctx, line) => notes.push(line),
    })

    const first = options()
    pi.emit('before_agent_start', first, { cwd: '/repo' })
    assert.equal(first.systemPromptOptions.sections[SECTION_KEY], PROSE)
    assert.equal(notes.length, 1)
    assert.match(notes[0], /pin index unavailable \(no such table: pins\)/)

    // Once per session: a second turn must not notify again.
    pi.emit('before_agent_start', options(), { cwd: '/repo' })
    assert.equal(notes.length, 1)
})

test('the returned reset forgets the snapshot, so a new session rebuilds', () => {
    const pi = fakePi()
    let calls = 0
    const injection = createInjection(() => {
        calls += 1
        return read()
    })
    // `session_start` stays the caller's handler: registering a second one here
    // would replace the build's hook wherever `on` keeps one handler per event.
    const reset = installSection(pi.api, injection)

    pi.emit('before_agent_start', options(), { cwd: '/repo' })
    assert.equal(calls, 1)

    reset()
    pi.emit('before_agent_start', options(), { cwd: '/repo' })
    assert.equal(calls, 2)
})

test('the project tier follows ctx.cwd', () => {
    const pi = fakePi()
    const seen: string[] = []
    installSection(
        pi.api,
        createInjection(cwd => {
            seen.push(cwd)
            return read()
        })
    )

    pi.emit('before_agent_start', options(), { cwd: '/repo/a' })
    pi.emit('before_agent_start', options(), { cwd: '/repo/b' })
    assert.deepEqual(seen, ['/repo/a', '/repo/b'])
})
