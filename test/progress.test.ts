import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { ResolvedConfig, RoleDefinition, RoleName } from "../src/config.js";
import { runConfiguredFlow, type EngineDeps, type RunSummary } from "../src/engine.js";
import { formatProgressLines, type ProgressStage, type RunProgress } from "../src/progress.js";
import { resumeFlow } from "../src/resume.js";
import type { RpcClientLike, SubagentInfo } from "../src/rpc.js";

const taskFile = "T-001-progress.md";
const pass = "- verdict：通过\n- 证据：测试通过";

function config(defaultFlow: ResolvedConfig["defaultFlow"]): ResolvedConfig {
  const role = (name: RoleName): RoleDefinition => ({
    name, enabled: true, description: "", prompt: "", tools: [], skills: [],
    source: "package-default", jsonIgnored: false,
  });
  return {
    subagents: "herbertgao", board: ".tasks/", defaultFlow, fixBudget: 1,
    securityAudit: { trigger: "label", label: "security-sensitive" },
    roles: {
      planner: role("planner"), architect: role("architect"), coder: role("coder"), qa: role("qa"),
      reviewer: role("reviewer"), "security-auditor": role("security-auditor"),
    },
  };
}

function completed(id: string, type: string, result: string): SubagentInfo {
  return { id, type, result, description: "", status: "completed", depth: 1, startedAt: 1, durationMs: 12, toolUses: 3 };
}

class FakeRpc {
  readonly qaReplies: string[] = [];
  private readonly roles: string[] = [];
  waitDelayMs = 0;
  getInfo?: (id: string, reads: number) => SubagentInfo;
  private reads = 0;
  async ensureProtocol() { return { version: 2, features: [] }; }
  async spawn(type: string) {
    return { id: String(this.roles.push(type)) };
  }
  async waitForCompletion(id: string) {
    if (this.waitDelayMs) await new Promise(resolve => setTimeout(resolve, this.waitDelayMs));
    const type = this.roles[Number(id) - 1];
    return completed(id, type, type === "qa" ? this.qaReplies.shift() ?? pass : pass);
  }
  async get(id: string) {
    return this.getInfo?.(id, ++this.reads) ?? { ...completed(id, "coder", pass), toolUses: 0 };
  }
  async stop() { return { settled: true }; }
}

async function fixture(context: TestContext, flow: ResolvedConfig["defaultFlow"],
  interrupted = false) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-team-progress-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const boardDir = join(cwd, ".tasks");
  await mkdir(boardDir);
  const status = interrupted ? "已中断" : "待实现";
  const body = interrupted ? "\n## 实现记录\n实现已完成\n" : "";
  await writeFile(join(boardDir, taskFile), `# T-001：进度\n- 状态：${status}\n${body}`);
  const rpc = new FakeRpc();
  const events: RunProgress[] = [];
  const deps: EngineDeps = {
    cwd, boardDir, config: config(flow), rpc: rpc as unknown as RpcClientLike,
    onProgress: progress => events.push(progress),
    stallMs: 15, pollMs: 5,
  };
  return { deps, events, rpc };
}

type Step = readonly [stage: ProgressStage, rounds: number, fixRoundsUsed: number];

function assertProgress(events: RunProgress[], summary: RunSummary, steps: readonly Step[]) {
  assert.equal(summary.status, "通过");
  assert.deepEqual(events, steps.map(([stage, rounds, fixRoundsUsed]) => ({
    runId: summary.runId, taskId: summary.taskId, stage, rounds, fixRoundsUsed, fixBudget: 1,
    ...(stage !== "gate" && { activeRole: stage }),
  })));
}

test("small flow reports coder, gate and QA", async context => {
  const { deps, events } = await fixture(context, "small");
  const summary = await runConfiguredFlow(deps, { taskFile });
  assertProgress(events, summary, [["coder", 1, 0], ["gate", 1, 0], ["qa", 1, 0]]);
});

