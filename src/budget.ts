import type { EngineDeps, RunSummary } from "./engine.js";
import type { ResumeStage } from "./resume.js";
import { getSection, updateSection, updateStatus, type TaskFile } from "./taskfile.js";

export function pausedStage(text: string): ResumeStage | undefined {
  const stage = getSection(text, "预算")?.match(/^- 预算熔断：.*；恢复：(architect|coder|verify|reviewer|auditor)$/m)?.[1];
  return stage as ResumeStage | undefined;
}

export function taskBudget(
  deps: EngineDeps, task: TaskFile, costs: { costUsd: number }[],
  edit: (mutate: (text: string) => string) => Promise<string>,
  summary: (status: "打回", escalated: boolean, reason: string) => RunSummary,
) {
  const budget = deps.config.budget;
  const state = getSection(task.raw, "预算") ?? "";
  const previous = Number(state.match(/^- 累计 USD：(.+)$/m)?.[1] ?? 0);
  const warned = new Set(state.match(/^- 已提醒：(.*)$/m)?.[1].split(",").filter(Boolean).map(Number));
  let saved = state;
  const total = () => Number(costs.reduce((sum, cost) => sum + cost.costUsd, previous).toPrecision(15));
  const exhausted = () => budget !== undefined && total() >= budget.perTaskUsd;
  const check = async (next: ResumeStage): Promise<RunSummary | undefined> => {
    if (!budget) {
      if (saved.includes("- 预算熔断：")) {
        saved = saved.split(/\r?\n/).filter(line => !line.startsWith("- 预算熔断：")).join("\n");
        await edit(text => updateSection(text, "预算", saved));
      }
      return;
    }
    const spent = total();
    const amounts = `已花 $${spent} / 上限 $${budget.perTaskUsd}`;
    const alerts = budget.warnAt.filter(value => spent > 0 && spent >= Number((value * budget.perTaskUsd).toPrecision(15)) && !warned.has(value));
    for (const value of alerts) warned.add(value);
    const reason = exhausted() ? `预算熔断：${amounts}` : undefined;
    const lines = [`- 累计 USD：${spent}`, `- 已提醒：${[...warned].join(",")}`];
    if (reason) lines.push(`- ${reason}；恢复：${next}`);
    const content = lines.join("\n");
    if (reason || saved !== content) {
      await edit(text => updateSection(reason ? updateStatus(text, "打回") : text, "预算", content));
      saved = content;
    }
    for (const value of alerts) deps.onBudgetWarning?.(`${task.id} 预算预警 ${Number((value * 100).toPrecision(15))}%：${amounts}`);
    if (reason) return summary("打回", true, reason);
  };
  return { check, exhausted };
}
