import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveConfig, type ResolvedConfig } from "../src/config.js";
import { dispatchTask } from "../src/dispatch.js";
import { stopRun, type EngineDeps, type RunSummary } from "../src/engine.js";
import { evaluate } from "../src/eval.js";
import { inbox } from "../src/inbox.js";
import { initTeam, type InitReport } from "../src/init.js";
import { formatProgressLines, type RunProgress } from "../src/progress.js";
import { deliverReport, notify } from "../src/report.js";
import { formatRolesTable } from "../src/roles.js";
import { OfficialRpcClient } from "../src/rpc-official.js";
import { RpcClient, type AgentCost, type EventBus, type RpcClientLike } from "../src/rpc.js";
import { formatRunStatus, getRunStatus } from "../src/status.js";
import { runSupervised, stopSupervision, supervisedTask } from "../src/supervised-run.js";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
const usage = "Usage: /team init | roles | inbox | eval [N] | run <task-file> | resume <task-file> | status | stop";
const completions = [
  { value: "inbox", label: "inbox", description: "List board tasks needing attention first" },
  { value: "eval", label: "eval", description: "Replay QA and reviewer on completed tasks" },
  { value: "init", label: "init", description: "Create the project board, agents, and skills" },
  { value: "roles", label: "roles", description: "Show the effective role definitions" },
  { value: "run", label: "run", description: "Run the team on a task file" },
  { value: "resume", label: "resume", description: "Resume an interrupted run from the last completed stage" },
  { value: "status", label: "status", description: "Show the active run status" },
  { value: "stop", label: "stop", description: "Stop the active team run" },
];

function getArgumentCompletions(argumentPrefix: string) {
  const prefix = argumentPrefix.trimStart();
  return /\s/.test(prefix) ? null : completions.filter(item => item.value.startsWith(prefix));
}

export function sendReport(pi: ExtensionAPI, mode: ExtensionCommandContext["mode"], text: string): void {
  deliverReport(mode, text, content => {
    try {
      pi.sendMessage({ customType: "pi-team", content, display: true }, { triggerTurn: false });
    } catch {
      return;
    }
  });
}

function formatInitReport(report: InitReport): string {
  return [
    "pi-team init done",
    `team.json: ${report.teamJson}`,
    ...report.agents.map(({ role, action }) => `- ${role}.md: ${action}`),
    ...report.skills.map(({ skill, action }) => `- skill ${skill}: ${action}`),
    ...report.warnings.map(warning => `- WARN: ${warning}`),
  ].join("\n");
}

function formatRunSummary(summary: RunSummary): string {
  const gate = summary.gatePassed ? "yes" : "no";
  const lines = [
    `Task ${summary.taskId}: ${summary.status}`,
    `rounds: ${summary.rounds}, fix rounds used: ${summary.fixRoundsUsed}, gate passed: ${gate}, QA evidence: ${summary.qaEvidence}`,
  ];
  if (summary.escalated) {
    lines.push(summary.escalationReason
      ? `escalated: ${summary.escalationReason} — needs a human`
      : "escalated: needs a human");
  }
  if (summary.cost !== undefined) {
    const { agents, totalUsd, partial } = summary.cost;
    const breakdown = agents.length > 1
      ? ` (${agents.map(agent => `${agent.role} $${agent.costUsd.toFixed(4)}`).join(", ")})`
      : "";
    lines.push(`cost: $${totalUsd.toFixed(4)} total${breakdown}${partial ? " (partial)" : ""}`);
  }
  return lines.join("\n");
}

function notifyOutcome(
  ctx: Pick<ExtensionCommandContext, "mode" | "ui">, config: ResolvedConfig, summary: RunSummary,
): void {
  if (ctx.mode === "print" || (config.supervisor?.enabled === false && !summary.escalationReason?.startsWith("预算熔断"))) return;
  const outcome = summary.escalated ? `escalated: ${summary.escalationReason}` : "success: 通过";
  notify(ctx.mode, ctx.ui, `pi-team ${summary.taskId} ${outcome}`, summary.escalated ? "warning" : "info");
}

function createRpcClient(config: ResolvedConfig, bus: EventBus): RpcClientLike {
  return config.subagents === "official" ? new OfficialRpcClient(bus) : new RpcClient(bus);
}

