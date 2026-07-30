# R2 开发任务状态跟踪

> 创建：2026-07-30
> 目标（goal）：按 [R2 方案](r2-codex-managed-claude-development-plan-2026-07-27.md)（v2）完成
> Codex 调度 Claude 执行确定性开发任务的开发内容。
> 驱动方式：/loop 每 30 分钟检查一次本文件状态并继续执行。

## 循环执行规则

1. 有任务仍在执行（后台任务未结束）→ 跳过，等待下一次。
2. 任务暂停/未执行 → 对照方案检查剩余任务，更新本文件状态，继续完成。
3. 全部任务完成 → 暂停循环，不再执行。

## 当前状态

- 当前里程碑：M3 已完成（代码项），M4/M5（未开始）
- 执行中的任务：无
- 最近更新：2026-07-31 M3 全部代码项完成（命令策略 + 执行器 + 证据绑定；生产接线保持禁用待 M4），469 项测试全绿；real Claude canary 待实机执行；下一任务：M4 Sandbox 资格

## 里程碑任务

### M0：协议和账本

- [x] TaskSpecV1 / ActionV1 / BatchV1 / ResultBundleV1 JSON Schema（含 spec_revision、seed_patches 字段）
  （`mcp/schema/task-protocol.mjs`，15 项单测通过）
- [x] SQLite task/action/checkpoint ledger（唯一约束幂等、transaction 一致性、单 writer lease schema 预留、WAL）
  （`mcp/task-ledger.mjs`，9 项单测通过；含 journal 哈希链与 checkpoint 派生、CAS 状态迁移、崩溃恢复 interrupted）
- [x] `claude_task_create` / `claude_task_status` / `claude_task_cancel` / `claude_task_result` 工具（不调用模型、不创建 clone）
  （`mcp/task-tools.mjs`；capability gate 于 node:sqlite，受保护路径硬拒绝，git 仓库与 base_revision 校验）
- [x] interrupted 恢复：Bridge 启动时非终态任务转 interrupted
  （`openManagedTaskLedger` 首次打开时执行 boot recovery）
- [x] 验收：并发、崩溃恢复、action/batch 幂等、stale checkpoint 测试通过
  （双连接身份竞争、崩溃重开、重放/冲突/stale 共 397 项测试全绿）

### M1：`plan_only`

- [x] 隔离 clone（`git clone --no-local`、snapshot hash、受保护路径硬校验）
  （`mcp/task-workspace.mjs` + `ledger.sealSnapshot`；submodule/LFS/symlink/特殊文件硬拒绝，6 项单测）
- [x] read / search 动作
  （`mcp/action-gate.mjs`；read_paths glob 授权、行窗口/截断、ReDoS 防护、scope 收窄不放宽，9 项单测）
- [x] Turn Protocol 驱动循环：批次执行、结果回注、malformed 纠错（连续 3 / 累计 6 上限）、finish 强制校验（AC 覆盖）
  （`mcp/turn-runner.mjs`；重放幂等先于 staleness 检查，budget/malformed 计数落 ledger，10 项 fake Claude 确定性测试）
- [x] budget、cancel、interrupted 恢复
  （turn 循环计量 turns/actions/cost_usd/wall_time_ms 并强制停止；signal 取消任务可恢复；interrupted 经 run 恢复）
- [x] Codex result bundle
  （`claude_task_result` 返回 analysis_bundle_v1：finish 摘要、AC 证据覆盖、usage、journal hash）
- [x] 验收：主工作区零变化；越界读、取消、残留进程测试通过
  （源仓库 create+run 后 git status 为空；越界读 BATCH_REJECTED；取消不损坏 checkpoint；残留进程由 process-supervisor 既有测试覆盖）

### M2：`patch_only`

- [x] unified diff parser（zero-fuzz 精确匹配）
  （`mcp/patch-transaction.mjs`；binary/mode/submodule/rename 越界/绝对路径/重复目标硬拒绝，8 项单测）
- [x] 原子 patch transaction（部分应用一律失败）
  （内存 post-image → 语法快检 → temp+backup 写入带全量回滚；多文件迟到 mismatch 不留半补丁）
- [x] checkpoint 与 immutable artifact
  （`ledger.recordPatchAction` 同事务换 manifest；per-action patch + manifest.json + 累积 candidate.patch；`claude_task_result` 返回 candidate_patch_v1）
- [x] seed_patches 应用、并行任务写路径相交检测（TASK_SCOPE_CONFLICT）
  （artifact_hash 校验后于 snapshot 前 zero-fuzz 应用；静态前缀保守重叠判定，取消任务释放 scope）
