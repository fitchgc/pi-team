# Antigravity /swarm 与 Pi 近期版本调研（2026-12-14）

对象：pi-team v0.2.0（dispatcher 只调度、coder→gate→QA→reviewer、共享 2 轮修复预算、.tasks/ 板子、确定性编排）。

## 一、Antigravity 的 swarm 怎么做

来源：Google 11-30 公布 Orchestrator、/swarm、Remote Agents；12-04/05 并行界面与云端 swarm 上线。

- **角色分工**：coordinator 只拆任务和整合、不写代码；workers 按包/关注点 scoped ownership、干净上下文；verifiers 独立跑测试和挑战 diff；monitor 在进度停滞时报警。
- **隔离**：每个 agent 独立 Git worktree（或云 VM），并行编辑不冲突；PR 状态 pill 直接显示在 agent 视图里。
- **可观测**：live message board、agent roster、interactive trajectory graph；任意 agent 可中途暂停/接管。内部测试结论：工程师不要黑盒。
- **Orchestrator 模型切换**：同一任务内 Carbon 做架构和计划、Hydrogen 写代码跑测试；Terminal-Bench 4.0 成功率接近全程 Carbon，快 19%、省 24% quota。
- **模式按任务形状选**：窄活 subagent、难活 /boost、宽且可干净拆分 /swarm、多里程碑 /teamwork；Dynamic Workflows 让 agent 写 Python 脚本编排 subagent 分支循环。
- **verifier 配比**：社区总结约每 2–4 个 worker 配 1 个 verifier；过夜运行要给 diff 上门禁。

### 对 pi-team 可借鉴（按价值排序）

1. **worktree 隔离并行 coder——已实现，不是缺口**（2026-12-14 复核代码后更正初版结论）：parallel 模式下每个 ticket coder 以 `isolation: "worktree"` 派发（`src/engine.ts` agent()），有 preflight（worktreeIsolation 开关、git worktree、HEAD、git identity）、按依赖分 wave、wave 后逐 ticket merge、冲突升级为打回，`test/engine.test.ts` 有 parallel wave/merge/preflight/冲突用例。真正的缺口只有 official subagents backend：parallel 在该后端被显式拒绝（worktree 未验证），且 official 实测按 john 2026-11-25 决定暂停。
2. **monitor/停滞检测**：板子已有状态，缺“无进展超时”主动报警与自动升级。给每个 stage 加 heartbeat 时限，超时在 widget 标红并提示 resume/接管。
3. **trajectory 可视化**：/team status 现在是文本；加一棵阶段/agent 轨迹树（谁在跑、耗时、token、fix budget 消耗），对齐 Antigravity 的 roster+graph，是信任感来源。
4. **任务内模型分段**：architect/QA 用 astra、coder 用 sol/terra 的分层已有；可再细到同一 coder 任务内“计划段强模型、执行段便宜模型”，即 Orchestrator 的 19%/24% 收益来源。
5. **模式选择入口**：/team run 前按任务形状给建议（小改走单 coder、宽任务走 parallel、跨里程碑拆多 run），避免大流程跑小活。
6. **message board 显式化**：.tasks/ 已是板子；把 agent 间消息也落盘成可读日志，resume 时能重放决策链。

不借鉴：云 VM/Remote Agents（pi-team 本地定位）、quota 式计费 UI、浏览器 agent 内置。

## 二、Pi 近期版本（现装 1.5.2，最新 1.10.0，12-11）

- **1.6.0/1.6.1**：GPT-6.2 默认；extension render() 返回 readonly（breaking）；notices.* 设置替代 showCacheMissNotices（breaking，有迁移）；codemode models.classify() 决策模型；blockedKind 扩展 UI 状态。
- **1.7.0**：OSC 7577 Program Resume（终端重启恢复 session，含 profile/工具限制）；--agent-dir；去掉安装遥测（breaking）。
- **1.8.0**：stateless MCP 2026-07-28；pi.appendUsage() 扩展 API（记录 session 消息外的用量）；SessionManager.open 行为变化等 breaking。
- **1.9.0/1.9.1**：Google AI Ultra 登录；codemode api() 工具查找；Radius 会员；system prompt 命名当前模型并跟随切换。
- **1.10.0**：GPT-6.3 Astra 上 openai/openai-codex provider；pending tool namespaces（pi.registerPendingNamespace，迟注册工具）；codemode reachesTools breaking；长 transcript 渲染加速。

### 对 pi-team 有用的

1. **pi.appendUsage()（1.8）**：cost accounting 现在靠自己算；官方 API 能把 subagent 用量记进 session，成本统计更准、少维护。
2. **blockedKind（1.6.1）**：扩展对话框可报告 blocked 状态——pi-team 等人工升级/审批时，终端能正确显示“在等人”而不是假死，正好补 monitor 缺口的 UI 侧。
3. **pending namespaces（1.10）**：pi-team 依赖 pi-subagents RPC 迟注册；官方机制让 codemode/工具等待迟到 namespace，减少启动竞态，是 official backend 适配的正规路。
4. **Program Resume（1.7）**：长 run 被终端重启打断时自动恢复 session，配合 /team resume 更顺。
5. **models.classify()（1.6.1）**：便宜决策模型可做 dispatcher 的任务分类/路由判断，不占 astra 额度。
6. **升级注意**：1.6 render() readonly、notices 迁移、1.8 SessionManager、1.10 reachesTools 四处 breaking；但复核代码后 pi-team 对 Pi 的直接依赖面很小——只有 `extensions/team.ts` 与 `src/report.ts` 引 `@earendil-works/pi-coding-agent`（ExtensionAPI、ExtensionCommandContext、getAgentDir、CONFIG_DIR_NAME 等），上述四处 breaking 的符号在 src/extensions 里均无使用。升级风险主要在 pi-subagents 插件与 Pi 1.10 的兼容，不在 pi-team 自身代码；此前“路线图跑完前别升”的决定可重估，收益主要在 appendUsage+blockedKind。

## 结论

先做两件：stage 停滞检测+blockedKind（现在只有 4 小时 agent 超时兜底，无 heartbeat，停滞要等超时才知道）、升 Pi 到 1.10 并接 appendUsage。worktree 隔离已实现（见上更正），只剩 official backend 未验证、按既定决定暂停。trajectory 可视化和任务内模型分段放下一版。
