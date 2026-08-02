# R2：Codex 调度 Claude 执行确定性开发任务技术方案

> 日期：2026-07-27  
> 修订：2026-07-30（v3：闭合 review decision、Turn/Batch 事务、TaskSpec 权限修订、checkpoint genesis、seed 身份、target drift 责任和分档资格绑定）
> 修订：2026-07-31（v3.1：控制点决策命名对齐实现（*_test_modification）、feedback 兼容字符串、patch batch v1 收紧为单补丁、stop_at 标注 deferred、§13 增补 RESIDUAL_PROCESSES 并注明无 MCP 载体码的归宿）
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

本文的“确定性”指 Bridge 执行语义、状态转换、幂等重放和证据链可复现，不承诺
概率模型逐字输出相同。TaskSpec 必须固定已解析的 Claude model ID、effort 和
Claude executable identity；同一 action/batch ID 的不同输出由 payload hash 冲突
检测拦截，模型产生的新合法动作则按 journal 顺序记录。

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

R2 对 Codex 暴露七个工具。工具数量保持小而完整，避免把内部动作代理直接暴露给
Codex。

| 工具 | 用途 | 是否改变主工作区 |
|---|---|---|
| `claude_task_create` | 校验 TaskSpec、建立隔离任务 | 否 |
| `claude_task_run` | 运行到下一控制点或完成 | 否 |
| `claude_task_status` | 查询状态、预算和最新 checkpoint | 否 |
| `claude_task_result` | 获取候选补丁与验证证据 | 否 |
| `claude_task_continue` | 携带 Codex 反馈继续返工 | 否 |
| `claude_task_decide` | 接受或放弃当前候选工件 | 否 |
| `claude_task_cancel` | 取消并回收任务进程 | 否 |

不提供 `apply_to_workspace`。候选补丁由 Codex 使用自己的文件能力显式应用。

### 4.1 状态机

```mermaid
stateDiagram-v2
    [*] --> created
    created --> running
    created --> cancelled
    running --> awaiting_review
    running --> failed
    running --> cancelled
    running --> blocked: approval/version gate
    running --> interrupted: bridge restart
    awaiting_review --> running: request_changes
    awaiting_review --> accepted: Codex accepts
    awaiting_review --> abandoned: Codex abandons
    failed --> running: retry safe action
    failed --> cancelled
    blocked --> running: updated authorized input
    blocked --> cancelled
    interrupted --> running: codex resume
    interrupted --> cancelled
    accepted --> [*]
    abandoned --> [*]
    cancelled --> [*]
```

`accepted` 只表示 Codex 通过 `claude_task_decide(decision="accept")` 接受该候选
工件，不表示 Bridge 已修改主工作区。`abandoned` 由同一工具的
`decision="abandon"` 产生。两种决策都必须携带 `expected_checkpoint` 和
`candidate_artifact_hash`，只能从 `awaiting_review` 执行，并作为不可变 journal
事件落盘。

`interrupted` 由 Bridge 启动恢复流程产生：Bridge 进程重启后，此前进程遗留在
`running` 状态的任务（唯一可能存在在途执行与残留进程的状态）转为
`interrupted`。启动恢复必须先按持久化的进程组标识
执行存活检查和 TERM→KILL 回收，并记录零残留证据；无法证明回收完成时保持
`interrupted` 且禁止 resume。回收完成后由 Codex 显式选择 resume（从最后一致
checkpoint 重新进入动作循环）或 cancel。Bridge 不自动续跑，避免重复动作。
（v3.1 机制注记：实现采用定向 args 扫描——命令行引用托管任务目录的进程——
代替持久化 pgid，避免 pid 复用后误杀无关进程；存活判定读取 ps 状态，僵尸不
计为存活；扫描不可观测时 resume 保持 fail-closed。）
（v3.1 收窄注记：boot 恢复只把 **running** 任务转为 `interrupted`——只有
running 可能存在在途执行与残留进程；created/awaiting_review/blocked/failed
是静止态，翻转它们会抹掉控制点上下文（blocked_reason）并强制造无意义的
resume 循环。每次 boot 中断都以 `boot_interrupted` journal 条目落账，与其他
状态迁移同事务推进 checkpoint，审计链上不存在静默状态翻转。）

