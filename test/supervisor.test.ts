import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_CONFIG } from "../src/config.js";
import type { RunSummary } from "../src/engine.js";
import type { RunProgress } from "../src/progress.js";
import { classifyInterruption, supervise, type BoardState } from "../src/supervisor.js";

const interrupted: RunSummary = {
  taskId: "T-001", runId: "run-1", status: "已中断", rounds: 1, fixRoundsUsed: 0,
  gatePassed: false, qaEvidence: "", escalated: false,
};
const coder: RunProgress = {
  runId: "run-1", taskId: "T-001", stage: "coder", activeRole: "coder", rounds: 1, fixRoundsUsed: 0, fixBudget: 2,
};
const stalled = { ...coder, stalledRole: "coder", stalledForMs: 600_000 };

function fixture() {
  const controller = new AbortController();
  const board: BoardState = { status: "已中断", error: "coder agent failed: ECONNRESET" };
  const attempts: string[] = [];
  const records: string[] = [];
  const waits: number[] = [];
  const options: Parameters<typeof supervise>[0] = {
    config: { ...DEFAULT_CONFIG.supervisor }, signal: controller.signal,
    async run() { attempts.push("run"); return interrupted; },
    async resume() { attempts.push("resume"); return interrupted; },
    async readBoard() { return { ...board }; },
    async record(message) { records.push(message); },
    async sleep(ms) { waits.push(ms); },
  };
  return { options, controller, board, attempts, records, waits };
}

test("only known transient failures are retryable", () => {
  for (const error of ["network error", "fetch failed", "EAI_AGAIN", "npm ERR! code ENOTCACHED", "npm cache miss",
    "HTTP 429", "rate limited", "child agent crashed", "waiting for subagent timed out: 4", "subagents RPC disconnected",
    "Error: Error reading response: malformed server-sent event JSON."]) {
    assert.equal(classifyInterruption(error), "transient", error);
  }
  for (const error of ["", "unknown", "coder agent failed: (no error)", "unsupported pi-subagents protocol version 3",
    "npm ERR! EACCES: permission denied, open cache", "invalid model", "malformed RPC reply", "test assertion failed",
    "invalid timeout configuration", "npm cache command not found", "test crash fixture is missing"]) {
    assert.equal(classifyInterruption(error), "escalate", error);
  }
});

test("a summary error can identify a transient interruption with no board detail", async () => {
  const { options, board, records } = fixture();
  board.error = undefined;
  options.config.maxRetries = 0;
  options.run = async () => ({ ...interrupted, error: "subagents RPC timed out: ping" });
  const result = await supervise(options);
  assert.equal(result.escalated, true);
  assert.match(records[0], /retries exhausted \(0\): subagents RPC timed out: ping/);
});

test("transient interruption backs off then resumes to a single success", async () => {
  const { options, board, attempts, records, waits } = fixture();
  options.resume = async () => {
    attempts.push("resume");
    board.status = "通过";
    return { ...interrupted, status: "通过", gatePassed: true };
  };
  const summary = await supervise(options);
  assert.equal(summary.status, "通过");
  assert.deepEqual(attempts, ["run", "resume"]);
  assert.deepEqual(waits, [5_000]);
  assert.match(records[0], /retry 1\/3/);
  assert.deepEqual(records.slice(1), ["success: 通过"]);
});

test("backoff doubles and never exceeds the retry budget", async () => {
  const { options, attempts, records, waits } = fixture();
  const summary = await supervise(options);
  assert.equal(summary.escalated, true);
  assert.match(summary.escalationReason!, /retries exhausted \(3\)/);
  assert.deepEqual(attempts, ["run", "resume", "resume", "resume"]);
  assert.deepEqual(waits, [5_000, 10_000, 20_000]);
  assert.equal(records.length, 4);
  assert.match(records[3], /escalated: retries exhausted/);
});

test("unknown interruptions and exhausted fix budgets escalate immediately", async () => {
  for (const status of ["已中断", "打回"] as const) {
    const { options, board, attempts, records, waits } = fixture();
    board.status = status;
    if (status === "打回") {
      options.run = async () => {
        attempts.push("run");
        return { ...interrupted, status, escalated: true, escalationReason: "fix budget exhausted" };
      };
    } else board.error = "unexpected result";
    const summary = await supervise(options);
    assert.equal(summary.escalated, true);
    assert.deepEqual(attempts, ["run"]);
    assert.deepEqual(waits, []);
    assert.match(records[0], /^escalated: (unexpected result|fix budget exhausted)/);
  }
});

test("a passed board wins over an interrupted summary, including during backoff", async () => {
  for (const duringWait of [false, true]) {
    const { options, board, attempts, records } = fixture();
    if (duringWait) options.sleep = async () => { board.status = "通过"; };
    else board.status = "通过";
    assert.equal((await supervise(options)).status, "通过");
    assert.deepEqual(attempts, ["run"]);
    assert.equal(records.at(-1), "success: 通过");
  }
});

test("user cancellation during an attempt or backoff prevents any resume", async () => {
  for (const duringWait of [false, true]) {
    const { options, controller, attempts, records } = fixture();
    if (duringWait) options.sleep = async () => controller.abort();
    else options.run = async signal => {
      controller.abort();
      assert.equal(signal.aborted, true);
      return interrupted;
    };
    await assert.rejects(supervise(options), { name: "AbortError" });
    assert.ok(!attempts.includes("resume"));
    assert.ok(records.every(entry => entry.startsWith("retry")));
  }
});

test("stall grace aborts only the attempt and spends the same budget as a network failure", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { options, board, records, waits } = fixture();
  options.config.maxRetries = 1;
  options.run = async (signal, progress) => {
    progress(stalled);
    context.mock.timers.tick(599_999);
    assert.equal(signal.aborted, false);
    context.mock.timers.tick(1);
    assert.equal(signal.aborted, true);
    board.error = "run aborted by user";
    signal.throwIfAborted();
    return interrupted;
  };
  options.resume = async signal => {
    assert.equal(signal.aborted, false);
    board.error = "RPC disconnected";
    return interrupted;
  };
  const summary = await supervise(options);
  assert.equal(summary.escalated, true);
  assert.match(records[0], /coder stalled/);
  assert.match(records[1], /retries exhausted/);
  assert.deepEqual(waits, [5_000]);
});

test("progress recovery clears the stall timer", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { options, board } = fixture();
  options.run = async (signal, progress) => {
    progress(stalled);
    progress(coder);
    context.mock.timers.tick(600_000);
    assert.equal(signal.aborted, false);
    board.status = "通过";
    return { ...interrupted, status: "通过" };
  };
  assert.equal((await supervise(options)).status, "通过");
});

test("disabled supervision preserves a single attempt and its raw result", async () => {
  const { options, attempts, records, waits } = fixture();
  options.config.enabled = false;
  options.readBoard = async () => assert.fail("unexpected board read");
  assert.equal(await supervise(options), interrupted);
  assert.deepEqual(attempts, ["run"]);
  assert.deepEqual(records, []);
  assert.deepEqual(waits, []);
});
