# R2：Codex 调度 Claude 执行确定性开发任务技术方案

> 日期：2026-07-27  
> 修订：2026-07-30（v2：新增 Turn Protocol、批量动作、checkpoint 精确定义、clone 隔离修正、scope 身份语义、测试修改控制点、seed artifact、interrupted 恢复）  
> 状态：Proposed  
> 前置基线：R1 `claude_setup` / `claude_consult` 已在 Codex CLI 0.146.0、Claude Code 2.1.216 实机通过  
> 目标：Codex 负责设计、拆分、调度和验收；Claude 在隔离副本中完成边界确定的编码、测试与返工  

## 1. 结论

R2 不应直接给 Claude 开放宿主工作区的 Bash、Edit、Read 工具。推荐新增一条独立的
**Managed Development Task** 能力线：

1. Codex 将总体方案拆成小型、可独立验收的 `TaskSpec`。
2. Bridge 从固定 Git revision 创建任务专属隔离 clone。
3. Claude 只输出结构化动作。
4. Bridge 校验动作并在隔离副本执行读取、补丁和注册测试。
5. 每个动作生成不可变 checkpoint 和证据。
6. Claude 完成后只返回候选补丁、测试记录和风险。
7. Codex 在目标仓库复核并显式应用；Bridge 永不自动修改主工作区。
8. 验收失败时，Codex 带着确定的失败证据要求同一任务返工。

核心原则：

> Codex 是唯一控制面和最终决策者；Claude 是受限执行面；Bridge 是强制策略和证据边界。

## 2. 目标与非目标

### 2.1 目标

- Codex 能把技术方案拆成多个有依赖关系的 Claude 开发任务。
- 每个任务有固定基线、允许路径、完成条件、测试命令和资源预算。
- Claude 能在隔离副本中读取、搜索、提交补丁并申请运行预注册命令。
- Codex 能查询进度、取消、继续返工和取得候选工件。
- 任一结果都能绑定到具体 checkpoint、补丁 hash、测试命令 hash 和环境指纹。
- 超时、取消、崩溃后不残留子进程，也不能把半完成补丁误报为成功。
- 相同 TaskSpec 和相同基线具有稳定任务身份，重试不会重复应用动作。

### 2.2 非目标

- Claude 不直接修改 Codex 当前 checkout。
- Claude 不决定是否接受、合并、提交或推送代码。
- Claude 不获得任意 Shell、网络、HOME 或工作区外访问。
- 首版不支持依赖安装、数据库迁移、Docker socket、发布和部署。
- 不把 Claude session 当作任务状态源；checkpoint 和 action journal 才是权威状态。
- 不允许 Claude 自主扩展文件范围、测试范围或任务目标。

## 3. 使用模型

```mermaid
flowchart LR
    U["用户目标"] --> C["Codex：技术方案与任务图"]
    C --> T["TaskSpec"]
    T --> B["Bridge：策略验证"]
    B --> I["隔离 clone"]
    B --> A["Claude 动作循环"]
    A --> G["Action Gate"]
    G -->|"read/search"| I
    G -->|"apply_patch"| I
    G -->|"run_registered_command"| R["受限执行后端"]
    R --> I
    I --> E["Checkpoint、Diff、Test Evidence"]
    E --> C
    C -->|"request_changes"| A
    C -->|"accept"| P["Codex 显式应用到目标工作区"]
    C -->|"abandon"| X["清理任务"]
```

典型用户请求：

> 设计登录限流方案，并把实现拆给 Claude。Claude 只能修改
> `src/auth/**` 和 `test/auth/**`，运行 `auth-unit`，Codex 负责最终检查和合并。

Codex 的职责：

1. 先生成技术方案。
2. 识别可并行和串行子任务。
3. 为每个子任务生成完整 TaskSpec。
4. 调度 Claude。
5. 检查 patch、测试证据和风险。
6. 在主工作区重新运行最终验证。
7. 决定接受、返工或放弃。

## 4. MCP 产品接口

R2 对 Codex 暴露六个工具。工具数量保持小而完整，避免把内部动作代理直接暴露给
Codex。

