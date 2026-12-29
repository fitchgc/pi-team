# Claude Code / Antigravity / Codex 新功能调研 — pi-team 可借鉴项

日期：2026-12-29。范围：三家 2026 年 12 月的更新（Claude Code 2.1.334–2.1.358、Antigravity App 2.39–2.43 / CLI 1.6、Codex CLI 0.173–0.180）。
对照基准：pi-team 现状（固定流水线 dispatcher→coder→gate→QA→reviewer、`.tasks/` 板子、worktree 并行 coder、supervisor 自动续跑、成本核算、`/team status`）。

## 三家 12 月在做什么（一句话）

- **Claude Code**：并行规模与后台化。并发子 agent 上限 20→64、超额排队而非报错；后台 agent 可跨重启恢复；`/eval-builder` 用历史 PR 测 code review 质量；MCP 服务器可带 skills、可订阅事件；sandbox 网络拦截改为「先失败、事后卡片批准重试」。
- **Antigravity**：多 agent 的「收件箱」体验。CLI `agy agentview` 按「需要你」排序、内联批准/拒绝命令；共享本地 server 让终端关闭不杀 agent（`/detach`）；对话可在任意轮次 fork 到新 worktree；Orchestrator 大模型规划 + Helium 执行；workspace trust 受限模式；插件安装前审查 hooks。
- **Codex**：目标与预算治理。`/goal` + Persistent mode 逐轮转向；`/status` 显示月度花费、70%/85% 预警；`codex exec --json` 输出子 agent 事件流；workspace-write 默认自动审批审查；fork/resume 保留权限与模型设置。

## 可借鉴项（按性价比排序）

### P0 — 直接补 pi-team 的短板

1. **「需要你」优先的状态视图**（Antigravity agentview）
   pi-team 现在只有单任务 `/team status`。多任务并行时，人最需要的是「哪个在等我批准/升级了」排最前。做 `/team inbox`（或扩展 status）：按 已升级 > 等批准 > 运行中 > 已完成 排序，升级项内联显示原因和下一步动作。纯读板子状态，实现便宜。
2. **预算预警而非事后核算**（Codex /status 70%/85%）
   pi-team 已有成本核算，但只是记录。加每任务/每项目预算上限（`.pi/team.json`），到 70%/85% 在 widget 提示，到 100% 暂停流水线并升级——和 supervisor 的终局通知同一通道。防的是大流程一夜烧穿。
3. **QA/reviewer 质量评测**（Claude Code /eval-builder）
   用历史任务板子（已知 QA 判定对错的）回放测 reviewer 提示词/模型变更是否真的变好。pi-team 的板子天然是评测集：抽 N 个已完成任务，只跑 QA+reviewer 阶段，对比判定一致率。改角色提示词前先跑这个，避免凭感觉调。
4. **超额排队而非失败**（Claude Code 并发上限排队）
   并行 coder 超过并发上限时排队等待空位，而不是报错或砍任务。supervisor 已处理中断，排队是同一哲学的延伸：不因资源上限打断流水线。

### P1 — 值得做，但要排期

5. **任务 fork**（Antigravity 对话 fork 到 worktree）
   对一个已打回/已升级的任务，从板子当前状态 fork 出新尝试（新 worktree、新板子副本、保留历史判定），而不是在原板子上续跑。适合「换个思路重做」而不污染原记录。
6. **detach / 后台运行**（Antigravity 共享 server；Claude Code 后台 agent 跨重启恢复）
   pi-team supervisor 现在要求 Pi 保持打开，这是已知限制。完整 daemon 化重，但轻量版可行：`/team run --detach` 把流水线交给独立进程跑、写板子，Pi 重开后 `/team status` 读板子接上。板子已是真相源，缺的是进程托管。
7. **恢复时「文件可能已变」提示**（Claude Code 2.1.354）
   supervisor 自动 resume 前，若等待期间工作树有外部改动（人手动改了），在续跑提示里明确告知 coder，避免覆盖人的修改。检查 `git status` 与中断时快照的差异即可。
8. **权限拦截的「事后批准重试」卡片**（Claude Code sandbox 卡片）
   coder 撞到权限/网络拦截时不整轮失败：记录被拦动作，升级给人一键「允许并重试这一步」，其余流水线状态保留。和 supervisor 的「权限错误直接升级」互补——升级后能一键续上，而不是手动 resume。
9. **结构化事件流**（Codex exec --json 子 agent 事件）
   pi-team 流水线输出 JSONL 事件（阶段开始/结束、判定、花费），供外部工具（CI、你自己的看板）消费。板子是给人读的，事件流是给机器读的。

### 不借鉴

- **云端远程 agent / swarm 大规模并行**（Antigravity Remote Agents、Claude Code 64 并发）：pi-team 定位是本地固定流程，规模不是它的卖点，做了也拼不过平台。
- **MCP skills / 事件订阅**：Pi 生态没有对应机制，等上游。
- **模型层功能**（effort 默认值、planner/executor 分工）：pi-team 已有角色模型分层，Orchestrator 的规划/执行分工和现有 architect/coder 重合。

## 来源

- Claude Code 12 月汇总：https://agentvera.dev/en/blog/claude-code-december-2026-updates/
- Claude Code 子 agent 更新史：https://changelog-quest.pages.dev/features/sub-agents/
- Antigravity 12-14–18 更新（官方论坛）：https://discuss.ai.google.dev/t/antigravity-updates-from-last-week-dec-14-18/216617
- Antigravity 12-22–24 更新（官方论坛）：https://discuss.ai.google.dev/t/antigravity-updates-this-week-dec-22-24-app-2-43-and-cli-1-6-4/217563
- Codex 12 月 changelog 汇总：https://agentgid.com/agents/openai-codex/changelog/
- Codex CLI 版本表：https://codexskills.dev/guides/codex-changelog/
