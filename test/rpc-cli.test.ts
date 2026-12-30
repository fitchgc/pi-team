import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveConfig } from "../src/config.js";
import { CliRpcClient, routeRoles } from "../src/rpc-cli.js";
import type { RpcClientLike } from "../src/rpc.js";

async function fixture(context: TestContext, program: string) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-team-cli-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const script = join(cwd, "agy");
  await writeFile(script, `#!${process.execPath}\nconst { writeSync } = require('node:fs');\n${program}`, { mode: 0o755 });
  const original = process.env.PATH;
  process.env.PATH = `${cwd}:${original}`;
  context.after(() => { process.env.PATH = original; });
  const { roles } = await resolveConfig({ projectDir: cwd, packageDir: cwd, agentDir: cwd });
  roles.coder.prompt = "SYSTEM";
  roles.coder.backend = { type: "cli", command: process.execPath, args: [script, "{prompt}"] };
  const cli = new CliRpcClient(roles, cwd, 10_000);
  const agy = async () => {
    roles.coder.backend = { type: "cli", preset: "agy" };
    const { id } = await cli.spawn("coder", "task");
    return cli.waitForCompletion(id);
  };
  return { cwd, roles, cli, agy };
}

test("custom CLI preserves literal prompt characters, role prefix and cwd", async context => {
  const { cli, cwd } = await fixture(context, `writeSync(1, process.cwd() + ':' + process.argv[2])`);
  const dir = join(cwd, "project");
  await mkdir(dir);
  const { id } = await cli.spawn("coder", "$& '{prompt}'", { cwd: dir });
  const info = await cli.waitForCompletion(id);
  assert.equal(info.status, "completed");
  assert.equal(info.result, `${dir}:SYSTEM\n\n$& '{prompt}'`);
  assert.equal(info.durationMs, info.completedAt! - info.startedAt);
  assert.deepEqual(await cli.list(), [info]);
  assert.equal(await cli.cost(id), undefined);
  await assert.rejects(cli.steer(id, "next"), /CLI backend does not support steer/);
});

test("agy receives model, extra flags and rounded timeout through the main coder alias", async context => {
  const { roles, cwd } = await fixture(context, `writeSync(1, JSON.stringify({status:'SUCCESS', response:JSON.stringify(process.argv.slice(2))}))`);
  roles.coder.backend = { type: "cli", preset: "agy", timeoutMs: 4501, args: ["--extra"] };
  roles.coder.model = "slug";
  const rpc = routeRoles({} as RpcClientLike, roles, cwd, 10_000);
  const { id } = await rpc.spawn("pi-team-coder-main", "task");
  const info = await rpc.waitForCompletion(id);
  assert.deepEqual(JSON.parse(info.result!), ["-p", "SYSTEM\n\ntask", "--output-format", "json", "--print-timeout", "5s", "--model", "slug", "--extra"]);
  assert.deepEqual(await rpc.get(id), info);
  assert.equal(await rpc.cost?.(id), undefined);
});

test("agy ERROR overrides a zero exit", async context => {
  const { agy } = await fixture(context, `writeSync(1, JSON.stringify({status:'ERROR',message:'login required',response:'ignored'}))`);
  const info = await agy();
  assert.equal(info.status, "failed");
  assert.match(info.error!, /login required/);
  assert.equal(info.result, undefined);
});

test("agy falls back to text on malformed JSON", async context => {
  const { agy } = await fixture(context, `writeSync(1, 'plain text')`);
  const info = await agy();
  assert.equal(info.result, "plain text");
  assert.equal(info.error, undefined);
});

test("nonzero exit wins over success JSON with a bounded stderr tail", async context => {
  const { agy } = await fixture(context, `writeSync(1, '{"status":"SUCCESS","response":"ignored"}');
    writeSync(2, 'prefix' + 'x'.repeat(8000) + 'reason'); process.exitCode = 17;`);
  const info = await agy();
  assert.equal(info.status, "failed");
  assert.match(info.error!, /17.*reason/);
  assert.doesNotMatch(info.error!, /prefix/);
});

test("stop settles a sleeping CLI and records its terminal status", { timeout: 5000 }, async context => {
  const { cli } = await fixture(context, `setInterval(() => {}, 1000)`);
  const { id } = await cli.spawn("coder", "task");
  assert.equal((await cli.get(id)).status, "running");
  assert.deepEqual(await cli.stop(id), { settled: true });
  assert.match((await cli.waitForCompletion(id)).error!, /stopped/);
});

test("CLI invocation timeout applies even without a wait timeout", async context => {
  const { roles, cli } = await fixture(context, `setInterval(() => {}, 1000)`);
  roles.coder.backend!.timeoutMs = 50;
  const { id } = await cli.spawn("coder", "task");
  assert.match((await cli.waitForCompletion(id)).error!, /timed out/);
});

test("prompt limit includes the role and counts UTF-8 bytes", async context => {
  const { cli } = await fixture(context, "");
  await assert.rejects(cli.spawn("coder", "界".repeat(34133)), /100 KiB/);
  assert.deepEqual(await cli.list(), []);
});

test("no CLI roles returns the unmodified backend", async context => {
  const { roles, cwd } = await fixture(context, "");
  delete roles.coder.backend;
  const base = {} as RpcClientLike;
  assert.equal(routeRoles(base, roles, cwd, 1000), base);
});

test("disabled CLI roles route to the normal subagents backend", async context => {
  const { roles, cwd } = await fixture(context, "");
  roles.coder.backend = { type: "cli", preset: "agy", enabled: false };
  const base = {
    backend: "herbertgao" as const,
    spawn: async () => ({ id: "base" }),
  } as unknown as RpcClientLike;
  const rpc = routeRoles(base, roles, cwd, 10_000);
  assert.deepEqual(await rpc.spawn("coder", "task"), { id: "base" });
});
