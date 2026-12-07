import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'

import {
    listPins,
    parseRefs,
    resolvePinRoots,
    resolveRefs,
    scanPins,
    searchPins,
    syncPins,
} from './pins.ts'
import { openIndex } from './schema.ts'

// Three UUIDv7-shaped ids: the first two collide on their leading 8 hex chars
// (`01a0c11e`), which is exactly the ref width §8.2 rejects.
const SESSION_A = '01a0c11e-3f44-7000-8000-00000000aaa1'
const SESSION_B = '01a0c11e-9b21-7000-8000-00000000aaa2'
const SESSION_C = '01a0a080-c097-7000-8000-00000000aaa3'

interface Workspace {
    dir: string
    sharedRoot: string
    project: string
}

function workspace(t: TestContext): Workspace {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-pins-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return { dir, sharedRoot: path.join(dir, 'code'), project: path.join(dir, 'proj') }
}

function writePin(root: string, key: string, content: string): string {
    const file = path.join(root, '.serena', 'memories', `${key}.md`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    return file
}

function openDb(t: TestContext): DatabaseSync {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-pins-db-'))
    const db = openIndex(path.join(dir, 'index.db'))
    t.after(() => {
        try {
            db.close()
        } catch {}
        fs.rmSync(dir, { recursive: true, force: true })
    })
    return db
}

function insertSession(db: DatabaseSync, id: string): void {
    db.prepare(
        `insert into sessions (id, path, corpus, cwd, project, toplevel, bytes, mtime, offset, entries, blocks)
         values (?, ?, 'session', '/home/user/code/demo', 'demo', null, 0, 0, 0, 0, 0)`
    ).run(id, `/sessions/${id}.jsonl`)
}

function hunt(db: DatabaseSync, term: string, scope?: 'global' | 'project'): number {
    return searchPins(db, term, scope === undefined ? {} : { scope }).length
}

function ftsIntegrityOk(db: DatabaseSync): void {
    db.exec("insert into pins_fts(pins_fts) values('integrity-check')")
    db.exec("insert into blocks_fts(blocks_fts) values('integrity-check')")
}

test('resolvePinRoots: global tier always, project tier only from a distinct toplevel', t => {
    const { sharedRoot, project } = workspace(t)

    assert.deepEqual(resolvePinRoots({ cwd: '/nowhere', toplevel: null, sharedRoot }), [
        { scope: 'global', project: '', dir: path.join(sharedRoot, '.serena', 'memories') },
    ])

    const both = resolvePinRoots({ cwd: project, toplevel: project, sharedRoot })
    assert.deepEqual(both, [
        { scope: 'global', project: '', dir: path.join(sharedRoot, '.serena', 'memories') },
        { scope: 'project', project, dir: path.join(project, '.serena', 'memories') },
    ])

    // §8.1: the shared root scanned as a project root would record one pin twice.
    const deduped = resolvePinRoots({
        cwd: sharedRoot,
        toplevel: `${sharedRoot}/`,
        sharedRoot,
    })
    assert.equal(deduped.length, 1)
    assert.equal(deduped[0].scope, 'global')
    assert.equal(deduped[0].dir, path.join(sharedRoot, '.serena', 'memories'))
})

test('scanPins reads nested keys, a trailing refs line and a first non-empty line', t => {
    const { sharedRoot } = workspace(t)
    writePin(sharedRoot, 'infra/risen-windows-box', '\n\n# Windows box\n\nssh to the box\n')
    writePin(sharedRoot, 'kefir/system', 'Kefir runs on the pi5\nrefs: 01a0c11e-3f44@169\n')
    const roots = resolvePinRoots({ cwd: sharedRoot, toplevel: null, sharedRoot })

    const scan = scanPins(roots)
    assert.equal(scan.unreadable, 0)
    assert.deepEqual(scan.roots, roots)
    assert.deepEqual(
        scan.pins.map(pin => pin.key),
        ['infra/risen-windows-box', 'kefir/system']
    )

    const [nested, withRefs] = scan.pins
    assert.equal(nested.first_line, '# Windows box')
    assert.equal(nested.refs, null)
    assert.equal(nested.scope, 'global')
    assert.equal(nested.project, '')
    assert.ok(nested.mtime > 0)

    // §8.1: the refs line is the trailing line of the body, not part of it.
    assert.equal(withRefs.first_line, 'Kefir runs on the pi5')
    assert.equal(withRefs.refs, '01a0c11e-3f44@169')
    assert.equal(withRefs.body, 'Kefir runs on the pi5')
})

test('a refs line that is not the trailing line stays body text', t => {
    const { sharedRoot } = workspace(t)
    writePin(sharedRoot, 'middle', 'refs: 01a0c11e-3f44@1\n\nthe body continues\n')
    writePin(sharedRoot, 'empty-refs', 'a fact\nrefs:\n')

    const scan = scanPins(resolvePinRoots({ cwd: sharedRoot, toplevel: null, sharedRoot }))
    const byKey = new Map(scan.pins.map(pin => [pin.key, pin]))

    assert.equal(byKey.get('middle')?.refs, null)
    assert.match(String(byKey.get('middle')?.body), /refs: 01a0c11e-3f44@1/)
    assert.equal(byKey.get('middle')?.first_line, 'refs: 01a0c11e-3f44@1')

    // A `refs:` line with nothing after it is a refs line with no refs.
    assert.equal(byKey.get('empty-refs')?.refs, null)
    assert.equal(byKey.get('empty-refs')?.body, 'a fact')
})

test('parseRefs accepts 12+ hex ids and the full id, drops everything else', () => {
    assert.deepEqual(parseRefs(`${SESSION_A}@12`), [{ session: SESSION_A, seq: 12 }])
    assert.deepEqual(parseRefs('01a0c11e-3f44@169, 01a0a080-c097@0'), [
        { session: '01a0c11e-3f44', seq: 169 },
        { session: '01a0a080-c097', seq: 0 },
    ])
    assert.deepEqual(parseRefs('01a0c11e3f4470@7'), [{ session: '01a0c11e3f4470', seq: 7 }])

    // The §8.2 rule, stated: an 8-hex ref collides on UUIDv7 (19 of 120 live
    // sessions share one), so it never enters the parsed set at all.
    assert.deepEqual(parseRefs('01a0c11e@169'), [])
    // Malformed components: no `@seq`, non-numeric seq, empty seq, no id, non-hex.
    assert.deepEqual(
        parseRefs(
            [
                '01a0c11e-3f44', // no @seq
                '01a0c11e-3f44@abc',
                '01a0c11e-3f44@',
                '@12',
                'not-a-uuid@3',
                '0123456789abcdef0123456789abcdef0123@4', // wider than any id
                '01a0c11e-3f44@12', // …and this one is valid, among the noise
            ].join(', ')
        ),
        [{ session: '01a0c11e-3f44', seq: 12 }]
    )
    assert.deepEqual(parseRefs('01a0c11e-3f44@12, 01a0c11e-3f44@12'), [
        { session: '01a0c11e-3f44', seq: 12 },
    ])
    assert.deepEqual(parseRefs(null), [])
    assert.deepEqual(parseRefs(undefined), [])
    assert.deepEqual(parseRefs(''), [])
    assert.deepEqual(parseRefs('   ,  ,'), [])
})

test('resolveRefs resolves unique prefixes, reports 8-hex ambiguity and dangling', t => {
    const db = openDb(t)
    insertSession(db, SESSION_A)
    insertSession(db, SESSION_B)
    insertSession(db, SESSION_C)

    const result = resolveRefs(db, [
        { session: '01a0c11e-3f44', seq: 3 },
        { session: SESSION_C, seq: 4 },
        { session: '01a0a080c097', seq: 5 },
        { session: '01a0c11e', seq: 6 },
        { session: '01a0c11e-0000', seq: 7 },
        { session: 'nonsense', seq: 8 },
    ])

    assert.deepEqual(result.resolved, [
        { session: '01a0c11e-3f44', seq: 3, id: SESSION_A },
        { session: SESSION_C, seq: 4, id: SESSION_C },
        { session: '01a0a080c097', seq: 5, id: SESSION_C },
    ])
    // 8 hex chars match two live sessions: reported, never guessed.
    assert.deepEqual(result.ambiguous, [
        { ref: '01a0c11e@6', candidates: [SESSION_A, SESSION_B].sort() },
    ])
    assert.deepEqual(result.dangling, ['01a0c11e-0000@7', 'nonsense@8'])
})

test('an empty pin store scans and searches to nothing', t => {
    const { sharedRoot, project } = workspace(t)
    const db = openDb(t)

    const scan = scanPins(resolvePinRoots({ cwd: project, toplevel: project, sharedRoot }))
    assert.deepEqual(scan.pins, [])
    assert.equal(scan.unreadable, 0)
    assert.equal(scan.roots.length, 2)

    const synced = syncPins(db, { cwd: project, toplevel: project, sharedRoot })
    assert.deepEqual(synced, {
        scanned: 0,
        inserted: 0,
        deleted: 0,
        unreadable: 0,
        dangling: [],
    })
    assert.deepEqual(listPins(db), [])
    assert.deepEqual(searchPins(db, 'anything'), [])
})

test('syncPins records both tiers, and searchPins filters scope in SQL', t => {
    const { sharedRoot, project } = workspace(t)
    const db = openDb(t)
    writePin(sharedRoot, 'reference/risen-ssh', 'ssh risen for the gpu box\n')
    writePin(project, 'project/deploy', 'deploy risen with the gpu runbook\n')

    const synced = syncPins(db, { cwd: project, toplevel: project, sharedRoot })
    assert.equal(synced.scanned, 2)
    assert.equal(synced.inserted, 2)
    assert.equal(synced.deleted, 0)

    const pins = listPins(db)
    assert.deepEqual(
        pins.map(pin => [pin.scope, pin.project, pin.key]),
        [
            ['project', project, 'project/deploy'],
            ['global', '', 'reference/risen-ssh'],
        ]
    )
    assert.deepEqual(
        listPins(db, { scope: 'global' }).map(pin => pin.key),
        ['reference/risen-ssh']
    )

    // bm25 across one FTS table is comparable, but the ranking of equal-length
    // hits is not part of this contract.
    assert.deepEqual(
        searchPins(db, 'gpu')
            .map(hit => `${hit.scope}:${hit.key}`)
            .sort(),
        ['global:reference/risen-ssh', 'project:project/deploy']
    )
    assert.match(String(searchPins(db, 'gpu', { scope: 'global' })[0].snippet), /\[gpu\]/)
    assert.deepEqual(searchPins(db, 'gpu', { scope: 'project', project: sharedRoot }), [])
})

test('a duplicate global pin is rejected by unique(scope, project, key)', t => {
    const db = openDb(t)
    const insert = db.prepare(
        `insert into pins (scope, project, key, path, first_line, body, mtime)
         values ('global', '', ?, ?, ?, ?, 0)`
    )
    insert.run('kefir/system', '/pins/a.md', 'line', 'body')
    assert.throws(() => insert.run('kefir/system', '/pins/b.md', 'line', 'body'), /UNIQUE/i)
})

test('a rescan never duplicates rows: two identical syncs leave one pin', t => {
    const { sharedRoot } = workspace(t)
    const db = openDb(t)
    writePin(sharedRoot, 'kefir/system', 'one body\n')

    syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })
    const second = syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })
    assert.equal(second.inserted, 1)
    assert.equal(second.deleted, 0)
    assert.equal(listPins(db).length, 1)
    assert.equal(hunt(db, 'body'), 1)
    ftsIntegrityOk(db)
})

