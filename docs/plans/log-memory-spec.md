# log-memory — spec

Status: revision 6 — **APPROVED** by plan-critic pass 5 (PROCEED). Date 2026-12-07.
Rev 1 → critic: 19 issues. Rev 2 → 25. Rev 3 → 14, four introduced by rev 3's own fixes. Rev 4 → 3.
Rev 5 → PROCEED with three amendments, folded in here. §12 maps every finding to its disposition.
Rev 6 is what implementation starts from.

Replaces `.serena/memories` as the *injection path* and `agent-memory/` as the *memory extension*.
Pins stay as plain markdown, because they are the only part of the memory that a human writes.

## 1. What this is

A pi extension that gives agents memory by **searching their own event log** instead of by
maintaining a compressed store. This follows "The bitter lesson for agent memory" (Hatchery):

- Memory systems lose task-relevant information during ingest-time compression, because they must
  guess future queries. Agentic search over a lossless log defers compression to query time.
- Allowing an agent to run SQL + FTS5 over its own event log beats or matches specialised memory
  systems on every benchmark the article reports, at a fraction of the cost.
- The article's own data: sleep-time consolidation ("dreaming") adds ≈0 for frontier models and
  only helps weak ones. So there is no dreaming here, and no LLM extraction at ingest.

Pi already writes the log, so L2 is free and L1 is a derived index. The only real design work is L0.

```
L0  pins      .serena/memories/*.md, refs into the log        zero hops, ≤60 lines injected
L1  index     FTS5 + SQL over the log (derived, disposable)   one hop
L2  event log pi's session JSONL + subagent JSONL (verbatim)   the source of truth
```

### Non-goals (decided)

| Not doing | Why |
|---|---|
| Ingest-time extraction or summarisation | The thing the article measures as worse and more expensive. |
| Dreaming / sleep-time consolidation | +0.039 to −0.011 on frontier models (article §Results). |
| Vector embeddings | FTS5 + SQL is what the benchmark used; embeddings add a model dependency for no measured gain. |
| Deleting or rewriting log events | The log is append-only; the extension only reads it. |
| Note authoring UI | Pins are markdown; the `memory` skill and any editor keep working. |
| Indexing the system prompt | `sections` is prompt state, not experience, and indexing it would feed the injected block back into search (§7). |

## 2. Measured baseline (2026-12-07, drifts with every session)

| Fact | Value |
|---|---|
| Session files | 104, in 11 cwd dirs, 10 distinct header cwds |
| JSONL entries | 10,118 at this reading (grows every turn) — 9,486 `message`, 282 `model_change`, 205 `thinking_level_change`, 104 `session`, 17 `context_edit`, 11 `compaction`, 10 `custom`, 3 `session_info` |
| `system` messages | 65 — a **role**, not an entry type; `content` is `""` on all 65, `sections` non-empty on **64**, `toolsAdded`/`toolsRemoved` on 62 |
| Indexable block rows | ~14.9 k before compaction summaries; 11 more for compaction |
| Corpus characters | ≈17.4 M — tool results 6.9 M (≈40 %), thinking 6.8 M, tool-call args 2.7 M, assistant 0.8 M, user 0.08 M |
| Full rebuild, §4 schema | **3.8 s**, 30 MB DB (WAL, triggers, `autoincrement`) |
| Top tools by block count | bash 3473, read 316, ask_user_question 185, subagent 158 |
| Subagent corpus | 8 `<runId>.jsonl` + 10 `<runId>.meta` + 2 `<runId>.async/{status.json,transcript.jsonl}`; header `id` ≠ filename stem for all 8; the join key is `.meta.sessionHeaderId` (6 of 10 have it), the parent link is `.meta.parentSessionId` (10 of 10); 7 of 8 headers already carry the parent's cwd |
| Pins | 33 files, ~200 KB, 6 `.serena/memories` trees; `~/.pi/agent/memories/` is stale and ignored; the retired extension's live store at `~/.pi/memory/` (1.4 MB, `global/`, `projects/`) is **not** a pin root and must be migrated (§10) |
| 8-hex session prefixes | 14 collide, covering 30 of 104 → refs need ≥12 hex (§8.2) |

3.8 s for a whole-index rebuild is decisive: **no incremental-maintenance design**. Steady state is a
per-file tail append; a whole-index rebuild happens only for a cold DB, a `user_version` mismatch, or
`/log reindex` (§5.2).

Because the corpus is live (this review session is inside it), **acceptance is measured on a fixture
corpus**, not on hard-coded live counts. The live numbers above are a sanity check with ±tolerance.

Per `docs/plans/pi-session-persistence-facts.md`, the JSONL holds thinking, tool-call arguments and
tool results verbatim, with no scrubbing on the write path, and is append-only.

## 3. Decisions

| # | Fork | Decision |
|---|---|---|
| 1 | Relation to the existing notes | Two tiers. `log-memory` owns L1+L2; `.serena/memories` is demoted to L0 pins, still authoritative on disk. |
| 2 | What counts as an event | Every content block verbatim, plus subagent transcripts and compaction summaries. `system` entries are not indexed (empty `content`). The §8.3 redaction applies to the *index copy* only. |
| 3 | Default search scope | Current project **plus** sessions whose cwd is exactly the shared root (`/home/ubuntu/code`). Nothing else without `scope: "all"`. |
| 4 | Tool surface | The article's four, verbatim: `log_list`, `log_search`, `log_read`, `log_query`. |
| 5 | L0 mechanics | Files authoritative; inject current project + global keys only, capped and cached; pins also searchable through `log_search`. Refs are a trailing `refs:` line, no frontmatter. |
| 6 | Cleanup scope | Delete `agent-memory/` + symlink and the `sqlite-vec` dep; amend the `memory` skill; drop the AGENTS.md "load memories at session start" line. |
| 7 | Recall trigger | One cached system-prompt section per session, no per-turn nudge. |
| 8 | Verification | Unit tests + a 12-question recall eval on real history, baseline vs treatment. |

## 4. Data model

Derived index: `~/.pi/agent/log-memory/index.db` (SQLite, WAL, `busy_timeout=5000`).

```sql
create table sessions (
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

create table blocks (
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
create unique index blocks_pos on blocks(session, seq, blk);
create index blocks_ts on blocks(ts);

create virtual table blocks_fts using fts5(
  text, content='blocks', content_rowid='id', tokenize='porter unicode61'
);
create trigger blocks_ai after insert on blocks begin
  insert into blocks_fts(rowid, text) values (new.id, new.text);
end;
create trigger blocks_ad after delete on blocks begin
  insert into blocks_fts(blocks_fts, rowid, text) values ('delete', old.id, old.text);
end;

create table pins (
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
create virtual table pins_fts using fts5(
  body, content='pins', content_rowid='id', tokenize='porter unicode61'
);
-- pins_ai and pins_ad as above, PLUS:
create trigger pins_au after update on pins begin
  insert into pins_fts(pins_fts, rowid, body) values ('delete', old.id, old.body);
  insert into pins_fts(rowid, body) values (new.id, new.body);
end;
```