| 工具 | 用途 | 是否改变主工作区 |
|---|---|---|
| `claude_task_create` | 校验 TaskSpec、建立隔离任务 | 否 |
| `claude_task_run` | 运行到下一控制点或完成 | 否 |
| `claude_task_status` | 查询状态、预算和最新 checkpoint | 否 |
| `claude_task_result` | 获取候选补丁与验证证据 | 否 |
| `claude_task_continue` | 携带 Codex 反馈继续返工 | 否 |
| `claude_task_cancel` | 取消并回收任务进程 | 否 |

不提供 `apply_to_workspace`。候选补丁由 Codex 使用自己的文件能力显式应用。

### 4.1 状态机

```mermaid
stateDiagram-v2
    [*] --> created
    created --> running
    running --> awaiting_review
    running --> failed
    running --> cancelled
    running --> blocked
    running --> interrupted: bridge restart
    awaiting_review --> running: request_changes
    awaiting_review --> accepted: Codex accepts
    awaiting_review --> abandoned: Codex abandons
    failed --> running: retry safe action
    blocked --> running: updated authorized input
    interrupted --> running: codex resume
    interrupted --> cancelled
    accepted --> [*]
    abandoned --> [*]
    cancelled --> [*]
```

`accepted` 只表示 Codex 接受该候选工件，不表示 Bridge 已修改主工作区。

`interrupted` 由 Bridge 启动恢复流程产生：Bridge 进程重启后，所有非终态任务的
Claude 子进程已成为孤儿，任务统一转为 `interrupted`，由 Codex 显式选择 resume
（从最后一致 checkpoint 重新进入动作循环）或 cancel。Bridge 不自动续跑，避免
恢复语义不清时的重复动作。

### 4.2 `claude_task_create`

输入示例：

```json
{
  "task_key": "auth-rate-limit-core",
  "workspace_root": "/repo",
  "base_revision": "40-char-commit-sha",
  "objective": "Implement per-account login rate limiting.",
  "profile": "patch_test",
  "allowed_paths": [
    "src/auth/**",
    "test/auth/**"
  ],
  "read_paths": [
    "src/auth/**",
    "test/auth/**",
    "package.json"
  ],
  "acceptance_criteria": [
    {"id": "AC-1", "text": "Fifth failed attempt is rejected within the configured window."},
    {"id": "AC-2", "text": "Successful login resets the failure counter."},
    {"id": "AC-3", "text": "Registered command auth-unit passes."}
  ],
  "command_ids": ["auth-unit"],
  "budgets": {
    "max_turns": 60,
    "max_actions": 300,
    "max_wall_time_ms": 900000,
    "max_cost_usd": 1.5,
    "max_changed_files": 8,
    "max_patch_bytes": 262144
  },
  "depends_on": [],
  "seed_patches": []
}
```

输出必须包括：

```json
{
  "task_id": "task_...",
  "task_spec_hash": "sha256:...",
  "base_revision": "...",
  "workspace_snapshot_hash": "sha256:...",
  "state": "created",
  "next_action": "run"
}
```

### 4.3 `claude_task_run`

`run` 不是无限后台代理。它最多运行到以下控制点之一：

- Claude 请求需要 Codex 批准的新范围；
- 候选补丁修改既有测试断言或 `read_paths` 中的测试文件，等待 Codex 批准；
- 达到预算阈值；
- 产生候选补丁并完成声明的测试；
- 发生稳定失败；
- 被取消；
- 到达 `awaiting_review`。

输入：

```json
{
  "task_id": "task_...",
  "expected_checkpoint": "sha256:...",
  "stop_at": "awaiting_review"
}
```

`expected_checkpoint` 实现乐观并发控制，旧 Codex 任务或重复请求不能覆盖新状态。

### 4.4 `claude_task_continue`

Codex 返工输入必须结构化：

```json
{
  "task_id": "task_...",
  "expected_checkpoint": "sha256:...",
  "decision": "request_changes",
  "feedback": [
    {
      "id": "FB-1",
      "type": "test_failure",
      "summary": "Successful login does not reset the counter.",
      "artifact_hash": "sha256:..."
    }
  ],
  "additional_command_ids": []
}
```

反馈不能隐式扩大 allowed paths。需要扩大范围时，Codex 必须创建修订后的 TaskSpec。
范围修订采用显式版本语义，而不是更换任务身份：

- TaskSpec 增加 `spec_revision`（从 1 开始单调递增）；
- 任务身份 `(task_key, workspace_identity_hash, base_revision)` 保持不变，
  action journal 延续；
