import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCliBackendEnabled, type CliBackend, type ResolvedConfig, type RoleName } from "./config.js";
import { runCommand } from "./gate.js";
import { realGit } from "./git.js";
import { RpcError, type RpcClientLike, type SpawnOptions, type SubagentInfo } from "./rpc.js";

type WaitOptions = NonNullable<Parameters<RpcClientLike["waitForCompletion"]>[1]>;
type Roles = ResolvedConfig["roles"];
interface Run {
  info: SubagentInfo;
  controller: AbortController;
  done: Promise<SubagentInfo>;
}

function roleFor(roles: Roles, type: string) {
  return roles[(type === "pi-team-coder-main" ? "coder" : type) as RoleName];
}

function command(backend: CliBackend, prompt: string, timeoutMs: number, model?: string | null): [string, ...string[]] {
  if (backend.preset === "agy") {
    return ["agy", "-p", prompt, "--output-format", "json", "--print-timeout", `${Math.ceil(timeoutMs / 1000)}s`,
      ...(model ? ["--model", model] : []), ...(backend.args ?? [])];
  }
  return [backend.command, ...backend.args.map(arg => arg.replaceAll("{prompt}", () => prompt))];
}

function response(stdout: string): string {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return stdout;
  }
  if (data?.status !== "SUCCESS" || typeof data.response !== "string") {
    const detail = data?.error?.message ?? data?.error ?? data?.message ?? "invalid response";
    throw new RpcError(`agy ${data?.status ?? "invalid envelope"}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
  return data.response;
}

async function inWorktree(id: string, cwd: string, execute: (dir: string) => Promise<string>) {
  const branch = `pi-agent-${id}`;
  const path = join(tmpdir(), branch);
  const git = async (dir: string, ...args: string[]) => {
    const result = await realGit(args, dir);
    if (result.code !== 0) throw new RpcError(`git ${args[0]}: ${result.stderr || result.stdout}`);
    return result.stdout;
  };
  const start = (await git(cwd, "rev-parse", "HEAD")).trim();
  await git(cwd, "worktree", "add", "--detach", path, start);
  try {
    const result = await execute(path);
    if (await git(path, "status", "--porcelain")) {
      await git(path, "add", "-A");
      await git(path, "commit", "-m", `pi-team: settle ${id}`);
    }
    if ((await git(path, "rev-parse", "HEAD")).trim() !== start) await git(path, "branch", branch, "HEAD");
    return result;
  } finally {
    await git(cwd, "worktree", "remove", "--force", path);
  }
}

export class CliRpcClient implements RpcClientLike {
  readonly backend = "cli";
  private readonly runs = new Map<string, Run>();

  constructor(private readonly roles: Roles, private readonly cwd: string, private readonly defaultTimeoutMs: number) {}

  async ensureProtocol() { return { version: 1, features: [] }; }
  hasFeature(_name: string) { return false; }
  async consume(_id: string) {}
  consumeSync(_id: string) {}
  async cost(_id: string) { return undefined; }
  async steer(_id: string, _message: string): Promise<void> {
    throw new RpcError("CLI backend does not support steer");
  }

  owns(id: string) { return this.runs.has(id); }

  private run(id: string) {
    const run = this.runs.get(id);
    if (!run) throw new RpcError(`unknown CLI agent: ${id}`);
    return run;
  }

  async spawn(type: string, task: string, options: SpawnOptions = {}) {
    const role = roleFor(this.roles, type);
    const backend = role?.backend;
    if (!backend) throw new RpcError(`missing CLI backend for ${type}`);
    const prompt = role.prompt ? `${role.prompt}\n\n${task}` : task;
    if (Buffer.byteLength(prompt) > 100 * 1024) throw new RpcError(`${type} CLI prompt exceeds 100 KiB`);
    const timeoutMs = backend.timeoutMs ?? this.defaultTimeoutMs;
    const argv = command(backend, prompt, timeoutMs, backend.model ?? options.model ?? role.model);
    const id = `cli-${randomUUID()}`;
    const controller = new AbortController();
    const { signal } = controller;
    const info: SubagentInfo = {
      id, type, description: options.description ?? type, status: "running", depth: 1,
      startedAt: Date.now(), durationMs: 0, toolUses: 0,
    };
    const cwd = options.cwd ?? this.cwd;
    const execute = async (dir: string) => {
      const output = await runCommand(argv, { cwd: dir, timeoutMs, signal });
      signal.throwIfAborted();
      if (output.timedOut) throw new RpcError(`CLI agent timed out after ${timeoutMs}ms`);
      if (output.code !== 0) throw new RpcError(`CLI exited with code ${output.code}: ${output.stderr.slice(-4000)}`);
      return backend.preset === "agy" ? response(output.stdout) : output.stdout;
    };
    const work = options.isolation === "worktree" ? inWorktree(id, cwd, execute) : execute(cwd);
    const done = work.then(result => {
      info.result = result;
      info.status = "completed";
    }).catch((error: unknown) => {
      info.status = "failed";
      info.error = error instanceof Error ? error.message : String(error);
    }).then(() => {
      info.completedAt = Date.now();
      info.durationMs = info.completedAt - info.startedAt;
      return { ...info };
    });
    this.runs.set(id, { info, controller, done });
    return { id };
  }

  async get(id: string) {
    const { info } = this.run(id);
    return { ...info, durationMs: (info.completedAt ?? Date.now()) - info.startedAt };
  }

  list() { return Promise.all([...this.runs.keys()].map(id => this.get(id))); }

  async stop(id: string) {
    const run = this.run(id);
    run.controller.abort(new RpcError("CLI agent stopped"));
    await run.done;
    return { settled: true };
  }

  async waitForCompletion(id: string, opts: WaitOptions = {}) {
    const run = this.run(id);
    const abort = () => run.controller.abort(new RpcError(`waiting for subagent aborted: ${id}`));
    if (opts.signal?.aborted) abort();
    opts.signal?.addEventListener("abort", abort, { once: true });
    const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => {
      run.controller.abort(new RpcError(`CLI agent timed out after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs);
    try {
      const result = await run.done;
      if (opts.signal?.aborted) throw new RpcError(`waiting for subagent aborted: ${id}`);
      return result;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
    }
  }
}

export function routeRoles(base: RpcClientLike, roles: Roles, cwd: string, timeoutMs: number): RpcClientLike {
  if (!Object.values(roles).some(role => isCliBackendEnabled(role.backend))) return base;
  const cli = new CliRpcClient(roles, cwd, timeoutMs);
  const owner = (id: string): RpcClientLike => cli.owns(id) ? cli : base;
  return {
    backend: base.backend,
    ensureProtocol: () => base.ensureProtocol(),
    hasFeature: name => base.hasFeature(name),
    spawn: (type, prompt, options) => (isCliBackendEnabled(roleFor(roles, type)?.backend) ? cli : base).spawn(type, prompt, options),
    waitForCompletion: (id, opts) => owner(id).waitForCompletion(id, opts),
    get: id => owner(id).get(id),
    stop: (id, timeout) => owner(id).stop(id, timeout),
    cost: async id => owner(id).cost?.(id),
    consume: id => owner(id).consume(id),
    consumeSync: id => owner(id).consumeSync(id),
    steer: (id, message) => owner(id).steer(id, message),
    list: async () => [...await base.list(), ...await cli.list()],
  };
}
