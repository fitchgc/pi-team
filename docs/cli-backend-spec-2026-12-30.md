# pi-team CLI backend 规格：coder 走 agy CLI（2026-12-30）

目标：某个 role（先 coder）可配置为调用外部 coding agent 命令行工具（先支持 agy 预设，机制通用），其余 role 继续走现有 subagents backend。流水线语义、判定契约、fix budget、supervisor 不变。先读 README、src/rpc.ts、src/rpc-official.ts、src/engine.ts、src/config.ts 和现有测试，沿用风格。每项有测试；npm test + typecheck 全绿；不要 commit。

## 配置

`.pi/team.json` 的 role 配置新增可选 `backend`：

```json
{ "roles": { "coder": { "backend": { "type": "cli", "preset": "agy" } } } }
```

- `preset: "agy"` 展开为：command `agy`，args `["-p", "{prompt}", "--output-format", "json"]`，并按 agy 语义解析输出（见下）。
- 也支持完全自定义：`{ "type": "cli", "command": "...", "args": ["...", "{prompt}"] }`，stdout 纯文本即 result。
- 可选 `model`：agy 预设下映射为 `--model <model>`（role 现有 model 字段若为 provider/modelId 形式则原样传给 agy 会失败——backend 为 cli 时 model 按 CLI 自己的 slug 解释，/team roles 的 provider/modelId 警告对 cli role 不发）。
- 可选 `timeoutMs`：单次调用上限，默认沿用 engine 现有 agentTimeout；agy 预设同时传 `--print-timeout`（秒数向上取整，格式如 `1800s`），避免 agy 默认 5 分钟先砍。
- team.schema.json + config.ts 校验同步；非法配置报错方式与现有的一致。未配置 backend 时行为完全不变（回归测试）。

## 实现：CliRpcClient + 路由

- 新增 `src/rpc-cli.ts` 实现 `RpcClientLike`：spawn 起子进程（detached 进程组、stdin 关闭、cwd 用 SpawnOptions.cwd，缺省项目目录），立即返回 id；waitForCompletion 等退出并组装 SubagentInfo（status/result/error/durationMs）；stop kill 整个进程组并等 settle；get 返回当前状态；steer 明确抛错说明 CLI backend 不支持；consume/consumeSync 空操作或按现有语义；cost 返回 undefined（成本标 partial，预算熔断对该 role 不生效——README 写明）。
- 路由层：engine 拿到的是一个按 role 分发的 RpcClientLike 包装——spawn 的 type 是 role 名时查该 role 的 backend，cli 的走 CliRpcClient，其余走原 backend；wait/stop/get/cost 按 id 记录的归属转发。并行 coder 的 type 可能是 `pi-team-coder-main`，同样按 coder 的 backend 路由。eval 回放 QA/reviewer 不受影响。
- prompt 组装：CLI agent 没有 pi-subagents 的 agent 文件，role 的系统提示词（config.roles[name].prompt）必须拼进 prompt 前面，再接 engine 给的任务 prompt。注意现有 spawn prompt 是否已含角色提示——查清后只拼一次，不重复。
- agy 输出解析：stdout 是 JSON envelope（字段含 status、response、usage 等）。status 非成功（如 ERROR）即使退出码 0 也算失败，error 带 envelope 的 error/message；成功时 result = response。JSON 解析失败则回退纯文本 result 并在 error 里不报错（容错），但退出码非 0 一律失败，error 带 stderr 尾部（截断到合理长度）。
- prompt 长度：argv 单参数有上限（agy 约 128KiB）。prompt 超过 100KiB 时明确报错升级，不要截断后假装跑了。
- 权限：不默认加 `--dangerously-skip-permissions`（agy headless 默认 auto 模式可读写文件跑安全命令）；配置里可通过 args 自定义追加。README 说明这一点和「先交互式跑一次 agy 登录」。

## 测试

- 用假 CLI 脚本（测试里临时写一个 node 脚本当 command）覆盖：成功纯文本、agy JSON 成功、agy JSON status ERROR 但退出码 0、非零退出带 stderr、stop kill 长睡进程、steer 抛错、prompt 过长报错、role 系统提示词已拼入、未配置 backend 时路由不变。
- 现有 185 测试不回归。

## README

新增一节：CLI backend 配置示例（agy）、限制（无 steer、无成本/预算熔断不覆盖、权限与登录前提、prompt 长度上限）。

完成后输出：改动文件、测试总数、与规格的偏差及原因。真实 agy 端到端本机无 agy，不要假装测过。
