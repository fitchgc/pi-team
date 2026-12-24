# pi-team auto-resume supervisor — spec (2026-12-24, john approved)

Goal: unattended runs. Interruptions self-heal; user only hears terminal
outcomes (done / escalated / retries exhausted).

## Behavior
1. Wrap a run (`/team run`, `/team resume`, `team_dispatch`) in a supervisor
   loop inside the extension process (no external daemon).
2. After each attempt, read board status:
   - `通过` → terminal success, notify.
   - `已中断` → classify the interruption cause from the board record /
     run summary error text:
     - transient (network, npm/cache/offline package, rate limit, child
       agent crash/timeout, RPC disconnect) → backoff and auto-resume,
       max 3 auto-retries (configurable in `.pi/team.json`, e.g.
       `supervisor: { maxRetries, backoffMs }`), backoff doubling.
     - deterministic / unknown → do not blind-retry; escalate (notify)
       immediately. Unknown errors count as escalate, not retry.
   - `打回` with fix budget exhausted → escalate (existing behavior),
     notify.
3. Stall self-heal: existing stall detection reports STALLED after 10m of
   no progress-signature change. Supervisor: if stalled for a further
   configurable grace (default 10m), abort the stalled stage and resume
   the run; counts against the same retry budget. If the backend cannot
   abort a single stage, abort the run and resume from board state.
4. Notifications: terminal outcomes only (success / escalated / retries
   exhausted). Use Pi UI notify when available; also append a record to
   the board file. No per-retry noise (log to board record only).
5. Safety: supervisor never exceeds retry budget; never retries a task
   whose status is `通过`; respects existing run lock; a user-initiated
   stop (`/team stop` or abort signal) cancels supervision immediately
   and is NOT auto-resumed.
6. Config defaults must keep current behavior when supervisor disabled:
   `supervisor.enabled` default true for run/resume/dispatch? Decide:
   default ON (john wants unattended), opt-out via team.json.

## Implementation notes
- New `src/supervisor.ts`: pure loop + error classification, unit-testable
  with fake run/resume functions and fake timers/sleep injection.
- Wire in `extensions/team.ts` around existing run/resume/dispatch paths;
  reuse `resumeFlow` and board parsing; do not change flow internals.
- Error classification: keyword/pattern based on summary/record text,
  documented list, conservative (unknown → escalate).
- Tests: transient retry then success; transient exhausts budget →
  escalate; unknown error escalates without retry; user abort not
  resumed; stall grace triggers abort+resume; 通过 not retried;
  disabled config = single attempt. All existing tests keep passing;
  typecheck clean.
- Update README quick-start/status with supervisor behavior + config.
- Do NOT commit or push; leave working tree for review.
