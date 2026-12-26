import { setTimeout as delay } from "node:timers/promises";

import type { SupervisorConfig } from "./config.js";
import type { RunSummary } from "./engine.js";
import type { ProgressCallback } from "./progress.js";

const transientPatterns = [
  /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE)\b/i,
  /\b(?:network (?:error|failure|request failed|unreachable|timeout|disconnected)|fetch failed|failed to fetch|socket hang up|connection (?:reset|lost|closed|refused))\b/i,
  /\b(?:ENOTCACHED|EAI_FAIL|cache miss|only-if-cached|offline (?:package|mode)|package not cached)\b/i,
  /\bnpm\b.*\b(?:cache (?:error|failure|corrupt)|offline|network|registry unavailable)\b/i,
  /\b(?:rate[-_ ]?limit(?:ed|ing|_exceeded)?|too many requests|(?:HTTP|status(?: code)?)[: ]+(?:429|502|503|504))\b/i,
  /\b(?:rpc|subagent|agent|child(?: process)?|request)\b[ :]*(?:connection )?(?:disconnect(?:ed)?|closed|crash(?:ed)?|timed out|timeout|exited unexpectedly)\b/i,
  /\b(?:SIGKILL|SIGSEGV|lost connection to (?:the )?rpc)\b/i,
  // Relay/gateway stream corruption: Pi's own retry whitelist omits this
  // OpenAI SDK error, so the run stops instead of auto-retrying.
  /\bmalformed server-sent event\b/i,
  /(?:^|: )(?:crash(?:ed)?|timed out|timeout)(?:$|:| after )/i,
];

export function classifyInterruption(message: string): "transient" | "escalate" {
  if (/\b(?:EACCES|EPERM|E404|ERESOLVE|permission denied|unauthorized|invalid (?:model|config|api key)|unsupported protocol|syntax error)\b/i.test(message)) {
    return "escalate";
  }
  return transientPatterns.some(pattern => pattern.test(message)) ? "transient" : "escalate";
}

export interface BoardState {
  status?: string;
  error?: string;
}

type Attempt = (signal: AbortSignal, progress: ProgressCallback) => Promise<RunSummary & { error?: string }>;

interface SupervisorOptions {
  config: SupervisorConfig;
  signal: AbortSignal;
  run: Attempt;
  resume: Attempt;
  onProgress?: ProgressCallback;
  readBoard: () => Promise<BoardState>;
  record: (message: string) => Promise<void>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

async function attempt(options: SupervisorOptions, run: Attempt) {
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  let grace: ReturnType<typeof setTimeout> | undefined;
  let stall: string | undefined;
  const progress: ProgressCallback = event => {
    if (event.stalledRole === undefined) {
      clearTimeout(grace);
      grace = undefined;
    } else if (grace === undefined) {
      grace = setTimeout(() => {
        stall = `${event.stalledRole} stalled beyond grace`;
        controller.abort();
      }, options.config.stallGraceMs);
    }
    options.onProgress?.(event);
  };
  try {
    const summary = await run(signal, progress);
    return { summary, stall };
  } catch (error) {
    if (!stall && error instanceof Error && error.name === "AbortError") throw error;
    return { error, stall };
  } finally {
    clearTimeout(grace);
  }
}

export async function supervise(options: SupervisorOptions): Promise<RunSummary> {
  const { config, signal, run, resume, readBoard, record } = options;
  const sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  signal.throwIfAborted();
  if (!config.enabled) return run(signal, progress => options.onProgress?.(progress));

  for (let retries = 0; ; retries++) {
    const { summary, error, stall } = await attempt(options, retries === 0 ? run : resume);
    signal.throwIfAborted();
    const board = await readBoard();
    signal.throwIfAborted();
    if (!summary && (board.status !== "已中断" || !board.error)) throw error;
    if (board.status === "通过" && summary) {
      await record("success: 通过");
      return { ...summary, status: "通过", escalated: false };
    }

    const interrupted = board.status === "已中断";
    if (interrupted && !stall && /^(?:run aborted by user|stopped by \/team stop)$/.test(board.error ?? "")) {
      throw new DOMException(board.error, "AbortError");
    }
    const reason = stall ?? summary?.escalationReason ?? summary?.error ?? (interrupted ? board.error : undefined)
      ?? (interrupted ? "unknown interruption" : `unexpected board status: ${board.status}`);
    const retryable = interrupted && (stall !== undefined || classifyInterruption(reason) === "transient");
    if (!retryable || retries >= config.maxRetries) {
      const detail = retryable ? `retries exhausted (${retries}): ${reason}` : reason;
      await record(`escalated: ${detail}`);
      if (!summary) throw new Error(`escalated: ${detail}`, { cause: error });
      return { ...summary, escalated: true, escalationReason: detail };
    }

    const wait = Math.min(config.backoffMs * 2 ** retries, 2_147_483_647);
    await record(`retry ${retries + 1}/${config.maxRetries} in ${wait}ms: ${reason}`);
    signal.throwIfAborted();
    await sleep(wait, signal);
    signal.throwIfAborted();
    const current = await readBoard();
    signal.throwIfAborted();
    if (current.status === "通过" && summary) {
      await record("success: 通过");
      return { ...summary, status: "通过", escalated: false };
    }
    if (current.status !== "已中断" || current.error !== board.error) {
      throw new Error("task changed during retry backoff; not resuming");
    }
  }
}
