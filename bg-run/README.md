# bg-run

Background shell jobs for pi: `bg_run`, `bg_list`, `bg_kill`, and a steering message that wakes the
agent when a job finishes. `/bg` prints the job list.

Forked from [pi-bg-run](https://github.com/huanhc1311/pi-bg-run) (MIT, huanhc1311) as a starting
point. The widget, panel, persistence and per-project sharing were dropped.

## Lifecycle

- A job is a detached `sh -c` process group and stays running until the whole group is empty: a
  backgrounded child keeps the job running after the shell exits, and `bg_kill` is not done while a
  child ignores SIGTERM. It logs to `$TMPDIR/bg-run-XXXXXX/<id>.log` (a private 0700 directory per session, logs 0600).
- Jobs belong to the session that started them. `session_shutdown` (quit, `/reload`, session
  replacement) stops them all, waiting at most 15 seconds per job. A job killed this way never wakes
  the next session.
- One process `exit` hook sends SIGTERM to live groups when pi dies without `session_shutdown`.
- `bg_kill` sends SIGTERM to the group, then SIGKILL after 10 seconds, and returns once the group has
  exited.
- At most 10 jobs run at once. Settled jobs stay listed until 50 newer ones push them out.

## Paseo control channel

Correlated request/reply over the shared `pi.events` EventBus. Channel names and payload
types live in `../paseo-control.ts` and are re-exported from `index.ts`.

- request channel: `paseo:bg-run:control`
- reply channel: `paseo:bg-run:control:reply`
- change channel: `paseo:bg-run:control:changed`
- describe request channel: `paseo:control:describe`
- describe reply channel: `paseo:control:describe:reply`
- availability event channel: `paseo:control:availability`

```ts
type ControlFailureCode = 'no_control_channel' | 'unsupported_version'

type BgRunControlRequest =
    | { version: 1; requestId: string; action: 'list' }
    | { version: 1; requestId: string; action: 'stop'; id: string }

type BgRunControlReply =
    | { version: 1; requestId: string; ok: true; runs: BgRunControlInfo[] }
    | {
          version: 1
          requestId: string
          ok: true
          id: string
          status: 'running' | 'completed' | 'failed' | 'killed'
      }
    | {
          version: 1
          requestId: string
          ok: false
          id: string
          reason: string
          code?: ControlFailureCode
      }

interface BgRunControlChange {
    version: 1
    runs: BgRunControlInfo[]
}

interface BgRunControlInfo {
    id: string
    label: string
    command: string
    status: 'running' | 'completed' | 'failed' | 'killed'
    startedAt: number // epoch milliseconds
    capabilities: ('stop')[]
}

interface ControlDescribeRequest {
    version: 1
    requestId: string
    target: 'subagent' | 'bg-run'
}

type ControlDescribeReply =
    | { version: 1; requestId: string; target: 'bg-run'; available: boolean }
    | {
          version: 1
          requestId: string
          target: 'bg-run'
          available: false
          code: 'unsupported_version'
          reason: string
      }

interface ControlAvailabilityEvent {
    version: 1
    target: 'subagent' | 'bg-run'
    available: boolean
}
```

Every request and event carries `version: 1`. A request with a missing or wrong version is
answered explicitly with `{ version: 1, requestId, ok: false, id, code: 'unsupported_version',
reason }` (or, for describe, `{ ..., available: false, code: 'unsupported_version', reason }`),
never with silence; malformed payloads without a string `requestId` are ignored. A payload
whose `target` is not `bg-run` is ignored on the shared describe channel, so the two
extensions answer independently of load order.

`list` replies `{ ok: true, runs }` with this session's jobs (running and recently settled),
each carrying state-derived `capabilities` (`stop` only while running). `stop` uses the same
path as `bg_kill`: it resolves after the job exits, and unknown or already settled ids reply
with a codeless `{ ok: false, id, reason }`. An action other than `list` or `stop` also replies
codeless. A live service's own refusals never carry a `code`; only transport-level refusals do.

`paseo:bg-run:control:changed` is emitted after every job start and settle with
`{ version: 1, runs }` while the session is live. The change subscription is attached on load
and `session_start` without duplicating on repeated starts, and detached on `session_shutdown`;
the next `session_start` reattaches it once.

The control and describe listeners are registered at extension load and kept for the bus
lifetime, gated on session state (a re-init on the same bus replaces the previous
registration). After `session_shutdown`, `list`/`stop` reply immediately with
`{ version: 1, ok: false, id, code: 'no_control_channel', reason: 'Pi background work control
is unavailable: the session is shut down' }`; `describe` replies `available: false`. On
`session_start` the extension emits `paseo:control:availability` with
`{ version: 1, target: 'bg-run', available: true }`, and on `session_shutdown` with
`available: false`. A caller that may have missed an event can send a correlated describe
request (`{ version: 1, requestId, target: 'bg-run' }`) and receive
`{ version: 1, requestId, target: 'bg-run', available }`; no reply means the extension is not
installed, so the caller can fail fast instead of waiting out a control timeout.