- 每次修订生成新的 `task_spec_hash`，journal 记录一条 `spec_revision` 授权事件，
  包含新旧 spec hash 和 Codex 决策摘要；
- Claude 在 `blocked` 期间不执行任何动作，直到 Bridge 收到新修订并回到
  `running`。

## 5. Claude 内部动作协议

Claude 仍不获得原生工具。每一轮输出一个动作批次（`BatchV1`），批次内为有序
`ActionV1` 列表。单动作结构：

```json
{
  "schema_version": 1,
  "task_id": "task_...",
  "action_id": "act_...",
  "type": "read",
  "arguments": {
    "path": "src/auth/service.ts",
    "line_start": 1,
    "line_end": 240
  },
  "reason": "Need to locate failed-login state transitions."
}
```

允许动作：

| 动作 | Bridge 行为 |
|---|---|
| `read` | 读取隔离副本中已授权路径和行范围 |
| `search` | 在已授权 read paths 中做固定字符串/受限正则搜索 |
| `apply_patch` | 校验并原子应用 unified diff |
| `run_registered_command` | 按 command ID 运行固定命令 |
| `finish` | 提交完成声明、AC 映射和已知风险 |
| `request_scope` | 请求 Codex 扩大范围，Bridge 不自动批准 |

禁止：

- 任意 argv；
- shell 字符串；
- 绝对路径和 `..`；
- mode change、binary patch、submodule 和 symlink；
- 网络工具；
- 直接 Git commit、merge、push；
- 读取主 checkout、HOME、插件数据目录或隔离 clone 内的 `.git/`。

### 5.1 动作幂等

- `(task_id, action_id)` 必须唯一。
- 相同 action ID 和相同 payload 重试返回原结果。
- 相同 action ID、不同 payload 返回 `ACTION_CONFLICT`。
- `expected_checkpoint` 不匹配返回 `STALE_CHECKPOINT`。
- Bridge 只有在动作结果和 journal 同步落盘后才推进 checkpoint。

### 5.2 Checkpoint 定义

checkpoint 同时用作并发控制令牌和证据锚点，必须精确定义，不允许依赖全树重算：

```text
checkpoint_hash = sha256(journal_tip_hash || changed_file_manifest_hash || task_spec_hash)
```

- `journal_tip_hash`：action journal 最后一条记录的链式 hash；
- `changed_file_manifest_hash`：自 base revision 以来所有被修改文件
  （路径 + 内容 hash）的规范序列化 hash；
- 初始 checkpoint 由创建时的 `workspace_snapshot_hash` 派生（见第 6 节）。

每次 `apply_patch` 只更新 manifest 中受影响的条目，成本与改动大小成正比，
与仓库大小无关。`expected_checkpoint` 校验、测试证据绑定和结果工件全部
引用该定义。

### 5.3 批量动作

单动作/轮会让真实任务（数十次读取加多次补丁与测试）在预算内无法完成，
因此一轮输出一个批次：

```json
{
  "schema_version": 1,
  "task_id": "task_...",
  "batch_id": "bat_...",
  "expected_checkpoint": "sha256:...",
  "actions": ["ActionV1", "..."]
}
```

- 批次上限 32 个动作，按序执行；
- 乐观并发控制在批次级：批次内动作不再携带 `expected_checkpoint`；
- 任一动作校验失败，整批拒绝，checkpoint 不变；已产生的 read/search
  结果随拒绝原因一并返回（只读结果无状态副作用，无需回滚）；
- `apply_patch` 或 `run_registered_command` 失败时，其后的动作不执行；
- `(task_id, batch_id)` 幂等：相同批次重放返回原结果；相同 batch_id、
  不同 payload 返回 `ACTION_CONFLICT`。

### 5.4 Turn 驱动循环与输出纠错

Runner（Bridge 内）按以下循环驱动 Claude：

1. 向 Claude resume 注入上一轮批次中每个动作的结构化结果
   （成功数据或带校验原因的拒绝）；
2. Claude 输出下一批次，或 `finish`，或 `request_scope`；
3. Bridge 校验并执行，落盘 journal，推进 checkpoint；
4. 到达控制点（见 4.3）则暂停并向 Codex 返回。

输出纠错：

- Claude 输出无法解析为合法 BatchV1 时，Bridge 不执行任何动作，
  将解析错误作为 turn feedback 回注；
