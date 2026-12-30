# pi-team

Pi extension that turns one Pi session into a multi-role coding team: the main session dispatches, role agents implement, and independent verification decides what ships.

## Why pi-team?

`pi-subagents` (official or HerbertGao's) gives you the mechanism: spawn child agents, run workflows, review in parallel. pi-team gives you the process on top of it:

- **A fixed pipeline, not ad-hoc delegation.** The dispatcher only dispatches and never implements. Coder → test gate → QA → reviewer, with QA and reviewer sharing one 2-round fix budget; an exhausted budget escalates to a human.
- **A task board as the single source of truth.** `.tasks/` files carry status, implementation record, and QA verdicts — readable any time, resumable after interruption.
- **One command to start.** `/team init` writes the config, generates role files, and copies the skills each role needs. No hand-written agent files or workflow scripts.
- **Per-project teams.** `.pi/team.json` selects roles and overrides each role's model, prompt, skills, tools, and turn limit. A hand-edited `.pi/agents/<role>.md` always wins.
- **Verification independent of implementation, enforced by the engine, not by convention.** The coder cannot mark its own work done; the QA verdict decides.
- **Deterministic orchestration.** The flow runs in code over the subagents RPC bus; models do the work, they don't decide the flow.

v0.2.0 ships the full pipeline: big flow (architect, parallel coders, reviewer, security auditor), resume, progress widget, interactive dispatch, and cost accounting. If you prefer to script the pipeline yourself, pi-subagents workflows can express much of the same — pi-team's value is the enforced process, not the mechanism.

## Install

```bash
pi install git:github.com/fitchgc/pi-team@v0.2.0
```

Requires Pi ≥ 1.1.0 and `@herbertgao/pi-subagents` (the extension drives subagents through its cross-extension RPC bus). `pi.appendUsage()` is used when available in Pi ≥ 1.8. The official `pi-subagents` package uses a different RPC protocol (v1); pi-team ships an adapter for it — set `"subagents": "official"` in `.pi/team.json` (HerbertGao stays the default). Live verification of the official backend is still pending.

The package is not on npm yet, so `pi install npm:@fitchgc/pi-team` does not work today; install from GitHub as above until it is published.

## Quick start

```bash
/team init     # write .pi/team.json and generate role files for this project
/team roles    # show the effective roles, models, and where each came from
/team inbox    # list board tasks, human attention first
/team eval [N] # replay QA and reviewer on N completed tasks (default 5)
/team run <task-file>   # run the pipeline: architect -> coder -> gate -> QA -> reviewer
/team status   # show the active run: stages, active agents, fix budget left
/team resume <task-file>  # resume an interrupted run where it stopped
/team stop     # cancel the active attempt or a pending auto-resume
```

`/team run`, `/team resume`, and `team_dispatch` supervise the same task file until it passes, needs human attention, or runs out of retries. Keep Pi open: supervision runs in the extension process, not a daemon. After restarting Pi, use `/team resume` for an interrupted task.

## Inbox

`/team inbox` lists tasks in the configured board directory. Escalations and rejections come first, then interruptions, active work, pending tasks and passes. Each row shows the task ID, recorded status, title and next action. Escalation details come from the board, not a fresh model call.

## Replay evaluations

`/team eval 5` randomly samples up to five passed or rejected tasks with recorded QA verdicts. It sends only `需求`, `验收标准` and `实现记录` (or `diff 摘要`) to QA, then includes the new QA response for the reviewer. Missing inputs are reported before spawning. Replay uses a temporary working directory, not the checkout, and does not run the coder or test gate.

The command reports agreement and cost. `.tasks/eval-YYYY-MM-DD.md` (UTC, replaced on the same day) shows each comparison. A rejection by either role counts as a rejection; the historical comparison uses QA and any recorded review, not a later security audit. Replay usage goes through the normal cost callback without changing the source tasks.

## Configure per project

`.pi/team.json` selects which roles the project uses and overrides each role's model, prompt, skills, tools, and turn limit. A hand-edited `.pi/agents/<role>.md` always wins over the JSON. See `team.schema.json` for the full schema.

### CLI backend per role

Run `agy` interactively once to sign in, then set the coder's backend in `.pi/team.json`:

```json
{
  "roles": {
    "coder": { "backend": { "type": "cli", "preset": "agy", "timeoutMs": 1800000 } }
  }
}
```

Set `backend.enabled` to `false` to keep the CLI config visible while routing that role through the normal subagents backend.

Other roles still use the configured subagents backend. Routing applies even when a project agent file supplies the role prompt. The CLI receives that prompt followed by the task in a single argument (100 KiB combined UTF-8 limit). `/team eval` continues to use subagents.

- The `agy` preset requests JSON and sets `--print-timeout` in whole seconds rounded up. Without `timeoutMs`, the engine's four-hour limit applies. Set `backend.model` or the role's `model` to an agy slug; inherited Pi `provider/modelId` values are not forwarded.
- Headless agy uses auto permissions for file access and safe commands. The preset does not pass `--dangerously-skip-permissions`. `backend.args` appends optional flags. Only run trusted project configurations: CLI commands run with your local permissions.
- For another CLI, use `"backend": { "type": "cli", "command": "my-agent", "args": ["-p", "{prompt}"] }`. Arguments are passed directly without a shell, stdin is closed, and stdout is the result.
- CLI agents cannot be steered and report no costs. Mixed cost totals are partial; CLI spending does not count toward budget warnings or the dollar cap. `/team stop` terminates the process group.

### Per-task budget

```json
{
  "budget": { "perTaskUsd": 10, "warnAt": [0.7, 0.85] }
}
```

Omit `budget` for no limit. `perTaskUsd` must be positive. `warnAt` defaults to the fractions shown; use strictly increasing values from 0 to 1, or `[]` for no warnings. The board's `## 预算` section carries reported spending and one-time warnings across attempts. At or above the limit, the run escalates as `打回` with the amount spent and the cap. Raise the limit or remove `budget`, then `/team resume <task-file>`.

Checks use reported agent costs, not token estimates. The official adapter reports costs; a backend without cost data cannot enforce a dollar cap. A stage or already-running parallel workers can overshoot before costs arrive.

### Supervisor

The supervisor is on by default. These are the defaults in `.pi/team.json`:

```json
{
  "supervisor": {
    "enabled": true,
    "maxRetries": 3,
    "backoffMs": 5000,
    "stallGraceMs": 600000
  }
}
```

Set `"supervisor": { "enabled": false }` for the original single-attempt behavior. `maxRetries` (0–10) counts automatic resumes, not the first attempt. The delay doubles (5s, 10s, 20s by default). Both durations are nonnegative integer milliseconds; timers cap at 2,147,483,647 ms.

- **Retry:** `已中断` with a recognized network failure (e.g. `ECONNRESET`, DNS, failed fetch), npm cache miss or offline package, rate limit (429), gateway/service outage (502–504), child crash or timeout, or RPC disconnect/timeout. Only the current failure is classified, not earlier errors or task instructions.
- **Recover a stall:** after 10 minutes without a change to the reported progress signature, the widget shows `STALLED`. Progress clears the grace timer. If the stall lasts another 10 minutes by default, the supervisor aborts the attempt, lets the engine stop its children and release the lock, then resumes from the board using the same retry budget.
- **Stop:** `通过` is final. `打回` after the fix budget is exhausted, other rejections, configuration/permission errors and unknown interruptions escalate without auto-resume. `/team stop` and caller cancellation never trigger a retry.

## Status

Parallel coder tickets start in submission order within each dependency wave. The local limit is four unless `maxConcurrent` is set to a positive integer in `subagents.json`. The widget and `/team status` show the waiting count (`排队中`); `/team stop` cancels the queue and active workers. Parallel tasks still require the HerbertGao backend.

`/team status` shows the active attempt or a supervisor waiting between attempts. Automatic retries are silent; the task's `## 监督记录` section records the reason, delay and terminal outcome. Pi notifies you only on success, escalation or exhausted retries. Fix rounds are separate from supervisor retries; each resume uses the existing flow's fresh fix budget.

v0.2.0: big flow (architect, parallel coders, reviewer, security auditor), `/team status`, `/team resume`, progress widget, `team_dispatch` tool, and cost accounting on the official backend. npm publish is still pending.