`running → cancelled` 是协作式取消（v3.1 注记）：`claude_task_cancel` 作为独立
控制调用在 turn 执行途中落账，动作循环在 **turn 边界**生效——不再发起新的模型
调用，在途 turn 的输出整体丢弃不执行（不产生新动作、不写补丁、不发生 finish
状态迁移）；已经执行完成的命令仍提交其证据（它确实运行过），run_outcome 报
`cancelled`。

（v3.1 注记：mermaid 之外，实现另有三条运行期边，均为 fail-closed 方向——
`created → blocked`：run 时绑定漂移扫描在进入 running 前命中 VERSION_DRIFT；
`created → failed`：首次 provision 的隔离 clone 拒绝（如 SEED_ARTIFACT_INVALID）；
`awaiting_review → cancelled`：cancel 是全局控制通道，可从任何非终态触发，
与 decide 的 artifact 绑定语义互不替代——cancelled 不携带验收含义。）

### 4.2 `claude_task_create`

输入示例：

```json
{
  "task_key": "auth-rate-limit-core",
  "workspace_root": "/repo",
  "base_revision": "40-char-commit-sha",
  "objective": "Implement per-account login rate limiting.",
  "profile": "patch_test",
  "model_policy": {
    "resolved_model_id": "qualified-model-id",
    "effort": "medium",
    "claude_executable_identity": "sha256:..."
  },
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
    "max_turns": 1000,
    "max_actions": 300,
    "max_wall_time_ms": 900000,
    "max_cost_usd": 1.5,
    "max_changed_files": 8,
    "max_patch_bytes": 262144
  },
  "depends_on": [],
  "seed_patches": [],
  "spec_revision": 1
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

> 惰性 clone 注记（v3.1）：隔离 clone 在首次 `claude_task_run` 时才创建并
> seal（避免为推测性创建的任务付磁盘与时间成本），因此 create 输出的
> `workspace_snapshot_hash` 为 `null`，首次 run 后由同一事务的
> seal-once 语义补齐（`UPDATE ... WHERE workspace_snapshot_hash IS NULL`），
> 后续视图恒定。genesis（§5.2）不依赖该字段：其 snapshot 分量是
> base_revision 的 git tree hash，clone 存在前即可计算。

### 4.3 `claude_task_run`

`run` 不是无限后台代理。它最多运行到以下控制点之一：

- Claude 请求需要 Codex 批准的新范围；
- 候选补丁修改 `allowed_paths` 中已有测试文件的断言或预期结果，任务进入
  `blocked`，`blocked_reason="TEST_MODIFICATION_APPROVAL_REQUIRED"`，等待
  Codex 批准；仅位于 `read_paths` 而不在 `allowed_paths` 的测试文件仍不可修改；
- 达到预算阈值，进入 `blocked`，`blocked_reason="BUDGET_EXHAUSTED"`，等待 Codex
  提交预算修订或取消；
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
`stop_at` 当前唯一合法值就是默认行为（跑到控制点），v1 暂不实现该字段；
实现侧另提供 `max_turns`（每次 run 的轮数上限）作为调度扩展。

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
  ]
}
```

反馈条目可以是上述结构对象（`summary` 必填，`id`/`type`/`artifact_hash` 可选），
也可以是非空字符串（等价于仅含 `summary` 的简写）；结构在 journal 中原样保留，
并以绑定完整的形式注入 Claude 的恢复简报。

反馈不能隐式改变任何授权或验收边界。`allowed_paths`、`read_paths`、
`command_ids`、`budgets`、`acceptance_criteria`、`profile` 或 `model_policy`
任一变化，都必须由 Codex 提交完整的修订后 TaskSpec。范围修订采用显式版本语义，
而不是更换任务身份：