- 连续 3 次或累计 6 次 malformed 输出，任务转 `failed`，
  terminal_reason = `MODEL_OUTPUT_INVALID`；
- malformed 轮次计入 `max_turns` 和费用预算；
- 单轮输出超过长度上限按截断处理，等同 malformed。

### 5.5 finish 完成声明校验

Bridge 必须强制校验 finish，不允许 Claude 自报完成：

- `acceptance_coverage` 必须覆盖 TaskSpec 中全部 AC；缺漏时拒绝 finish
  并回注缺失 AC 列表；
- 每条覆盖声明必须能关联到具体 artifact 或测试证据 hash；
- changed files 超出 `max_changed_files` 或 patch 总量超出
  `max_patch_bytes` 时拒绝 finish；
- 校验通过后任务才进入 `awaiting_review`。

## 6. 隔离工作区

默认使用本地独立 clone，而不是 `git worktree`：

```text
plugin-data/
  tasks/
    task_<id>/
      task.json
      journal.jsonl
      clone/
      artifacts/
      checkpoints/
```

创建步骤：

1. 验证 `workspace_root` 是可信 Git 仓库。
2. 要求 `base_revision` 是完整 commit SHA。
3. 以 `git clone --no-local`（或 `file://` URL）clone 到插件私有数据目录。
   默认本地 clone 会对 `.git/objects` 建立 hard link，与主仓库共享 object
   store，隔离性等同失效；必须显式禁用。
4. checkout detached base revision。
5. 拒绝未物化 LFS、递归 submodule、symlink 和特殊文件。
6. 按序应用 TaskSpec 声明的 `seed_patches`（见 10.1），任一失败则任务
   创建失败。
7. 对 clone 全树（排除 `.git/`）计算一次 `workspace_snapshot_hash`
   （merkle hash，仅创建时全量计算），派生初始 checkpoint。
8. 后续所有读写只针对该 clone。

Bridge 在 TaskSpec 校验时硬编码拒绝以下路径出现在 `allowed_paths` 或
`read_paths` 中，违规直接返回 `TASK_SPEC_INVALID`，不依赖纪律约束：

- 命令策略文件（`.codex/claude-tasks.json`）；
- 隔离 clone 内的 `.git/`；
- 插件数据目录和主 checkout 的对应前缀；
- `seed_patches` 引用的 artifact 文件本身。

可信快速模式可在后续增加 `trusted_worktree`，但不能作为默认值，因为 worktree 共享
主仓库 Git 元数据。

## 7. 补丁事务

`apply_patch` 必须由 Bridge 自己解析，不能把 `git apply` 参数交给 Claude。

校验顺序：

1. patch schema 和字节预算；
2. 所有目标路径命中 `allowed_paths`；
3. 拒绝绝对路径、路径逃逸、重命名越界和重复目标；
4. 拒绝 binary、mode、symlink、submodule 修改；
5. 校验旧内容与当前 checkpoint 一致：严格精确匹配（zero-fuzz），
   禁止 offset/fuzz 应用；context 行任一不匹配则整个 patch 拒绝；
6. 在临时副本完整应用，逐字节比对预期结果；
7. 运行语法级快速检查；
8. 原子替换隔离 clone 中的目标文件；
9. 生成新 checkpoint、diff hash 和 changed-file manifest。

部分应用一律失败，不允许留下半补丁状态。

候选工件：

```json
{
  "artifact_type": "candidate_patch_v1",
  "task_id": "task_...",
  "base_revision": "...",
  "checkpoint_hash": "sha256:...",
  "patch_hash": "sha256:...",
  "changed_files": ["src/auth/service.ts", "test/auth/service.test.ts"],
  "patch_path": "artifacts/candidate.patch",
  "acceptance_coverage": ["AC-1", "AC-2", "AC-3"]
}
```

## 8. 注册测试和命令策略

仓库增加可审查配置：

```json
{
  "schema_version": 1,
  "commands": {
    "auth-unit": {
      "argv": ["npm", "test", "--", "test/auth"],
      "cwd": ".",
      "timeout_ms": 120000,
      "network": "deny",
      "writable_paths": [".tmp/test-output"],
      "max_stdout_bytes": 1048576,
      "max_stderr_bytes": 262144
    }
  }
}
```

建议路径：`.codex/claude-tasks.json`。

安全要求：

