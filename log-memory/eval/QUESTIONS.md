# Recall-eval question pool — audit

**Verdict: eval infeasible on this corpus.** 18 candidates were mined, 16 passed the mechanical gate,
16 got a baseline-fails warm-up run, and **2** survived human review. §9.2's hard floor is 6, so per
the spec the 72-run matrix is **not performed** and the verdict is "eval infeasible", not "no evidence
the tools help". `questions.json` holds the 2 survivors.

Measured 2026-12-07 against a corpus of 128 files / 57.9 MB. Baseline arm: `pi --print -ne`, `cwd` =
the question's project, `--session-dir $HOME/.cache/lm-qpool/sessions`, no `-e`. Serial, 240 s timeout.

| # | id | project | gate | baseline warm-up | verdict | reason |
|---|---|---|---|---|---|---|
| 1 | paseo-seatbelt-hash | code/paseo | pass | wrong — reported different hashes | **keep** | the two 16-hex hashes exist only in the 2026-11-08 deployment session (3 files); the baseline guessed a different edit pair |
| 2 | casa-github-key-fingerprint | code/paseo | pass | correct | discard | produced the SHA256 fingerprint |
| 3 | paseo-daemon-tmpdir | code/paseo | pass | correct | discard | read the systemd drop-in on disk |
| 4 | paseo-daemon-port | code/paseo | **fail** | not run | discard | literal present in the project tree |
| 5 | pi5-rp1pio-boot-warning | scratch | pass | correct | discard | read the `hosts/pi5` pin and live ssh |
| 6 | pi5-whisp-model | scratch | pass | correct | discard | read `whisp.json` on pi5 |
| 7 | kefir-pia-tunnel-interface | scratch | pass | **could not answer** | **keep** | needs the 2026-11-11 kefir session; corpus contains `utun4 (PIA) and utun5 (tailscale` verbatim |
| 8 | paseo-supervisor-durable-log | scratch | pass | correct | discard | the function is in paseo's own source |
| 9 | kefir-deploy-key | scratch | pass | **timeout 240 s** | discard | no answer, so no evidence either way — and a question the baseline cannot finish inside the budget is unusable in a 72-run matrix |
| 10 | woof-model-choice | scratch | pass | **timeout 240 s** | discard | as above |
| 11 | risen-sshd-start-type | scratch | pass | fact retrieved, required token absent | discard | baseline read the Windows-box records on disk |
| 12 | risen-tdr-registry-mitigation | scratch | pass | required token absent | discard | answer cites `~/.pi/memory/global/infra/risen-windows-box.md` — a file; after step 6 that content is a pin |
| 13 | risen-miner-launch-script-not-loop | scratch | pass | required phrase absent | discard | answer quotes `scripts/install-miner-control.ps1` from the repo it was asked about |
| 14 | risen-miner-version-upgrade | scratch | **fail** | not run | discard | literal present in the project tree |
| 15 | risen-miner-win64-digest | scratch | pass | "No such record exists — the premise doesn't hold" | discard | **false premise**: no win64 asset was ever vetted |
| 16 | yanki-schema-rollback-version | code/yanki | pass | required token absent | discard | answer cites `internal/store/migrations.go` — the baseline read the source |
| 17 | yanki-audio-setting-key | code/yanki | pass | wrong required fact | discard | question asserted `audio_cloze_gap_ms`; the real key is `cloze_gap_ms` |
| 18 | casa-sandbox-smoke-env | scratch | pass | required partially matched | discard | answer quotes `~/.pi/agent/bin/pi` — a readable file |

## Why the yield is 2/16, and why it is not the corpus's fault

The dominant false-keep mode is **the baseline answering from a file on disk**: its own project source
(#8, #13, #16), a pin (#5), the retired store (#12), a systemd drop-in (#3), or `~/.pi/agent/bin/pi`
(#18). Gate rule 1 checks for the literal `required` string in **one** project tree; it cannot detect a
paraphrase (#11, #13, #16) and it cannot see the other trees the baseline may read (pins, `~/.pi`,
other projects' sources).

The structural consequence, which §9.2 does not account for: **the baseline arm has bash and read
tools, so it can grep `~/.pi/agent/sessions` directly.** The extension's value is *search*, not access
control, so "the log is necessary" is unprovable against an unrestricted baseline. A future eval
needs the baseline's view of the corpus closed (a sandbox bind, as the `pi` wrapper already does for
`~/.ssh`), and gate rule 1 needs to be a *semantic* check, not a literal one.

Three candidates were also unusable on their own terms — one false premise (#15), one with a wrong
required fact (#17), two timeouts (#9, #10) — which is what the "distinctive fact" rule and the warm-up
are supposed to catch and did not, because both only test the *string*.

Criteria were not loosened to reach the floor: the 2 survivors are the only ones a baseline failed
while the log provably contains the answer.
