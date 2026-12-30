import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { resolveConfig } from "../src/config.js";
import { acquireRunLock } from "../src/engine.js";
import { evaluate } from "../src/eval.js";
import { inbox } from "../src/inbox.js";
import type { RpcClientLike, SpawnOptions } from "../src/rpc.js";

async function fixture(context: TestContext) {
  const boardDir = await mkdtemp(join(tmpdir(), "pi-team-board-"));
  context.after(() => rm(boardDir, { recursive: true, force: true }));
  const config = await resolveConfig({ projectDir: boardDir, agentDir: boardDir, packageDir: boardDir });
  const calls: string[] = [];
  const usage: string[] = [];
  const rpc = {
    async ensureProtocol() {},
    async spawn(name: string, prompt: string, options: SpawnOptions) {
      assert.notEqual(options.cwd, boardDir);
      assert.equal(options.inheritContext, false);
      assert.notEqual(options.model, "cli-slug");
      assert.match(prompt, /需求\nfeature/);
      assert.match(prompt, /验收标准\ncriteria/);
      assert.match(prompt, /(?:实现记录|diff 摘要)\npatch/);
      assert.doesNotMatch(prompt, /historical evidence|original review|测试命令/);
      return { id: String(calls.push(name)) };
    },
    async waitForCompletion() { return { status: "completed", result: "- verdict：通过" }; },
    async cost() { return { costUsd: 0.01, inputTokens: 1, outputTokens: 2 }; },
  } as unknown as RpcClientLike;
  const deps = { cwd: boardDir, config, boardDir, rpc, onAgentCost: (name: string) => usage.push(name) };
  const put = async (id: number, status: string, body = "") => {
    const text = `# T-${id}: Title\n- 状态：${status}\n${body}`;
    await writeFile(join(boardDir, `T-${id}-task.md`), text);
    return text;
  };
  return { deps, boardDir, calls, usage, put };
}

test("inbox handles empty boards and ranks recorded escalations, active and pending tasks", async context => {
  const { boardDir, put } = await fixture(context);
  assert.match(await inbox(join(boardDir, "missing")), /暂无任务/);
  await writeFile(join(boardDir, "eval-2026-12-29.md"), "# Report");
  assert.match(await inbox(boardDir), /暂无任务/);
  await put(1, "通过", "## 监督记录\n- old escalated: outdated\n- now success: 通过");
  await put(2, "待实现");
  await put(3, "待实现");
  await put(4, "已中断");
  await put(5, "打回", "## 实现记录\nfix budget exhausted after 2 fix rounds; escalate to a human.");
  await put(6, "已中断", "## 监督记录\n- now escalated: retries exhausted");
  await put(7, "打回");
  await put(8, "待验收");
  await acquireRunLock(boardDir, "T-3");
  const rows = (await inbox(boardDir)).split("\n");
  assert.deepEqual(rows.map(row => row.split(" ")[0]), [5, 6, 7, 4, 3, 8, 2, 1].map(id => `T-${id}`));
  assert.match(rows[0], /fix budget exhausted/);
  assert.match(rows[1], /retries exhausted/);
  assert.equal(rows[2], "T-7  打回  Title");
  assert.match(rows[3], /team resume/);
  assert.match(rows[4], /待实现.*team status/);
  assert.doesNotMatch(rows[7], /outdated/);
});

const fields = "- 测试命令：ignored\n## 需求\nfeature\n## 验收标准\ncriteria\n## 实现记录\npatch";
const qa = "## 验收结论\n- verdict：通过\n- 证据：historical evidence";

test("eval replays only completed verdicts without leaking originals, and reports cost and agreement", async context => {
  const { boardDir, deps, calls, usage, put } = await fixture(context);
  await put(1, "已中断", qa);
  await put(2, "打回");
  await put(3, "打回", "## 验收结论\n- verdict：打回\n- 打回原因：gate failed: false");
  assert.match(await evaluate(deps), /没有可回放/);
  const original = await put(4, "打回", `${fields}\n${qa}\n## 评审结论\n- verdict：打回\noriginal review`);
  await put(5, "通过", `${fields}\n${qa}`);
  const result = await evaluate(deps);
  assert.match(result, /不足 5.*1\/2.*50.0%.*\$0.0400/);
  assert.deepEqual(calls, ["qa", "reviewer", "qa", "reviewer"]);
  assert.deepEqual(usage, calls);
  assert.equal(await readFile(join(boardDir, "T-4-task.md"), "utf8"), original);
  const report = await readFile(result.split("\n")[1], "utf8");
  assert.match(report, /T-4.*打回.*通过.*不一致/);
  assert.match(report, /T-5.*通过.*：一致/);
  assert.match(report, /\$0.0400/);
  await evaluate(deps, 1);
  assert.equal(calls.length, 6);
  assert.equal((await readdir(boardDir)).filter(name => name.startsWith("eval-")).length, 1);
});

test("eval keeps replay on RPC without passing a CLI slug", async context => {
  const { deps, put, calls } = await fixture(context);
  deps.config.roles.qa.backend = { type: "cli", preset: "agy" };
  deps.config.roles.qa.model = "cli-slug";
  await put(1, "通过", `${fields}\n${qa}`);
  await evaluate(deps);
  assert.deepEqual(calls, ["qa", "reviewer"]);
});

test("eval rejects invalid counts and names missing fields before spending", async context => {
  const { deps, put, calls } = await fixture(context);
  await put(1, "通过", qa);
  for (const count of [0, -1, 1.2]) await assert.rejects(evaluate(deps, count), /Usage/);
  await assert.rejects(evaluate(deps), /T-1.*需求.*验收标准.*实现记录/);
  assert.deepEqual(calls, []);
});

test("eval accepts a recorded diff summary and skips a paused budget", async context => {
  const { deps, put, calls } = await fixture(context);
  await put(1, "打回", `${qa}\n## 预算\n- 预算熔断：已花 $1 / 上限 $1；恢复：reviewer`);
  await put(2, "通过", `${fields.replace("实现记录", "diff 摘要")}\n${qa}`);
  assert.match(await evaluate(deps), /1\/1/);
  assert.deepEqual(calls, ["qa", "reviewer"]);
});

test("eval cancels its child and leaves no incomplete report", async context => {
  const { deps, boardDir, put } = await fixture(context);
  await put(1, "通过", `${fields}\n${qa}`);
  const controller = new AbortController();
  const stopped: string[] = [];
  deps.rpc.waitForCompletion = async () => {
    controller.abort();
    throw controller.signal.reason;
  };
  deps.rpc.stop = async id => { stopped.push(id); return { settled: true }; };
  await assert.rejects(evaluate(deps, 1, controller.signal), /abort/i);
  assert.deepEqual(stopped, ["1"]);
  assert.deepEqual(await readdir(boardDir), ["T-1-task.md"]);
});