- 配置由 Codex/用户提交，Claude 不能修改后立即获得新权限；Bridge 在
  TaskSpec 校验时强制拒绝任何覆盖策略文件路径的任务（见第 6 节）。
- qualification 绑定配置文件 hash。
- 只接受 argv 数组，不接受 shell 字符串。
- `cwd` 必须在隔离 clone 内。
- 默认禁网。
- HOME 指向任务私有目录。
- 过滤凭据和代理环境变量。
- 整个进程组受超时、取消和输出上限管理。
- 命令执行绑定 `checkpoint_hash + command_definition_hash + environment_hash`。

测试证据：

```json
{
  "command_id": "auth-unit",
  "checkpoint_hash": "sha256:...",
  "command_definition_hash": "sha256:...",
  "exit_code": 0,
  "duration_ms": 8421,
  "stdout_hash": "sha256:...",
  "stderr_hash": "sha256:...",
  "truncated": false,
  "residual_processes": 0
}
```

首版执行后端必须经过独立资格验证。若没有合格 OS sandbox，则只发布
`plan_only` 和 `patch_only`，保持 `patch_test` 禁用。

## 9. 三个能力档位

| 档位 | Claude 能力 | 发布条件 |
|---|---|---|
| `plan_only` | read/search/finish，不写文件、不执行代码 | R1 source policy + task ledger |
| `patch_only` | 增加隔离 clone 和 apply_patch | patch parser、checkpoint、artifact 验证通过 |
| `patch_test` | 增加 registered command | SandboxBackend 和 hostile test fixtures 通过 |

Codex 创建任务时必须显式选择档位。能力探测失败时不得自动降级到更宽权限的实现，
只能降级为更窄档位或拒绝任务。

## 10. Codex 任务拆分策略

适合委派给 Claude 的子任务必须同时满足：

- 一个清晰目标；
- 一个固定 base revision；
- 有限 read/write paths；
- 1–5 条可机器判断的验收条件；
- 至少一个验证方式；
- 不依赖未提交的隐式上下文；
- 预计在预算内完成。

推荐粒度：

- 1–8 个修改文件；
- 1 个主要行为目标；
- 1–3 个测试命令；
- 10–20 分钟执行窗口；
- 不跨越数据库、部署和公共 API 多个风险域。

不应委派：

- “重构整个项目”；
- 目标和验收条件不明确；
- 需要生产凭据或联网探索；
- 需要修改大量生成文件；
- 依赖主工作区未密封的 dirty state；
- 需要跨任务共享可变目录。

### 10.1 依赖图

Codex 可以生成 DAG：

```json
{
  "tasks": [
    {"key": "contract", "depends_on": []},
    {"key": "implementation", "depends_on": ["contract"]},
    {"key": "tests", "depends_on": ["contract"]},
    {"key": "integration", "depends_on": ["implementation", "tests"]}
  ],
  "max_parallel": 2
}
```

Bridge 不负责跨任务自动合并。依赖任务通过 `seed_patches` 链式推进：

- TaskSpec 可选 `seed_patches: [{artifact_hash, patch_path}]`，引用上游
  已 accepted 的 candidate artifact；
- clone 创建后、snapshot 计算前按序应用，每个 seed 的 artifact hash 记录
  进 journal 并参与初始 checkpoint 派生；
- seed 应用失败返回 `SEED_ARTIFACT_INVALID`，任务创建失败；
- `seed_patches` 依赖补丁事务能力，随 M2 启用。

这样串行 DAG 不要求 Codex 先向主工作区提交中间 commit；Codex 仍可选择在
主工作区落地后以下游新 base revision 创建任务。

并行任务（DAG 中相互不可达）的 `allowed_paths` 写集合必须两两不相交。
Codex 在拆分阶段保证；Bridge 对同时处于非终态的任务做相交检测，后创建
的冲突任务返回 `TASK_SCOPE_CONFLICT`。

## 11. Codex 验收流程

`claude_task_result` 返回：

- TaskSpec hash；
- base revision；
- 最终 checkpoint；
- candidate patch；
- changed files；
- 每条 acceptance criterion 的证据；
- 测试记录；
- 未确定项和风险；
- 模型用量与费用；
- action journal hash；
- 隔离和进程清理证据。

Codex 必须：

