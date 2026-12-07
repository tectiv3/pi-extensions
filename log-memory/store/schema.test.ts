import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'
import { Worker } from 'node:worker_threads'

import {
    createSchema,
    defaultIndexPath,
    openIndex,
    SCHEMA_VERSION,
    storeDir,
} from './schema.ts'

function tempDir(t: TestContext): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logmem-schema-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}

function open(t: TestContext, file?: string): DatabaseSync {
    const db = openIndex(file ?? path.join(tempDir(t), 'index.db'))
    t.after(() => {
        try {
            db.close()
        } catch {}
    })
    return db
}

function names(db: DatabaseSync): string[] {
    return db
        .prepare("select name from sqlite_master where name not like 'sqlite_%' order by name")
        .all()
        .map(row => String(row['name']))
}

function insertBlock(db: DatabaseSync, text: string): void {
    db.prepare(
        'insert into blocks (session, seq, blk, role, kind, ts, text) values (?,?,?,?,?,?,?)'
    ).run('s1', Math.floor(Math.random() * 1_000_000), 0, 'user', 'text', 't', text)
}

test('a cold path is created with the schema, WAL and busy_timeout', t => {
    const dir = tempDir(t)
    const file = path.join(dir, 'nested', 'deeper', 'index.db')
    const db = open(t, file)
    assert.ok(fs.existsSync(file))
    assert.equal(db.prepare('pragma journal_mode').get()?.['journal_mode'], 'wal')
    assert.equal(db.prepare('pragma busy_timeout').get()?.['timeout'], 5000)
    assert.equal(db.prepare('pragma user_version').get()?.['user_version'], SCHEMA_VERSION)

    const present = names(db)
    for (const name of [
        'sessions',
        'blocks',
        'blocks_pos',
        'blocks_ts',
        'blocks_fts',
        'blocks_ai',
        'blocks_ad',
        'pins',
        'pins_fts',
        'pins_ai',
        'pins_ad',
        'pins_au',
    ]) {
        assert.ok(present.includes(name), `missing ${name}`)
    }
})

test('reopening an existing database keeps its rows', t => {
    const dir = tempDir(t)
    const file = path.join(dir, 'index.db')
    const first = openIndex(file)
    insertBlock(first, 'survives')
    first.close()

    const second = openIndex(file)
    t.after(() => second.close())
    assert.equal(second.prepare('select count(*) as n from blocks').get()?.['n'], 1)
    assert.equal(second.prepare('pragma user_version').get()?.['user_version'], SCHEMA_VERSION)
})

test('a second open against a held write lock returns immediately', t => {
    const dir = tempDir(t)
    const file = path.join(dir, 'index.db')
    const first = openIndex(file)
    t.after(() => {
        try {
            first.close()
        } catch {}
    })
    // The schema is current here, which is what a second `pi` finds while another
    // process is rebuilding (§5.0, §5.5).
    first.exec('begin immediate')
    const started = Date.now()
    const second = openIndex(file)
    const elapsed = Date.now() - started
    try {
        // Usable, not merely returned: registration depends on this very handle.
        assert.equal(second.prepare('select count(*) as n from blocks').get()?.['n'], 0)
        assert.equal(
            second.prepare('pragma user_version').get()?.['user_version'],
            SCHEMA_VERSION
        )
    } finally {
        second.close()
        first.exec('rollback')
    }
    // The schema-version stamp is a write: running it here waited out the 5000 ms
    // `busy_timeout` and then threw `SQLITE_BUSY` (measured 5012 ms).
    assert.ok(elapsed < 1000, `the second open blocked for ${elapsed} ms`)
})

test('a non-WAL database under a held lock waits out busy_timeout instead of failing at once', async t => {
    const dir = tempDir(t)
    const file = path.join(dir, 'index.db')
    // A rollback-journal database, as a fresh or externally created index.db is.
    const seed = new DatabaseSync(file)
    seed.exec('pragma journal_mode = delete')
    seed.exec('create table if not exists marker (a text)')
    seed.close()

    // `pragma journal_mode = WAL` is a **write** here, so it needs the write lock
    // that `openIndex` must be willing to wait on (§5.0). The holder releases from
    // its own thread on a timer, because a blocked busy handler blocks this one.
    const holdMs = 300
    const holder = new Worker(WORKER_LOCK_HOLDER, {
        eval: true,
        workerData: { file, holdMs },
    })
    t.after(() => void holder.terminate())
    await new Promise<void>(resolve =>
        holder.on('message', (message: unknown) => {
            if (message === 'locked') resolve()
        })
    )

    const started = Date.now()
    const opened = openIndex(file)
    const elapsed = Date.now() - started
    t.after(() => {
        try {
            opened.close()
        } catch {}
    })

    assert.equal(opened.prepare('pragma journal_mode').get()?.['journal_mode'], 'wal')
    // Before the pragmas were reordered this threw `database is locked` at 0 ms.
    assert.ok(elapsed >= holdMs - 100, `the open did not wait for the lock (${elapsed} ms)`)
    await new Promise<void>(resolve => holder.on('exit', () => resolve()))
    // And the handle is genuinely usable afterwards.
    assert.equal(opened.prepare('select count(*) as n from marker').get()?.['n'], 0)
})