test('a pin removed from disk loses its rows and stops appearing', t => {
    const { sharedRoot } = workspace(t)
    const db = openDb(t)
    const keep = writePin(sharedRoot, 'kept', 'the kept fact about kefir\n')
    const gone = writePin(sharedRoot, 'gone', 'the gone fact about nebula\n')

    syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })
    assert.equal(listPins(db).length, 2)

    fs.rmSync(gone)
    const synced = syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })

    assert.equal(synced.deleted, 1)
    assert.deepEqual(
        listPins(db).map(pin => pin.path),
        [keep]
    )
    assert.equal(hunt(db, 'nebula'), 0)
    assert.equal(hunt(db, 'kefir'), 1)
    ftsIntegrityOk(db)
})

test('a pin edited in place keeps body and pins_fts in step', t => {
    const { sharedRoot } = workspace(t)
    const db = openDb(t)
    const file = writePin(sharedRoot, 'kefir/system', 'the original quasar body\n')
    syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })
    assert.equal(hunt(db, 'quasar'), 1)

    fs.writeFileSync(file, 'a rewritten pulsar body\n')
    const synced = syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })

    // Delete-by-path then insert: the row is replaced, never updated in place,
    // so no orphan FTS row can survive (§4). Nothing was lost, so `deleted` —
    // which counts rows whose file is gone — stays at zero.
    assert.equal(synced.deleted, 0)
    assert.equal(synced.inserted, 1)
    assert.equal(listPins(db).length, 1)
    assert.match(String(listPins(db)[0].body), /pulsar/)
    assert.equal(hunt(db, 'quasar'), 0)
    assert.equal(hunt(db, 'pulsar'), 1)
    assert.match(String(searchPins(db, 'pulsar')[0].snippet), /\[pulsar\]/)
    ftsIntegrityOk(db)
})