1. 验证 result 与当前 TaskSpec、base revision 匹配。
2. 阅读 diff，不只看 Claude 摘要。
3. 在独立验证副本应用候选补丁。
4. 重新运行必要测试。
5. 检查路径范围、无关改动和安全影响。
6. 决定：
   - `accept`；
   - `request_changes`；
   - `abandon`。
7. 接受后由 Codex 写入目标工作区，并在目标环境再次验证。

目标工作区已漂移时返回 `TARGET_DIVERGED`，不能自动做三方合并。

## 12. 数据模型

### 12.1 TaskRecord

```text
task_id
task_key
spec_revision
task_spec_hash
parent_task_id?
seed_artifact_hashes?
workspace_identity_hash
base_revision
state
profile
current_checkpoint
claude_session_id?
lease_owner?
lease_epoch
created_at / updated_at / expires_at
budget_used
terminal_reason?
```

### 12.2 ActionRecord

```text
task_id
action_id
request_hash
expected_checkpoint
result_hash
resulting_checkpoint
state
started_at / finished_at
```

持久层首选 SQLite：

- 唯一约束保证幂等；
- transaction 保证 journal 与 checkpoint 一致；
- lease + fencing token 防止多个 worker 重复执行：M0 为单 writer
  （lease_owner 恒为 Bridge 实例 id），lease/fencing 字段先行落 schema，
  多 worker 执行器后置启用；
- WAL 模式支持 status/cancel 控制通道；
- artifact 文件仍放文件系统，以 hash 绑定数据库记录。

## 13. 错误模型

新增稳定错误码：

| 错误码 | Codex 动作 |
|---|---|
| `TASK_SPEC_INVALID` | 修正 TaskSpec |
| `TASK_SCOPE_DENIED` | 缩小或显式重新授权范围 |
| `BASE_REVISION_MISMATCH` | 重新创建任务 |
| `STALE_CHECKPOINT` | 读取最新状态后重试 |
| `ACTION_CONFLICT` | 停止并检查重复调度 |
| `PATCH_REJECTED` | 将校验原因反馈 Claude |
| `COMMAND_NOT_REGISTERED` | 由 Codex/用户更新策略 |
| `SANDBOX_UNAVAILABLE` | 禁用测试能力，不得裸跑 |
| `TEST_FAILED` | 带证据 request_changes |
| `TEST_RESULT_UNKNOWN` | 重新运行测试 |
| `BUDGET_EXHAUSTED` | Codex 决定追加预算或终止 |
| `TARGET_DIVERGED` | 基于新 revision 创建 repair task |
| `TASK_CANCELLED` | 不自动重试 |
| `TASK_SCOPE_CONFLICT` | 调整任务拆分，使并行任务写路径不相交 |
| `SEED_ARTIFACT_INVALID` | 确认上游 artifact 状态后重建任务 |
| `MODEL_OUTPUT_INVALID` | 澄清任务目标后重建或放弃 |

错误消息不能包含源文件正文、完整 patch、原始 prompt 或凭据。

Claude 侧的动作级拒绝（patch 校验失败、malformed 批次、finish 缺漏）通过
turn feedback 回注给 Claude（见 5.4），不直接作为 MCP 错误返回 Codex；
只有任务级状态变化才对 Codex 可见。

## 14. 实施阶段

### M0：协议和账本

- TaskSpecV1、ActionV1、ResultBundleV1 schema；
- SQLite task/action/checkpoint ledger；
- create/status/cancel/result 工具；
- 不调用模型、不创建 clone。

验收：并发、崩溃恢复、action 幂等和 stale checkpoint 测试通过。

### M1：`plan_only`

- 隔离 clone（`--no-local`、snapshot hash、受保护路径校验）；
- read/search 动作；
- Turn Protocol 驱动循环：批次执行、结果回注、malformed 纠错、
  finish 强制校验；
- budget、cancel、interrupted 恢复；
- Codex result bundle。

验收：主工作区零变化；越界读、取消和残留进程测试通过。

### M2：`patch_only`

- unified diff parser（zero-fuzz 精确匹配）；
- 原子 patch transaction；
- checkpoint 和 immutable artifact；
- seed_patches 应用与并行任务写路径相交检测；
- Codex request_changes 循环。

验收：路径逃逸、binary、symlink、部分应用、重复动作全部 fail closed。

### M3：注册命令

- command policy loader；
- argv/cwd/env 校验；
- 测试证据格式；
- 暂不对外启用。

验收：配置 hash 绑定、未注册命令拒绝、输出上限和进程树回收通过。

