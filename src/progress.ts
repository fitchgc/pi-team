export type ProgressStage = "architect" | "planner" | "coder" | "gate" | "qa" | "reviewer" | "security-auditor";

export interface RunProgress {
  runId: string;
  taskId: string;
  stage: ProgressStage;
  activeRole?: string;
  queued?: number;
  stalledRole?: string;
  stalledForMs?: number;
  rounds: number;
  fixRoundsUsed: number;
  fixBudget: number;
}

export type ProgressCallback = (progress: RunProgress) => void;

export function formatProgressLines(progress: RunProgress): string[] {
  const { taskId, stage, activeRole, rounds, fixRoundsUsed, fixBudget } = progress;
  const lines = [
    `pi-team ${taskId} — ${stage}`,
    `agent: ${activeRole ?? "—"} · fix ${fixRoundsUsed}/${fixBudget} · round ${rounds}`,
  ];
  if (progress.queued) lines.push(`排队中：${progress.queued}`);
  if (progress.stalledRole !== undefined) {
    const stalledFor = Math.max(0, Math.floor(progress.stalledForMs ?? 0));
    lines.push(`STALLED: ${progress.stalledRole} has shown no progress for ${Math.floor(stalledFor / 60_000)}m ${Math.floor((stalledFor % 60_000) / 1_000)}s`);
  }
  return lines;
}