Pins are the **mutable** table, so they need all three triggers. Verified: a plain
`UPDATE pins SET body=…` leaves `pins_fts` matching the old body while `snippet()` renders the new
one; `INSERT OR REPLACE` leaves an orphan FTS row and the next `snippet()` fails with 267 while
`integrity_check` says ok. The rescan policy is therefore **delete-by-path then insert** inside one
transaction, never an upsert, with `pins_au` as belt and braces.

### Enums (measured against the corpus, not invented)

| `role` | `kind` | What produces a row |
|---|---|---|
| `user` | `text` | user text blocks |
| `assistant` | `text` / `thinking` / `toolCall` | assistant text, thinking, tool-call arguments (`tool` = name) |
| `toolResult` | `text` | tool output (`tool` = name); **there is no separate `toolResult` kind** |
| `compaction` | `summary` | the 11 compaction summaries — the most consolidated narrative in the log |
| `custom` | `text` | only when `data.content` is a string — 3 of the 10 customs have one; the other 7 carry only `data.targetId` and produce **no row** |
| `system` | — | **no row, ever**: `content` is empty on all 65 and the prompt lives in `sections`, which is never indexed (§7) |

**`context_edit` is not indexed.** All 17 in the corpus are `replacement: null`; there is no content
to carry. The consequence, stated because it is a real semantic choice: removing an entry from
*model context* does not remove it from *memory* — the original entry's blocks were indexed when they
were written and stay searchable. The log is the log. If content must be forgotten, the session file
is deleted (§5.4), not edited.

`branch` does not exist in this corpus; if it appears it is indexed as `role='compaction'`,
`kind='summary'`. Images and empty `content` arrays produce no row (§5.3 accounts for both).

### Three non-negotiable details, all reproduced under Node 24.19

- **External-content FTS5 does not maintain itself.** `delete from blocks` without the `'delete'`
  command first makes the next `snippet()` fail with `database disk image is malformed` (errcode 267)
  while `PRAGMA integrity_check` still reports `ok`. The `'delete'` command needs the **old text**,
  which is why it must be a trigger.
- **Rowids must not be reused.** A reused id makes a surviving FTS row render *different* text as its
  snippet — silently wrong. Hence `autoincrement`.
- **`NULL` defeats a `UNIQUE` constraint in SQLite**, and expressions are prohibited inside a table
  `UNIQUE(...)`. Hence `project text not null default ''` for the global tier: two identical global
  pins are then actually rejected.

Rebuild is **always in place** (`BEGIN IMMEDIATE; DELETE FROM blocks; …; reinsert; COMMIT`), never
`rm index.db` or a file swap: a WAL swap replays a stale `-wal` over the new database while
`integrity_check` still says ok. Deleting the file is a documented user action only while pi is not
running.

## 5. Index lifecycle

0. **Registration does not depend on the DB existing.** At load the extension `mkdir -p`s
   `~/.pi/agent/log-memory/`, opens the DB read-write and creates the schema if absent
   (milliseconds); registration depends on *that* open, which is what catches an unwritable
   directory. Without the `mkdir`, a genuine first-ever run is exactly the `SQLITE_CANTOPEN` case this
   section exists to prevent. A cold `index.db` therefore still registers tools —
   required, because §5.2 starts the build from a tool call, and a read-only handle on a nonexistent
   file fails `SQLITE_CANTOPEN` (verified), so requiring an open build before registering would
   deadlock exactly the print/rpc modes this design is for.
1. **Signature**: the file set (paths) plus `(size, offset, mtime)` per file, ~5 ms for the 114 files
   in both corpora.
2. **Stale is structural, and "build" never means "whole-index rebuild" by default.** Three distinct
   paths, and confusing them is a 100× cost difference:

   - **per-file index** (cheap, the steady state): a file that appeared, or whose `size > offset`,
     is consumed from `offset` (0 for a new file) by the §5.3 tail pass. A file that disappeared
     loses its rows by §5.4. A file whose `size < offset` or whose mtime moved with no growth is
     re-indexed from scratch *for that file only*.
   - **whole-index rebuild** (§4, 3.8 s): only on a *cold DB* (the `sessions` table is empty — the
     named trigger for a rolled-back first build), a `user_version` mismatch, or `/log reindex`. Never
     on a bare append and never on a new session file.
   - **cold start**: the first tool call in a process with no built index triggers the worker. Step 1c
     exposes `ensureIndex()`; step 2 is what wires it into the tool entry points.

   So a new session appearing at every session start costs one tail pass, not a rebuild.
   The build runs in a `worker_threads` worker with its own connection, so the main thread stays
   responsive and tools report `index warming (n/total)` from a `postMessage` progress counter while
   WAL lets readers see the last committed state. It starts on `session_start` **and** lazily on the
   first tool call. If the worker cannot start, the build runs synchronously on that call and reports
   elapsed time instead of progress.
3. **Warm pass**, on each tool call, stat only:
   - `size > offset`: hash the 256 bytes before `offset` and compare with `tail_hash`. Match → parse
     from `offset`; mismatch → grow-by-rewrite → re-index the file. `offset < 256` hashes what exists.
   - `size < offset`, or mtime moved with no growth → re-index the file (delete its blocks, triggers
     keep FTS correct, insert with new ids).
   - `offset` is **bytes consumed through the last complete `\n`**, never `stat.size`: an
     `appendFileSync` of a multi-MB tool result is not guaranteed line-atomic, and a partial trailing
     line would be parsed twice.
   - **Resume uses `sessions.entries`, not a row count.** Entries that produce no row: 282
     `model_change`, 205 `thinking_level_change`, 3 `session_info`, 17 `context_edit`, 7 of 10
     `custom`, every empty `content` array and every image-only message. A cursor derived from
     `blocks` would restart `seq` too low and, with `INSERT OR IGNORE`, silently **drop** the new
     rows instead of merely mislabelling them. The tail pass starts at `seq = entries`.
   - **`entries` advances for every line consumed, including unparsable or empty ones.** If only
     successfully classified entries incremented it, one malformed line would shift every later
     `seq` down — the same bug the cursor exists to prevent.
   - **The tail pass is one `BEGIN IMMEDIATE` transaction**: re-read `offset`/`entries` inside it,
     **then** parse from that offset, insert the blocks, then
     `UPDATE … SET offset=?, entries=?, bytes=?, mtime=?, tail_hash=? WHERE id=? AND offset < ?` so a
     worker rebuild committing in between cannot be overwritten by a stale cursor. Re-read → re-parse
     → insert; parsing before the lock would leave the start offset unguarded. Blocks are written
     before the cursor in the same transaction, so a crash re-parses the same bytes and
     `INSERT OR IGNORE` makes it idempotent.
   - All inserts are `INSERT OR IGNORE` against `blocks_pos`, so two processes racing over the same
     file converge instead of failing the unique index.