### M4：SandboxBackend 资格

- macOS/Codex permission profile 或其他独立后端；
- 文件、网络、Unix socket、HOME 和进程 hostile fixtures；
- backend identity hash。

未通过时 `patch_test` 保持隐藏。

### M5：Codex E2E

- 新 Codex 任务中 create → run → result；
- Codex 应用候选 patch；
- 目标工作区复测；
- request_changes 返工；
- cancel 和版本漂移；
- 插件更新后的缓存/数据兼容。

## 15. 测试矩阵

| 类别 | 必测 |
|---|---|
| Schema | 缺字段、额外字段、预算、enum、Unicode 和大小边界 |
| Task ledger | 幂等、CAS、lease、崩溃恢复、终态不可复活 |
| Snapshot | dirty tree、symlink、hard link、submodule、LFS、revision 漂移、clone object store 共享（验证 `--no-local`） |
| Read/search | allowlist、路径逃逸、结果预算、敏感路径 |
| Patch | 越界、重复文件、binary、mode、partial apply、checkpoint drift |
| Command | 未注册命令、argv 注入、cwd 逃逸、env 泄漏、超时和取消 |
| Policy | allowed/read paths 命中策略文件、`.git`、插件目录一律拒绝 |
| Control point | 测试断言修改触发暂停批准、scope 修订版本链 |
| Sandbox | HOME、网络、socket、父/孙进程、后台守护进程 |
| Model | malformed action、未知 action、重复 action、伪造 checkpoint |
| Turn protocol | malformed 连续/累计上限、批次部分失败回滚、批次重放幂等、finish AC 缺漏 |
| Host | CLI/Desktop 工具发现、status 并发、cancel、shutdown |
| E2E | implement、test、request_changes、accept、target diverged |

每阶段必须同时具备：

- unit test；
- fake Claude deterministic integration；
- real Claude canary；
- real Codex new-task trace；
- release evidence；
- capability gate。

## 16. 发布和回滚

- R1 `claude_consult` 保持独立，不受 R2 状态影响。
- R2 工具按 capability gate 动态出现。
- 每个能力档位绑定：
  - plugin artifact hash；
  - Claude executable identity；
  - TaskSpec/Action schema hash；
  - command policy hash；
  - SandboxBackend identity；
  - Host identity。
- 任一绑定漂移时隐藏写入/执行工具，已有任务变为 `blocked_version_drift`。
- 插件回滚不删除任务工件；旧 schema 只读可导出，不能继续执行。
- 清理由显式 TTL job 完成，禁止猜测 Claude session 路径后递归删除。

## 17. 推荐首个交付范围

第一可用版本只交付 `plan_only + patch_only`：

- Codex 能拆任务；
- Claude 能在独立 clone 中读取和生成候选补丁；
- Codex 能查看 diff、要求返工、接受或放弃；
- 不运行项目代码；
- 不自动写入主工作区。

第二个版本在 SandboxBackend 独立合格后开放 `patch_test`。

这样可以尽快得到真实开发价值，同时把“生成补丁”和“执行不受信项目代码”拆成两个
独立安全里程碑。

## 18. 最终验收场景

选择一个包含确定性缺陷的 fixture 项目：

1. Codex 输出技术方案和四个子任务 DAG。
2. Codex 创建一个 `patch_test` 任务。
3. Claude 读取限定文件，提交第一版 patch。
4. 注册测试失败。
5. Bridge 返回绑定 checkpoint 的失败证据。
6. Claude 在同一 task 上返工。
7. 注册测试通过，任务进入 `awaiting_review`。
8. Codex 检查候选 patch，在验证副本复测。
9. Codex 显式应用到目标工作区。
10. Codex 目标环境复测通过并接受任务。
11. 全程确认：
    - Bridge 未直接修改主工作区；
    - 无未授权路径访问；
    - 无任意命令执行；
    - 每次测试绑定对应 checkpoint；
    - 无残留进程；
    - 测试断言修改触发过控制点暂停并由 Codex 批准；
    - Bridge 重启后任务可安全恢复或终止；
    - 任务费用和耗时在预算内；
    - 所有状态和工件可由 hash 独立验证。

满足该场景后，才能声明：

> Codex 可以安全、可控地把确定性开发子任务交给 Claude 实施、测试和返工，并保持最终调度与验收权。
