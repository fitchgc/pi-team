import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { isCliBackendEnabled, parseAgentFile, type ResolvedConfig } from "./config.js";
import { taskBudget } from "./budget.js";
import { runGate, type GateResult } from "./gate.js";
import { realGit, mergeTicket, type Git } from "./git.js";
import type { ProgressCallback, ProgressStage, RunProgress } from "./progress.js";
import { ticketFiles, ticketWaves } from "./tickets.js";
import type { ResumeStage } from "./resume.js";
import type { AgentCost, RpcClientLike, SubagentInfo } from "./rpc.js";
import { routeRoles } from "./rpc-cli.js";
import {
  getSection,
  parseTaskFile,
  parseVerdict,
  updateConclusion,
  updateSection,
  updateStatus,
} from "./taskfile.js";

export interface RunLock {
  runId: string;
  taskId: string;
  startedAt: number;
  currentAgentId?: string;
  currentAgentIds?: string[];
  currentRoles?: string[];
  queued?: number;
  fixRoundsUsed?: number;
  taskFile?: string;
}

export interface EngineDeps {
  rpc: RpcClientLike;
  cwd: string;
  boardDir: string;
  config: ResolvedConfig;
  onProgress?: ProgressCallback;
  onAgentCost?: (role: string, cost: AgentCost) => void;
  onBudgetWarning?: (message: string) => void;
  git?: Git;
  agentDir?: string;
  gate?: (testCommand: string | undefined, cwd: string, timeoutMs?: number) => Promise<GateResult>;
  stallMs?: number;
  pollMs?: number;
}

export interface RunSummary {
  taskId: string;
  runId: string;
  status: "通过" | "打回" | "已中断";
  rounds: number;
  fixRoundsUsed: number;
  escalated: boolean;
  escalationReason?: string;
  gatePassed: boolean;
  qaEvidence: string;
  cost?: { totalUsd: number; partial: boolean; agents: RunCost[] };
}

export type RunCost = AgentCost & { role: string; agentId: string };

export async function recordCost(
  rpc: RpcClientLike,
  costs: RunCost[],
  role: string,
  agentId: string,
  onAgentCost?: EngineDeps["onAgentCost"],
): Promise<void> {
  try {
    const cost = await rpc.cost?.(agentId);
    if (cost !== undefined) {
      costs.push({ role, agentId, ...cost });
      try {
        onAgentCost?.(role, cost);
      } catch {
        return;
      }
    }
  } catch {
    return;
  }
}

function summarizeCosts(agents: RunCost[], spawned: number, usedCli: boolean): Pick<RunSummary, "cost"> {
  if (!agents.length && !usedCli) return {};
  return { cost: {
    totalUsd: agents.reduce((total, agent) => total + agent.costUsd, 0),
    partial: agents.length < spawned,
    agents,
  } };
}

export const agentTimeoutMs = 4 * 60 * 60 * 1000;
const defaultStallMs = 10 * 60 * 1000;
const defaultPollMs = 30 * 1000;
const boardOperations = new Map<string, Promise<void>>();
const activeWaves = new Map<string, AbortController>();
const activeClients = new Map<string, RpcClientLike>();

function routedDeps(deps: EngineDeps): EngineDeps {
  const rpc = routeRoles(deps.rpc, deps.config.roles, deps.cwd, agentTimeoutMs);
  return rpc === deps.rpc ? deps : { ...deps, rpc };
}

async function waitForAgent(
  deps: EngineDeps,
  agentId: string,
  opts: { timeoutMs: number; signal?: AbortSignal; settled?: boolean },
  progress: RunProgress & { activeRole: string },
): Promise<SubagentInfo> {
  const stallMs = deps.stallMs ?? defaultStallMs;
  const pollMs = deps.pollMs ?? defaultPollMs;
  let stopped = false;
  const stopPolling = new AbortController();
  let signature: string | undefined;
  let lastChangeAt = 0;
  let stalled = false;
  const poll = async () => {
    while (!stopped) {
      await new Promise<void>(resolve => {
        let timer: ReturnType<typeof setTimeout>;
        const finish = () => {
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", finish);
          stopPolling.signal.removeEventListener("abort", finish);
          resolve();
        };
        timer = setTimeout(finish, pollMs);
        opts.signal?.addEventListener("abort", finish, { once: true });
        stopPolling.signal.addEventListener("abort", finish, { once: true });
      });
      if (stopped || opts.signal?.aborted) return;
      try {
        const info = await deps.rpc.get(agentId);
        if (stopped) return;
        const next = JSON.stringify([info.status, info.toolUses, info.tokens?.total]);
        if (info.toolUses > 0 || info.tokens !== undefined) {
          const now = Date.now();
          if (signature === undefined || next !== signature) {
            signature = next;
            lastChangeAt = now;
            if (stalled) {
              stalled = false;
              deps.onProgress?.(progress);
            }
          } else if (!stalled && now - lastChangeAt >= stallMs) {
            stalled = true;
            deps.onProgress?.({ ...progress, stalledRole: progress.activeRole, stalledForMs: now - lastChangeAt });
          }
        }
      } catch {
        // Polling is best effort and must not affect the completion wait.
      }
    }
  };
  void poll();
  try {
    return await deps.rpc.waitForCompletion(agentId, opts);
  } finally {
    stopped = true;
    stopPolling.abort();
  }
}