/** Holds an EXCLUSIVE lock on a rollback-journal database, then releases it. */
const WORKER_LOCK_HOLDER = `
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(workerData.file)
db.exec('pragma busy_timeout = 0')
db.exec('begin exclusive')
db.exec("insert into marker values ('held')")
parentPort.postMessage('locked')
setTimeout(() => {
    try { db.exec('rollback') } catch {}
    db.close()
}, workerData.holdMs)
`

test('a schema version mismatch resets the derived tables instead of migrating them', t => {
    const dir = tempDir(t)
    const file = path.join(dir, 'index.db')
    const first = openIndex(file)
    insertBlock(first, 'stale row')
    first.exec('pragma user_version = 99')
    first.close()

    const second = openIndex(file)
    t.after(() => second.close())
    assert.equal(second.prepare('pragma user_version').get()?.['user_version'], SCHEMA_VERSION)
    assert.equal(second.prepare('select count(*) as n from blocks').get()?.['n'], 0)
    // Recreated, not left behind: the FTS table is still there and still consistent.
    assert.equal(second.prepare('select count(*) as n from blocks_fts').get()?.['n'], 0)
})

test('createSchema is idempotent', t => {
    const db = open(t)
    createSchema(db)
    createSchema(db)
    assert.equal(db.prepare('pragma user_version').get()?.['user_version'], SCHEMA_VERSION)
})

test('blocks_ai/blocks_ad keep blocks_fts consistent across a delete', t => {
    const db = open(t)
    insertBlock(db, 'a hydrogen pipeline')
    insertBlock(db, 'an unrelated sentence')

    const hits = (query: string): number =>
        Number(
            db
                .prepare('select count(*) as n from blocks_fts where blocks_fts match ?')
                .get(query)?.['n'] ?? 0
        )
    assert.equal(hits('hydrogen'), 1)
    db.exec("insert into blocks_fts(blocks_fts) values('integrity-check')")

    db.exec('delete from blocks')
    assert.equal(hits('hydrogen'), 0)
    // The malformed-image regression: errcode 267 on the first snippet after a
    // delete that skipped the 'delete' command.
    assert.equal(db.prepare('select count(*) as n from blocks_fts').get()?.['n'], 0)
    db.exec("insert into blocks_fts(blocks_fts) values('integrity-check')")
})

test('block rowids are never reused after a delete', t => {
    const db = open(t)
    insertBlock(db, 'first')
    const before = Number(db.prepare('select max(id) as n from blocks').get()?.['n'] ?? 0)
    db.exec('delete from blocks')
    insertBlock(db, 'second')
    const after = Number(db.prepare('select max(id) as n from blocks').get()?.['n'] ?? 0)
    assert.ok(after > before)
})

test('pins_au keeps pins_fts in step with an updated body', t => {
    const db = open(t)
    const insert = db.prepare(
        "insert into pins (scope, project, key, path, first_line, body, mtime) values ('global','',?,?,?,?,0)"
    )
    insert.run('alpha', '/pins/alpha.md', 'alpha', 'the original body')

    const hits = (query: string): number =>
        Number(
            db
                .prepare('select count(*) as n from pins_fts where pins_fts match ?')
                .get(query)?.['n'] ?? 0
        )
    assert.equal(hits('original'), 1)
    db.prepare("update pins set body = 'a replaced body' where key = 'alpha'").run()
    assert.equal(hits('original'), 0)
    assert.equal(hits('replaced'), 1)
    db.exec("insert into pins_fts(pins_fts) values('integrity-check')")

    db.prepare("delete from pins where key = 'alpha'").run()
    assert.equal(hits('replaced'), 0)
})

test('a duplicate global pin is rejected: project is "" and never NULL', t => {
    const db = open(t)
    const insert = db.prepare(
        "insert into pins (scope, project, key, path, first_line, body, mtime) values ('global','',?,?,?,?,0)"
    )
    insert.run('kefir/system', '/pins/a.md', 'line', 'body')
    assert.throws(() => insert.run('kefir/system', '/pins/b.md', 'line', 'body'))
})

test('defaultIndexPath honours LOGMEM_INDEX_PATH and otherwise lives under the agent dir', t => {
    const saved = process.env.LOGMEM_INDEX_PATH
    const savedAgent = process.env.PI_CODING_AGENT_DIR
    t.after(() => {
        if (saved === undefined) delete process.env.LOGMEM_INDEX_PATH
        else process.env.LOGMEM_INDEX_PATH = saved
        if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR
        else process.env.PI_CODING_AGENT_DIR = savedAgent
    })

    process.env.LOGMEM_INDEX_PATH = path.join(tempDir(t), 'scratch.db')
    assert.equal(defaultIndexPath(), path.resolve(process.env.LOGMEM_INDEX_PATH))

    delete process.env.LOGMEM_INDEX_PATH
    delete process.env.PI_CODING_AGENT_DIR
    assert.equal(
        defaultIndexPath(),
        path.join(os.homedir(), '.pi', 'agent', 'log-memory', 'index.db')
    )
    assert.equal(path.dirname(defaultIndexPath()), storeDir())

    process.env.PI_CODING_AGENT_DIR = path.join(tempDir(t), 'agent')
    assert.equal(
        defaultIndexPath(),
        path.join(process.env.PI_CODING_AGENT_DIR, 'log-memory', 'index.db')
    )
})
