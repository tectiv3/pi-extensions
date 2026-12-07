/**
 * §4 — the derived index: DDL, the open helper and the store location.
 *
 * The schema is reproduced from the spec rather than generated, because three
 * properties are load-bearing and easy to lose in a refactor:
 *
 * - `blocks_fts` is an external-content FTS5 table, so it does not maintain
 *   itself. The `'delete'` command needs the **old** text, which only a trigger
 *   has. A bare `DELETE FROM blocks` without it leaves the FTS index claiming
 *   rows that no longer exist and the next `snippet()` fails with errcode 267
 *   while `PRAGMA integrity_check` still reports `ok` (§4).
 * - `blocks.id` is `autoincrement` because a reused rowid makes a surviving FTS
 *   row render *different* text as its snippet — silently wrong (§4).
 * - `pins.project` is `not null default ''` because `NULL` defeats a `UNIQUE`
 *   constraint, so a nullable column would allow unlimited duplicate global
 *   pins (§4).
 *
 * The database file is disposable: everything here can be recreated from the
 * JSONL corpus, so a schema-version mismatch resets the tables instead of
 * migrating them (§5.5).
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const SCHEMA_VERSION = 1

/**
 * §4 verbatim, with `if not exists` so reopening an existing database is free.
 * Keep the column order: `store/rebuild.ts` inserts positionally.
 */
const SCHEMA_SQL = `
create table if not exists sessions (
  id        text primary key,   -- header session uuid (not the filename stem)
  path      text not null unique,
  corpus    text not null,      -- 'session' | 'subagent'
  cwd       text not null,      -- header cwd; subagents inherit the parent session's cwd
  project   text not null,      -- session-dir token, e.g. 'home-ubuntu-code-pi-extensions'
  toplevel  text,               -- git toplevel of cwd, resolved at index time, null if none
  name      text,
  started   text,
  ended     text,
  parent    text,               -- fork parentSession, or '.meta' parentSessionId
  agent     text,               -- '.meta' agent name for subagents
  bytes     integer not null,
  mtime     integer not null,
  offset    integer not null,   -- bytes consumed, always on a line boundary
  entries   integer not null,   -- ENTRY cursor: entries consumed through offset
  tail_hash text,               -- sha1 of the 256 bytes preceding offset
  blocks    integer not null
);

create table if not exists blocks (
  id       integer primary key autoincrement,  -- never reuse: FTS rowids must stay unique
  session  text not null,
  seq      integer not null,   -- entry index in file order (0-based), counts skipped entries too
  blk      integer not null,   -- content-block index inside the entry
  entry_id text,
  role     text not null,
  kind     text not null,
  tool     text,
  ts       text not null,
  model    text,
  text     text not null       -- index copy: secret-redacted (§8.3), never truncated
);
create unique index if not exists blocks_pos on blocks(session, seq, blk);
create index if not exists blocks_ts on blocks(ts);

create virtual table if not exists blocks_fts using fts5(
  text, content='blocks', content_rowid='id', tokenize='porter unicode61'
);
create trigger if not exists blocks_ai after insert on blocks begin
  insert into blocks_fts(rowid, text) values (new.id, new.text);
end;
create trigger if not exists blocks_ad after delete on blocks begin
  insert into blocks_fts(blocks_fts, rowid, text) values ('delete', old.id, old.text);
end;

create table if not exists pins (
  id         integer primary key autoincrement,
  scope      text not null,                 -- 'project' | 'global'
  project    text not null default '',      -- '' for global: no NULL, see below
  key        text not null,
  path       text not null,
  first_line text not null,
  body       text not null,
  refs       text,
  mtime      integer not null,
  unique(scope, project, key)
);
create virtual table if not exists pins_fts using fts5(
  body, content='pins', content_rowid='id', tokenize='porter unicode61'
);
create trigger if not exists pins_ai after insert on pins begin
  insert into pins_fts(rowid, body) values (new.id, new.body);
end;
create trigger if not exists pins_ad after delete on pins begin
  insert into pins_fts(pins_fts, rowid, body) values ('delete', old.id, old.body);
end;
-- pins is the mutable table, so it needs the update path too: a plain
-- UPDATE leaves pins_fts matching the old body while snippet() renders the new
-- one, and INSERT OR REPLACE orphans the FTS row outright (§4).
create trigger if not exists pins_au after update on pins begin
  insert into pins_fts(pins_fts, rowid, body) values ('delete', old.id, old.body);
  insert into pins_fts(rowid, body) values (new.id, new.body);
end;
`

