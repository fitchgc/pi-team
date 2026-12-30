import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pausedStage } from "./budget.js";
import { isCliBackendEnabled } from "./config.js";
import { agentTimeoutMs, recordCost, type EngineDeps, type RunCost } from "./engine.js";
import { boardTasks } from "./inbox.js";
import { getSection, parseVerdict, type TaskFile } from "./taskfile.js";

function replayInput(task: TaskFile) {
  const implementation = getSection(task.raw, "实现记录")?.trim() ? "实现记录"
    : getSection(task.raw, "diff 摘要")?.trim() ? "diff 摘要" : "实现记录";
  const fields = ["需求", "验收标准", implementation];
  const missing = fields.filter(field => !getSection(task.raw, field)?.trim());
  if (missing.length) throw new Error(`${task.id} 缺少：${missing.join("、")}`);
  return fields.map(field => `## ${field}\n${getSection(task.raw, field)}`).join("\n\n");
}

export async function evaluate(deps: EngineDeps, count = 5, signal?: AbortSignal): Promise<string> {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("Usage: /team eval [positive integer]");
  const tasks = (await boardTasks(deps.boardDir)).filter(task => {
    if (pausedStage(task.raw)) return false;
    const qa = parseVerdict(getSection(task.raw, "验收结论") ?? "");
    return (task.status === "通过" || task.status === "打回") && qa && !qa.reasons.startsWith("gate failed:");
  });
  if (!tasks.length) return "没有可回放的已完成任务（需验收结论）。";
  const sample = [];
  while (tasks.length && sample.length < count) {
    const [task] = tasks.splice(Math.floor(Math.random() * tasks.length), 1);
    sample.push({ task, input: replayInput(task) });
  }
  const costs: RunCost[] = [];
  const rows: string[] = [];
  let matches = 0;
  signal?.throwIfAborted();
  await deps.rpc.ensureProtocol();
  const cwd = await mkdtemp(join(tmpdir(), "pi-team-eval-"));
  try {
    for (const { task, input } of sample) {
      const replay = async (name: "qa" | "reviewer", evidence = "") => {
        signal?.throwIfAborted();
        const role = deps.config.roles[name];
        const prompt = [input, evidence, "Historical replay: judge only the supplied records. Do not use tools, run commands or modify files.",
          "Return - verdict：通过 or - verdict：打回 followed by evidence."].join("\n");
        const { id } = await deps.rpc.spawn(name, prompt, {
          cwd, inheritContext: false, model: isCliBackendEnabled(role.backend) ? undefined : role.model,
          maxTurns: role.maxTurns, thinkingLevel: role.thinking,
          description: `pi-team eval ${name}: ${task.id}`,
        });
        try {
          signal?.throwIfAborted();
          const info = await deps.rpc.waitForCompletion(id, { signal, timeoutMs: agentTimeoutMs });
          await recordCost(deps.rpc, costs, name, id, deps.onAgentCost);
          const result = info.result ?? "";
          const verdict = parseVerdict(result)?.verdict;
          if (info.status !== "completed" || !verdict) throw new Error(`${task.id} ${name}: ${info.error || "缺少有效判定"}`);
          return { result, verdict };
        } catch (error) {
          await deps.rpc.stop(id).catch(() => {});
          throw error;
        }
      };
      const qa = await replay("qa");
      const review = await replay("reviewer", `## 回放 QA\n${qa.result}`);
      const original = parseVerdict(getSection(task.raw, "验收结论") ?? "")!.verdict;
      const reviewer = parseVerdict(getSection(task.raw, "评审结论") ?? "")?.verdict;
      const before = original === "通过" && reviewer ? reviewer : original;
      const after = qa.verdict === "通过" ? review.verdict : qa.verdict;
      if (before === after) matches++;
      rows.push(`- ${task.id} 原判定 ${before} → 回放 ${after}（QA ${qa.verdict}，reviewer ${review.verdict}）：${before === after ? "一致" : "不一致"}`);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
  const total = costs.reduce((sum, cost) => sum + cost.costUsd, 0);
  const amount = costs.length ? `$${total.toFixed(4)}${costs.length < sample.length * 2 ? " (partial)" : ""}` : "不可用";
  const note = sample.length < count ? `不足 ${count} 个，已全用；` : "";
  const summary = `${note}一致率 ${matches}/${sample.length} (${(matches * 100 / sample.length).toFixed(1)}%)；回放成本 ${amount}`;
  const path = join(deps.boardDir, `eval-${new Date().toISOString().slice(0, 10)}.md`);
  const temp = await mkdtemp(join(deps.boardDir, ".eval-"));
  try {
    await writeFile(join(temp, "report"), ["# QA + reviewer 回放", "", summary, "", ...rows, ""].join("\n"));
    await rename(join(temp, "report"), path);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return `${summary}\n${path}`;
}