- TaskSpec 增加 `spec_revision`（从 1 开始单调递增）；
- 任务身份 `(task_key, workspace_identity_hash, base_revision, seed_set_hash)` 保持
  不变，action journal 延续；任何 seed 集合变化都必须创建新任务；
- 每次修订生成新的 `task_spec_hash`，journal 记录一条 `spec_revision` 授权事件，
  包含新旧 spec hash 和 Codex 决策摘要；
- Claude 在 `blocked` 期间不执行任何动作，直到 Bridge 收到新修订并回到
  `running`。

`claude_task_continue` 还承载控制点决策，但不能承载最终 accept/abandon。
控制点决策必须绑定其解除的控制点（v3.1）：`approve_test_modification` /
`reject_test_modification` 仅在 `blocked_reason="TEST_MODIFICATION_APPROVAL_REQUIRED"`
时受理，`approve_scope` 仅在 `blocked_reason="SCOPE_APPROVAL_REQUIRED"` 时
受理——仅检查 `blocked` 状态会让一个陈旧 pending artifact 错误地"解除"
（甚至提交）无关的 BUDGET_EXHAUSTED/VERSION_DRIFT 阻断。

- `decision="request_changes"`：仅从 `awaiting_review` 回到 `running`；
- `decision="approve_test_modification"` / `"reject_test_modification"`：处理
  `blocked_reason="TEST_MODIFICATION_APPROVAL_REQUIRED"`；批准后提交 pending patch，
  拒绝后删除 pending artifact，并将拒绝原因回注 Claude，两者随后回到 `running`；
- `decision="approve_scope"`：处理 `blocked_reason="SCOPE_APPROVAL_REQUIRED"`；
  必须随附包含放宽后路径的 `revised_task_spec`（范围扩大只能是显式修订，绝不
  隐式放行），按 revision 规则落账后回到 `running`；
- `decision="resume"`：仅在 `interrupted` 已有零残留进程证据时恢复；
- `decision="retry"`：仅允许从 `failed` 恢复文档明确标记为 retryable 的动作；
- `revised_task_spec`：处理 `blocked_reason="SCOPE_APPROVAL_REQUIRED"`、
  `"BUDGET_EXHAUSTED"`、`"VERSION_DRIFT"` 中可通过新资格/新 spec 恢复的情形，
  或其他授权、预算、验收边界变化，并执行上述 revision 规则。

### 4.5 `claude_task_decide`

输入：

```json
{
  "task_id": "task_...",
  "expected_checkpoint": "sha256:...",
  "candidate_artifact_hash": "sha256:...",
  "decision": "accept",
  "summary": "Patch and evidence independently verified by Codex."
}
```

`decision` 只允许 `accept | abandon`。Bridge 校验 candidate、checkpoint 和当前
`task_spec_hash` 一致后，写入决策事件并进入对应终态；该工具不接收 patch 内容，
也不修改主工作区。

## 5. Claude 内部动作协议

Claude 仍不获得原生工具。每一轮只输出一个 `TurnOutputV1`。普通执行轮携带一个
动作批次（`BatchV1`），批次内为有序 `ActionV1` 列表；完成和范围请求是 turn
级控制消息，不混入动作批次。单动作结构：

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

`TurnOutputV1` 是以下三种互斥结构之一：

```text
{kind: "batch", batch: BatchV1}
{kind: "finish", expected_checkpoint, acceptance_coverage, risks}
{kind: "request_scope", expected_checkpoint, requested_changes, reason}
```

`finish` 经 5.5 校验后进入 `awaiting_review`。`request_scope` 只产生
`blocked_reason="SCOPE_APPROVAL_REQUIRED"`，Bridge 不自动批准。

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