test('the out-of-scan delete is root-qualified: another project keeps its pins', t => {
    const { dir, sharedRoot, project } = workspace(t)
    const other = path.join(dir, 'other')
    const db = openDb(t)
    writePin(sharedRoot, 'global-fact', 'a global kefir fact\n')
    const projectFile = writePin(project, 'project-fact', 'a project nebula fact\n')
    const otherFile = writePin(other, 'other-fact', 'another project quasar fact\n')

    syncPins(db, { cwd: project, toplevel: project, sharedRoot })
    syncPins(db, { cwd: other, toplevel: other, sharedRoot })
    assert.equal(listPins(db).length, 3)

    // Project A loses its only pin file: its rows go, B's and the global tier's stay.
    fs.rmSync(projectFile)
    const synced = syncPins(db, { cwd: project, toplevel: project, sharedRoot })
    assert.equal(synced.deleted, 1)
    assert.deepEqual(
        listPins(db)
            .map(pin => pin.path)
            .sort(),
        [otherFile, path.join(sharedRoot, '.serena', 'memories', 'global-fact.md')].sort()
    )
    ftsIntegrityOk(db)
})

test('a scan set with no readable root deletes nothing', t => {
    const { dir, sharedRoot, project } = workspace(t)
    const db = openDb(t)
    writePin(sharedRoot, 'global-fact', 'a global kefir fact\n')
    writePin(project, 'project-fact', 'a project nebula fact\n')
    syncPins(db, { cwd: project, toplevel: project, sharedRoot })
    assert.equal(listPins(db).length, 2)

    // §8.1: a missing `.serena/memories` is a failed scan, not an empty one.
    const synced = syncPins(db, {
        cwd: path.join(dir, 'absent'),
        toplevel: path.join(dir, 'absent'),
        sharedRoot: path.join(dir, 'absent-shared'),
    })
    assert.deepEqual(synced, {
        scanned: 0,
        inserted: 0,
        deleted: 0,
        unreadable: 0,
        dangling: [],
    })
    assert.equal(listPins(db).length, 2)
})

