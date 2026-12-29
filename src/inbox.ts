import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { readRunLock } from "./engine.js";
import { getSection, parseTaskFile, type TaskFile } from "./taskfile.js";

export async function boardTasks(boardDir: string): Promise<TaskFile[]> {
  const tasks: TaskFile[] = [];
  const entries = await readdir(boardDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || /^eval-\d{4}-\d\d-\d\d\.md$/.test(entry.name)) continue;
    const task = parseTaskFile(entry.name, await readFile(join(boardDir, entry.name), "utf8"));
    if (task.status && !/^- 父任务[ \t]*[:：]/m.test(task.raw.split(/^## /m, 1)[0])) tasks.push(task);
  }
  return tasks;
}

function priority(task: TaskFile, active?: string): [number, string] {
  const { raw, status } = task;
  const last = getSection(raw, "监督记录")?.trim().split(/\r?\n/).at(-1);
  const escalation = last?.match(/\bescalated: (.+)$/)?.[1];
  if (status === "通过") return [4, "无需操作"];
  if (status === "打回" || (status === "已中断" && escalation)) {
    const reason = getSection(raw, "预算")?.match(/^- (预算熔断：.+?)；恢复：/m)?.[1] ?? escalation
      ?? getSection(raw, "实现记录")?.match(/^(?:fix budget exhausted|merge conflict:|.*: ambiguous worktree branches).*$/m)?.[0]
      ?? ["安全审计", "评审结论", "验收结论"].map(name => getSection(raw, name)?.match(/^- 打回原因[：:] *(.+)$/m)?.[1]).find(Boolean);
    return [0, reason ? `已升级：${reason}，需人工判定` : ""];
  }
  if (status === "已中断") return [1, "可 /team resume"];
  if (status === "实现中" || status === "待验收" || (status === "待实现" && (task.id === active
    || getSection(raw, "接口设计") || getSection(raw, "实现记录")))) return [2, "查看 /team status"];
  return [3, status === "待实现" ? "可 /team run" : ""];
}

export async function inbox(boardDir: string): Promise<string> {
  const tasks = await boardTasks(boardDir);
  if (!tasks.length) return "任务板暂无任务。";
  const lock = await readRunLock(boardDir);
  return tasks.map(task => {
    const [rank, action] = priority(task, lock?.taskId);
    return { rank, line: [task.id, task.status, task.title, action].filter(Boolean).join("  ") };
  }).sort((left, right) => left.rank - right.rank || left.line.localeCompare(right.line, "en", { numeric: true }))
    .map(row => row.line).join("\n");
}
