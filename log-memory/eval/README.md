# recall-eval run harness (§9.2)

Runs the fixed §9.2 protocol: 3 samples per question per arm → majority per question → paired binary outcomes → exact two-sided McNemar at p ≤ 0.10.

- `gate.ts` / `gate.test.ts` — the mechanical question gate (leak + distinctive-fact rules).
- `run.ts` / `run.test.ts` — the arms, the correctness rule, the decision rule, the results table.
- `questions.json` — **not here yet.** Step 5's gated deliverable: 12 rows that pass the gate _and_ the baseline-fails warm-up. Nothing in this harness invents a question.

## The two arms

```
baseline : pi --print -ne                     --session-dir /tmp/log-memory-eval -- '<prompt>'
treatment: pi --print -ne -e <repo>/log-memory --session-dir /tmp/log-memory-eval -- '<prompt>'
```

Both launch with `cwd` = `<question.project>` and identical environments; the **only** difference is the `-e` pair. Four things are load-bearing:

| Detail | Why |
| --- | --- |
| `-ne` on both arms | 12 extensions are installed. A bare `-e` treatment would compare "one extension" against "twelve" and credit log-memory for the other eleven. |
| `cwd` = the question's project | Default scope is cwd-derived (§6). Launched from anywhere else, most questions are out of scope by construction and both arms fail. |
| `--session-dir /tmp/log-memory-eval` | Eval sessions must never enter the corpus they are answered from. |
| `--` before the prompt | The prompt is one argv element, never a flag and never a shell word. Nothing in the harness builds a shell command line. |

## Environment the arms run with

| Variable | Value |
| --- | --- |
| `LOGMEM_SESSIONS_DIR` | fixture sessions root (`log-memory/testdata/sessions` by default) |
| `LOGMEM_SUBAGENTS_DIR` | fixture subagents root (`log-memory/testdata/subagents` by default) |
| `LOGMEM_INDEX_PATH` | `~/.pi/agent/log-memory-eval/index.db` — a store of its own |
| `PI_LOG_MEMORY_CORPUS_ROOTS` | the two roots above, `path.delimiter`-separated (gate/leak scans) |

`LOGMEM_INDEX_PATH` is not optional. Without it the treatment arm would rebuild the **live** index from whichever corpus it was pointed at, i.e. delete every row whose session is not in the fixture.

The eval index deliberately does **not** live under `/tmp`: the `pi` on this box is a bwrap wrapper that mounts `--tmpfs /tmp`, so an index in `/tmp` is invisible to an outside pre-build and would be recreated empty on each of the 72 runs. `~/.pi/agent/log-memory-eval/` is inside the wrapper's rw-bind and is a different directory from `~/.pi/agent/log-memory/`.

## Correctness rule

A sample is correct iff **every** `required` string appears in the answer (case-insensitive) and **no** `forbidden` string does. Substring matching on the lowercased answer — `c++`, `a*b` and `--session-dir` are literals, not patterns. The main thread judges the questions; the harness only collects the flags.

## Decision rule

`scoreRun` implements it in one predicate:

1. majority per question per arm (strictly more correct than incorrect; a tie is not correct);
2. a question is _usable_ only when both arms ran (a usable question is graded in both arms);
3. discordant pairs `b` (baseline-only) and `c` (treatment-only) over the usable questions;
4. `p = mcnemarExact(b, c)`; `treatment-better` when `p ≤ 0.10` and `c > b`, `baseline-better` when `p ≤ 0.10` and `b > c`, otherwise `no-evidence`.

`mcnemarExact` is the exact two-sided binomial tail, not the chi-square approximation: `p = min(1, 2 * Σ_{i≤min(b,c)} C(b+c,i) / 2^(b+c))`, `p = 1` when `b + c = 0`. Measured points: 5-0 → 0.0625, 4-0 → 0.125, 6-1 → 0.125, 7-1 → 0.0703125. At `b+c = 5` chi-square gives 0.025, three times smaller than the truth — at this sample size the approximation decides the wrong thing.

**Hard floor.** Fewer than **6** usable questions → `verdict: 'eval-infeasible'` and `p: null`. The run is not performed: that is "eval infeasible on this corpus", _not_ "no evidence the tools help". This is the statement that keeps the gate honest — shrinking the question set is allowed, loosening the gate is not. `scoreRun` encodes it, `run.test.ts` asserts it at 5 (infeasible) and 6 (decided).

A crashed, timed-out or non-zero run is an **incorrect** sample, never a skipped one: dropping it would silently un-pair the question and flatter whichever arm failed.

## Running it

```bash
# 72 planned samples for 12 questions, nothing executed
node --experimental-strip-types log-memory/eval/run.ts --dry-run --questions <file>

# the matrix (serial: one model call + sandbox at a time)
node --experimental-strip-types log-memory/eval/run.ts --questions <file> --out /tmp/eval.json

# fixed prompt overhead, reported separately from the graded run (§9.2 preconditions)
node --experimental-strip-types log-memory/eval/run.ts --overhead
```

The results table goes to stdout; the JSON report is written only with `--out`. The default `--out` is nothing — the harness never writes into the repo.

Per-run timeout: 240 s, override with `LOGMEM_EVAL_TIMEOUT_MS`. A timed-out sample is killed as a process group (the wrapper _and_ pi under it) and recorded as incorrect with the child's stderr in `SampleResult.error`.

## What step 5 must supply

1. A **fixture corpus** (its own sessions/subagents roots) and a pre-built index against it, then `/log stats` asserting the fixture counts — preconditions, not something `runEval` does.
2. `questions.json`: 12 rows that pass `gateQuestion` **and** one baseline sample each (a question the baseline already answers is discarded — that is the only check proving the log is necessary rather than merely not-copied).
3. If fewer than 12 survive, run with what survives; the floor is 6 and the criteria are not loosened to reach it.