test('an unreadable pin file is counted and skipped without aborting the scan', t => {
    const { sharedRoot } = workspace(t)
    const db = openDb(t)
    writePin(sharedRoot, 'readable', 'a readable kefir fact\n')
    fs.symlinkSync(
        path.join(sharedRoot, 'missing-target'),
        path.join(sharedRoot, '.serena', 'memories', 'broken.md')
    )

    const synced = syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })
    assert.equal(synced.unreadable, 1)
    assert.equal(synced.inserted, 1)
    assert.equal(synced.scanned, 2)
    assert.deepEqual(
        listPins(db).map(pin => pin.key),
        ['readable']
    )
})

test('syncPins reports dangling refs, and a resolvable ref is not dangling', t => {
    const { sharedRoot } = workspace(t)
    const db = openDb(t)
    insertSession(db, SESSION_A)
    writePin(sharedRoot, 'resolved', `a fact\nrefs: 01a0c11e-3f44@169\n`)
    writePin(sharedRoot, 'dangling', `another fact\nrefs: 01a0c11e-0000@3, ${SESSION_B}@4\n`)

    const synced = syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })
    assert.deepEqual(synced.dangling, ['01a0c11e-0000@3', `${SESSION_B}@4`])
})

test('a leading frontmatter block is metadata: the title is the first line after it', t => {
    const { sharedRoot } = workspace(t)
    const db = openDb(t)
    // The live `kefir/system` pin, verbatim in shape (§8.1 rev 8).
    writePin(
        sharedRoot,
        'kefir/system',
        [
            '---',
            'access: gated',
            '---',
            '# kefir - remote Mac GUI test target',
            '',
            'ssh fenrir@kefir.local',
            '',
        ].join('\n')
    )

    const [pin] = scanPins(
        resolvePinRoots({ cwd: sharedRoot, toplevel: null, sharedRoot })
    ).pins
    assert.equal(pin.key, 'kefir/system')
    assert.equal(pin.first_line, '# kefir - remote Mac GUI test target')
    assert.equal(pin.body, '# kefir - remote Mac GUI test target\n\nssh fenrir@kefir.local')
    assert.ok(!pin.body.includes('access: gated'))

    // Leaving the block in the body made `access: gated` searchable content and
    // `---` the title, which is what §7 injected.
    syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })
    assert.equal(hunt(db, 'gated'), 0)
    assert.equal(hunt(db, 'kefir'), 1)
    ftsIntegrityOk(db)
})