// A local /team stop can interleave with a resumed RPC wait between two filesystem awaits.
async function withBoard<T>(boardDir: string, operation: () => Promise<T>): Promise<T> {
  const key = resolve(boardDir);
  const previous = boardOperations.get(key) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(() => {}, () => {});
  boardOperations.set(key, tail);
  try {
    return await result;
  } finally {
    if (boardOperations.get(key) === tail) {
      boardOperations.delete(key);
    }
  }
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export function lockPath(boardDir: string): string {
  return join(boardDir, ".team-run.lock");
}

function isRunLock(value: unknown): value is RunLock {
  return typeof value === "object" && value !== null
    && "runId" in value && typeof value.runId === "string" && value.runId.length > 0
    && "taskId" in value && typeof value.taskId === "string" && value.taskId.length > 0
    && "startedAt" in value && typeof value.startedAt === "number" && Number.isFinite(value.startedAt)
    && (!("taskFile" in value) || typeof value.taskFile === "string")
    && (!("queued" in value) || (typeof value.queued === "number" && Number.isSafeInteger(value.queued) && value.queued >= 0))
    && (!("fixRoundsUsed" in value) || (typeof value.fixRoundsUsed === "number"
      && Number.isFinite(value.fixRoundsUsed) && value.fixRoundsUsed >= 0))
    && (!("currentRoles" in value) || (Array.isArray(value.currentRoles)
      && value.currentRoles.every(role => typeof role === "string" && role.length > 0)))
    && (!("currentAgentIds" in value) || (Array.isArray(value.currentAgentIds)
      && value.currentAgentIds.every(id => typeof id === "string" && id.length > 0)))
    && (!("currentAgentId" in value) || typeof value.currentAgentId === "string");
}

async function loadLock(boardDir: string): Promise<RunLock | undefined> {
  let text: string;
  try {
    text = await readFile(lockPath(boardDir), "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (!isRunLock(value)) throw new Error("malformed run lock");
  return value;
}

export function readRunLock(boardDir: string): Promise<RunLock | undefined> {
  return withBoard(boardDir, () => loadLock(boardDir));
}

export function acquireRunLock(boardDir: string, taskId: string): Promise<RunLock> {
  return withBoard(boardDir, async () => {
    await mkdir(boardDir, { recursive: true });
    const startedAt = Date.now();
    const lock: RunLock = {
      runId: `run-${startedAt}-${randomBytes(3).toString("hex")}`,
      taskId,
      startedAt,
    };
    try {
      await writeFile(lockPath(boardDir), JSON.stringify(lock), { flag: "wx" });
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const existing = await loadLock(boardDir).catch(() => undefined);
      throw new Error(existing
        ? `another run is active: ${existing.runId} for task ${existing.taskId}`
        : "another run is active: unknown run (lock file unreadable)");
    }
    return lock;
  });
}

async function requireLock(boardDir: string, runId?: string): Promise<RunLock> {
  const lock = await loadLock(boardDir);
  if (!lock) throw new Error("no active run lock");
  if (runId !== undefined && lock.runId !== runId) {
    throw new Error(`run ${runId} no longer owns the lock`);
  }
  return lock;
}

function patchLock(boardDir: string, patch: Partial<RunLock>, runId?: string): Promise<void> {
  return withBoard(boardDir, async () => {
    const lock = await requireLock(boardDir, runId);
    await writeFile(lockPath(boardDir), JSON.stringify({ ...lock, ...patch }));
  });
}

export function updateRunLock(boardDir: string, patch: Partial<RunLock>): Promise<void> {
  return withBoard(boardDir, async () => {
    const lock = await requireLock(boardDir);
    await writeFile(lockPath(boardDir), JSON.stringify({ ...lock, ...patch }));
  });
}

async function removeOwnedLock(boardDir: string, runId: string): Promise<void> {
  if ((await loadLock(boardDir))?.runId !== runId) return;
  try {
    await unlink(lockPath(boardDir));
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

export function releaseRunLock(boardDir: string, runId: string): Promise<void> {
  return withBoard(boardDir, () => removeOwnedLock(boardDir, runId));
}

export async function findTaskFile(boardDir: string, taskId: string): Promise<string | undefined> {
  const entries = await readdir(boardDir, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  const exact = `${taskId}.md`;
  if (files.includes(exact)) return exact;
  return files.sort().find((name) => name.startsWith(`${taskId}-`) && name.endsWith(".md"));
}

function checkInside(boardDir: string, path: string): void {
  const name = relative(boardDir, path);
  if (!name || name === ".." || name.startsWith(`..${sep}`) || isAbsolute(name)) {
    throw new Error(`task file must be inside the board directory: ${path}`);
  }
}

export async function taskPath(boardDir: string, filename: string): Promise<string> {
  const root = resolve(boardDir);
  const path = resolve(root, filename);
  checkInside(root, path);
  const board = await realpath(root);
  const file = await realpath(path).catch(async (firstError: unknown) => {
    const fallback = resolve(root, "..", filename);
    if (fallback === path) throw firstError;
    try {
      checkInside(root, fallback);
      return await realpath(fallback);
    } catch {
      throw firstError;
    }
  });
  checkInside(board, file);
  return file;
}

export async function updateTaskFile(
  boardDir: string,
  filename: string,
  mutate: (text: string) => string,
): Promise<string> {
  const path = await taskPath(boardDir, filename);
  const text = mutate(await readFile(path, "utf8"));
  await writeFile(path, text, "utf8");
  return text;
}

export function updateIdleTaskFile(boardDir: string, filename: string, mutate: (text: string) => string): Promise<string> {
  return withBoard(boardDir, async () => {
    const lock = await loadLock(boardDir);
    if (lock) throw new Error(`another run is active: ${lock.runId} for task ${lock.taskId}`);
    return updateTaskFile(boardDir, filename, mutate);
  });
}

function appendRecord(text: string, entry: string): string {
  const existing = getSection(text, "实现记录");
  return updateSection(text, "实现记录", existing ? `${existing}\n${entry}` : entry);
}

function interrupted(text: string, entry: string): string {
  return updateStatus(appendRecord(text, entry), "已中断");
}

function taskBrief(filename: string, text: string): string {
  const task = parseTaskFile(filename, text);
  return [
    `Task ${task.id}: ${task.title}`,
    "",
    "## 需求",
    getSection(text, "需求") || "(no requirements section)",
    "## 验收标准",
    getSection(text, "验收标准") || "(no acceptance criteria)",
  ].join("\n");
}

function coderPrompt(
  filename: string, text: string, fixing: boolean, fixSection: "验收结论" | "评审结论" = "验收结论",
): string {
  const lines = [taskBrief(filename, text)];
  if (fixing) {
    const conclusion = getSection(text, fixSection) ?? "";
    // Gate output can span multiple lines after the 打回原因 field.
    const reasons = fixSection === "评审结论" ? conclusion
      : conclusion.match(/^- 打回原因[ \t]*[:：][ \t]*([\s\S]*)/m)?.[1] ?? "";
    lines.push("", "## 打回原因", reasons, "Address every 打回原因 above.");
  }
  lines.push(
    "Implement the task in the project working directory. Run the tests you need.",
    "Report what you changed, key decisions, and test results in your final message.",
    "Do not edit the task file itself; the dispatcher records your result.",
  );
  return lines.join("\n");
}

function qaPrompt(filename: string, text: string): string {
  return [
    taskBrief(filename, text),
    "## 实现记录",
    getSection(text, "实现记录") ?? "",
    "Review the implementation read-only. Do not modify any file.",
    "Run the task's test command when one is configured.",
    "Reply with exactly these three lines (no other text):",
    "- verdict：通过 or 打回",
    "- 证据：<what you checked>",
    "- 打回原因：<why it fails, empty when 通过>",
  ].join("\n");
}

function isAbort(error: unknown): boolean {
  return hasCode(error, "ABORT_ERR") || (error instanceof Error
    && (error.name === "AbortError" || /abort/i.test(error.message)));
}

function passingBoardConclusion(id: string, text: string) {
  const conclusion = parseVerdict(getSection(text, "验收结论") ?? "");
  if (conclusion?.verdict !== "通过") {
    throw new Error(`cannot resume task ${id}: 验收结论 is not a passing verdict`);
  }
  return conclusion;
}

export async function runSmallFlow(
  deps: EngineDeps,
  opts: { taskFile: string; signal?: AbortSignal; startAt?: ResumeStage },
): Promise<RunSummary> {
  deps = routedDeps(deps);
  const { boardDir, rpc, config } = deps;
  const { taskFile, signal } = opts;
  const readTask = async () => readFile(await taskPath(boardDir, taskFile), "utf8");
  const task = parseTaskFile(taskFile, await readTask());
  if (!["待实现", "打回", "已中断"].includes(task.status ?? "")) {
    throw new Error(`task ${task.id} is not runnable (status: ${task.status})`);
  }

  const { runId } = await acquireRunLock(boardDir, task.id);
  activeClients.set(runId, rpc);
  try {
    let rounds = 0;
    // A human-initiated resume gets a fresh fix budget.
    let fixRoundsUsed = 0;
    const runCosts: RunCost[] = [];
    let agentsSpawned = 0;
    let usedCli = false;
    const emit = (stage: ProgressStage, activeRole?: string) => {
      deps.onProgress?.({
        runId, taskId: task.id, stage, ...(activeRole !== undefined && { activeRole }),
        rounds, fixRoundsUsed, fixBudget: config.fixBudget,
      });
    };
    let startAt = opts.startAt;
    let gatePassed = false;
    let qaEvidence = "";

    const summary = (status: RunSummary["status"], escalated = false, escalationReason?: string): RunSummary => ({
      taskId: task.id, runId, status, rounds, fixRoundsUsed, escalated, gatePassed, qaEvidence,
      ...summarizeCosts(runCosts, agentsSpawned, usedCli),
      ...(escalationReason !== undefined && { escalationReason }),
    });

    const edit = async (mutate: (text: string) => string): Promise<string> => {
      const text = await withBoard(boardDir, async () => {
        await requireLock(boardDir, runId);
        signal?.throwIfAborted();
        return updateTaskFile(boardDir, taskFile, mutate);
      });
      signal?.throwIfAborted();
      return text;
    };

    const budget = taskBudget(deps, task, runCosts, edit, summary);
    const paused = await budget.check(startAt ?? "coder");
    if (paused) return paused;
    const agent = async (name: "coder" | "qa" | "security-auditor", prompt: string) => {
      const role = config.roles[name];
      const lock = await readRunLock(boardDir);
      if (lock?.runId !== runId) throw new Error(`run ${runId} no longer owns the lock`);
      signal?.throwIfAborted();
      const { id } = await rpc.spawn(name, prompt, {
        description: `pi-team ${name}: ${task.id}`,
        ...(role.model !== undefined && { model: role.model }),
        ...(role.maxTurns !== undefined && { maxTurns: role.maxTurns }),
        ...(role.thinking !== undefined && { thinkingLevel: role.thinking }),
      });
      agentsSpawned++;
      usedCli ||= isCliBackendEnabled(role.backend);
      if (name === "coder") rounds++;
      try {
        emit(name, name);
        await patchLock(boardDir, { currentAgentId: id, currentRoles: [name] }, runId);
      } catch (error) {
        await rpc.stop(id).catch(() => {});
        throw error;
      }
      signal?.throwIfAborted();
      const info = await waitForAgent(deps, id, { timeoutMs: isCliBackendEnabled(role.backend) ? role.backend!.timeoutMs ?? agentTimeoutMs : agentTimeoutMs, signal }, {
        runId, taskId: task.id, stage: name, activeRole: name, rounds, fixRoundsUsed, fixBudget: config.fixBudget,
      });
      await recordCost(rpc, runCosts, name, info.id, deps.onAgentCost);
      signal?.throwIfAborted();
      await withBoard(boardDir, async () => {
        const current = await requireLock(boardDir, runId);
        delete current.currentAgentId;
        delete current.currentRoles;
        await writeFile(lockPath(boardDir), JSON.stringify(current));
      });
      return { id, info };
    };

    signal?.throwIfAborted();
    for (const name of ["coder", "qa"] as const) {
      const role = config.roles[name];
      if (!role?.enabled) throw new Error(`role ${name} is disabled`);
      if (role.isolation !== undefined) {
        throw new Error(`role ${name} requests worktree isolation, which is not available in v0.1`);
      }
    }

    let text = await edit((fresh) => updateStatus(fresh, "实现中"));
    await rpc.ensureProtocol();
    const gate = deps.gate ?? runGate;

    if (startAt === "auditor") {
      const conclusion = passingBoardConclusion(task.id, text);
      gatePassed = true;
      qaEvidence = conclusion.evidence;
      const status = await finishWithSecurityAudit(config, taskFile, agent, edit,
        fresh => updateConclusion(fresh, conclusion));
      const stopped = await budget.check("auditor");
      if (stopped) return stopped;
      return summary(status, status === "打回", status === "打回" ? "security audit rejected" : undefined);
    }

    for (;;) {
      if (fixRoundsUsed > 0) text = await readTask();
      gatePassed = false;
      qaEvidence = "";
      if (startAt !== "verify") {
        const coder = await agent("coder", coderPrompt(taskFile, text, fixRoundsUsed > 0));
        if (coder.info.status !== "completed") {
          const failure = `coder agent ${coder.info.status}: ${coder.info.error || "(no error)"}`;
          await edit((fresh) => interrupted(fresh, failure));
          return await budget.check("coder") ?? summary("已中断");
        }

        const record = [
          `coder ${coder.id} (${coder.info.durationMs}ms, ${coder.info.toolUses} tool uses):`,
          coder.info.result || "(no result text)",
        ].join("\n");
        await edit((fresh) => updateStatus(updateSection(fresh, "实现记录", record), "待验收"));
        const stopped = await budget.check("verify");
        if (stopped) return stopped;
      }

      const { testCommand } = parseTaskFile(taskFile, await readTask());
      signal?.throwIfAborted();
      emit("gate");
      const result = await gate(testCommand, deps.cwd);
      signal?.throwIfAborted();
      gatePassed = result.passed;

      let conclusion: NonNullable<ReturnType<typeof parseVerdict>>;
      if (!gatePassed) {
        conclusion = {
          verdict: "打回",
          evidence: result.output,
          reasons: `gate failed: ${testCommand}\n${result.output}`,
        };
      } else {
        const qa = await agent("qa", qaPrompt(taskFile, await readTask()));
        if (qa.info.status !== "completed") {
          const failure = `qa agent ${qa.info.status}: ${qa.info.error || "(no error)"}`;
          await edit((fresh) => interrupted(fresh, failure));
          return await budget.check("verify") ?? summary("已中断");
        }
        const reply = qa.info.result ?? "";
        conclusion = parseVerdict(reply) ?? {
          verdict: "打回",
          evidence: reply || "(no result text)",
          reasons: "QA returned no parseable verdict",
        };
      }

      qaEvidence = conclusion.evidence;
      const conclude = (fresh: string) => updateConclusion(fresh, conclusion);
      if (budget.exhausted()) await edit(conclude);
      const stopped = await budget.check(conclusion.verdict === "打回" ? "coder"
        : needsSecurityAudit(config, task.labels) ? "auditor" : "verify");
      if (stopped) return stopped;
      if (conclusion.verdict === "通过") {
        const status = await finishWithSecurityAudit(config, taskFile, agent, edit, conclude);
        const audited = await budget.check("auditor");
        if (audited) return audited;
        return summary(status, status === "打回", status === "打回" ? "security audit rejected" : undefined);
      }
      if (fixRoundsUsed >= config.fixBudget) {
        const escalation = `fix budget exhausted after ${fixRoundsUsed} fix rounds; escalate to a human.`;
        await edit((fresh) => updateStatus(appendRecord(conclude(fresh), escalation), "打回"));
        return summary("打回", true, `fix budget exhausted after ${fixRoundsUsed} fix rounds`);
      }
      fixRoundsUsed++;
      startAt = undefined;
      await patchLock(boardDir, { fixRoundsUsed }, runId);
      await edit((fresh) => updateStatus(conclude(fresh), "实现中"));
    }
  } catch (error) {
    const aborted = signal?.aborted || isAbort(error);
    const message = aborted
      ? "run aborted by user"
      : `run failed: ${error instanceof Error ? error.message : String(error)}`;
    await withBoard(boardDir, async () => {
      const lock = await loadLock(boardDir);
      if (lock?.runId !== runId) return;
      if (lock.currentAgentId) await rpc.stop(lock.currentAgentId).catch(() => {});
      await updateTaskFile(boardDir, taskFile, (text) => interrupted(text, message));
    }).catch(() => {});
    throw error;
  } finally {
    activeClients.delete(runId);
    await releaseRunLock(boardDir, runId);
  }
}

function reviewerPrompt(text: string): string {
  return [
    text,
    "Review the current implementation against the interface design and QA evidence above.",
    "Do not modify any files. Return a verdict line (- verdict：通过 or - verdict：打回),",
    "followed by your evidence and actionable reasons for any rejection.",
  ].join("\n");
}

function auditorPrompt(text: string): string {
  return [
    text,
    "Perform a read-only security review of the final implementation using the task and conclusions above.",
    "Check authentication and authorization, secrets and credentials in code or logs, injection,",
    "data exposure, unsafe dependency use, and error paths that leak internal details.",
    "Do not modify any files. Start with exactly one of these verdict lines:",
    "- verdict：通过",
    "- verdict：打回",
    "Follow the verdict with evidence and actionable reasons for any rejection.",
  ].join("\n");
}

export function needsSecurityAudit(config: ResolvedConfig, labels?: string[]): boolean {
  const { trigger, label } = config.securityAudit;
  return config.roles["security-auditor"].enabled === true && (trigger === "always"
    || (trigger === "label" && labels?.includes(label) === true));
}

async function finishWithSecurityAudit(
  config: ResolvedConfig, taskFile: string,
  agent: (name: "security-auditor", prompt: string) => Promise<{ info: SubagentInfo } | undefined>,
  edit: (mutate: (text: string) => string) => Promise<string>,
  conclude: (text: string) => string,
): Promise<RunSummary["status"]> {
  let auditRequired = false;
  const text = await edit((fresh) => {
    auditRequired = needsSecurityAudit(config, parseTaskFile(taskFile, fresh).labels);
    const concluded = conclude(fresh);
    return auditRequired ? concluded : updateStatus(concluded, "通过");
  });
  if (!auditRequired) return "通过";

  const auditor = await agent("security-auditor", auditorPrompt(text));
  if (!auditor) return "已中断";
  const { info } = auditor;
  if (info.status !== "completed") {
    const failure = `security-auditor agent ${info.status}: ${info.error || "(no error)"}`;
    await edit((fresh) => interrupted(fresh, failure));
    return "已中断";
  }

  const reply = (info.result || "(no result text)").replace(/^## /gm, "### ");
  const verdict = parseVerdict(reply);
  const report = verdict ? reply : [
    "- verdict：打回", "- 打回原因：auditor returned no parseable verdict", reply,
  ].join("\n");
  const status = verdict?.verdict ?? "打回";
  await edit((fresh) => updateStatus(updateSection(fresh, "安全审计", report), status));
  return status;
}

export async function runBigFlow(
  deps: EngineDeps,
  opts: { taskFile: string; signal?: AbortSignal; startAt?: ResumeStage },
): Promise<RunSummary> {
  deps = routedDeps(deps);
  const { boardDir, rpc, config } = deps;
  const { taskFile, signal } = opts;
  const readTask = async () => readFile(await taskPath(boardDir, taskFile), "utf8");
  const task = parseTaskFile(taskFile, await readTask());
  if (!["待实现", "打回", "已中断"].includes(task.status ?? "")) {
    throw new Error(`task ${task.id} is not runnable (status: ${task.status})`);
  }

  const { runId } = await acquireRunLock(boardDir, task.id);
  activeClients.set(runId, rpc);
  try {
    let rounds = 0;
    // A human-initiated resume gets a fresh fix budget.
    let fixRoundsUsed = 0;
    const runCosts: RunCost[] = [];
    let agentsSpawned = 0;
    let usedCli = false;
    const emit = (stage: ProgressStage, activeRole?: string) => {
      deps.onProgress?.({
        runId, taskId: task.id, stage, ...(activeRole !== undefined && { activeRole }),
        rounds, fixRoundsUsed, fixBudget: config.fixBudget, ...(queued && { queued }),
      });
    };
    let queued = 0;
    let concurrency: number | undefined;
    let startAt = opts.startAt ?? "architect";
    const planTickets = task.parallel && (startAt === "architect" || startAt === "coder");
    if (planTickets && rpc.backend === "official") {
      throw new Error("parallel coding is not supported on the official subagents backend yet "
        + "(worktree isolation unverified); use the herbertgao backend or a non-parallel task");
    }
    let gatePassed = false;
    let qaEvidence = "";

    const summary = (status: RunSummary["status"], escalated = false, escalationReason?: string): RunSummary => ({
      taskId: task.id, runId, status, rounds, fixRoundsUsed, escalated, gatePassed, qaEvidence,
      ...summarizeCosts(runCosts, agentsSpawned, usedCli),
      ...(escalationReason !== undefined && { escalationReason }),
    });

    const edit = async (mutate: (text: string) => string): Promise<string> => {
      const text = await withBoard(boardDir, async () => {
        await requireLock(boardDir, runId);
        signal?.throwIfAborted();
        return updateTaskFile(boardDir, taskFile, mutate);
      });
      signal?.throwIfAborted();
      return text;
    };

    const budget = taskBudget(deps, task, runCosts, edit, summary);
    const paused = await budget.check(startAt);
    if (paused) return paused;
    const agent = async (
      name: "architect" | "planner" | "coder" | "qa" | "reviewer" | "security-auditor", prompt: string,
      ticketId?: string, waitSignal = signal,
    ) => {
      const role = config.roles[name];
      const lock = await readRunLock(boardDir);
      if (lock?.runId !== runId) throw new Error(`run ${runId} no longer owns the lock`);
      signal?.throwIfAborted();
      waitSignal?.throwIfAborted();
      let type: string = name;
      if (name === "coder" && !ticketId && task.parallel && role.isolation === "worktree") {
        type = "pi-team-coder-main";
        const alias = await readFile(join(deps.cwd, ".pi", "agents", `${type}.md`), "utf8").catch(() => "");
        if (!isCliBackendEnabled(role.backend) && (!alias || parseAgentFile(alias).frontmatter.isolation !== undefined)) {
          throw new Error("main-checkout coder unavailable; run /team init to generate pi-team-coder-main.md");
        }
      }
      const { id } = await rpc.spawn(type, prompt, {
        ...(ticketId && { cwd: deps.cwd, isolation: "worktree" as const }),
        description: `pi-team ${name}: ${ticketId ?? task.id}`,
        ...(role.model !== undefined && { model: role.model }),
        ...(role.maxTurns !== undefined && { maxTurns: role.maxTurns }),
        ...(role.thinking !== undefined && { thinkingLevel: role.thinking }),
      });
      agentsSpawned++;
      usedCli ||= isCliBackendEnabled(role.backend);
      if (name === "coder") rounds++;
      try {
        if (ticketId) {
          await withBoard(boardDir, async () => {
            const current = await requireLock(boardDir, runId);
            waitSignal?.throwIfAborted();
            (current.currentAgentIds ??= []).push(id);
            (current.currentRoles ??= []).push("coder");
            current.queued = queued;
            await writeFile(lockPath(boardDir), JSON.stringify(current));
          });
        } else {
          await patchLock(boardDir, { currentAgentId: id, currentRoles: [name] }, runId);
        }
        emit(name, name);
      } catch (error) {
        await rpc.stop(id).catch(() => {});
        throw error;
      }
      signal?.throwIfAborted();
      const info = await waitForAgent(deps, id, { timeoutMs: isCliBackendEnabled(role.backend) ? role.backend!.timeoutMs ?? agentTimeoutMs : agentTimeoutMs, signal: waitSignal, ...(ticketId && { settled: true }) }, {
        runId, taskId: task.id, stage: name, activeRole: name, rounds, fixRoundsUsed, fixBudget: config.fixBudget,
        get queued() { return queued || undefined; },
      });
      await recordCost(rpc, runCosts, name, info.id, deps.onAgentCost);
      signal?.throwIfAborted();
      await withBoard(boardDir, async () => {
        const current = await requireLock(boardDir, runId);
        if (ticketId) {
          const index = current.currentAgentIds?.indexOf(id) ?? -1;
          current.currentAgentIds = current.currentAgentIds?.filter(active => active !== id);
          if (index >= 0) current.currentRoles?.splice(index, 1);
          if (!current.currentAgentIds?.length) {
            delete current.currentAgentIds;
            delete current.currentRoles;
          }
        } else {
          delete current.currentAgentId;
          delete current.currentRoles;
        }
        await writeFile(lockPath(boardDir), JSON.stringify(current));
      });
      if (info.status !== "completed") {
        const failure = `${name} agent ${info.status}: ${info.error || "(no error)"}`;
        if (ticketId) throw new Error(`${ticketId}: ${failure}`);
        await edit((fresh) => interrupted(fresh, failure));
        return undefined;
      }
      return { id, info };
    };

    signal?.throwIfAborted();
    const git = (args: string[]) => (deps.git ?? realGit)(args, deps.cwd);
    if (planTickets) {
      const isolation = config.roles.coder.isolation;
      if (isolation !== undefined && isolation !== "worktree") {
        throw new Error(`parallel coder isolation must be worktree; got ${isolation}`);
      }
      if (!config.roles.planner.enabled || config.roles.planner.isolation !== undefined) {
        throw new Error("parallel planning requires an enabled planner in the main checkout");
      }
      for (const dir of [join(deps.cwd, ".pi"), deps.agentDir]) {
        if (!dir) continue;
        const settings = await readFile(join(dir, "subagents.json"), "utf8").catch((error: unknown) => {
          if (!hasCode(error, "ENOENT")) throw error;
          return "{}";
        });
        const { worktreeIsolation: enabled, maxConcurrent } = JSON.parse(settings) ?? {};
        if (Number.isSafeInteger(maxConcurrent) && maxConcurrent > 0) concurrency ??= maxConcurrent;
        if (enabled === false) throw new Error("parallel coding requires worktreeIsolation in subagents.json");
        if (enabled === true) break;
      }
      const repo = await git(["rev-parse", "--is-inside-work-tree"]);
      if (repo.code !== 0 || repo.stdout.trim() !== "true") throw new Error("parallel coding requires a git worktree");
      if ((await git(["rev-parse", "HEAD"])).code !== 0) throw new Error("parallel coding requires a git repo with HEAD");
      const author = await git(["config", "user.name"]);
      const email = await git(["config", "user.email"]);
      if (author.code !== 0 || !author.stdout.trim() || email.code !== 0 || !email.stdout.trim()) {
        throw new Error("parallel coding requires git user.name and user.email (the worktree settle commits); set them with git config user.name \"...\" and git config user.email \"...\"");
      }
      await patchLock(boardDir, { taskFile }, runId);
    }
    for (const name of ["coder", "qa", "architect", "reviewer"] as const) {
      const role = config.roles[name];
      if (!role?.enabled) {
        if (name === "coder" || name === "qa") throw new Error(`role ${name} is disabled`);
        continue;
      }
      if (role.isolation !== undefined && !(task.parallel && name === "coder")) {
        throw new Error(`role ${name} requests worktree isolation, which is not available in v0.1`);
      }
    }

    let text = await edit((fresh) => updateStatus(fresh, "实现中"));
    await rpc.ensureProtocol();
    const gate = deps.gate ?? runGate;

    let designPrompt = "";
    if (startAt !== "architect") {
      const design = getSection(text, "接口设计");
      if (design && design !== "architect disabled; skipped") designPrompt = `## 接口设计\n${design}\n\n`;
    } else if (config.roles.architect.enabled) {
      const architect = await agent("architect", [
        taskBrief(taskFile, text),
        "Design the shared interfaces and module boundaries. Do not modify any files.",
        "Return the design for the implementer in your final message.",
      ].join("\n"));
      if (!architect) return await budget.check("architect") ?? summary("已中断");
      const design = (architect.info.result || "(no result text)").replace(/^## /gm, "### ");
      text = await edit((fresh) => updateSection(fresh, "接口设计", design));
      const stopped = await budget.check("coder");
      if (stopped) return stopped;
      designPrompt = `## 接口设计\n${design}\n\n`;
    } else {
      text = await edit((fresh) => updateSection(fresh, "接口设计", "architect disabled; skipped"));
    }

    if (planTickets) {
      const before = await ticketFiles(boardDir, task.id);
      const planner = await agent("planner", [
        taskBrief(taskFile, text), designPrompt,
        `Use local-to-tickets along the design's module boundaries. The tracker is ${resolve(boardDir)}.`,
        `Write or rewrite every ticket for this run as ${task.id}-<n>-<slug>.md. Its ID is ${task.id}-<n>.`,
        `Include header lines '- 父任务：${task.id}' and '- 依赖：' (comma-separated blocking IDs or empty).`,
        "Include ## 需求 and ## 验收标准. Write only subtask files. Leave the parent and code untouched.",
      ].join("\n"));
      if (!planner) return await budget.check("coder") ?? summary("已中断");
      const stopped = await budget.check("coder");
      if (stopped) return stopped;
      const waves = await ticketWaves(boardDir, task.id, before);
      const limit = concurrency ?? 4;
      for (const wave of waves) {
        const cancel = new AbortController();
        const waveSignal = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal;
        activeWaves.set(runId, cancel);
        const execute = async (ticket: typeof wave[number]) => {
          const coder = await agent("coder", [designPrompt, `Subtask file: ${ticket.filename}`, ticket.text,
            "Implement only this ticket in your worktree and run its tests. Leave board files untouched.",
          ].join("\n"), ticket.id, waveSignal);
          if (!coder) throw new Error(`subtask ${ticket.id} interrupted`);
          return { ticket, coder };
        };
        const results: Awaited<ReturnType<typeof execute>>[] = [];
        let cursor = 0;
        queued = Math.max(0, wave.length - limit);
        const jobs = Array.from({ length: Math.min(wave.length, limit) }, async () => {
          while (cursor < wave.length && !budget.exhausted()) {
            waveSignal.throwIfAborted();
            const index = cursor++;
            if (index >= limit) queued--;
            results[index] = await execute(wave[index]);
          }
        });
        try {
          await Promise.all(jobs);
        } catch (error) {
          cancel.abort();
          await withBoard(boardDir, async () => {
            const lock = await loadLock(boardDir);
            if (lock?.runId !== runId) return;
            await stopAgents(rpc, lock);
            delete lock.currentAgentIds;
            delete lock.currentRoles;
            await writeFile(lockPath(boardDir), JSON.stringify(lock));
          });
          await Promise.allSettled(jobs);
          if (config.budget && !signal?.aborted && (await readRunLock(boardDir))?.runId === runId) {
            const stopped = await budget.check("coder");
            if (stopped) return stopped;
          }
          throw error;
        } finally {
          activeWaves.delete(runId);
        }
        const touched = new Map<string, string[]>();
        for (const { ticket, coder } of results) {
          const escalated = await withBoard(boardDir, async () => {
            await requireLock(boardDir, runId);
            signal?.throwIfAborted();
            const merge = await mergeTicket(git, ticket.id, coder.id, touched);
            await updateTaskFile(boardDir, taskFile, fresh => {
              const record = appendRecord(fresh, `${merge.record}\n    ${(coder.info.result || "").replace(/\n/g, "\n    ")}`);
              return merge.escalated ? updateStatus(record, "打回") : record;
            });
            return merge.escalated;
          });
          if (escalated) return summary("打回", true, "parallel merge conflict");
        }
        const paused = await budget.check(cursor === wave.length && wave === waves.at(-1) ? "verify" : "coder");
        if (paused) return paused;
      }
      text = await edit(fresh => updateStatus(fresh, "待验收"));
    }

    let fixSection: "验收结论" | "评审结论" = "验收结论";
    for (;;) {
      if (fixRoundsUsed > 0) text = await readTask();
      gatePassed = false;
      qaEvidence = "";
      const codeThisPass = startAt === "architect" || startAt === "coder";
      if (codeThisPass && (!task.parallel || fixRoundsUsed > 0)) {
        const prompt = coderPrompt(taskFile, text, fixRoundsUsed > 0, fixSection);
        const coder = await agent("coder", designPrompt + prompt);
        if (!coder) return await budget.check("coder") ?? summary("已中断");

        const record = [
          `coder ${coder.id} (${coder.info.durationMs}ms, ${coder.info.toolUses} tool uses):`,
          coder.info.result || "(no result text)",
        ].join("\n");
        await edit((fresh) => updateStatus(
          task.parallel ? appendRecord(fresh, record) : updateSection(fresh, "实现记录", record), "待验收",
        ));
        const stopped = await budget.check("verify");
        if (stopped) return stopped;
      }
      let conclusion: NonNullable<ReturnType<typeof parseVerdict>>;
      if (startAt === "reviewer" || startAt === "auditor") {
        conclusion = passingBoardConclusion(task.id, text);
        gatePassed = true;
      } else {
        const { testCommand } = parseTaskFile(taskFile, await readTask());
        signal?.throwIfAborted();
        emit("gate");
        const result = await gate(testCommand, deps.cwd);
        signal?.throwIfAborted();
        gatePassed = result.passed;
        if (!gatePassed) {
          conclusion = {
            verdict: "打回",
            evidence: result.output,
            reasons: `gate failed: ${testCommand}\n${result.output}`,
          };
        } else {
          const qa = await agent("qa", designPrompt + qaPrompt(taskFile, await readTask()));
          if (!qa) return await budget.check("verify") ?? summary("已中断");
          const reply = qa.info.result ?? "";
          conclusion = parseVerdict(reply) ?? {
            verdict: "打回",
            evidence: reply || "(no result text)",
            reasons: "QA returned no parseable verdict",
          };
        }
      }

      qaEvidence = conclusion.evidence;
      let conclude = (fresh: string) => updateConclusion(fresh, conclusion);
      let passed = conclusion.verdict === "通过";
      if (budget.exhausted()) await edit(conclude);
      const stopped = await budget.check(!passed ? "coder" : config.roles.reviewer.enabled ? "reviewer"
        : needsSecurityAudit(config, task.labels) ? "auditor" : "verify");
      if (stopped) return stopped;
      fixSection = "验收结论";
      if (startAt === "auditor") {
        const report = getSection(text, "评审结论");
        if (report) conclude = fresh => updateSection(fresh, "评审结论", report);
      } else if (passed && config.roles.reviewer.enabled) {
        text = await edit(conclude);
        const reviewer = await agent("reviewer", reviewerPrompt(text));
        if (!reviewer) return await budget.check("reviewer") ?? summary("已中断");
        const reply = (reviewer.info.result || "(no result text)").replace(/^## /gm, "### ");
        const verdict = parseVerdict(reply);
        passed = verdict?.verdict === "通过";
        const report = verdict ? reply : [
          "- verdict：打回", "- 打回原因：reviewer returned no parseable verdict", reply,
        ].join("\n");
        conclude = (fresh) => updateSection(fresh, "评审结论", report);
        if (budget.exhausted()) await edit(conclude);
        const reviewed = await budget.check(!passed ? "coder" : needsSecurityAudit(config, task.labels) ? "auditor" : "reviewer");
        if (reviewed) return reviewed;
        fixSection = "评审结论";
      }
      if (passed) {
        const status = await finishWithSecurityAudit(config, taskFile, agent, edit, conclude);
        const audited = await budget.check("auditor");
        if (audited) return audited;
        return summary(status, status === "打回", status === "打回" ? "security audit rejected" : undefined);
      }
      if (fixRoundsUsed >= config.fixBudget) {
        const escalation = `fix budget exhausted after ${fixRoundsUsed} fix rounds; escalate to a human.`;
        await edit((fresh) => updateStatus(appendRecord(conclude(fresh), escalation), "打回"));
        return summary("打回", true, `fix budget exhausted after ${fixRoundsUsed} fix rounds`);
      }
      fixRoundsUsed++;
      startAt = "coder";
      await patchLock(boardDir, { fixRoundsUsed }, runId);
      await edit((fresh) => updateStatus(conclude(fresh), "实现中"));
    }
  } catch (error) {
    const aborted = signal?.aborted || isAbort(error);
    const message = aborted
      ? "run aborted by user"
      : `run failed: ${error instanceof Error ? error.message : String(error)}`;
    await withBoard(boardDir, async () => {
      const lock = await loadLock(boardDir);
      if (lock?.runId !== runId) return;
      await stopAgents(rpc, lock);
      await updateTaskFile(boardDir, taskFile, (text) => interrupted(text, message));
    }).catch(() => {});
    throw error;
  } finally {
    activeClients.delete(runId);
    await releaseRunLock(boardDir, runId);
  }
}

export function runConfiguredFlow(
  deps: EngineDeps,
  opts: { taskFile: string; signal?: AbortSignal; startAt?: ResumeStage },
): Promise<RunSummary> {
  const run = deps.config.defaultFlow === "big" ? runBigFlow : runSmallFlow;
  return run(deps, opts);
}

async function stopAgents(rpc: RpcClientLike, lock: RunLock): Promise<void> {
  const ids = new Set(lock.currentAgentIds);
  if (lock.currentAgentId) ids.add(lock.currentAgentId);
  await Promise.all([...ids].map(id => rpc.stop(id).catch(() => {})));
}

export function stopRun(
  deps: EngineDeps,
  opts: { taskFile?: string } = {},
): Promise<{ stopped: boolean; runId?: string }> {
  const { boardDir, rpc } = deps;
  return withBoard(boardDir, async () => {
    const lock = await loadLock(boardDir);
    if (!lock) return { stopped: false };
    activeWaves.get(lock.runId)?.abort();
    try {
      await stopAgents(activeClients.get(lock.runId) ?? rpc, lock);
      const filename = opts.taskFile ?? lock.taskFile ?? await findTaskFile(boardDir, lock.taskId);
      if (filename) {
        await updateTaskFile(boardDir, filename, (text) => interrupted(text, "stopped by /team stop"))
          .catch(() => {});
      }
    } finally {
      await removeOwnedLock(boardDir, lock.runId);
    }
    return { stopped: true, runId: lock.runId };
  });
}