/** Derivation matters more than preservation: version 1 is the whole schema. */
const RESET_SQL = `
drop table if exists blocks_fts;
drop table if exists blocks;
drop table if exists pins_fts;
drop table if exists pins;
drop table if exists sessions;
`

/** pi's agent directory, resolved the way the host does without importing it. */
export function agentDir(): string {
    const override = process.env.PI_CODING_AGENT_DIR
    if (override) return path.resolve(override)
    return path.join(os.homedir(), '.pi', 'agent')
}

/**
 * `~/.pi/agent/log-memory/index.db` (§4). `LOGMEM_INDEX_PATH` is the test seam:
 * the tests and the eval must never touch the live index.
 */
export function defaultIndexPath(): string {
    const override = process.env.LOGMEM_INDEX_PATH
    if (override) return path.resolve(override)
    return path.join(agentDir(), 'log-memory', 'index.db')
}

/** Directory holding the index; also the parent `openIndex` creates. */
export function storeDir(): string {
    return path.dirname(defaultIndexPath())
}

/**
 * Creates every §4 object and stamps `PRAGMA user_version`. Idempotent, so the
 * load-time bootstrap (§5.0) and a rebuild can both call it.
 *
 * The stamp is a write, so this must only run when the version is not already
 * current: see `openIndex`.
 */
export function createSchema(db: DatabaseSync): void {
    db.exec(SCHEMA_SQL)
    db.exec(`pragma user_version = ${SCHEMA_VERSION}`)
}

/**
 * §5.0: creates the directory, opens the database read-write and creates the
 * schema when absent. Synchronous and cheap (milliseconds), which is what makes
 * registration independent of a completed build.
 *
 * **A current database is opened without taking the write lock.** The DDL plus
 * the `pragma user_version` stamp in `createSchema` are both writes, so running
 * them on every open made a second process — a new `pi` starting while another
 * one rebuilds, or the build worker's own connection — sit out the whole
 * `busy_timeout` and then throw `SQLITE_BUSY` (§5.5). Reading `user_version`
 * first costs nothing and keeps every command a no-op on the current schema,
 * which is what makes §5.0's registration work under contention.
 */
export function openIndex(indexPath: string = defaultIndexPath()): DatabaseSync {
    // Without this a genuine first-ever run is exactly the SQLITE_CANTOPEN case
    // §5.0 exists to prevent.
    fs.mkdirSync(path.dirname(indexPath), { recursive: true })
    const db = new DatabaseSync(indexPath)
    try {
        // Per-connection state and lock-free when the mode is already WAL, so
        // these stay ahead of the version check on every open. The order is
        // load-bearing: `journal_mode = WAL` is a **write** on a database that is
        // not already in WAL mode, so with no busy handler installed it throws
        // `database is locked` (errcode 5) instantly instead of waiting (§5.0).
        db.exec('pragma busy_timeout = 5000')
        db.exec('pragma journal_mode = WAL')
        const version = readUserVersion(db)
        if (version !== SCHEMA_VERSION) {
            // 0 is a fresh database; anything else is a schema we do not
            // recognise and therefore reset rather than migrate (§5.5).
            if (version !== 0) db.exec(RESET_SQL)
            createSchema(db)
        }
        return db
    } catch (error) {
        // Leaving a half-configured handle open would strand the WAL files.
        try {
            db.close()
        } catch {}
        throw error
    }
}

function readUserVersion(db: DatabaseSync): number {
    const row = db.prepare('pragma user_version').get()
    const value = row?.['user_version']
    return typeof value === 'number' ? value : Number(value ?? 0)
}

/**
 * §5.6/§5.7: the one busy predicate, for thrown errors and for reported reason
 * strings alike. It lives here rather than in `worker.ts` because the warm pass
 * needs it too, and `tail.ts` must not import the worker entry to get it.
 */
export function isBusyError(error: unknown): boolean {
    const code = (error as { errcode?: unknown } | null | undefined)?.errcode
    if (code === 5) return true
    const text = error instanceof Error ? error.message : String(error)
    return /database (table )?is locked|SQLITE_BUSY/i.test(text)
}