4. **Gone**: a session file that no longer exists loses its `sessions` row and its `blocks` rows.
5. **Schema version** in `PRAGMA user_version`; mismatch triggers the in-place rebuild of §4.
6. **Failure isolation**: if the DB cannot be opened, no tools register and the **`session_start`**
   hook emits one warning line (the only place `ctx.ui` exists to warn through; agent-memory notifies
   from the same hook for the same reason). After a successful open, every failure (file deleted mid-session,
   `SQLITE_BUSY`, pin scan error, unreadable root) surfaces as a tool-result error string; nothing
   throws out of a hook. Pin scans skip unreadable files and count them in `/log stats`.
7. `SQLITE_BUSY` after `busy_timeout` → the tool returns "index busy, retry" as its result.
   The worker side uses the same `busy_timeout`; if it loses the lock to a tail pass it retries the
   whole rebuild, which is idempotent by construction.

`tail_hash` detects truncation and rewrite-in-place. It does **not** detect a mid-file edit that
leaves the 256 bytes before `offset` intact — accepted, because pi's write path has exactly one
appender and no rewrite symbol (facts doc §2); the hash is defence in depth, not a guarantee.

Corpus roots are configurable and default to `~/.pi/agent/sessions` and `~/.pi/agent/subagents`,
deliberately independent of `ctx.sessionManager.getSessionDir()` so the §9 eval's throwaway sessions
never enter the corpus.

**Subagent specifics** (verified): the scan is **recursive** and matches `<runId>/**.jsonl` as well as
top-level `*.jsonl`, so the two `.async/transcript.jsonl` runs are included (decision 2 says
"subagent transcripts", not "some of them"). Metadata:

- `<runId>.jsonl` joins `<runId>.meta` by filename stem; the header id comes from
  `.meta.sessionHeaderId` when present, else the file's own first line. `parentSessionId` joins
  `sessions.id`; when the parent is not indexed, the subagent's own header cwd is used.
- `<runId>.async/transcript.jsonl` joins `<runId>.async/status.json` (`runId`, `state`, `steps[]`).
  No parent id is recorded there, so `parent` is null and `cwd`/`project` come from the transcript
  header, which is the real project cwd (`/home/ubuntu/code/paseo` in the sample).
- A `.meta` or `.async` without a `.jsonl` is normal, not an error; count it in `/log stats`.

Consequence, stated: **4 of 8 classic subagent transcripts inherit `cwd = /home/ubuntu/code`**, the
shared root, so they are visible in every project's default scope. That is decision 3 working as
intended, and it is the main cross-project vector (§11).

## 6. Tools

Registered only when the DB opens. All four take `cwd` from `ExtensionToolContext.cwd`.

### Scope resolution

Precomputed at index time: `sessions.cwd`, `.project`, `.toplevel`
(`git -C <cwd> rev-parse --show-toplevel`, once per distinct cwd, `null` when cwd is gone).

| `scope` | Predicate |
|---|---|
| `project` (default) | `cwd = :cwd` **OR** (`:toplevel` is not null **AND** `toplevel = :toplevel`) **OR** `cwd = :sharedRoot` |
| `all` | no filter |

There is deliberately **no string-prefix descendant clause**: `LIKE :cwd || '/%'` wildcard-bleeds
(`/home/ubuntu/myXproj/x` matches `/home/ubuntu/my_proj`), and a plain descendant rule at a
non-repo cwd such as `/home/ubuntu` would pull in 101 of 104 sessions. Toplevel equality already
covers monorepos and subdirectory sessions. `sharedRoot` defaults to `/home/ubuntu/code` and matches
that cwd **exactly** (21 sessions), never its descendants.

Consequence, stated: when cwd is `/home/ubuntu`, default scope is the 24 home sessions + 21 shared
sessions — not the 24 + 21 + every descendant the prefix rule would have pulled in (102 of 104).

### Contracts

| Tool | Contract |
|---|---|
| `log_list(scope?, corpus?, since?, until?, limit?)` | Sessions newest first: `id` (full uuid), `project`, `started`, `blocks`, `maxSeq`, `name`, first user line (≤80 chars). Default 30, max 100. |
| `log_search(query, scope?, role?, kind?, tool?, since?, until?, limit?)` | Pin hits first (labelled `[pin]`, unconditionally — bm25 from two FTS tables is not comparable), then block hits by bm25: `session`, `seq`, `role`, `tool`, `ts`, `snippet`, score. Default 10, max 50. |
| `log_read(session, fromSeq, toSeq, maxChars?)` | Verbatim entries `fromSeq..toSeq` from **L2**. Resolves the path from `sessions.path` by id or unique prefix; **falls back** to a recursive first-line scan of both corpus roots only when the row is missing (cold or unindexed session). The filename stem is not the session id, so the scan reads the first line. Measured 2.3 ms for 104 files, so the fallback is also the O(files) worst case; the warm path is a primary-key lookup. Clamps out-of-range seqs and says so. No redaction. `maxChars` default 20 000. |
| `log_query(sql)` | Read-only SQL over `sessions`, `blocks`, `pins`, `blocks_fts`, `pins_fts`. Rules below. |

`log_query`:

- Strip comments and a **trailing `;`** — `SELECT * FROM (select 1;) LIMIT 201` is a syntax error —
  then require the statement to start with `SELECT` or `WITH`, be a single statement, and contain
  neither `RECURSIVE` nor `ATTACH`/`PRAGMA`. This is UX only: `WITH … INSERT` is legal SQLite, so the
  prefix rule does not imply read-only.
- Enforcement is a second handle opened `{readOnly: true}` with `PRAGMA query_only = 1` (verified:
  writes rejected, and verified to work against a live WAL writer and a stale `-wal`). It fails only
  when the directory is unwritable *and* `-shm` is absent, in which case a read-write handle would
  fail too — so there is **no read-write fallback**; that condition is returned as an error. Earlier
  text claimed the fallback covered a writer-less WAL; that was wrong.
