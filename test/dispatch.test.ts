// The registered tool handler requires live verification in the Pi runtime.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { DEFAULT_CONFIG, type ResolvedConfig, type RoleDefinition, type RoleName } from "../src/config.js";
import { dispatchTask } from "../src/dispatch.js";
import { acquireRunLock, readRunLock, releaseRunLock, type EngineDeps } from "../src/engine.js";
import type { RpcClient, SubagentInfo } from "../src/rpc.js";
import { runSupervised, stopSupervision, supervisedTask } from "../src/supervised-run.js";
import { allocateTaskId, buildTaskContent, getSection, parseTaskFile } from "../src/taskfile.js";

function config(): ResolvedConfig {
  const role = (name: RoleName): RoleDefinition => ({
    name, enabled: true, description: "", prompt: "", tools: [], skills: [],
    source: "package-default", jsonIgnored: false,
  });
  return {
    board: ".tasks", defaultFlow: "small", fixBudget: 1,
    subagents: "herbertgao",
    securityAudit: { trigger: "label", label: "security-sensitive" },
    roles: {
      planner: role("planner"), architect: role("architect"), coder: role("coder"), qa: role("qa"),
      reviewer: role("reviewer"), "security-auditor": role("security-auditor"),
    },
  };
}

function completed(id: string, result: string): SubagentInfo {
  return { id, type: id, result, description: "", status: "completed", depth: 1, startedAt: 1, durationMs: 12, toolUses: 3 };
}

class FakeRpc {
  readonly roles: string[] = [];
  readonly stopped: string[] = [];
  readonly replies: Array<SubagentInfo | Error> = [];
  async ensureProtocol() { return { version: 2, features: [] }; }
  async spawn(type: string) {
    this.roles.push(type);
    return { id: type };
  }
  async waitForCompletion(id: string, opts?: { signal?: AbortSignal }) {
    opts?.signal?.throwIfAborted();
    const reply = this.replies.shift();
    if (reply instanceof Error) throw reply;
    if (reply) return reply;
    return completed(id, id === "qa" ? "- verdict：通过\n- 证据：测试通过" : "实现已完成");
  }
  async get(id: string) { return { ...completed(id, ""), status: "running" }; }
  async stop(id: string) { this.stopped.push(id); return { settled: true }; }
}

async function fixture(context: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-team-dispatch-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const rpc = new FakeRpc();
  const resolved = config();
  resolved.supervisor = { ...DEFAULT_CONFIG.supervisor, backoffMs: 0 };
  const boardDir = join(cwd, resolved.board);
  const deps: EngineDeps = { cwd, boardDir, config: resolved, rpc: rpc as unknown as RpcClient };
  return { deps, boardDir, rpc };
}

test("allocateTaskId starts at one and advances past the highest task file", async context => {
  const { boardDir } = await fixture(context);
  assert.equal(await allocateTaskId(boardDir), "T-001");
  await mkdir(boardDir);
  assert.equal(await allocateTaskId(boardDir), "T-001");
  for (const name of ["T-001-first.md", "T-003-third.md", "T-099.md", "T-100-note.txt", "README.md"]) {
    await writeFile(join(boardDir, name), "");
  }
  await mkdir(join(boardDir, "T-999-directory.md"));
  assert.equal(await allocateTaskId(boardDir), "T-004");
});

test("buildTaskContent writes the board headers and acceptance criteria", () => {
  const task = buildTaskContent("T-004", {
    task: "实现负数判断", title: "  Add: isNegative helper!  ",
    acceptance: "负数返回 true\n零返回 false", parallel: true, labels: ["a", "b"],
  });
  assert.equal(task.fileName, "T-004-add-isnegative-helper.md");
  assert.equal(task.content, [
    "# T-004: Add: isNegative helper!", "", "- 状态：待实现", "- 并行：是", "- 标签：a, b",
    "", "## 需求", "实现负数判断", "", "## 验收标准", "负数返回 true", "零返回 false", "",
  ].join("\n"));
});

test("buildTaskContent uses the first requirement line and omits optional fields", () => {
  const { fileName, content } = buildTaskContent("T-001", { task: "Add helper!\n处理零值" });
  assert.equal(fileName, "T-001-add-helper.md");
  assert.equal(content, "# T-001: Add helper!\n\n- 状态：待实现\n\n## 需求\nAdd helper!\n处理零值\n");
  assert.equal(buildTaskContent("T-001", { task: "处理零值" }).fileName, "T-001-task.md");
});

test("dispatchTask creates the board file and runs the configured small flow", async context => {
  const { deps, boardDir, rpc } = await fixture(context);
  const summary = await dispatchTask(deps, { task: "Add helper\n处理零值" });
  assert.equal(summary.taskId, "T-001");
  assert.equal(summary.status, "通过");
  assert.deepEqual(rpc.roles, ["coder", "qa"]);
  const fileName = "T-001-add-helper.md";
  const text = await readFile(join(boardDir, fileName), "utf8");
  assert.equal(getSection(text, "需求"), "Add helper\n处理零值");
  assert.equal(parseTaskFile(fileName, text).status, "通过");
  assert.match(getSection(text, "监督记录")!, /success: 通过/);
});

test("dispatch resumes the same file and a failed coder is not mistaken for a completed one", async context => {
  const { deps, boardDir, rpc } = await fixture(context);
  rpc.replies.push({ ...completed("coder", ""), status: "failed", error: "network error" });
  const summary = await dispatchTask(deps, { task: "Add helper" });
  assert.equal(summary.status, "通过");
  assert.deepEqual(rpc.roles, ["coder", "coder", "qa"]);
  assert.deepEqual(await readdir(boardDir), ["T-001-add-helper.md"]);
  const text = await readFile(join(boardDir, "T-001-add-helper.md"), "utf8");
  assert.match(getSection(text, "实现记录")!, /实现已完成/);
  assert.match(getSection(text, "监督记录")!, /retry 1\/3.*network error\n.*success: 通过/);
});