（v3.1 细化：相同 ID+payload 的"返回原结果"按动作纯度区分——纯动作
（read/search）重放可重执行，无副作用；副作用动作
（run_registered_command、apply_patch）的逐条重放在执行前拒绝
（ACTION_CONFLICT turn 反馈），否则命令会在 commit 阶段判重之前真实
运行第二次。整批重试由批次级重放路径（相同 batch_id+payload 原样
返回已录结果）覆盖，不经过逐条执行。）

### 5.2 Checkpoint 定义

checkpoint 同时用作并发控制令牌和证据锚点，必须精确定义，不允许依赖全树重算。
创建任务时先构造 genesis：

```text
seed_set_hash = sha256(canonical_ordered_seed_artifact_hashes)
genesis_hash = sha256(workspace_snapshot_hash || base_revision || seed_set_hash)
journal_tip_hash[0] = genesis_hash
checkpoint_hash = sha256(journal_tip_hash || changed_file_manifest_hash || task_spec_hash)
```

- `journal_tip_hash`：action journal 最后一条记录的链式 hash；
- `changed_file_manifest_hash`：自 base revision 以来所有被修改文件
  （路径 + 内容 hash）的规范序列化 hash；
- 初始 `changed_file_manifest_hash` 是 seed 应用完成后的工作树相对
  `base_revision` 的规范化变更清单 hash；无 seed 时为空清单 hash；
- 初始 checkpoint 和所有后续 checkpoint 均使用同一公式，不存在特殊分支。

每次 `apply_patch` 只更新 manifest 中受影响的条目，成本与改动大小成正比，
与仓库大小无关。`expected_checkpoint` 校验、测试证据绑定和结果工件全部
引用该定义。

### 5.3 批量动作与事务边界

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
- 每个批次只能是以下一种类型：
  - observation batch：仅含 `read` / `search`；
  - patch batch：仅含 `apply_patch`（v1 进一步收紧为每批恰好一个 `apply_patch`；
    多补丁原子批的机器已具备，后续版本放宽时无需改协议）；
  - command batch：恰好一个 `run_registered_command`；
- Bridge 在执行前完成整批 schema、权限、预算和 checkpoint 静态校验；任一静态
  校验失败，整批不执行且 checkpoint 不变；
- observation batch 按序读取同一输入 checkpoint，结果整体写入 journal 后推进
  checkpoint；
- patch batch 在临时树中按序 zero-fuzz 应用全部 patch；任一 patch 失败则删除
  临时树、隔离 clone 和 checkpoint 均不变；全部成功才一次性原子提交文件集合、
  journal 和 changed-file manifest；
- patch batch 若触发测试修改控制点，则不提交临时树，而是将待批准 patch 作为
  hash 绑定的 pending artifact 保存并进入 `blocked`；Codex 批准后 Bridge 先重新
  校验 `expected_checkpoint`，再原子提交，拒绝时删除 pending artifact；
- command batch 不与 patch 混合。命令失败不回滚此前已提交的 patch；证据绑定
  `input_checkpoint_hash`，命令结果落 journal 后产生 `resulting_checkpoint_hash`；
- `(task_id, batch_id)` 幂等：相同批次重放返回原结果；相同 batch_id、
  不同 payload 返回 `ACTION_CONFLICT`。

### 5.4 Turn 驱动循环与输出纠错

Runner（Bridge 内）按以下循环驱动 Claude：

1. 向 Claude resume 注入上一轮批次中每个动作的结构化结果
   （成功数据或带校验原因的拒绝）；
2. Claude 输出下一份 `TurnOutputV1`；
3. Bridge 校验并执行，落盘 journal，推进 checkpoint；
4. 到达控制点（见 4.3）则暂停并向 Codex 返回。

输出纠错：

- Claude 输出无法解析为合法 BatchV1 时，Bridge 不执行任何动作，
  将解析错误作为 turn feedback 回注；
- 连续 3 次或累计 6 次 malformed 输出，任务转 `failed`，
  terminal_reason = `MODEL_OUTPUT_INVALID`；
- malformed 轮次计入 `max_turns` 和费用预算；
- 单轮输出超过长度上限按截断处理，等同 malformed。

