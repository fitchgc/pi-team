import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { ResolvedConfig, RoleDefinition, RoleName } from "../src/config.js";
import { dispatchTask } from "../src/dispatch.js";
import { runConfiguredFlow, type EngineDeps } from "../src/engine.js";
import { runSupervised } from "../src/supervised-run.js";
import type { AgentCost, RpcClientLike, SubagentInfo } from "../src/rpc.js";

const taskFile = "T-001-cost.md";
const pass = "- verdict：通过\n- 证据：测试通过";

function config(subagents: ResolvedConfig["subagents"]): ResolvedConfig {
  const role = (name: RoleName): RoleDefinition => ({
    name, enabled: true, description: "", prompt: "", tools: [], skills: [],
    source: "package-default", jsonIgnored: false,
  });
  return {
    subagents, board: ".tasks/", defaultFlow: "small", fixBudget: 1,
    securityAudit: { trigger: "never", label: "security-sensitive" },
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
  readonly roles: string[] = [];
  constructor(readonly backend: ResolvedConfig["subagents"] = "herbertgao") {}
  async ensureProtocol() { return { version: this.backend === "official" ? 1 : 2, features: [] }; }
  async spawn(type: string) { return { id: String(this.roles.push(type)) }; }
  async waitForCompletion(id: string) {
    const type = this.roles[Number(id) - 1] ?? "";
    return completed(id, type, type === "qa" ? pass : "done");
  }
  async stop() { return { settled: false }; }
}

const coder = { costUsd: 0.008, inputTokens: 20, outputTokens: 5 };
const qa = { costUsd: 0.0043, inputTokens: 10, outputTokens: 3 };
class CostRpc extends FakeRpc {
  constructor(private readonly qaCost?: AgentCost) { super("official"); }
  async cost(id: string) { return id === "1" ? coder : this.qaCost; }
}

async function fixture(context: TestContext, rpc: FakeRpc): Promise<EngineDeps> {
  const cwd = await mkdtemp(join(tmpdir(), "pi-team-cost-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const boardDir = join(cwd, ".tasks");
  await mkdir(boardDir);
  await mkdir(join(cwd, ".pi"));
  await writeFile(join(cwd, ".pi", "team.json"), JSON.stringify({ subagents: rpc.backend }));
  await writeFile(join(boardDir, taskFile), "# T-001：成本\n- 状态：待实现\n");
  return { cwd, boardDir, config: config(rpc.backend), rpc: rpc as unknown as RpcClientLike };
}

test("small flow reports coder and QA cost in completion order", async context => {
  const deps = await fixture(context, new CostRpc(qa));
  const summary = await runConfiguredFlow(deps, { taskFile });
  assert.doesNotMatch(await readFile(join(deps.boardDir, taskFile), "utf8"), /## 预算/);
  assert.equal(summary.status, "通过");
  assert.deepEqual(summary.cost, {
    totalUsd: coder.costUsd + qa.costUsd, partial: false,
    agents: [
      { role: "coder", agentId: "1", ...coder },
      { role: "qa", agentId: "2", ...qa },
    ],
  });
});

test("budget persists warnings, blocks unchanged resume and continues after a raise", async context => {
  const rpc = new CostRpc(qa);
  const deps = await fixture(context, rpc);
  deps.config.budget = { perTaskUsd: 0.008, warnAt: [0.7, 0.85] };
  const warnings: string[] = [];
  deps.onBudgetWarning = message => warnings.push(message);
  const first = await runSupervised(deps, { taskFile });
  assert.equal(first.status, "打回");
  assert.equal(first.escalated, true);
  assert.match(first.escalationReason!, /预算熔断.*\$0.008.*\$0.008/);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /70%/);
  assert.match(warnings[1], /85%/);
  const resume = () => runSupervised(deps, { taskFile, resume: true });
  assert.equal((await resume()).status, "打回");
  assert.deepEqual(rpc.roles, ["coder"]);
  deps.config.budget.perTaskUsd = 0.014;
  assert.equal((await resume()).status, "通过");
  assert.deepEqual(rpc.roles, ["coder", "qa"]);
  assert.equal(warnings.length, 2);
  assert.match(await readFile(join(deps.boardDir, taskFile), "utf8"), /累计 USD：0.0123/);
});

test("failed QA spending survives supervisor retries without duplicate warnings", async context => {
  const rpc = new CostRpc(qa);
  const wait = rpc.waitForCompletion.bind(rpc);
  rpc.waitForCompletion = async id => id === "2"
    ? { ...await wait(id), status: "error", error: "ECONNRESET" } : wait(id);
  const deps = await fixture(context, rpc);
  deps.config.supervisor = { enabled: true, maxRetries: 1, backoffMs: 0, stallGraceMs: 100 };
  deps.config.budget = { perTaskUsd: 0.016, warnAt: [0.7] };
  const warnings: string[] = [];
  deps.onBudgetWarning = message => warnings.push(message);
  const summary = await runSupervised(deps, { taskFile });
  assert.deepEqual(rpc.roles, ["coder", "qa", "qa"]);
  assert.equal(warnings.length, 1);
  assert.match(summary.escalationReason!, /预算熔断.*0.0166/);
});

test("big flow pauses before reviewer and resumes without budget", async context => {
  const rpc = new CostRpc(qa);
  rpc.waitForCompletion = async id => completed(id, rpc.roles[Number(id) - 1], pass);
  const deps = await fixture(context, rpc);
  deps.config.defaultFlow = "big";
  deps.config.budget = { perTaskUsd: 0.016, warnAt: [] };
  const summary = await runSupervised(deps, { taskFile });
  assert.match(summary.escalationReason!, /预算熔断/);
  assert.deepEqual(rpc.roles, ["architect", "coder", "qa"]);
  delete deps.config.budget;
  assert.equal((await runSupervised(deps, { taskFile, resume: true })).status, "通过");
  assert.deepEqual(rpc.roles, ["architect", "coder", "qa", "reviewer"]);
});

test("small flow reports each collected cost to onAgentCost", async context => {
  const deps = await fixture(context, new CostRpc(qa));
  const reported: Array<{ role: string; cost: AgentCost }> = [];
  deps.onAgentCost = (role, cost) => reported.push({ role, cost });
  await runConfiguredFlow(deps, { taskFile });
  assert.deepEqual(reported, [
    { role: "coder", cost: coder },
    { role: "qa", cost: qa },
  ]);
});

test("throwing onAgentCost does not break the flow", async context => {
  const deps = await fixture(context, new CostRpc(qa));
  deps.onAgentCost = () => { throw new Error("usage reporting failed"); };
  const summary = await runConfiguredFlow(deps, { taskFile });
  assert.equal(summary.status, "通过");
  assert.equal(summary.cost?.totalUsd, coder.costUsd + qa.costUsd);
});

test("small flow omits cost when the backend has no cost method", async context => {
  const deps = await fixture(context, new FakeRpc());
  const summary = await runConfiguredFlow(deps, { taskFile });
  assert.equal(summary.status, "通过");
  assert.equal(summary.cost, undefined);
});

test("small flow marks cost partial when QA cost is unavailable", async context => {
  const deps = await fixture(context, new CostRpc());
  const summary = await runConfiguredFlow(deps, { taskFile });
  assert.equal(summary.status, "通过");
  assert.deepEqual(summary.cost, {
    totalUsd: coder.costUsd, partial: true,
    agents: [{ role: "coder", agentId: "1", ...coder }],
  });
});

test("official parallel dispatch fails before spawning", async context => {
  const rpc = new FakeRpc("official");
  const deps = await fixture(context, rpc);
  deps.config.defaultFlow = "big";
  await assert.rejects(dispatchTask(deps, { task: "Two independent changes", parallel: true }, new AbortController().signal), /parallel.*official/i);
  assert.deepEqual(rpc.roles, []);
});
