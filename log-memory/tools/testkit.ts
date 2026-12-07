/**
 * Shared fixtures for the `tools/*.test.ts` suite.
 *
 * The tools take an injected `LogDeps`, so the tests never have to build a corpus
 * to exercise scope, caps or formatting: they seed rows straight into a scratch
 * database that has the real §4 schema. Registration and the cold-index rows of
 * §9.1 do use the real corpus (`log-memory/testdata`), because those are about the
 * production wiring, not about formatting.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'

import type { IndexStatus } from '../store/db.ts'
import { encodeProject } from '../store/scan.ts'
import { openIndex } from '../store/schema.ts'
import type { LogDeps } from './entry.ts'

/** `import.meta` is rejected by the repo's CommonJS tsconfig; node passes argv[1]. */
export const HERE = path.dirname(path.resolve(process.argv[1] ?? '.'))
export const TESTDATA = path.join(HERE, '..', 'testdata')

export const READY: IndexStatus = {
    state: 'ready',
    rebuilt: false,
    elapsedMs: 0,
    build: 'none',
}

export function tempDir(t: TestContext, prefix = 'logmem-tools-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}

export interface Scratch {
    dir: string
    indexPath: string
    db: DatabaseSync
    close(): void
}

/** A scratch index with the real schema, thrown away after the test. */
export function scratchIndex(t: TestContext): Scratch {
    const dir = tempDir(t)
    return scratchIndexAt(t, dir)
}

export function scratchIndexAt(t: TestContext, dir: string): Scratch {
    const indexPath = path.join(dir, 'index', 'index.db')
    const db = openIndex(indexPath)
    const close = () => {
        try {
            db.close()
        } catch {}
    }
    t.after(close)
    return { dir, indexPath, db, close }
}

export interface DepsOptions {
    db?: DatabaseSync
    dbPath?: string
    status?: IndexStatus
    ensure?: () => Promise<IndexStatus>
    cwd?: string
    sharedRoot?: string
    /** `undefined` resolves to null; a string is the caller's git toplevel. */
    toplevel?: string | null
    sessionsRoot?: string
    subagentsRoot?: string
}

/** A deep copy of the fixture corpus plus the env seams the store reads. */
export function fixtureCorpus(t: TestContext): {
    dir: string
    sessions: string
    subagents: string
    indexPath: string
} {
    const dir = tempDir(t, 'logmem-corpus-')
    const sessions = path.join(dir, 'sessions')
    const subagents = path.join(dir, 'subagents')
    fs.cpSync(path.join(TESTDATA, 'sessions'), sessions, { recursive: true })
    fs.cpSync(path.join(TESTDATA, 'subagents'), subagents, { recursive: true })
    return { dir, sessions, subagents, indexPath: path.join(dir, 'index', 'index.db') }
}

/** §5's store seams, restored after the test. */
export function useEnv(
    t: TestContext,
    env: { sessions: string; subagents: string; indexPath: string }
): void {
    const saved = {
        index: process.env.LOGMEM_INDEX_PATH,
        sessions: process.env.LOGMEM_SESSIONS_DIR,
        subagents: process.env.LOGMEM_SUBAGENTS_DIR,
    }
    process.env.LOGMEM_INDEX_PATH = env.indexPath
    process.env.LOGMEM_SESSIONS_DIR = env.sessions
    process.env.LOGMEM_SUBAGENTS_DIR = env.subagents
    t.after(() => {
        for (const [key, value] of [
            ['LOGMEM_INDEX_PATH', saved.index],
            ['LOGMEM_SESSIONS_DIR', saved.sessions],
            ['LOGMEM_SUBAGENTS_DIR', saved.subagents],
        ] as const) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    })
}

export function testDeps(options: DepsOptions = {}): LogDeps {
    const db = options.db
    const dir = options.sessionsRoot ?? path.join(os.tmpdir(), 'logmem-no-corpus')
    const toplevel = options.toplevel ?? null
    return {
        db: () => db,
        dbPath: () => options.dbPath ?? '/nonexistent/index.db',
        ensure: options.ensure ?? (async () => options.status ?? READY),
        cwd: options.cwd ?? '/repo',
        sharedRoot: options.sharedRoot ?? '/home/ubuntu/code',
        toplevel: () => toplevel,
        sessionsRoot: () => dir,
        subagentsRoot: () => options.subagentsRoot ?? dir,
    }
}

export interface SessionSeed {
    id: string
    path?: string
    corpus?: 'session' | 'subagent'
    cwd: string
    project?: string
    toplevel?: string | null
    name?: string | null
    started?: string | null
    ended?: string | null
    entries?: number
    blocks?: number
}

export function seedSession(db: DatabaseSync, seed: SessionSeed): void {
    db.prepare(
        `insert into sessions
           (id, path, corpus, cwd, project, toplevel, name, started, ended, parent,
            agent, bytes, mtime, offset, entries, tail_hash, blocks)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
        seed.id,
        seed.path ?? `/corpus/${seed.id}.jsonl`,
        seed.corpus ?? 'session',
        seed.cwd,
        seed.project ?? encodeProject(seed.cwd),
        seed.toplevel ?? null,
        seed.name ?? null,
        seed.started ?? '2026-01-01T00:00:00.000Z',
        seed.ended ?? null,
        null,
        null,
        0,
        0,
        0,
        seed.entries ?? 0,
        null,
        seed.blocks ?? 0
    )
}

export interface BlockSeed {
    session: string
    seq: number
    blk?: number
    role?: string
    kind?: string
    tool?: string | null
    ts?: string
    text: string
}

export function seedBlock(db: DatabaseSync, seed: BlockSeed): void {
    db.prepare(
        `insert into blocks (session, seq, blk, entry_id, role, kind, tool, ts, model, text)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
        seed.session,
        seed.seq,
        seed.blk ?? 0,
        null,
        seed.role ?? 'user',
        seed.kind ?? 'text',
        seed.tool ?? null,
        seed.ts ?? '2026-01-01T00:00:00.000Z',
        null,
        seed.text
    )
}

export function seedPin(
    db: DatabaseSync,
    seed: { scope: 'project' | 'global'; project?: string; key: string; body: string }
): void {
    db.prepare(
        `insert into pins (scope, project, key, path, first_line, body, refs, mtime)
         values (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
        seed.scope,
        seed.project ?? '',
        seed.key,
        `/pins/${seed.key}.md`,
        seed.body.split('\n')[0] ?? '',
        seed.body,
        null,
        Date.now()
    )
}

export function count(db: DatabaseSync, sql: string): number {
    return Number(db.prepare(sql).get()?.['n'] ?? 0)
}