- [x] 测试断言修改控制点（暂停等 Codex 批准）
  （改既有测试文件 → blocked + pending-patch.json，无任何字节写入；approve 后按 CURRENT checkpoint 重规划提交）
- [x] Codex request_changes 循环（spec_revision 版本链）
  （`claude_task_continue`：request_changes 反馈注入 resume brief；approve_test_modification / approve_scope；identity/seed 字段跨版本不可变）
- [x] 验收：路径逃逸、binary、symlink、部分应用、重复动作全部 fail closed
  （task-patch/task-seed-scope/task-continue 共 18 项 fake Claude 确定性测试；重放幂等不重复应用）

### M3：注册命令

- [x] command policy loader（`.codex/claude-tasks.json`）
  （`mcp/command-policy.mjs`；subset-schema 校验、policy 文件 hash、per-command definition hash；createTask 冻结 resolved-commands.json 并 journal commands_resolved）
- [x] argv / cwd / env 校验（禁 shell 字符串、默认禁网、HOME 私有、凭据过滤）
  （argv 仅数组、argv[0] 裸名走固定 PATH、cwd/writable_paths 不得逃逸、network 仅 deny、env 白名单无凭据/代理）
- [x] 测试证据格式（绑定 checkpoint + command_definition_hash + environment_hash）
  （§8 evidence：input/resulting checkpoint、stdout/stderr hash、truncated、residual_processes；`candidate_patch_v1.test_evidence`）
- [x] 暂不对外启用
  （turn loop 经注入 executor 启用；生产 runTask 不接 executor，patch_test 命令动作返回 ACTION_TYPE_DISABLED 待 M4）
- [x] 验收：配置 hash 绑定、未注册命令拒绝、输出上限、进程树回收通过
  （command-policy/command-runner/task-command 共 18 项测试；越界写 COMMAND_SCOPE_VIOLATION fail-closed）

### M4：SandboxBackend 资格

- [ ] macOS/Codex permission profile 或其他独立后端
- [ ] 文件、网络、Unix socket、HOME、进程 hostile fixtures
- [ ] backend identity hash
- [ ] 未通过时 `patch_test` 保持隐藏

### M5：Codex E2E

- [ ] 新 Codex 任务 create → run → result
- [ ] Codex 应用候选 patch、目标工作区复测
- [ ] request_changes 返工、cancel、版本漂移
- [ ] 插件更新后的缓存/数据兼容

## 每阶段共同验收门槛（方案 §15）

- [ ] unit test
- [ ] fake Claude deterministic integration
- [ ] real Claude canary
- [ ] real Codex new-task trace
- [ ] release evidence
- [ ] capability gate

## 执行日志

| 时间 | 事件 |
|---|---|
| 2026-07-30 | 初始化任务状态文件，设置 /loop 每 30 分钟检查 |
| 2026-07-30 | 修复 setup-probe 时间炸弹测试（S0 报告 7 天 max_age 过期）；提交 R1 强化工作与方案 v2；完成 M0 任务 1（协议 schema + 15 项单测），381 项测试全绿 |
| 2026-07-30 | 完成 M0 任务 2-4 与验收：SQLite ledger（幂等/CAS/崩溃恢复/lease）、四个 claude_task_* 工具（capability gated）、interrupted 恢复；397 项测试全绿，M0 关闭 |
| 2026-07-30 | M1 任务 1-2：隔离 clone（--no-local、snapshot 密封、submodule/LFS/symlink 拒绝）与 read/search Action Gate（glob 授权、ReDoS 防护）；412 项测试全绿 |
| 2026-07-30 | M1 任务 3：Turn Protocol 驱动循环（批次执行、结果回注、malformed 3/6 上限、finish AC 强制校验、重放幂等）；422 项测试全绿 |
| 2026-07-31 | M1 收尾：claude_task_run（密封 turn 模型、OCC、状态门、懒 clone）、cost/wall 预算计量、analysis_bundle_v1、M1 验收；428 项测试全绿 |
| 2026-07-31 | M2 任务 1-2：unified diff parser（zero-fuzz）+ 原子补丁事务（全量回滚）；gate/turn-loop/ledger 接线（sole-action 规则、recordPatchAction、candidate_patch_v1）；443 项测试全绿 |
| 2026-07-31 | M2 任务 3-4：seed_patches hash 校验 + snapshot 前应用、写路径相交 TASK_SCOPE_CONFLICT；claude_task_continue（request_changes/spec_revision 链、测试修改批准、scope 批准）；451 项测试全绿 |
| 2026-07-31 | M3：命令策略 loader（hash 绑定 + 冻结定义）、argv/cwd/env 白名单校验、进程组执行器（超时/取消/输出上限/残留回收）、越界写侦探式 fail-closed、§8 证据进 result bundle；469 项测试全绿 |