- Wrapped as `SELECT * FROM (<sql>) LIMIT 201`; 200 rows, each cell truncated to 2 000 chars, with a
  truncation note. The outer limit bounds rows, not work.
- Accepted risk, stated in the description: `node:sqlite` is synchronous and exposes no progress
  handler, so a pathological query blocks the process — the same exposure `bash` already has.

`log_search` query handling (verified failure modes: `c++` → `syntax error near "+"`;
`--session-dir` → `session NOT dir` → `no such column: dir`): split on whitespace **and `-`**, drop
remaining FTS5 operator characters from each token (`*`, `(`, `)`, `"`, `:`, `+`), quote each token,
join with `AND`. Deleting `-` instead of splitting turns the named case into `sessiondir` → 0 hits,
which is why the split is explicit. Empty after stripping → ask for terms. On an FTS5 error, retry
once as one quoted phrase, then surface the error verbatim.

Schema documentation lives in the tool descriptions (zero-hop, high scent): column names plus one
FTS5 example. No `describe` tool.

## 7. Injection

One system-prompt section, key `log-memory`, set on every `before_agent_start` by mutating
`event.systemPromptOptions.sections` (the host normalizes a fresh options object per run; returning
`{ systemPrompt }` would force a prompt and discard every other extension's sections).

**Prose**, fixed per session:

```
Your own past sessions are searchable, including the part of this session that compaction removed.
log_search finds snippets, log_read returns verbatim turns, log_query runs SQL, log_list lists
sessions. Pins below are a cache of frequently used facts and carry refs into the log: trust them
for orientation, verify against the log when the answer matters. Search before asking the user to
repeat context, and before asserting project history.
```

**Pin index**: `key — first line`, project pins then global pins, ≤60 lines and ≤2 400 chars, with
20 lines / 480 chars reserved for the global tier so a large project cannot erase it. Empty when no
pins exist.

The block is computed **lazily on the first `before_agent_start` of the session** and cached; it does
not depend on `session_start`, which is unreliable in `--print`/rpc modes. Re-reading the store per
turn would invalidate the provider's prompt cache from the first section onward, so it is re-inserted
verbatim. `/log pins` recomputes and swaps the cached block; the host only emits a `sections` patch
for sections that actually changed, so a refresh of unchanged pins costs nothing.

**The injected block is never indexed.** Sections are persisted as `sections`, not as content
blocks, and §4 indexes `content` only. Correcting two earlier claims: section payloads are the
*normal* case — `sections` is non-empty on **64 of 65** system messages and `toolsAdded`/
`toolsRemoved` on 62 — they are simply not content. The parser must ignore `sections` on every
system entry, and `/log stats` must count them separately (expect ~64, not 4) so a regression that
starts indexing them is visible.

## 8. Pins

### 8.1 Location and format

- Roots: `<sharedRoot>/.serena/memories/**/*.md` → `scope='global'`,
  `project=''` (this is the user's global store); `<toplevel>/.serena/memories/**/*.md` →
  `scope='project'`, `project=<toplevel>`. When toplevel *is* sharedRoot the path is scanned once and
  recorded as global, so the same pin cannot exist twice under two scopes.
- **Rows for paths that are no longer in the scan set are deleted in the same transaction**, but the
  delete is **qualified by the roots actually scanned** (`path like <root> || '/%'` per root, or a
  union of every `sessions.toplevel`). `pins` is one global table while the scan is per project, so an
  unqualified `not in` would delete project B's pins whenever project A rescans. And an **empty or
  failed scan set skips the delete entirely**: SQLite accepts `not in ()` and deletes every row
  (verified — it is not a syntax error), so a missing `.serena/memories` or an unreadable root would
  silently wipe the global tier and every other project's pins, with FTS staying consistent so
  nothing looks wrong. The same invariant applies to §5.4: a failed corpus scan is not an empty one.
  The rescan is: scan → `delete from pins where path not in (<scan set>) and path like <root esc>` per
  scanned root → delete-by-path → insert, all under one `BEGIN IMMEDIATE`.
  **Implementation note (rev 7).** The guard is *"the root could not be listed"*, not *"the scan set
  is empty"*, and the diff is done in JS over row ids per root, so no `not in ()` is ever built. That
  is required for the two behaviours to coexist: "a pin file deleted from disk loses its rows" must
  still hold when it was the last pin in that root, while a missing or unreadable root must delete
  nothing. A root that lists cleanly and holds zero `.md` files is the legitimate "all pins deleted"
  case and does remove that root's rows. `like` patterns escape `_` and `%` in the root path;
  unescaped, `/home/ubuntu/my_proj` wildcard-bleeds onto `myXproj` (verified).
- **Frontmatter is read, never written** (rev 7 — measured, the live store contradicts the earlier wording).
  The `memory` skill writes plain markdown, but serena's own notes do carry YAML frontmatter
  (`/home/ubuntu/code/.serena/memories/kefir/system.md` opens with `access: gated`), and files stay
  authoritative. A `---` block that opens on line 1 and closes on a later `---` line is metadata: it is
  excluded from `body` and therefore from `pins_fts`, and `first_line` comes from the first non-empty
  line after it. A `---` that does not open the file is a horizontal rule, and an unterminated block is
  body — the scanner never drops a note to a stray delimiter. Before this fix the injected index read
  `kefir/system — ---`, i.e. the one pin carrying an access marker showed nothing at all, and it was
  latent for every future serena note rather than a one-off.
  Consequences: `first_line` is a title in practice, a frontmatter-only note indexes an empty body
  (row kept, matches nothing), and a `refs:` line inside frontmatter is metadata, not a ref.
  Refs are a trailing line inside the body:

  ```
  refs: 01a0a080-c097@169, 01a0c11e-3f44@12
  ```

- Key = path relative to the memories root without `.md`. Malformed refs are ignored, not fatal.
- Write policy lives in the `memory` skill, not in code: search the log first; pin only what a search
  failed to find quickly; append a `refs:` line when the fact came from a session.

### 8.2 Ref resolution

Session ids are UUIDv7, so the first 32 bits are a millisecond timestamp: **8 hex chars collide**
(14 keys / 30 sessions measured at rev 2; **19 collisions covering 41 of 120 ids — 34 %** at rev 7).
12-hex and 16-hex prefixes were unique for all 120, so the ≥12 floor is exactly right on this corpus.
Note that the live pin store contains **0 `refs:` lines** (0 in the retired `~/.pi/memory` tree too), so
resolution is exercised only by unit tests until step 5/6 write refs. Refs use ≥12 hex chars
(`01a0c11e-3f44`) or the full id, resolved by
unique prefix. An ambiguous prefix in `log_read` returns candidate ids instead of guessing. A ref
resolving to nothing is reported as `dangling` by `/log pins`; the injected index does not validate
per turn.

### 8.3 Secret redaction in the index copy

The corpus contains at least one plaintext API key in a user message (verified). Search returning it
into context is a plausible accident; reading it on purpose is not a bug. So:

- Index time only, applied to `blocks.text`: mask `sk-[A-Za-z0-9_-]{20,}` (trailing `-`/`_` runs are
  handed back to the text so the mask is key-wide), `gh[pousr]_[A-Za-z0-9]{20,}`, `AKIA[0-9A-Z]{16}`,
  `xox[abp]-[A-Za-z0-9-]{10,}`, PEM private-key blocks (header through `-----END`, plus a
  header-only fallback for an unterminated block) and 64+ hex runs as `[REDACTED:<kind>]`.
- **Amendment (rev 7, measured on the live corpus).** The approved rule was `sk-[A-Za-z0-9]{20,}`,
  which cannot cross `-`: of 16 occurrences / 10 distinct `sk-` values in the 105 session files, **8
  occurrences (5 distinct) survived**, four of them completely unmasked — `sk-ant-api03-…` (108),
  `sk-or-v1-…` (73), a 28-char `sk-` key in an `api_key` map, and prose. That is the exact class of
  secret this section exists to catch, so the character class was widened and re-measured to 0
  survivors. Cost, accepted: a prose token of 20+ chars after `sk-` is masked too
  (`sk-learn-more-about-this-topic-here`), and an alnum suffix joins the match (`<key>-suffix` eats
  `-suffix`). Both are index-copy-only, bounded, and absent from this corpus; `log_read` still
  returns the file verbatim.
- `sessions.path` and the JSONL are untouched. **`log_read` does not redact** — it returns the file
  verbatim, because an explicit read is deliberate.
- Known limits, documented: `pins.body` is not redacted (a pin can quote a secret), a secret
  split across two blocks escapes per-block redaction, an AWS *secret* access key (40 base64 chars)
  has no rule of its own, and the PEM body guard is `(?!-----BEGIN)` rather than a bounded lazy body
  because the bounded form measured 3.2 s on a 0.8 MB flood of unterminated headers and still missed
  a 20 KB body; the guard form is 20.5 ms with no body-size limit.
- Covered by a test with a fixture key. The probe corpus is read-only — no key is ever printed in a
  report beyond its first 8 characters.

## 9. Verification

### 9.1 Unit tests

`node --test --experimental-strip-types`, run by `pnpm test` once the new glob is added (§10 step 6).

- Parsing: every entry type (`message`, `model_change`, `thinking_level_change`, `session`,
  `context_edit`, `compaction`, `custom`, `session_info`), every block type (`text`, `thinking`,
  `toolCall`), image-only and empty entries producing zero rows, and the real `system` shape from the
  committed fixture (non-empty `sections`, empty `content`) producing zero rows while bumping the
  `sections` counter.
- FTS: insert/delete/reindex keeps `blocks_fts` consistent (the malformed-image regression), rowids
  never reused, `snippet()` correct after a per-session re-index.
- Lifecycle: `offset` on a line boundary, partial trailing line not duplicated, `entries` cursor
  correct across entries that produce no row, grow-by-rewrite detected by `tail_hash`, shrink
  re-index, missing-file removal, `.meta`-only subagents, concurrent double-append idempotency.
- Scope: exact cwd, toplevel equality, subdirectory of a repo, non-repo cwd, shared-root exact match,
  `all`.
- Tools: read-only enforcement on both handles, `INSERT`/`ATTACH`/`PRAGMA`/trailing-`;` handling,
  row/cell caps, sanitization (`c++`, `--session-dir`, `a*b`, unbalanced quotes), `log_read` clamping,
  cold-index reads, ambiguous ref prefixes.
- Pins: refs parsing, 8-hex ambiguity rejection, dangling refs, injection caps, global-tier
  reservation, empty store, duplicate global pin rejected, **a pin file deleted from disk loses its
  rows and stops appearing in the injected index**.
- Failure (step 2, once tools exist): unwritable DB → no tools registered; DB deleted mid-session →
  error string, no throw.

### 9.2 Recall eval

The protocol is fixed here; `questions.json` is a step-5 deliverable and cannot be written at spec
time without faking the gate (see below).

**Question gate** (mechanical, applied before a question is accepted):

1. `rg -iF --hidden --no-ignore` over the project tree **and** that project's `.serena/memories`
   must return 0 hits for each `required` fact. `--hidden` is mandatory: plain `rg` skips
   `.serena/`, which is the one place the gate exists to check. Exclude `.git`, `node_modules` and
   the corpus roots (`~/.pi/agent/**`), and for a home-directory project (`/home/ubuntu`) exclude the
   corpus explicitly, or the gate is ungateable by construction.
2. The `required` facts must be **distinctive**, not tokens a model emits from general reasoning.
   Measured failure: `240` and `killed` are gate-passing only because the *string* is rare; a model
   answers both without memory. Requirement: each `required` fact must be an identifier, a number
   with its unit, or a name — not a common verb or a bare integer.
3. **Baseline-fails warm-up**: one `--print` baseline sample per question. If the baseline answers it
   correctly, the question is discarded. This is the only check that proves the log is *necessary*
   rather than merely not-copied.

**Candidate pool** with gate results from this pass (`--hidden --no-ignore`, 0 hits = passes):

| Topic | `required` candidate | Gate |
|---|---|---|
| Watt ceiling when two agents share the risen GPU | `240W` | pass |
| LM Studio quantization that was not picked up | `q5_k_m` | pass |
| NVMe model in the risen box | `SHGP31` | fail (3) → needs a narrower fact |
| Ghostty terminfo entry | `xterm-ghostty` | fail (1) |
| pi5 hardening items | `switchbot` | fail (2) |
| paseo sandbox SSH failure | `Host key verification failed` | fail (4) |
| vast-pearl install | `vast-pearl` | fail (1) |
| bwrap userns knob | `unprivileged_userns` | fail (2) |
| scout context cap | `64k` | untested |
| Undervolt/clock control choice | `LibreHardwareMonitor` | fail (91) |

Twelve rows are required before the run. **If fewer than 12 pass both the gate and the warm-up the
eval shrinks; the criteria are never loosened.** A smaller n makes the decision rule harder to
satisfy — that is stated rather than hidden.

**Correctness rule** for a sample: correct iff **every** `required` string is present
(case-insensitive) and **no** `forbidden` string is. The main thread judges; the harness only collects.

**Arms**: baseline `pi --print -ne`, treatment `pi --print -ne -e <repo>/log-memory`. `-ne` on both
sides is mandatory: this machine has 12 extensions installed, so a bare `-e` treatment would compare
"one extension" against "twelve". Each run is launched with `cwd` = the question's project directory,
because default scope is cwd-derived — forgetting this makes 8 of 12 questions out of scope by
construction. `--session-dir /tmp/log-memory-eval` keeps eval sessions out of the corpus; corpus
roots are pinned via env.

**Amendment (rev 7, measured).** Three corrections to the paragraph above, all found while building
the harness:
- **`pi` on this box is a bwrap wrapper that mounts `--tmpfs /tmp`** (`~/.pi/agent/bin/pi`). Inside
every spawned run `/tmp` is a fresh empty tmpfs, so `/tmp/log-memory-eval` isolation works by
*discarding* the sessions, not by persisting them somewhere harmless — which is fine for corpus
hygiene but means an index placed under `/tmp` would be rebuilt empty on each of the 72 runs and
invisible to any outside pre-build. The **index** therefore lives at
`~/.pi/agent/log-memory-eval/index.db` (separate from the live `log-memory/index.db`, inside the
wrapper's rw-bind, overridable via `LOGMEM_EVAL_INDEX_PATH`).
- **Pinning the corpus roots is not enough — `LOGMEM_INDEX_PATH` is mandatory.** Without it the
treatment arm would rebuild the *live* index from the fixture corpus, which deletes every row whose
session is not in the fixture. That is the §5.4/§8.1 "a scan of one thing is not a scan of nothing"
failure arriving through a different door.
- Both arms get identical env and identical argv except the `-e <path>` pair; the prompt is one argv
element after `--`, never a shell string.

**Preconditions**: index pre-built against a **fixture corpus**; `/log stats` asserts fixture counts;
one empty-prompt run per arm to measure fixed prompt overhead, reported separately.

**Minimum size, hard floor**: at least **6** questions must pass both the gate and the warm-up. The
exact two-sided McNemar floor at p ≤ 0.10 is 5 discordant pairs all one way (p = 0.0625); 4 gives
0.125, and 6-1 gives 0.125 while 7-1 gives 0.070. Fewer than 6 usable questions therefore cannot
reach significance whatever the result, and the run is **not performed**: the verdict is "eval
infeasible on this corpus", not "no evidence the tools help". The same statement is what keeps the
gate honest — shrinking the question set is allowed, loosening the gate is not.

**Decision rule**, single predicate: 3 samples per question per arm → majority per question → paired
binary outcomes → exact McNemar on discordant pairs, evidence at **p ≤ 0.10**. The eval can only
detect a large effect; a small one reads "no evidence" by construction. If p > 0.10, the §7 prose is
rewritten before the architecture is touched.

### 9.3 Outcome (rev 7, measured): eval infeasible on this corpus

The gate and the harness were built and run for real — 18 candidates mined, 16 past the mechanical
gate, 16 baseline warm-up runs — and **2 survived**. Below the floor of 6, so the 72-run matrix was
**not** performed. `log-memory/eval/questions.json` holds the two survivors; the per-candidate audit
is `log-memory/eval/QUESTIONS.md`. Criteria were not loosened.

The failure is structural, and it invalidates this section's premise rather than the tools':

- **The baseline arm can read anything.** It has bash and read tools, so it can grep
  `~/.pi/agent/sessions` directly, and it can open a pin, `~/.pi/agent/bin/pi`, a systemd drop-in, or
  another project's source. The extension sells *search*, not access control, so "the log is
  necessary" cannot be shown against an unrestricted baseline. 8 of the 16 warm-up runs were
  answered this way, including one that cited `~/.pi/memory/global/infra/risen-windows-box.md` by path.
- **Gate rule 1 is literal, and the failure mode is paraphrase.** It looks for the `required` string
  in one tree; `writeDurableChunk`, `schema 14` and `one-shot wrapper` were all answered from the
  project's own source without containing the literal.
- **String tests cannot detect a bad question.** One candidate had a false premise (no win64 asset
  was ever vetted), one asserted a fact that does not exist (`audio_cloze_gap_ms` vs the real
  `cloze_gap_ms`), and two timed out at 240 s. The distinctive-fact rule and the warm-up both only
  test the string.

A rerun needs two changes this spec cannot make on its own: close the baseline's view of the corpus
and of the memories trees (the `pi` wrapper already demonstrates the bind trick for `~/.ssh`), and
replace rule 1 with a semantic check ("can a competent agent answer this without the log"), which is a
judgement, not a `rg` invocation.

## 10. Implementation sequence

One subagent per step; the main thread verifies (`npx tsc --noEmit`, `npx eslint .`, tests) and
commits between steps.

| Step | Deliverable | Agent |
|---|---|---|
| 1a | `store/parse.ts`, `store/scan.ts`, `store/schema.ts`, `store/rebuild.ts`; `/log stats`, `/log reindex`. Tests: parsing (§9.1 rows 1–2), redaction, session/toplevel/project derivation, in-place rebuild idempotency. Fixture corpus committed under `testdata/`. | subagent |
| 1b | Tail and re-index functions over one file + DB: `offset`/`entries` resume, `tail_hash`, shrink/rewrite re-index, gone-removal, `INSERT OR IGNORE`. Tests: §9.1 lifecycle. | subagent |
| 1c | DB ownership and concurrency: `busy_timeout`, `BEGIN IMMEDIATE` ownership, worker-thread build with progress, lazy cold start on first tool call, sync fallback. Tests: concurrent double-append, busy path, worker failure fallback. | subagent |
| 2 | The four tools, scope resolution, sanitizer, read-only handles, caps, descriptions, **failure isolation** (cold-DB tool errors, no-throw hooks). Tests: §9.1 scope/tools/failure. | subagent |
| 3 | Pins: two-root scan, refs parsing, `pins_fts`, `/log pins`. Tests: refs, ambiguity, dangling, tiers. | subagent |
| 4 | Injection: prose, pin index, lazy per-session cache, `/log pins` refresh. Tests: caps, caching, empty store. | subagent |
| 5 | Eval harness, gated `questions.json` (12 rows, warm-up run), 72 runs, results table into §9.2. | subagent (runs) + main (judges) |
| 6 | Cleanup and registration — **main thread only**: delete `agent-memory/` + symlink; **migrate
  `~/.pi/memory/`** (the retired extension's live 1.4 MB store: `global/kefir/system.md`,
  `global/infra/risen-windows-box.md`, `projects/*`) into the matching `.serena/memories` trees as
  plain markdown, then archive the directory — it is not a pin root and its content has no other
  copy; drop `sqlite-vec` from `package.json` and update the lockfile; add
  `log-memory/**/*.test.ts` to the `test` script; AGENTS.md extension table + the two `agent-memory`
  paragraphs; delete the "start session by loading … .serena/memories" line; amend
  `~/.pi/agent/skills/memory/SKILL.md` to write `.serena/memories` markdown with a trailing `refs:`
  line and to search the log before writing; add the `log-memory` symlink; confirm a fresh `pi` loads
  with no extension errors. | main |

Step 1a owns the load-time bootstrap (§5.0) and the whole-corpus scan; 1b owns per-file tail/re-index
(including `.meta`-only runs); 1c owns ownership and concurrency; step 2 owns the failure-isolation
tests because they need the tool surface.

Step 1a implements §4 as written, `entries` included: no later step changes the schema, so 1a's
tests are not written against a moving target. 1b and 1c build on it in that order.

## 11. Risks

| Risk | Mitigation |
|---|---|
| Tool results dominate snippets (~40 % of corpus) | `role`/`kind`/`tool` filters; pins first; snippet width tuned in step 5. |
| Cross-project leakage | Default scope is cwd + toplevel + exact shared root. **Subagents inheriting the shared root are the real vector** (4 of 8) — inherent to decision 3, not a bug. **`log_read` and `log_query` are deliberately NOT scope-filtered** (rev 7 decision, code review item 7): a raw SQL tool that silently filters lies to the model, and `log_read` only resolves ids the model was already given. `select * from sessions` is therefore a cross-project enumeration path — accepted, because the corpus is the user's own and §11's concern is prompt pollution, not confidentiality. Stated in the tool descriptions instead. |
| The extension going quietly dead | Found by the rev 7 adversarial code review, all fixed before the symlink: a failed open was permanent once `journal_mode = WAL` lost a lock race before `busy_timeout` existed; an unsettled worker build hung every tool call forever while reporting `warming`; a one-shot deferred pin sync lost its race silently. The review itself is not kept — its findings are pinned by the tests listed in §9.1. |
| Secrets surfaced by an accidental search | §8.3 index-copy redaction; `log_read` verbatim by design. |
| Corpus growth (3.8 s at 17.4 M chars) | Worker-thread in-place rebuild; 10× is ~40 s, off the main thread. |
| Index and log disagree after an exotic rewrite | `tail_hash` + `entries` cursor; `log_read` bypasses the index anyway. |
| Model ignores the tools | §9.2 with a pre-registered, single decision rule. |
| Prompt-cache invalidation | Block computed once per session, lazily, and re-inserted verbatim; the host only patches changed sections. |
| A pathological `log_query` blocks the process | Accepted and documented; outer `LIMIT`, no recursive CTEs. |

## 12. Critic disposition

### Rev 5 (approval pass) — PROCEED with 3 amendments, all folded in

| # | Amendment | Applied |
|---|---|---|
| 1 | Pins `not in` delete must be root-qualified, and an empty/failed scan set must skip it — SQLite accepts `not in ()` and deletes every row (verified) | §8.1: root-qualified delete + skip-on-empty + the same invariant for `blocks` in §5.4 |
| 2 | Define "cold DB"; 1c exposes `ensureIndex()`, step 2 wires it | §5.2 |
| 3 | Refresh derived numbers: 272 KB → ~200 KB, 101 → 102, ~112 → ~114, 47 % → ~40 % | §2, §5.1, §6, §11 |

### Rev 4 findings (3 + 9 minor)

| # | Finding | Disposition |
|---|---|---|
| 1 | §5.2's stale predicate fires on every session start; §2 contradicts §5.3/§5.4 | **Accepted** — §5.2 now separates per-file index (steady state, includes a newly appeared file from `offset = 0`), whole-index rebuild (cold DB, `user_version` mismatch, `/log reindex` only), and cold start; §2's "rebuild from scratch when structure changes" deleted. |
| 2 | Pins whose files disappeared are never removed | **Accepted** — `delete from pins where path not in (<scan set>)` in the same transaction; test added to §9.1. |
| 3 | Step 6 leaves the live `~/.pi/memory` store unmentioned | **Accepted, verified** (1.4 MB, `global/kefir/system.md`, `global/infra/risen-windows-box.md`, `projects/*`, no copy in any `.serena` tree) — step 6 now migrates it to pins and archives the directory; the skill is repointed at `.serena/memories` + `refs:`. |
| m1 | §2 type counts summed to 10,004 vs 10,003 | **Accepted** — recounted from the live corpus (10,118 today, sums exactly); the table is dated and marked as drifting. |
| m2 | `system` is a role, not a type; the "4 patch entries" claim was wrong | **Accepted, verified** — 65 system messages, `sections` on 64, tool deltas on 62; §2, §4 and §7 rewritten. `/log stats` is told to expect ~64. |
| m3 | §9.1 said "synthetic changed-section entry" | **Accepted** — now the real shape in the committed fixture. |
| m4 | `.meta.sessionHeaderId` measured 6 of 10, not 7 | **Accepted** — corrected. |
| m5 | Enum table had no `system` row | **Accepted** — added, with "no row, ever". |
| m6 | §5.0 never creates the store directory | **Accepted** — `mkdir -p` stated. |
| m7 | Cursor `UPDATE` omitted `bytes`/`mtime`/`tail_hash`; parse happened outside the lock | **Accepted** — full column set, and re-read → re-parse → insert ordering. |
| m8 | §5.6 warns from a hook that does not exist at load | **Accepted** — `session_start`, where `ctx.ui` exists. |
| m9 | Step 1b test scope overlapped 1a; §5.0 had no owning step | **Accepted** — ownership split stated under the step table. |

Unchanged accepted risk from this pass: a same-size in-place rewrite is not detected (the hash is only
checked when `size > offset`); `tail_hash` is defence in depth for a single-appender write path.

### Rev 3 findings (14)

| # | Finding | Disposition |
|---|---|---|
| A | Cold start deadlocks: tools need an open DB, the build needs a tool call | **Accepted** — registration depends on opening/creating the schema at load, not on a completed build; §5.0. |
| B | "Stale" undefined; the signature forces a rebuild on every append | **Accepted** — structural stale predicate, growth is a warm pass; §5.2. |
| C | Warm pass can overwrite a fresher cursor and drop rows | **Accepted** — `BEGIN IMMEDIATE`, re-read, monotonic `UPDATE … WHERE offset < ?`, blocks before cursor; §5.3. |
| D | Pins are mutable and had no update trigger; `REPLACE` orphans FTS rows | **Accepted, reproduced** — `pins_au` plus a delete-by-path-then-insert rescan policy; §4. |
| E | §4 and §5.3 disagree on which entries emit rows | **Accepted, measured** — `custom` emits a row only with a string `data.content` (3 of 10); `context_edit` emits none, with the "memory ignores context edits" consequence stated; §4. |
| F | "No session has patched a section" is false | **Accepted, verified** — 4 patch entries exist; the argument now rests on sections not being content blocks; §7. |
| G | `.meta` parent-path derivation is not implementable | **Accepted** — join `parentSessionId` to `sessions.id`, else the subagent header cwd; `.meta.sessionHeaderId` is the real header-id source; §5. |
| H | `.async/transcript.jsonl` runs are outside the stated scope | **Accepted, verified** — the scan is recursive and `status.json` is the async metadata; §5. |
| I | Eval floor missing; McNemar example wrong | **Accepted** — hard floor of 6 usable questions, corrected arithmetic (5-0 = 0.0625; 6-1 = 0.125; 7-1 = 0.070); §9.2. |
| J | `log_read` first-line scan is O(files) with no preferred path | **Accepted** — primary-key lookup first, scan is the documented fallback, 2.3 ms measured; §6. |
| K | Read-only fallback rationale is wrong | **Accepted, verified** — no read-write fallback; the failure condition is returned as an error; §6. |
| L | `entries` must advance on unparsable lines | **Accepted** — stated; §5.3. |
| M | Step 1a would implement a schema that 1b changes | **Accepted** — `entries` is in 1a, note deleted; §10. |
| N | Shared-root pins have no tier representation | **Accepted** — the two pin roots map 1:1 to `scope`: `sharedRoot/.serena/memories` is the global tier (`project=''`), `<toplevel>/.serena/memories` is project scope; dedup by path; §8.1. |

### Rev 2 findings (25)

| # | Finding | Disposition |
|---|---|---|
| 1 | Gate cannot fail: `rg` skips hidden dirs; 8 of 12 rows fail | **Accepted, reproduced** — `--hidden --no-ignore` is now mandatory and the "verified" claim is withdrawn; §9.2 carries a candidate pool with per-row gate results instead of a fake table. |
| 2 | Home-directory project contains the corpus → ungateable | **Accepted** — corpus roots excluded explicitly in §9.2. |
| 3 | Absence of a token ≠ baseline can't answer | **Accepted** — distinctive-facts rule + baseline-fails warm-up, §9.2. |
| 4 | Grading predicate never defined | **Accepted** — one sentence in §9.2. |
| 5 | `project` field unused by the harness | **Accepted** — runs launch with `cwd` = the question's project, §9.2. |
| 6 | Treatment arm not isolated | **Accepted** — `-ne` on both arms, §9.2. |
| 7 | Decision rule self-contradictory | **Accepted** — single predicate, exact McNemar p ≤ 0.10, with the power consequence stated, §9.2. |
| 8 | `LIKE` prefix bleed | **Accepted, reproduced** — descendant clause removed; toplevel equality instead, §6. |
| 9 | Non-repo cwd matches 101 sessions | **Accepted** — same fix, plus the consequence is stated for `/home/ubuntu`, §6. |
| 10 | Subagent cwd claim wrong; subagents are the leakage vector | **Accepted, verified** (7 of 8 headers already parent cwd; 4 of 8 inherit the shared root) — §5 corrected, §11 names it. |
| 11 | `sessions.project` for subagents undefined | **Accepted** — inherited from the parent, else from the `.meta` parent path, §5. |
| 12 | `tail_hash` overstates detection | **Accepted** — bounded to truncation/rewrite, §5. |
| 13 | `seq` resume from `offset` is missing entry-cursor state | **Accepted** — `sessions.entries` added and the silent mislabelling explained, §4, §5.3. |
| 14 | Offset/hash edge cases | **Accepted** — `offset < 256` and no-partial-line handling stated, §5.3, §9.1. |
| 15 | `log_read` "verbatim, redaction included" is contradictory | **Accepted** — "log_read does not redact"; pin-body and split-block limits stated, §8.3. |
| 16 | Step 1b too large and mis-sequenced | **Accepted** — split into 1b/1c, failure tests moved to step 2, §10. |
| 17 | "Warming" unimplementable on a synchronous handle | **Accepted** — worker thread with progress, sync fallback, §5.2. |
| 18 | Pin cache depends on `session_start`, untested in print mode | **Accepted** — cache is lazy on first `before_agent_start`, §7. |
| 19 | Hard-coded acceptance counts drift | **Accepted** — fixture corpus for acceptance, live numbers as a tolerance check, §2. |
| 20 | Sanitizer deleting `-` turns `--session-dir` into `sessiondir` | **Accepted, reproduced** — split on `[\s-]`, §6. |
| 21 | Trailing `;` breaks the wrap | **Accepted, reproduced** — stripped before wrapping, §6. |
| 22 | `NULL` defeats the pins unique constraint; expression not allowed | **Accepted, reproduced both** — `project not null default ''`, §4. |
| 23 | Role/kind enums partly fictional; compaction undecided | **Accepted** — enum table rebuilt from measurement, compaction indexed as `summary`, `context_edit` as a descriptor row with no resurfaced content, §4. |
| 24 | `pnpm test` will not run the new suite | **Accepted** — step 6 adds the glob. |
| 25 | `/log pins` is not necessarily a cache invalidation | **Accepted** — the host patches only changed sections; wording corrected, §7. |

### Rev 1 findings (19)

All accepted or accepted-with-modification; the substantive ones survive in this revision:
FTS5 triggers and no-rowid-reuse (§4), in-place rebuild and concurrency (§4, §5), the toplevel column
(§4, §6), `.meta` handling (§5), ≥12-hex refs (§8.2), `maxSeq`/clamping/`log_read` without the index
(§6), index-copy redaction (§8.3), query sanitization and pins-first (§6), and the split sequence
(§10). Rejected as a blocker: the tokenizer (rev 1 #17) — `log_read`, `bg_run` and `getUserById` probe
identically under `unicode61`, `porter unicode61` and `tokenchars '_-'`; the real failure was query
operators, fixed in §6.

Still assumed rather than proven, and explicitly mitigated rather than hidden:
`session_start` in print mode (mitigated by lazy caching and first-tool-call cold start), and
`pi -ne -e <path>` loading exactly one extension (verified in `--help`; executed in step 5).