> 可观测性注记（v3.1）：静态拒绝的批次按 §5.3 不推进 checkpoint，journal
> 也因此无痕——实机 trace 曾出现模型 30 轮内 14 次复读同一文件而 journal
> 看不到其间补丁尝试的情况，反馈环成为黑盒。实现因此在任务 artifacts 目录
> 维护 `turn-trace.jsonl` 调试旁路（非 hash 链 journal、不参与 checkpoint）：
> 每轮记录 model_batch / turn_feedback（turn_error + 截断消息）/ malformed /
> run_stop。拒绝类反馈消息必须给出可自纠的有界细节（如
> PATCH_CONTEXT_MISMATCH 的首个分歧行 expected vs actual、PATCH_PARSE_ERROR
> 的完整 header 形状），遵守 §13 不落全文的限制——无状态执行模型只能依赖
> 反馈消息自我纠正。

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
7. 运行 Bridge 内部、不执行项目代码的编码与文本结构检查；语言工具或项目脚本只能
   通过 `patch_test` 的 registered command 执行；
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
- 命令执行绑定
  `input_checkpoint_hash + command_definition_hash + environment_hash`。

（v3.1 注记：侦探式写域 diff 的树哈希排除 `.git/`——sandbox 合格档
（patch_test 强制）以 Seatbelt 预防层挡掉 `.git` 写入；仅当策略显式
声明全 clone 可写（`writable_paths: ["**"]`）时 `.git` 可写且不被
diff 侦测。该残余风险由 Codex 侧策略审查承担：全 clone 可写命令
（如 git 工具链）应以策略评审确认其不会篡改 `.git/info/exclude`
等影响 Bridge 后续 git 渲染的路径。）

测试证据：

