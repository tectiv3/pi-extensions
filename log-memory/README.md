# log-memory

Memory by searching the session log instead of maintaining a compressed store. Pi already writes
every content block verbatim to `~/.pi/agent/sessions/**/*.jsonl`; this extension indexes that log and
gives the agent four tools to search it, plus a small index of hand-written pins in the system prompt.

Replaces `agent-memory/` as the memory extension and `.serena/memories` as the *injection path* — pins
stay as plain markdown, because they are the only part of the memory a human writes.

Design, measurements and the reasoning behind every threshold: `docs/plans/log-memory-spec.md`.

## Tiers

```
L0  pins      .serena/memories/**/*.md, refs into the log        zero hops, ≤60 lines injected
L1  index     FTS5 + SQL over the log (derived, disposable)      one hop
L2  event log pi's session JSONL + subagent JSONL (verbatim)     the source of truth
```

There is no ingest-time summarisation, no sleep-time consolidation and no vector index. Compression
is deferred to query time.

## Tools

| Tool | Returns |
|---|---|
| `log_list` | Sessions newest first: id, project, started, blocks, maxSeq, name, first user line. |
| `log_search` | Pin hits first (labelled `[pin]`), then blocks by bm25: session, seq, role, tool, ts, snippet. |
| `log_read` | Verbatim JSONL entries `fromSeq..toSeq` from the file, not the index. No redaction. |
| `log_query` | One read-only SQL statement over `sessions`, `blocks`, `pins` and the two FTS tables. |

Default scope is the current cwd, its git toplevel, and sessions whose cwd is exactly the shared root
(`/home/ubuntu/code`). `scope: "all"` removes the filter. `log_read` and `log_query` are deliberately
**not** scope-filtered: a SQL tool that silently filters lies to the model.

## Index

`~/.pi/agent/log-memory/index.db` — SQLite, WAL, `busy_timeout=5000`, disposable. Override with
`LOGMEM_INDEX_PATH`; corpus roots with `LOGMEM_SESSIONS_DIR` and `LOGMEM_SUBAGENTS_DIR` (all three are
test/eval seams as much as configuration).

- **Warm pass** on every tool call, stat-only: 6–9 ms for ~120 files, no file body is read. A file that
  grew is consumed from its stored byte offset; `tail_hash` catches truncation and rewrite-in-place.
  A per-file re-index costs ~100 ms and only happens when a file actually changed shape.
- **Whole-index rebuild** (~6 s at 57 MB, up to 9 s for a reindex that must also delete 17 k FTS rows)
  only on a cold DB, a `user_version` mismatch, or `/log reindex`. It runs in a worker thread with its
  own connection; the main thread keeps answering reads from the last committed state. If the worker
  cannot start, it runs synchronously and reports elapsed time.
- One writer of the row shape, `BEGIN IMMEDIATE` per file pass, `insert or ignore` against
  `blocks_pos`, and a monotonic `update … where offset < ?` so a stale cursor cannot move backwards.
- A concurrent `pi` process is safe: a second open takes no write lock when the schema is current, and
  a lost lock is retried rather than fatal.

## Pins

`<sharedRoot>/.serena/memories/**/*.md` is the global tier, `<toplevel>/.serena/memories/**/*.md` the
project tier; the same directory is never scanned twice. Key = path under the memories root without
`.md`. Plain markdown, no frontmatter added — though frontmatter that serena or a hand-written note
already carries is skipped rather than indexed. A trailing `refs:` line points into the log:

```
refs: 01a0a080-c097@169, 01a0c11e-3f44@12
```

≥12 hex characters of the session id (8 collide — UUIDv7 prefixes are timestamps) and `@<seq>`, the
line index with the session header at 0. The write policy lives in the `memory` skill: search the log
first, pin only what a search failed to find quickly.

## Commands

- `/log stats` — session/block/pin counts per corpus, the `system`-entry `sections` count (the
  tripwire proving prompt sections are not indexed), conflicts and skipped files.
- `/log reindex` — whole-index rebuild through the same single-flight path.
- `/log pins` — rescan the pin roots, rebuild the injected block, list dangling refs.

## Redaction

`blocks.text` is masked at index time for `sk-…`, `gh[pousr]_…`, `AKIA…`, `xox[abp]-…`, PEM private-key
blocks and 64+ hex runs. `log_read` does not redact — an explicit read is deliberate. `pins.body` is not
redacted either. Known limits: a secret split across two content blocks escapes per-block redaction,
and an AWS *secret* key has no rule of its own.

## Tests

`pnpm test` from the repo root, or `node --test --experimental-strip-types log-memory/**/*.test.ts`.
368 tests. They run against fixtures and temp DBs; nothing writes to the live index or the corpus.

`log-memory/eval/` holds the recall-eval harness, the mechanical question gate, and — measured on this
corpus — the outcome: **eval infeasible** (2 questions survived out of 18; the floor is 6). See
`log-memory/eval/QUESTIONS.md` for why, and `docs/plans/log-memory-spec.md` §9.3.