test("big flow reports architect through reviewer", async context => {
  const { deps, events } = await fixture(context, "big");
  const summary = await runConfiguredFlow(deps, { taskFile });
  assertProgress(events, summary, [
    ["architect", 0, 0], ["coder", 1, 0], ["gate", 1, 0], ["qa", 1, 0], ["reviewer", 1, 0],
  ]);
});

test("QA rejection updates the counters on the next coder spawn", async context => {
  const { deps, events, rpc } = await fixture(context, "small");
  rpc.qaReplies.push("- verdict：打回\n- 证据：测试失败\n- 打回原因：修复测试");
  const summary = await runConfiguredFlow(deps, { taskFile });
  assertProgress(events, summary, [
    ["coder", 1, 0], ["gate", 1, 0], ["qa", 1, 0],
    ["coder", 2, 1], ["gate", 2, 1], ["qa", 2, 1],
  ]);
});

test("small flow resumed at verification reports the gate first", async context => {
  const { deps, events } = await fixture(context, "small", true);
  const summary = await resumeFlow(deps, { taskFile });
  assertProgress(events, summary, [["gate", 0, 0], ["qa", 0, 0]]);
});

test("formatProgressLines renders the active role and the local gate", () => {
  const base = { taskId: "T-001", runId: "run-1", rounds: 2, fixRoundsUsed: 1, fixBudget: 3 };
  assert.deepEqual(formatProgressLines({ ...base, stage: "coder", activeRole: "coder" }), [
    "pi-team T-001 — coder", "agent: coder · fix 1/3 · round 2",
  ]);
  assert.deepEqual(formatProgressLines({ ...base, stage: "gate" }), [
    "pi-team T-001 — gate", "agent: — · fix 1/3 · round 2",
  ]);
  assert.match(formatProgressLines({ ...base, stage: "coder", activeRole: "coder", stalledRole: "coder", stalledForMs: 61000 })[2], /^STALLED: coder/);
});

test("reports a stall after an observed signature stays unchanged", async context => {
  const { deps, events, rpc } = await fixture(context, "small");
  rpc.waitDelayMs = 55;
  rpc.getInfo = (id) => ({ ...completed(id, "coder", pass), toolUses: 1, tokens: { input: 1, output: 1, total: 2 } });
  await runConfiguredFlow(deps, { taskFile });
  assert.ok(events.some(event => event.stalledRole === "coder" && (event.stalledForMs ?? 0) >= 15));
});

test("does not report a stall while the signature keeps changing", async context => {
  const { deps, events, rpc } = await fixture(context, "small");
  rpc.waitDelayMs = 55;
  rpc.getInfo = (id, reads) => ({ ...completed(id, "coder", pass), toolUses: reads,
    tokens: { input: 1, output: reads, total: reads + 1 } });
  await runConfiguredFlow(deps, { taskFile });
  assert.equal(events.some(event => event.stalledRole !== undefined), false);
});

test("does not report a stall without any progress signal", async context => {
  const { deps, events, rpc } = await fixture(context, "small");
  rpc.waitDelayMs = 55;
  rpc.getInfo = id => ({ ...completed(id, "coder", pass), toolUses: 0, tokens: undefined });
  await runConfiguredFlow(deps, { taskFile });
  assert.equal(events.some(event => event.stalledRole !== undefined), false);
});

test("clears a reported stall when the signature changes", async context => {
  const { deps, events, rpc } = await fixture(context, "small");
  rpc.waitDelayMs = 100;
  rpc.getInfo = (id, reads) => ({ ...completed(id, "coder", pass), toolUses: reads >= 8 ? 2 : 1,
    tokens: { input: 1, output: 1, total: 2 } });
  await runConfiguredFlow(deps, { taskFile });
  const stallIndex = events.findIndex(event => event.stalledRole === "coder");
  assert.ok(stallIndex >= 0);
  assert.equal(events[stallIndex + 1]?.stalledRole, undefined);
});
