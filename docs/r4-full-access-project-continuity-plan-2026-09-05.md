# R4：从单次 Claude 执行到可持续开发项目

> 日期：2026-09-05
>
> 状态：M0 与 M2 已实现。M1 的真实 Desktop 重启验收待执行。
>
> 目标：让 Codex 能在可信工作区中发起并持续推进 Claude 开发工作，同时明确区分“可用”“可恢复”和“已完成真实 Host 验收”

## 1. 当前结论

当前实现已经具备三条清晰路线：默认 `claude_execute` 直接开发、`claude_consult`
密封只读咨询、`claude_task_*` 隔离候选开发。默认直接路线可以启动真实 Claude、修改当前工作区并运行工具，
但此前只覆盖单次调用：虽然返回 `session_id`，Bridge 不保存工作区绑定，也没有恢复发现入口，Codex
上下文压缩或重启后无法安全选择并续接会话。

“在 Codex 发起 Claude 开发项目”因此应分成两层判断：

| 能力 | 基线状态 | R4 处理 |
|---|---|---|
| 在指定工作区启动 Claude 开发 | 已可用 | 保持默认全权限语义 |
| 跨轮次继续同一个 Claude 会话 | 缺失 | M0 增加绑定、续接和发现 |
| 控制单次模型费用 | 缺失 | M0 增加可选费用上限 |
| 后台执行、进度查询、取消后取结果 | 已实现 | M2 通过持久化运行记录和独立进程提供后台控制 |
| Codex Desktop 真实自然语言完整验收 | 证据不足 | M1 用真实 Host trace 验收，不能由单元测试替代 |
| 隔离 managed 路线当前可运行性 | 受过期 qualification / sandbox / command policy 阻塞 | M3 修复资格化与引导，不绕过门禁 |

## 2. M0：项目连续性（本轮实现）

### 2.1 接口

扩展 `claude_execute`：

- `resume_session_id`：续接一个已由 Bridge 登记的 Claude UUID 会话；
- `max_budget_usd`：可选的单次 Claude CLI 费用上限，范围 `0.01–1000` 美元；
- 响应保留兼容字段 `session_id`，并增加 `session.operation`、`session.resumable` 和
  `session.metadata_status`。

新增 `claude_execute_session_list`：调用方必须提供并通过授权的 `workspace_root`，返回该规范化
工作区的会话 ID、模型、时间、调用次数和累计用量。它不返回其他工作区的记录。

### 2.2 绑定与隐私

Bridge 在运行态数据目录的 `full-access-sessions/` 下保存一条完整性校验过的 JSON 记录：

- 会话 UUID；
- 规范化工作区路径的域隔离 SHA-256，而不是原始路径；
- 最近模型、创建/更新时间、调用次数、累计 token/费用/时长/turn；
- 记录自身的域隔离完整性哈希。

Bridge 不保存 task、Claude response、凭据或原始工作区路径。文件以 `0600` 原子写入，目录以
`0700` 创建；读取拒绝符号链接、硬链接、特殊文件、超限记录、读写竞态和哈希不一致。

### 2.3 续接状态机

```text
Codex 提交 workspace_root + resume_session_id
  → 规范化并授权 workspace_root
  → 读取并校验 Bridge 会话记录
  → 比对 workspace identity hash
  → 同进程会话忙检查
  → claude -p ... --resume <uuid> [--max-budget-usd N]
  → 校验 Claude 返回同一个 session_id
  → 原子更新累计元数据
  → 返回 completed + session 状态
```

失败在 Claude 启动前分别返回 `SESSION_NOT_FOUND`、`SESSION_SCOPE_MISMATCH`、
`SESSION_VERSION_MISMATCH` 或 `SESSION_BUSY`。Claude 已成功修改工作区、但元数据写入失败时，
Bridge 不把已发生的开发执行伪装成失败；它返回 `completed` 和 `metadata_status: "update_failed"`，
由 Codex 明确报告恢复元数据降级。

Claude 的 `error_max_budget_usd` 结果映射为 `BUDGET_EXCEEDED`。这类结果仍携带 session 和用量，
Bridge 会先登记元数据再返回错误；Codex 随后必须检查可能已经发生的工作区修改，通过 session list
恢复会话，并且不得自动提高用户给出的费用上限。

### 2.4 兼容性边界

