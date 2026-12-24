import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { DEFAULT_CONFIG } from "./config.js";
import { runConfiguredFlow, taskPath, updateIdleTaskFile, type EngineDeps, type RunSummary } from "./engine.js";
import type { ProgressCallback } from "./progress.js";
import { resumeFlow } from "./resume.js";
import { supervise, type BoardState } from "./supervisor.js";
import { getSection, parseTaskFile, updateSection } from "./taskfile.js";

const active = new Map<string, { taskFile: string; controller: AbortController }>();

export function supervisedTask(boardDir: string): string | undefined {
  return active.get(resolve(boardDir))?.taskFile;
}

export function stopSupervision(boardDir: string): string | undefined {
  const current = active.get(resolve(boardDir));
  current?.controller.abort();
  return current?.taskFile;
}

function interruptionDetails(record = "") {
  const entries = [...record.matchAll(/^(?:run failed:|run aborted by user|stopped by \/team stop|[\w-]+ agent [\w-]+:)/gm)];
  const last = entries.at(-1);
  const error = last && record.slice(last.index);
  return { error, retryCoder: entries[0]?.index === 0 || error?.startsWith("coder agent ") };
}

export async function runSupervised(
  deps: EngineDeps, opts: { taskFile: string; signal?: AbortSignal; resume?: boolean },
): Promise<RunSummary> {
  const { taskFile } = opts;
  const { boardDir } = deps;
  const key = resolve(boardDir);
  const config = deps.config.supervisor ?? DEFAULT_CONFIG.supervisor;
  const current = supervisedTask(boardDir);
  if (current) throw new Error(`another run is active for ${current}`);
  if (!config.enabled) return opts.resume ? resumeFlow(deps, opts) : runConfiguredFlow(deps, opts);

  const controller = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  active.set(key, { taskFile, controller });
  try {
    const read = async () => readFile(await taskPath(boardDir, taskFile), "utf8");
    let observed = await read();
    let previous = getSection(observed, "实现记录");
    const readBoard = async (): Promise<BoardState> => {
      observed = await read();
      const { status } = parseTaskFile(taskFile, observed);
      const record = getSection(observed, "实现记录");
      if (status !== "已中断" || record === previous) return { status };
      return { status, error: interruptionDetails(record).error };
    };
    const resume = (signal: AbortSignal, onProgress: ProgressCallback) => {
      previous = getSection(observed, "实现记录");
      const { retryCoder } = interruptionDetails(previous);
      return resumeFlow({ ...deps, onProgress }, { taskFile, signal, retryCoder });
    };
    return await supervise({
      config, signal, readBoard, resume, onProgress: deps.onProgress,
      run: opts.resume ? resume : (signal, onProgress) => runConfiguredFlow({ ...deps, onProgress }, { taskFile, signal }),
      async record(message) {
        observed = await updateIdleTaskFile(boardDir, taskFile, text => {
          signal.throwIfAborted();
          if (text !== observed) throw new Error("task changed before supervisor could record outcome");
          const history = getSection(text, "监督记录");
          const line = `- ${new Date().toISOString()} ${message.replace(/\s+/g, " ")}`;
          return updateSection(text, "监督记录", history ? `${history}\n${line}` : line);
        });
      },
    });
  } finally {
    active.delete(key);
  }
}