```json
{
  "command_id": "auth-unit",
  "input_checkpoint_hash": "sha256:...",
  "resulting_checkpoint_hash": "sha256:...",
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
- `seed_set_hash` 是有序 seed artifact hash 列表的规范化 hash，并参与 task identity；
  `workspace_snapshot_hash` 是 seed 应用后全树 snapshot hash；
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
   - `request_changes`；
   - `abandon`；
   - 进入目标工作区验证。
7. 进入验证时，Codex 先确认目标 revision 未漂移，再写入目标工作区并复测；通过后
   调用 `claude_task_decide(decision="accept")`，失败则恢复目标工作区并
   `request_changes` 或 `abandon`。

目标工作区漂移由 Codex 在第 3、7 步执行本地 revision/diff 前置检查时检测；Bridge
既不读取也不修改目标 checkout，因此不声称返回该错误。Codex 检测到漂移后必须停止
应用，基于新 revision 创建 repair task，不能自动做三方合并。该事件记为 Codex
调度结果 `TARGET_DIVERGED`，不属于 Bridge MCP 错误面。

## 12. 数据模型

### 12.1 TaskRecord

```text
task_id
task_key
spec_revision
task_spec_hash
parent_task_id?
seed_artifact_hashes?
seed_set_hash
workspace_identity_hash
base_revision
workspace_snapshot_hash
state
blocked_reason?
profile
current_checkpoint
changed_file_manifest_hash
genesis_hash
claude_session_id?
lease_owner?
lease_epoch
created_at / updated_at / expires_at
budget_used
terminal_reason?
```

任务身份为 `(task_key, workspace_identity_hash, base_revision,
seed_set_hash)` 四元组：同一 task_key 在同一 base 上换一条 seed 链是
**不同的任务**（DAG 重建工作流依赖这一点），不是冲突。`seed_set_hash`
是有序排序后 seed artifact hash 列表的规范化 hash，同时也参与
`genesis_hash` 的派生（§5.2：sha256(workspace_snapshot ‖ base_revision
‖ seed_set)），journal 首条目从该 genesis 起链；pre-genesis 的存量行
`genesis_hash` 为 NULL，链条保持 legacy 零根。存量库的身份约束经表
重建迁移升级（SQLite 无法 ALTER 表级 UNIQUE），`seed_set_hash` 从
`seed_artifact_hashes` 回填。

### 12.2 ActionRecord

```text
task_id
batch_id
action_id
request_hash
expected_checkpoint
result_hash
resulting_checkpoint
state
started_at / finished_at
```

### 12.3 BatchRecord

```text
task_id
batch_id
request_hash
expected_checkpoint
result_hash
resulting_checkpoint
state
started_at / finished_at
```

（v3.1：初稿字段表中的 `batch_type` 已移除——本设计中批次唯一来源是
模型 turn，命令动作在模型批次内流转，不存在第二种批次类型，该字段
无生产者亦无消费者。）

`BatchRecord` 的 `(task_id, batch_id)` 唯一约束实现批次重放幂等；ActionRecord
记录批次内逐动作证据，但事务提交和 checkpoint 推进以 BatchRecord 为边界。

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
| `MODEL_STUCK` | 模型重复相同协议拒绝/冗余读取；修订任务或模型策略后 request_changes，或终止 |
| `TASK_CANCELLED` | 不自动重试 |
| `TASK_SCOPE_CONFLICT` | 调整任务拆分，使并行任务写路径不相交 |
| `SEED_ARTIFACT_INVALID` | 确认上游 artifact 状态后重建任务 |
| `MODEL_OUTPUT_INVALID` | 澄清任务目标后重建或放弃 |
| `RESIDUAL_PROCESSES` | 终止残留进程后重试 resume，或取消任务 |

载体注记（v3.1）：`PATCH_REJECTED` 与 `TEST_FAILED` 不作为 MCP 错误出现——
patch 校验失败经 turn feedback 回注 Claude，测试失败以 checkpoint 绑定的
证据进入 result bundle，Codex 据此 `request_changes`；两码保留给未来需要
同步暴露的宿主。`SANDBOX_UNAVAILABLE` 仅在**新建** patch_test 任务时作为
能力收窄返回（§16：相关绑定不当前即禁止新建该 profile 的任务）；在途任务
不走该码，而是 `blocked(VERSION_DRIFT)` 等待重新资格化或修订，执行路径
任何情况下不得裸跑。
`TEST_RESULT_UNKNOWN` 同理不作为独立 MCP 错误出现：测试结果不确定
（超时、信号退出）以 checkpoint 绑定的结构化证据 `{timed_out: true,
exit_code: -1}` 表达，Claude 经 turn feedback 看到并可重新运行，
`COMMAND_NOT_REGISTERED` 也走 turn feedback 载体。
`BUDGET_EXHAUSTED` 不作为 MCP 错误出现：预算耗尽迁移为
`blocked(blocked_reason="BUDGET_EXHAUSTED")`（§4.4），Codex 经
`request_changes` 携带修订预算的 `revised_task_spec` 放行或终止任务。
`MODEL_STUCK` 同样是可恢复的 blocked 控制点，不伪装成预算耗尽：当同一补丁
协议拒绝重复出现，或模型在补丁拒绝后重复读取已缓存且未变化的文件窗口时，Bridge
停止循环并记录触发原因；Codex 可通过 `request_changes` 修订目标/模型策略后恢复，
或显式终止任务。无状态 turn 的最近成功读取以有界 `working_context` 回注，内容
仅来自已通过 read gate 的 action result，不扩大任务读取范围。

错误消息不能包含源文件正文、完整 patch、原始 prompt 或凭据。

Claude 侧的动作级拒绝（patch 校验失败、malformed 批次、finish 缺漏）通过
turn feedback 回注给 Claude（见 5.4），不直接作为 MCP 错误返回 Codex；
只有任务级状态变化才对 Codex 可见。

## 14. 实施阶段

### M0：协议和账本

- TaskSpecV1、TurnOutputV1、BatchV1、ActionV1、ResultBundleV1 schema；
- SQLite task/batch/action/checkpoint ledger；
- create/status/cancel/result/decide 工具及状态转换；
- 不调用模型、不创建 clone。

验收：并发、崩溃恢复、batch/action 幂等和 stale checkpoint 测试通过。

### M1：`plan_only`

- 隔离 clone（`--no-local`、snapshot hash、受保护路径校验）；
- read/search 动作；
- run/continue 工具和 Turn Protocol 驱动循环：批次执行、结果回注、malformed 纠错、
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
| Task ledger | 幂等、CAS、lease、崩溃恢复、终态不可复活、accept/abandon 前置状态与 artifact 绑定 |
| Snapshot | dirty tree、symlink、hard link、submodule、LFS、revision 漂移、clone object store 共享（验证 `--no-local`） |
| Read/search | allowlist、路径逃逸、结果预算、敏感路径 |
| Patch | 越界、重复文件、binary、mode、partial apply、checkpoint drift |
| Command | 未注册命令、argv 注入、cwd 逃逸、env 泄漏、超时和取消 |
| Policy | allowed/read paths 命中策略文件、`.git`、插件目录一律拒绝 |
| Control point | 测试断言修改进入明确 blocked reason、批准/拒绝、scope/command/budget/AC/profile 修订版本链 |
| Sandbox | HOME、网络、socket、父/孙进程、后台守护进程 |
| Model | malformed action、未知 action、重复 action、伪造 checkpoint |
| Turn protocol | malformed 连续/累计上限、三类批次互斥、patch 批次原子回滚、command 不与 patch 混合、批次重放幂等、finish AC 缺漏 |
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
- status/result/cancel/continue/decide 等控制工具对已有任务保持可发现，确保失败、
  漂移和回滚时仍可检查或终止；`claude_task_create` 可选 profile 及
  `claude_task_run` 的具体动作能力由 capability gate 动态收窄。
- 所有能力档位共同绑定 plugin artifact、Claude executable、TaskSpec/Turn/Action
  schema 和 Host identity；
- `patch_only` 额外绑定 clone backend、patch parser 和 artifact schema identity；
- `patch_test` 再额外绑定 command policy hash 和 SandboxBackend identity；
- 任一与当前档位相关的绑定漂移时，禁止对应写入/执行动作和新建该 profile 的任务；
  控制工具保持可用，已有任务统一进入 `blocked`，并设置
  `blocked_reason="VERSION_DRIFT"`。
- 插件回滚不删除任务工件；旧 schema 只读可导出，不能继续执行。
- 清理由显式 TTL job 完成（`scripts/task-gc.mjs`，默认 dry-run；仅删除过期终态任务的
  工作目录，ledger/journal 保留可审计），禁止猜测 Claude session 路径后递归删除。

## 17. 推荐首个交付范围

第一可用版本只交付 `plan_only + patch_only`：

- Codex 能拆任务；
- Claude 能在独立 clone 中读取和生成候选补丁；
- Codex 能查看 diff、要求返工、接受或放弃；
- Codex 通过 `claude_task_decide` 记录接受或放弃决策；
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
9. Codex 确认目标 revision 未漂移后，显式应用到目标工作区。
10. Codex 目标环境复测通过，并调用 `claude_task_decide(decision="accept")`。
11. 全程确认：
    - Bridge 未直接修改主工作区；
    - 无未授权路径访问；
    - 无任意命令执行；
    - 每次测试绑定对应 checkpoint；
    - 无残留进程；
    - 测试断言修改触发过控制点暂停并由 Codex 批准；
    - Bridge 重启后任务可安全恢复或终止；
    - 模拟目标 revision 漂移时由 Codex 停止应用并创建 repair task，Bridge 不误报
      自己检测过目标工作区；
    - 任务费用和耗时在预算内；
    - 所有状态和工件可由 hash 独立验证。

满足该场景后，才能声明：

> Codex 可以安全、可控地把确定性开发子任务交给 Claude 实施、测试和返工，并保持最终调度与验收权。