- 不提供 `resume_session_id` 时，argv 和既有全权限语义保持不变；
- 不提供 `max_budget_usd` 时，不引入默认费用上限；
- 旧版本产生但未被 Bridge 登记的 Claude 会话不能直接导入，避免把任意 UUID 绑定到错误工作区；
- 恢复索引不保存任务摘要；存在多个候选且当前上下文无法确认时，Codex 必须让用户选择，不能仅按“最近”自动续接；
- M0 的忙锁仅覆盖单个 MCP server。M2 在同步和后台入口之间共享跨进程工作区锁。
- 工作区绑定限制的是“通过 Bridge 续接会话”，不是 Claude 全权限子进程的文件系统权限边界。

## 3. 后续阶段

### M1：真实 Codex Host 验收（P0）

1. 从全新 Codex Desktop 任务用自然语言触发 `develop-with-claude`；
2. 观察 Host 自主选择 `claude_execute`，完成一个可撤销的小型真实改动；
3. 在第二轮和上下文恢复场景中观察 `claude_execute_session_list → claude_execute(resume_session_id)`；
4. Codex 独立检查 diff 并运行测试；
5. 记录插件版本、Codex/Claude 版本、tool trace 和最终工作区结果；
6. 增加负向用例：普通 Codex 开发请求不得误触发 Claude，跨工作区会话必须在启动前拒绝。

M1 涉及真实模型调用和工作区修改，只能在明确的验收任务中执行。fake CLI、单元测试和源码可见性均
不能替代自然 Host 证据。

### M2：异步长任务控制面（P1）

`claude_execute_start/list/status/cancel/result` 通过控制队列管理后台调用。同步和后台入口在
启动前共同登记运行 ID、工作区、可用的 Git HEAD 和预分配的 Claude 会话 ID。同一状态目录下
原子占用下一条工作区记录。相同幂等键和参数返回原运行，改变参数返回冲突。

后台 worker 独立于 MCP 连接。新 Bridge 可恢复状态和有界结果。进程丢失时，只有确认子进程组
退出后才释放写入位置。取消保留已有磁盘改动，Skill 在续接前检查实际工作区。

### M3：managed 路线恢复（P1）

刷新并重新验证 S0–S2 qualification，补齐目标项目 `.codex/claude-tasks.json`，重新资格化 macOS
SandboxBackend，并用 `claude_setup(dry_run=true, workspace_root=...)` 提供可操作的 readiness 建议。
门禁失败时只能降级到更窄 profile 或停止，不能自动切换为全权限来绕过用户限制。

## 4. 完成定义

M0 的代码完成条件：

- 新建、发现、续接、跨工作区拒绝、篡改拒绝和累计用量都有自动化测试；
- `npm test`、`npm run typecheck`、`npm run lint`、artifact 验证和 Skill quick validation 全部通过；
- plugin cachebuster 更新，本地 marketplace 重建并从 `codex-cc-local` 重装；
- README 与 Skill 明确费用上限是可选项、会话绑定不是 sandbox、任务/回复不被 Bridge 保存。

M1 继续验证真实 Desktop 的自然触发及整应用重启。M2 已在打包产物上验证真实 Claude 执行、
Bridge 断开和重新接管，结果见下方记录。

## 5. M0 实施记录

- 插件版本：`0.1.0+codex.20260905120949`；
- 全量测试：636 项，634 通过、2 项条件跳过、0 失败；
- `typecheck`、`lint`、Skill quick validation、plugin validation 全部通过；
- artifact-only 发布门通过，artifact hash 为
  `sha256:deecdcaff38a0ece5aa5eaa02f899f65b0d7f5737ce9f6c98ca079b6c880288a`；
- `codex-cc-local` marketplace 已重建并重装；已安装 server 的 `tools/list` 实测包含
  `claude_execute_session_list`；
- 本轮没有执行真实 Claude 开发调用。M1 仍须在新 Codex 任务中完成，因为当前任务不会热加载刚重装的 Skill/MCP 版本。

## 6. M2 验证记录

2026-11-09 已通过本地 marketplace 安装 `0.1.0+codex.20261109153356`。安装产物哈希为
`sha256:49d6cf7da64a2389e7fe53ce69d6b903dc29d696cd68c4d368b8939968e37ce8`。
真实验收产物哈希为 `sha256:84061d699cb9478633e349c1786dfcf27b2313855a817054c6290ad660a823fe`。
逐文件比较确认差异仅为版本号和两处工具描述。

- 真实 Claude 在临时仓库中修复问题并运行测试。重新启动 Bridge 后取回结果，两次续接同一会话。
  分别在 worker 启动前和 Claude 执行中断开启动连接。重复提交幂等键均返回原运行 ID。
- 全量测试 635 项通过、6 项条件跳过。26 项审计通过，Node 20 的五项后台回归、类型检查、
  lint、Skill 校验和安装产物校验均通过。