test('a `---` that does not open the file is a horizontal rule, not frontmatter', t => {
    const { sharedRoot } = workspace(t)
    writePin(sharedRoot, 'rule', 'intro\n---\nclosing note\n')
    // A blank first line means the delimiter is not at the very start either.
    writePin(sharedRoot, 'blank-first', '\n---\naccess: gated\n---\nafter\n')

    const byKey = new Map(
        scanPins(resolvePinRoots({ cwd: sharedRoot, toplevel: null, sharedRoot })).pins.map(
            pin => [pin.key, pin]
        )
    )
    assert.equal(byKey.get('rule')?.first_line, 'intro')
    assert.equal(byKey.get('rule')?.body, 'intro\n---\nclosing note')

    assert.equal(byKey.get('blank-first')?.first_line, '---')
    assert.match(String(byKey.get('blank-first')?.body), /access: gated/)
})

test('an unterminated `---` is body: a note is never lost to a stray rule', t => {
    const { sharedRoot } = workspace(t)
    const db = openDb(t)
    writePin(sharedRoot, 'unclosed', '---\naccess: gated\n# no closing delimiter\n')

    const [pin] = scanPins(
        resolvePinRoots({ cwd: sharedRoot, toplevel: null, sharedRoot })
    ).pins
    assert.equal(pin.first_line, '---')
    assert.equal(pin.body, '---\naccess: gated\n# no closing delimiter')

    syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })
    assert.equal(hunt(db, 'gated'), 1)
})

test('frontmatter is recognised with CRLF endings and trailing delimiter space', t => {
    const { sharedRoot } = workspace(t)
    writePin(
        sharedRoot,
        'crlf',
        '---  \r\naccess: gated\r\n---\t\r\n\r\n# CRLF title\r\n\r\nbody line\r\n'
    )

    const [pin] = scanPins(
        resolvePinRoots({ cwd: sharedRoot, toplevel: null, sharedRoot })
    ).pins
    assert.equal(pin.first_line, '# CRLF title')
    assert.equal(pin.body, '# CRLF title\n\nbody line')
})

test('a file that is only frontmatter scans to an empty body, not an error', t => {
    const { sharedRoot } = workspace(t)
    const db = openDb(t)
    writePin(sharedRoot, 'meta-only', '---\naccess: gated\n---\n')
    writePin(sharedRoot, 'empty-block', '---\n---')

    const scan = scanPins(resolvePinRoots({ cwd: sharedRoot, toplevel: null, sharedRoot }))
    assert.equal(scan.unreadable, 0)
    for (const pin of scan.pins) {
        assert.equal(pin.first_line, '')
        assert.equal(pin.body, '')
        assert.equal(pin.refs, null)
    }

    syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })
    assert.equal(listPins(db).length, 2)
    assert.deepEqual(searchPins(db, 'gated'), [])
    ftsIntegrityOk(db)
})

test('a frontmatter block is read, never rewritten: the bytes on disk are unchanged', t => {
    const { sharedRoot } = workspace(t)
    const db = openDb(t)
    const content = '---\r\naccess: gated\r\n---\r\n\r\n# Title\r\n\r\nbody\r\n'
    const file = writePin(sharedRoot, 'kefir/system', content)
    const before = fs.readFileSync(file)

    syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })
    syncPins(db, { cwd: sharedRoot, toplevel: null, sharedRoot })

    assert.deepEqual(fs.readFileSync(file), before)
})

test('a refs line after a frontmatter block is still the trailing line of the body', t => {
    const { sharedRoot } = workspace(t)
    writePin(
        sharedRoot,
        'with-refs',
        '---\naccess: gated\nrefs: 01a0c11e-3f44@1\n---\n# Title\n\nbody\nrefs: 01a0c11e-3f44@2\n'
    )

    const [pin] = scanPins(
        resolvePinRoots({ cwd: sharedRoot, toplevel: null, sharedRoot })
    ).pins
    assert.equal(pin.first_line, '# Title')
    assert.equal(pin.refs, '01a0c11e-3f44@2')
    assert.equal(pin.body, '# Title\n\nbody')
})