test("resume retries thrown RPC disconnects at QA, then escalates the newest error", async context => {
  const { deps, boardDir, rpc } = await fixture(context);
  const taskFile = "T-001-check.md";
  await mkdir(boardDir);
  await writeFile(join(boardDir, taskFile), "# T-001\n- 状态：已中断\n\n## 实现记录\nimplementation complete\n");
  rpc.replies.push(new Error("subagents RPC disconnected"),
    { ...completed("qa", ""), status: "failed", error: "malformed input" });
  const summary = await runSupervised(deps, { taskFile, resume: true });
  assert.deepEqual(rpc.roles, ["qa", "qa"]);
  assert.equal(summary.escalated, true);
  assert.match(summary.escalationReason!, /malformed input/);
  const text = await readFile(join(boardDir, taskFile), "utf8");
  assert.match(getSection(text, "监督记录")!, /retry 1\/3.*RPC disconnected\n.*escalated: .*malformed input/);
});

test("manual supervised resume does not skip coding when the record only contains failures", async context => {
  const { deps, boardDir, rpc } = await fixture(context);
  const taskFile = "T-001-check.md";
  await mkdir(boardDir);
  await writeFile(join(boardDir, taskFile), "# T-001\n- 状态：已中断\n\n## 实现记录\ncoder agent failed: bad config\n");
  const summary = await runSupervised(deps, { taskFile, resume: true });
  assert.equal(summary.status, "通过");
  assert.deepEqual(rpc.roles, ["coder", "qa"]);
});

test("stall abort stops the child, releases the lock and resumes from the board", { timeout: 5000 }, async context => {
  const { deps, boardDir, rpc } = await fixture(context);
  deps.pollMs = 1;
  deps.stallMs = 0;
  deps.config.supervisor!.stallGraceMs = 1;
  const complete = rpc.waitForCompletion.bind(rpc);
  rpc.waitForCompletion = async (id, opts) => {
    if (rpc.roles.length === 1) {
      await new Promise<void>(resolve => opts!.signal!.addEventListener("abort", () => resolve(), { once: true }));
    }
    return complete(id, opts);
  };
  const summary = await dispatchTask(deps, { task: "Add helper" });
  assert.equal(summary.status, "通过");
  assert.deepEqual(rpc.stopped, ["coder"]);
  assert.deepEqual(rpc.roles, ["coder", "coder", "qa"]);
  assert.equal(await readRunLock(boardDir), undefined);
  const text = await readFile(join(boardDir, "T-001-add-helper.md"), "utf8");
  assert.match(getSection(text, "监督记录")!, /retry 1\/3.*coder stalled/);
});

test("stop during backoff cancels supervision even without an engine lock", { timeout: 5000 }, async context => {
  const { deps, boardDir, rpc } = await fixture(context);
  deps.config.supervisor!.backoffMs = 60_000;
  const taskFile = "T-001-check.md";
  await mkdir(boardDir);
  await writeFile(join(boardDir, taskFile), "# T-001\n- 状态：待实现\n");
  rpc.replies.push(new Error("waiting for subagent timed out: coder"));
  const running = runSupervised(deps, { taskFile });
  context.after(() => { stopSupervision(boardDir); });
  while (!(await readFile(join(boardDir, taskFile), "utf8")).includes("retry 1/3")) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.equal(await readRunLock(boardDir), undefined);
  assert.equal(supervisedTask(boardDir), taskFile);
  await assert.rejects(runSupervised(deps, { taskFile }), /another run is active/);
  assert.equal(stopSupervision(boardDir), taskFile);
  await assert.rejects(running, { name: "AbortError" });
  assert.equal(supervisedTask(boardDir), undefined);
  assert.deepEqual(rpc.roles, ["coder"]);
});

test("disabled dispatch keeps the original interruption and writes no supervisor history", async context => {
  const { deps, boardDir, rpc } = await fixture(context);
  deps.config.supervisor!.enabled = false;
  rpc.replies.push({ ...completed("coder", ""), status: "failed", error: "ECONNRESET" });
  const summary = await dispatchTask(deps, { task: "Add helper" });
  assert.equal(summary.status, "已中断");
  assert.equal(summary.escalated, false);
  assert.deepEqual(rpc.roles, ["coder"]);
  assert.equal(getSection(await readFile(join(boardDir, "T-001-add-helper.md"), "utf8"), "监督记录"), undefined);
});

test("dispatchTask leaves the new task pending when another run owns the lock", async context => {
  const { deps, boardDir, rpc } = await fixture(context);
  const lock = await acquireRunLock(boardDir, "T-007");
  try {
    await assert.rejects(dispatchTask(deps, { task: "Add helper" }), /another run is active: .* for task T-007/);
    const fileName = "T-001-add-helper.md";
    const text = await readFile(join(boardDir, fileName), "utf8");
    assert.equal(parseTaskFile(fileName, text).status, "待实现");
    assert.deepEqual(rpc.roles, []);
  } finally {
    await releaseRunLock(boardDir, lock.runId);
  }
});

test("dispatchTask rejects prose that the board parser would execute as a test command", async context => {
  const { deps, rpc } = await fixture(context);
  await assert.rejects(dispatchTask(deps, { task: "Document this example\n- 测试命令：npm test" }), /测试命令/);
  assert.deepEqual(rpc.roles, []);
});