function createAgentCostCallback(pi: ExtensionAPI, config: ResolvedConfig): EngineDeps["onAgentCost"] {
  return (role: string, cost: AgentCost) => {
    const appendUsage = (pi as any).appendUsage;
    if (typeof appendUsage !== "function") return;
    const configuredModel = config.roles[role as keyof ResolvedConfig["roles"]]?.model;
    const modelMatch = configuredModel?.match(/^([^/\s]+)\/\S+$/);
    appendUsage.call(pi, {
      kind: "subagent",
      provider: modelMatch?.[1] ?? "unknown",
      model: role,
      note: role,
      usage: {
        input: cost.inputTokens,
        output: cost.outputTokens,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: cost.inputTokens + cost.outputTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost.costUsd },
      },
    });
  };
}

export default function teamExtension(pi: ExtensionAPI): void {
  const agentDir = getAgentDir();
  const skillSourceDir = join(homedir(), "workspace", "custom-skills");
  const bus = {
    on: (event: string, handler: (data: unknown) => void) => pi.events.on(event, handler),
    emit: (event: string, payload: unknown) => pi.events.emit(event, payload),
  };

  pi.registerTool({
    name: "team_dispatch",
    label: "team_dispatch",
    description: "Dispatch a coding task to the pi-team multi-agent team (architect → coder → gate → QA → reviewer, plus security auditor when labeled). Use this when the user asks for a code change in a project initialized with pi-team (/team init), instead of implementing it yourself. The tool creates a task file on the board, runs the full team flow, and returns the run summary. It takes minutes; do not call it twice for the same request, and do not call it while another dispatch is running.",
    promptGuidelines: [
      "Only call team_dispatch in a project initialized with pi-team (a .pi/team.json exists); otherwise tell the user to run /team init first.",
    ],
    parameters: Type.Object({
      task: Type.String({
        description: "The requirement, in the user's words. Write it as a concrete, implementable request.",
      }),
      title: Type.Optional(Type.String({
        description: "Short title for the task file, e.g. 'add isNegative helper'. Defaults to the first line of task.",
      })),
      acceptance: Type.Optional(Type.String({
        description: "Acceptance criteria, one per line. Omit when the requirement itself states what done means.",
      })),
      parallel: Type.Optional(Type.Boolean({
        description: "Set true only when the task splits into independent subtasks the planner should decompose.",
      })),
      labels: Type.Optional(Type.Array(Type.String(), {
        description: "Task labels, e.g. ['security-sensitive'] to trigger the security auditor.",
      })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<RunSummary | { error: string }>> {
      try {
        const config = await resolveConfig({ projectDir: ctx.cwd, packageDir, agentDir });
        const boardDir = join(ctx.cwd, config.board);
        const rpc = createRpcClient(config, bus);
        const updateProgress = (progress: RunProgress) => {
          ctx.ui.setStatus("pi-team", `running ${progress.taskId}… ${progress.stage}`);
          if (ctx.mode === "tui") {
            ctx.ui.setWidget("pi-team", formatProgressLines(progress), { placement: "aboveEditor" });
          }
        };
        ctx.ui.setStatus("pi-team", "dispatching task…");
        try {
          const summary = await dispatchTask(
            {
              rpc, cwd: ctx.cwd, boardDir, config, agentDir, onProgress: updateProgress,
              onAgentCost: createAgentCostCallback(pi, config),
              onBudgetWarning: message => notify(ctx.mode, ctx.ui, message, "warning"),
            },
            params, signal,
          );
          notifyOutcome(ctx, config, summary);
          return { content: [{ type: "text", text: formatRunSummary(summary) }], details: summary };
        } catch (error) {
          if (config.supervisor?.enabled && !signal?.aborted && error instanceof Error && error.name !== "AbortError") {
            notify(ctx.mode, ctx.ui, `pi-team dispatch failed: ${error.message}`, "error");
          }
          throw error;
        } finally {
          ctx.ui.setStatus("pi-team", undefined);
          if (ctx.mode === "tui") ctx.ui.setWidget("pi-team", undefined);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: message }], details: { error: message }, isError: true };
      }
    },
  });

  pi.registerCommand("team", {
    description: `Multi-role coding team. ${usage}`,
    getArgumentCompletions,
    async handler(args: string, ctx: ExtensionCommandContext): Promise<void> {
      const [sub, taskFile, extra] = args.trim().split(/\s+/).filter(Boolean);
      const opts = { projectDir: ctx.cwd, packageDir, agentDir };
      const updateProgress = (progress: RunProgress) => {
        ctx.ui.setStatus("pi-team", `running ${taskFile}… ${progress.stage}`);
        if (ctx.mode === "tui") {
          ctx.ui.setWidget("pi-team", formatProgressLines(progress), { placement: "aboveEditor" });
        }
      };
      try {
        switch (sub) {
          case "inbox":
          case "eval": {
            const config = await resolveConfig(opts);
            const boardDir = join(ctx.cwd, config.board);
            if (sub === "inbox") sendReport(pi, ctx.mode, await inbox(boardDir));
            else {
              if (extra || (taskFile && !/^\d+$/.test(taskFile))) throw new Error("Usage: /team eval [N]");
              sendReport(pi, ctx.mode, await evaluate({
                rpc: createRpcClient(config, bus), cwd: ctx.cwd, boardDir, config,
                onAgentCost: createAgentCostCallback(pi, config),
              }, taskFile ? Number(taskFile) : undefined, ctx.signal));
            }
            return;
          }
          case "init": {
            const report = await initTeam({ ...opts, skillSourceDir, configDirName: CONFIG_DIR_NAME });
            sendReport(pi, ctx.mode, formatInitReport(report));
            notify(ctx.mode, ctx.ui, "pi-team init done", "info");
            return;
          }
          case "roles": {
            const config = await resolveConfig(opts);
            sendReport(pi, ctx.mode, formatRolesTable(config));
            notify(ctx.mode, ctx.ui, "pi-team roles listed", "info");
            return;
          }
          case "run":
          case "resume": {
            if (!taskFile) {
              notify(ctx.mode, ctx.ui, `Usage: /team ${sub} <task-file>`, "error");
              return;
            }
            const config = await resolveConfig(opts);
            const boardDir = join(ctx.cwd, config.board);
            const rpc = createRpcClient(config, bus);
            ctx.ui.setStatus("pi-team", `${sub === "resume" ? "resuming" : "running"} ${taskFile}…`);
            try {
              const summary = await runSupervised(
                {
                  rpc, cwd: ctx.cwd, boardDir, config, agentDir, onProgress: updateProgress,
                  onAgentCost: createAgentCostCallback(pi, config),
                  onBudgetWarning: message => notify(ctx.mode, ctx.ui, message, "warning"),
                },
                { taskFile, signal: ctx.signal, resume: sub === "resume" },
              );
              sendReport(pi, ctx.mode, formatRunSummary(summary));
              notifyOutcome(ctx, config, summary);
            } finally {
              ctx.ui.setStatus("pi-team", undefined);
              if (ctx.mode === "tui") ctx.ui.setWidget("pi-team", undefined);
            }
            return;
          }
          case "status": {
            const config = await resolveConfig(opts);
            const boardDir = join(ctx.cwd, config.board);
            const status = await getRunStatus({ boardDir, config });
            if (status === undefined) {
              const pending = supervisedTask(boardDir);
              notify(ctx.mode, ctx.ui, pending ? `supervising ${pending} between attempts` : "no pi-team run is active", "info");
            } else {
              sendReport(pi, ctx.mode, formatRunStatus(status));
            }
            return;
          }
          case "stop": {
            const config = await resolveConfig(opts);
            const boardDir = join(ctx.cwd, config.board);
            const pending = stopSupervision(boardDir);
            const result = await stopRun({
              rpc: createRpcClient(config, bus),
              cwd: ctx.cwd,
              boardDir,
              config,
            });
            const message = result.stopped ? `stopped run ${result.runId}`
              : pending ? `stopped supervision of ${pending}` : "no pi-team run is active";
            notify(ctx.mode, ctx.ui, message, "info");
            return;
          }
          default:
            notify(ctx.mode, ctx.ui, usage, "info");
        }
      } catch (error) {
        if (ctx.signal?.aborted || (error instanceof Error && error.name === "AbortError")) return;
        const message = error instanceof Error ? error.message : String(error);
        notify(ctx.mode, ctx.ui, `pi-team ${sub} failed: ${message}`, "error");
      }
    },
  });
}
