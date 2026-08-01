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

- 当前里程碑：✅ 方案全部完成——M0–M5 代码项 + real Claude canary + real Codex new-task trace 全部通过
- 执行中的任务：无
- 最近更新：2026-07-31 real Codex trace PASS（真实 codex exec 全旅程）；476 项测试全绿；按循环规则 3 暂停 /loop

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

- [x] macOS/Codex permission profile 或其他独立后端
  （`mcp/sandbox-backend.mjs`：sandbox-exec Seatbelt 后端，deny-default SBPL profile；写仅放行 task HOME + writable_paths 静态前缀，路径 realpath 化）
- [x] 文件、网络、Unix socket、HOME、进程 hostile fixtures
  （5 个 hostile fixture——越界写/网络连接/Unix socket/DNS/HOME 逃逸——本机全部拒绝；进程树回收由 command-runner 既有测试覆盖）
- [x] backend identity hash
  （backend_id+platform+arch 域哈希绑定；资格报告 7 天过期，不匹配即失效）
- [x] 未通过时 `patch_test` 保持隐藏
  （`loadSandboxQualification` 门控 runTask 的 commandExecutor 注入；无资格 → patch_test 命令动作 ACTION_TYPE_DISABLED；`scripts/verify-sandbox-qualification.mjs` 实机探针 exit 0）

### M5：Codex E2E

- [x] 新 Codex 任务 create → run → result
  （`test/integration/task-e2e.test.mjs`：fake Claude 确定性驱动全生产路径——ledger/clone/gate/patch 事务/证据绑定）
- [x] Codex 应用候选 patch、目标工作区复测
  （独立 clone 目标工作区，`git apply --check` + 应用 + 复测断言；首个候选复测失败、主工作区全程零变化）
- [x] request_changes 返工、cancel、版本漂移
  （request_changes 反馈注入后二次 run 产出通过复测的候选；stale expected_checkpoint → STALE_CHECKPOINT；cancel 幂等且终态后 run → STALE_STATE）
- [x] 插件更新后的缓存/数据兼容
  （关闭并重开 ledger 模拟插件重启/更新：boot recovery 不破坏终态、checkpoint 重派生校验通过、journal 哈希链保留、taskStatus 可发现）
- [x] real Claude canary（2026-07-30 实机通过：真实 sonnet 经生产路径跑通 patch_only 小任务——5 turns/3 actions/0 malformed/$0.11；候选 patch 在全新 clone 上应用并通过复测，源工作区零变化；证据 `docs/evidence/real-claude-canary-2026-07-30.json`。canary 暴露并修复两个无状态注入缺陷：任务简报与精确 action contract 必须每轮携带）
- [x] real Codex new-task trace（2026-07-31 实机通过：真实 codex exec（codex-cli 0.146.0-alpha.3.1）经插件 MCP 自主完成 create→run→result→clone 应用→复测全旅程；任务 awaiting_review、checkpoint 一致、源工作区零变化；证据 `docs/evidence/real-codex-trace-2026-07-31.json`，`scripts/trace-codex-e2e.mjs` 可重复执行。过程中修复：codex exec MCP 审批门（readOnlyHint 注解 + per-server approval mode）、插件源码变更后 S0-S2 资格按设计失效需重新发布、server 内部错误落 bridge-error.log）

#### real Codex trace 实机清单（待执行）

1. 真实 Codex 会话加载插件 MCP（claude-delegator），确认 6 个 `claude_task_*` 工具可见
2. 准备 scratch git 仓库（单个可改文件 + 一条验收标准），`claude_task_create`（patch_only）
3. `claude_task_run` → 断言 `awaiting_review`；`claude_task_result` 取 `candidate_patch_v1`
4. Codex 在目标工作区的独立 clone 上 `git apply --check && git apply` 候选 patch 并复测
5. 故意否决首个候选走一次 `claude_task_continue(request_changes)`，验证返工循环
6. `claude_task_cancel` 验证终态；`claude_task_status` 验证 `checkpoint_consistent: true`
7. 全程断言源工作区 `git status` 为空；trace 记录回本文件执行日志

## 每阶段共同验收门槛（方案 §15）

- [x] unit test（M0–M5 各阶段单测全绿，累计 476 项）
- [x] fake Claude deterministic integration（M1–M3 fake 模型测试 + M5 全旅程 E2E）
- [x] real Claude canary（2026-07-30 实机通过，证据 docs/evidence/real-claude-canary-2026-07-30.json；`scripts/canary-managed-task.mjs` 可重复执行）
- [x] real Codex new-task trace（2026-07-31 实机通过，证据 docs/evidence/real-codex-trace-2026-07-31.json；`scripts/trace-codex-e2e.mjs` 可重复执行）
- [x] release evidence（verify-release / verify-runtime-qualification / verify-sandbox-qualification 探针）
- [x] capability gate（node:sqlite 门控、sandbox 资格门控、bypass 扫描 lint）

## 缺口闭环（方案深审后，2026-07-31）

方案全绿后对照 v3 文档逐节深审，识别 4 个功能缺口 + 4 个部分偏差；以下为用户批准的 6 项修复，全部落地并测试：

- [x] 缺口 1：`claude_task_decide`（§4.5）— accepted/abandoned 终态，仅 awaiting_review 可达；绑定 expected_checkpoint + candidate_artifact_hash（patch profile 绑 candidate.patch 内容哈希，plan_only 绑 journal tip）；task_decision journal 事件不可变。提交 0ac20dc，`test/unit/task-decide.test.mjs`
- [x] 缺口 2：预算耗尽 → blocked（§4.3/§4.4）— spec 预算耗尽从硬停改为 blocked(BUDGET_EXHAUSTED)；revised_task_spec 载体放行预算修订恢复（blocked 状态下 feedback 可空）。提交 859f2a9
- [x] 缺口 3：`reject_test_modification` 对称控制点 — blocked + pending-patch 存在 + 拒绝理由必填；删除未应用 artifact，理由经 continue_decision 注入恢复简报。提交 3023b08
- [x] 缺口 4：`model_policy` 进 TaskSpecV1（可选、可经 spec_revision 修订）— {resolved_model_id, effort, claude_executable_identity}；runTask 校验声明的可执行体身份（无法解析/漂移 → MODEL_UNAVAILABLE fail-closed）；server 按 policy 钉住 model/effort。提交 ded5b96 + 236f569
- [x] 缺口 5：`blocked_reason` 结构化 — BLOCKED_REASONS 枚举、tasks 表加列（additive 迁移）、transitionState 强制（blocked 必须带已知原因，离开即清除）、taskView 暴露；VERSION_DRIFT 保留为预留值。提交 0e1f895
- [x] 缺口 6：§18 场景实机化 — 确定性集成测试走真实 Seatbelt 执行器：测试修改控制点阻断→批准、注册命令失败（checkpoint 绑定证据）→同任务返工→通过、Codex 独立 clone 验候选 + decide(accept) 绑 artifact、目标漂移由 Codex 侧停手并开 repair 任务（Bridge 不误报漂移检测）、重启后裁决可验证。提交 dbd97a4，`test/integration/task-acceptance-s18.test.mjs`；489 项测试全绿

### 深审后续修复（2026-07-31，A/B/C 组）

6 项清单完成后继续深审，按优先级再关闭 5 项偏差 + 方案文本修订 v3.1：

- [x] A1：resume/retry 显式门禁（§4.4）— runTask 不再隐式恢复 interrupted/failed；`decision="resume"` 需实时零残留进程证据（ps 扫描托管目录，不可观测即 fail-closed，观测值入 journal）；`decision="retry"` 仅限 retryable 终态原因（MODEL_INVOCATION_FAILED）；新增 RESIDUAL_PROCESSES 错误码。提交 1b6ac7e
- [x] A3：checkpoint genesis（§5.2）— journal 链根从固定零哈希改为 genesis_hash = hash(workspace tree ‖ base_revision ‖ seed_set)；workspace 快照分量取 base commit 的 git tree hash（内容寻址，懒 clone 之前可得）；additive 列迁移，旧行保持零根。提交 ef70ded
- [x] A2：VERSION_DRIFT 绑定漂移迁移（§16）— runTask 执行前重验绑定：sandbox 资格失效（patch_test）、冻结命令策略 vs 工作区实时策略漂移、model_policy 可执行体漂移（原裸 MODEL_UNAVAILABLE 改为 blocked）；恢复路径显式化——spec 修订对实时策略重冻结 resolved-commands.json、model_policy 身份经修订链更新、重新资格化清除 sandbox 信号。提交 27eb45e
- [x] B5：结构化 feedback（§4.4）— 字符串或对象 {summary 必填, id/type/artifact_hash 可选}，journal 保留结构，恢复简报带绑定渲染。提交 b8a690d
- [x] C8：显式 TTL 清理 job（§16）— `scripts/task-gc.mjs`（默认 dry-run）；候选仅来自 ledger（过期终态），只删 tasksDir/<task_id> 工作目录，symlink/逃逸拒绝，ledger/journal 保留可审计。提交 b0b333a
- [x] B 组方案文本修订 v3.1 — 决策命名对齐实现（*_test_modification）、feedback 字符串兼容注记、patch batch v1 单补丁收紧注记、stop_at deferred 注记、§13 增补 RESIDUAL_PROCESSES + 三个无 MCP 载体码的归宿注记、§16 TTL job 指向脚本
- 已知观察：一次全量测试出现 2 项瞬时失败（随后 3 次全量连续全绿未复现），疑为 sandbox 资格 fixture 并行资源竞争；持续观察

### 深审第三轮（2026-07-31）

- [x] §4.1 boot recovery 主动回收：markInterruptedOnBoot 原只翻状态，崩溃残留进程只能被拒不能清理；现重启时对命令行引用托管任务目录的进程做定向 TERM→KILL 回收，证据落 boot-recovery.json（reaped/residual/observable）；存活判定读 ps 状态（僵尸不计），扫描不可观测时 resume 保持 fail-closed；机制采用 args 定向扫描替代持久化 pgid（避免 pid 复用误杀），已记入方案 v3.1 注记。提交 4ce578d + f91dd8a
- [x] §7–§12 复查无新偏差：补丁事务校验顺序、能力档位降级方向、§8 环境白名单（PATH/HOME/TMPDIR 固定，凭据/代理变量不存在于子进程）、Codex 侧 §10/§11 职责划分均与实现一致；507 项测试全绿

### 深审第四轮（2026-07-31）：实机 trace 驱动的协议健壮性

- [x] action_id 跨轮复用 → turn 反馈（b37aa64）：实机 trace 抓到一个真崩溃级 bug——真实模型每轮重编 action_id，(task_id, action_id) 唯一约束在执行后炸成 INTERNAL_ERROR；改为执行前静态预检、冲突作为 ACTION_CONFLICT turn 反馈（checkpoint 不变），回归测试入库
- [x] 反馈环可观测性缺口（26f3057）：静态拒绝批次按方案 §5.3 不推进 checkpoint、journal 无痕——实机 trace 显示模型 30 轮内 14 次复读同一文件、journal 却看不到其间的补丁尝试，反馈环曾是黑盒。新增 per-task `turn-trace.jsonl` 旁路（非 hash 链 journal）：每轮 model_batch / turn_feedback（turn_error+message）/ malformed / run_stop 全量落盘
- [x] PATCH_CONTEXT_MISMATCH 行级反馈（26f3057）：原消息只有 "does not match at the stated lines"，无状态模型只能盲复读；现给出首个分歧行 expected vs actual（80 字符截断，遵守 §13 不落全文的限制）
- [x] PATCH_PARSE_ERROR 头部形状提示（77a3bc0）：PASS trace 的 turn-trace 显示模型两次发无 `diff --git` 头的裸 diff（正是此前 30 轮复读循环的失败模式）；拒绝消息现给出完整 header 形状
- [x] real Codex trace 复跑 PASS（2026-07-31，证据 docs/evidence/real-codex-trace-2026-07-31-r2.json）：8/16 轮内完成——2 次补丁拒绝→自纠、1 次 ACTION_CONFLICT→换新 id、finish 验收；全程反馈环经 turn-trace.jsonl 可观测

### 深审第五轮（2026-08-01）：数据模型与测试矩阵逐行核对

- [x] §15 测试矩阵全类别映射到现存测试文件；SPECIAL_FILE_PRESENT 分支判定为不可达纵深防御（git 对象模型无法把 fifo/socket 物化进全新 clone），symlink/submodule/LFS 路径均有测试，非缺口
- [x] §5.4 方案增补 v3.1 可观测性注记：turn-trace.jsonl 旁路定位 + 拒绝反馈必须带可自纠有界细节（75d2bd4）
- [x] §12.2 ActionRecord 补 batch_id 列（75d2bd4）：方案有字段实现无存储，批次归属只能靠 checkpoint 链推导；加列 + 迁移 + 全部 commit 路径穿线，legacy 行读 NULL
- [x] §12.1 字段清单同步实现（changed_file_manifest_hash、genesis_hash 入列；seed_set_hash 说明为 genesis 派生输入）
- [x] §13 载体注记补 TEST_RESULT_UNKNOWN（超时/信号退出 = checkpoint 绑定证据 {timed_out, exit_code:-1} 经 turn feedback）与 COMMAND_NOT_REGISTERED（turn feedback 载体）
- [x] §10.1 seed 溯源分析定谳：artifact_hash 绑定内容 + genesis 记录审计已足；"引用已 accepted 上游 artifact" 属 Codex 侧工作流职责（bridge 不监管控制面），非缺口
- [x] §4.2 惰性 clone 注记入方案 v3.1：create 输出 workspace_snapshot_hash 为 null，首次 run 时 seal-once 补齐；genesis 不依赖该字段（snapshot 分量是 base 的 git tree hash）
- [x] §4.4 补 approve_scope 决策条目：blocked(SCOPE_APPROVAL_REQUIRED) + 必须随附放宽路径的 revised_task_spec → revision 落账 → running（实现早已存在，方案漏记）
- [x] **§12.1/§4.4 任务身份缺 seed_set_hash（31832f7）**：去重身份原是三元组 (task_key, workspace, base)，方案为四元组——同 key 换 seed 链重建任务会误撞 TASK_CONFLICT（DAG 重建工作流断）。补列 + 回填 + SQLite 表重建迁移（外键关闭、规范 schema 单一来源、幂等检测），含模拟存量库迁移测试；509 项测试全绿

### 深审第六轮（2026-08-01）：§7/§16 复查与身份修复的连锁影响

- [x] §7 补丁事务校验顺序逐步核对：字节预算→路径授权→解析（binary/mode 禁项前置）→zero-fuzz→内存后像→文本检查→原子替换+回滚，与方案一致；越界/逃逸经授权检查 fail-closed
- [x] **§16 create 时能力门缺失（8221003）**：方案禁止绑定不当前时新建 patch_test 任务，实现原只在 run 时 blocked(VERSION_DRIFT)；现 create 返回 SANDBOX_UNAVAILABLE（§13 码归位于此收窄语义，v3.1 载体注记同步），可注入探针保持单测密闭
- [x] **身份修复连锁：写域相交检查的幂等跳过未含 seed_set_hash（8221003）**——同 key 不同 seed 链的任务被误跳过，两个活跃任务可共享重叠写域；跳过条件补全四元组，回归测试入库
- [x] §16 发布面核对：资格绑定指纹覆盖整个插件 artifact（源码变更即失效重发布，实机已验证）；控制工具（status/result/cancel/continue/decide）在 node:sqlite 可用时恒可发现，run 的模型调用经 S0-S2 资格门；verify-release.mjs R1 门 + R2 trace 脚本分工明确
- [x] 修复浪潮后 live canary PASS（10bc68a，证据 docs/evidence/real-claude-canary-2026-08-01.json）：真实 sonnet 5 turns/3 actions/$0.11；**生产 ledger 表重建迁移实机验证**（4 列 UNIQUE 生效、存量行回填）；§4.1 boot reaper 实机首跑（boot-recovery.json，1 interrupted 标记、零残留）；turn-trace 生产落地；PATCH_PARSE_ERROR 可行动反馈实效——裸 diff 一次重试即自纠（此前需两次）

### 深审第七轮（2026-08-01）：控制点决策绑定与 action-gate 深挖

- [x] **控制点决策未绑定 blocked_reason（8190a7f）**：approve/reject_test_modification、approve_scope 原只查 state=blocked（+pending 文件存在）；陈旧 pending-patch.json 可让错误决策"解除"无关的 BUDGET_EXHAUSTED 阻断，approve 情形甚至会提交 Codex 以为是另一个控制点的陈旧补丁。三决策现各绑定自身 blocked_reason，回归测试入库（预算阻断 + 植入 pending → 三错误决策全部 STALE_STATE）；§4.4 补绑定规则
- [x] action-gate read/search 深挖定谳无洞：search scope 子集检查未归一化 `..`/空段 glob，但每文件授权在 dirent 派生的真实相对路径上执行，`..` glob 永远无法匹配真实路径——conservative 方向只可能误拒不会误放；read/search 预算、二进制跳过、敏感路径（§6 硬编码）均符合方案
- [x] **runTask 懒重建 clone 丢 seed 链（95a5aa6）**：数据丢失/legacy 行的懒 provision 不带 seed_patches，而 sealSnapshot 对已有 seal 静默 no-op——带 seed 任务会在与密封快照分歧的工作区上运行。现按创建路径重放：hash 重验 seed（失败 SEED_ARTIFACT_INVALID fail-closed）→ 应用 → seal；测试覆盖重建一致性与种子丢失
- [x] runTask 排序核对：状态门 → 漂移扫描 → model_policy 身份 → 能力门 → 懒 clone → executor 二次资格确认 → 循环，全部 fail-closed；depends_on 仅 schema 校验（去重/无自依赖）符合 §10.1 职责划分（DAG 调度属 Codex 侧，数据依赖经 seed 链传递）

### 深审第八轮（2026-08-01）：取消并发与预算执行面

- [x] **cancel 与在途 turn 无协调（842815d）**：claude_task_cancel 落终态后 turn 循环仍继续调模型（烧钱）、在途 finish 批次完成一次静默 no-op 迁移——run_outcome 报 awaiting_review 而任务已 cancelled，终态后仍有 journal 提交。现 turn 边界协作式取消：不再发起新模型调用、跨取消的 turn 输出整体丢弃不执行、run_outcome 新增 cancelled；已执行完成的命令仍提交证据；§4.1 补语义注记
- [x] **每轮 CLI 上限与任务预算脱钩（0e3c8a7）**：turn 模型用适配器默认（$0.5/全量超时），单个失控 turn 可在 loop-top 检查前超支 max_cost_usd；turnCapsFor 按剩余额度推导每轮上限（取适配器默认与任务余额较紧者）接入 modelFactory，单测覆盖新鲜/消耗/耗尽三态

### 深审第九轮（2026-08-01）：journal 全链审计与模型进程环境卫生

- [x] **verifyCheckpoint 仅校验 tip，中间条目篡改不可见（def32a4）**：journal 哈希链的价值在全链——仅重推 tip+checkpoint 时，改掉中间条目 payload（保留已存哈希）无法被检出。新增 verifyJournalChain 全链审计：seq 连续性、自 genesis 的 prev_hash 链接、逐条 computeEntryHash 重推、tip+checkpoint 复核；trace 脚本接线（证据新增 journal_chain），篡改测试覆盖 payload 伪造与链接篡改两类
- [x] turn 模型子进程环境核对定谳无泄漏：runtime-adapter 的 spawn 不传 env → process-supervisor 走 buildMinimalEnv() 白名单基座（PATH 重建 + HOME/USER/TMPDIR/LANG/TERM），父进程凭据/代理变量（ANTHROPIC_API_KEY、AWS_*、HTTP_PROXY 等）不进子进程；Claude 认证经 HOME 下的 keychain/credentials 文件而非环境变量，与 §8 命令执行器的白名单语义一致（R1-F1-03 防线覆盖模型路径）

### 深审第十轮（2026-08-01）：错误模型/数据模型/预算计量/GC 逐面核对

- [x] §13 错误码表 vs R2_TASK_ERROR_CODES 全量对照：15 个表列码载体全部有据（PATCH_REJECTED/TEST_FAILED/COMMAND_NOT_REGISTERED/TEST_RESULT_UNKNOWN 走 turn feedback 或证据载体，SANDBOX_UNAVAILABLE 收窄为 create 门）；补 BUDGET_EXHAUSTED 载体注记——该码同样不作为 MCP 错误出现，而是 blocked_reason + request_changes 修订路径
- [x] §12 数据模型逐字段核对：12.1 TaskRecord 21 字段与 tasks 表全对齐（含 seed_set_hash 四元组与表重建迁移注记）；12.2 ActionRecord 含 batch_id 全对齐；**12.3 batch_type 判定为孤儿字段**（全方案仅此一处出现，无取值枚举、无生产者/消费者——批次唯一来源是模型 turn）——从方案字段表移除并注明
- [x] lease/fencing 定谳按方案后置：§12 明确"M0 单 writer，lease/fencing 字段先行落 schema，多 worker 执行器后置启用"——acquireLease 仅在 schema/测试层存在符合方案，非缺口
- [x] 预算计量信任链定谳：cost_usd 锚定经 S0-S2 hash 绑定的 claude 二进制计量（非模型自报），turnCapsFor 把每轮 --max-budget-usd 压到任务余额；CLI 漏报 cost（null→0）为软点，但被 max_turns × 每轮上限兜底，总敞口有界
- [x] journal 写入路径核对：appendJournal + advanceCheckpoint 全部在 BEGIN IMMEDIATE 事务内（§12"transaction 保证 journal 与 checkpoint 一致"落地）；payload 存 canonicalJson、verifyJournalChain parse 后重推，规范化往返稳定
- [x] task-gc 与 §16 显式 TTL job 语义一致（dry-run 默认、仅过期终态、ledger/journal 保留审计）；containment 校验（resolve 后必须是管理根直接子级）+ lstat symlink 拒绝到位

### 深审第十一轮（2026-08-01）：decide/result/能力档位/注入面深读

- [x] **taskResult 绑定首个 finish 记录（4afe3f4）**：listActions ASC + Array.find 在返工循环（request_changes → 重跑 → 二次 finish）后把**首轮** finish 的 summary/acceptance_coverage 绑到当前 checkpoint 与最新补丁上——陈旧验收覆盖可误导 Codex 裁决。改取最新提交 finish；回归测试驱动双 finish 循环并验证未修复时必失败（stash 验证）；注意 ES2023 findLast 超出 tsconfig lib，用 reverse().find()
- [x] decide 实现逐行核对定谳：expected_checkpoint（蕴含 task_spec_hash，因 checkpoint 公式含之）+ candidate_artifact_hash 双绑定、awaiting_review 唯一入口、accept/abandon 枚举、task_decision 不可变 journal 事件、transitionState 终态一次性；candidateArtifactHashFor 为 result/decide 共享函数，两面不可能漂移
- [x] taskView 暴露面核对：身份字段/状态/blocked_reason/checkpoint/budget/终态原因/时间戳，无 prompt/源码/凭据泄漏，符合 §13 消息卫生
- [x] §9 能力档位 vs 实现：PROFILE_GATE_TYPES 三档递增与方案一致；run_registered_command 双门（profile=patch_test 且 executor 存在）+ command_ids 白名单 + 冻结定义 hash 绑定，能力探测失败不降级到更宽实现
- [x] Codex→Claude 反馈注入面定谳：feedback 数量上限 16 条、结构化条目 schema 校验（artifact_hash 必须 sha256 形），单条长度不设限但 Codex 为受信控制面、成本由每轮 --max-budget-usd 兜底——非对抗面，不设额外截断
- [x] flaky 观察：server-lifecycle"duplicate active IDs"项在前一个超时后台跑仍占用进程时争抢失败（单次 925s），独立重跑通过——维持既有 watch 结论（沙箱夹具争抢），非本轮改动引入

### 深审第十二轮（2026-08-01）：状态机边集与 boot 恢复语义

- [x] §4.1 mermaid 边集 vs 全部 transitionState 调用点逐边核对：主体吻合；实现多出三条 fail-closed 方向运行期边（created→blocked 漂移扫描、created→failed 首次 provision clone 拒绝、awaiting_review→cancelled 全局控制通道）——方案补 v3.1 注记立档
- [x] **boot 恢复把全部非终态任务静默翻转为 interrupted**：裸 UPDATE 无 journal 条目（审计链上出现无记录状态翻转），且把 blocked（抹掉 blocked_reason 控制点上下文，resume 绕开待决审批）与 awaiting_review（候选已完整却强制 resume 重进循环）一并翻转。收窄为仅 running→interrupted（唯一可能在途执行/残留进程的态，与 mermaid 一致），每次中断以 boot_interrupted journal 条目落账并同事务推进 checkpoint；两处测试改写（quiescent 保留 + 留痕验证），方案 §4.1 补收窄注记
- [x] 连带修复：`return {}` 改 `const api = {}` 后丢失上下文类型导致 20 个 implicit-any——JSDoc @type TaskLedger 注解恢复（typecheck 管道教训复用：grep -c "error TS" 退出码非零不代表有错，要看计数）

### 深审第十三轮（2026-08-01）：身份派生/漂移扫描/工具注册面

- [x] workspace_identity_hash 派生核对：realpathSync 规范化后 hashDomain（macOS /tmp→/private/tmp 别名、符号链接路径归一）；身份绑路径不绑仓库历史——同路径删重建仓库 + 同 base 属保守误拒方向，可接受；verifyWorkspaceRepo 的 base_revision 必须可解析为 commit（§13 BASE_REVISION_MISMATCH 落点）
- [x] genesis 公式复核：§5.2 sha256(workspace_snapshot ‖ base_revision ‖ seed_set)，snapshot 取 base commit tree hash（clone 存在前即可得的内容寻址快照），seed 集排序规范化——与 A3 修复一致
- [x] detectVersionDrift 三面复核：sandbox 资格当前性（patch_test）、命令策略 live hash vs 冻结 hash、工作区可解析性；model_policy 身份校验在 runTask 独立一段——fail-closed 齐备
- [x] server.mjs 工具注册门：node:sqlite 可用才注册 7 个任务工具（§16 控制工具可发现性）；modelFactory 继承 consult 资格门 + model_policy 绑定 + turnCapsFor——与方案逐点吻合；三处 boot recovery 陈旧注释（task-tools 文档串、server.mjs、§4.1 主文"所有持有过执行 lease 的非终态任务"）同步收窄语义修订

### 深审第十四轮（2026-08-01）：协议 schema 边界与 prompt 注入面尺寸

- [x] TaskSpec/Batch/Action schema 边界全量核对定谳：预算六项均有 min/max（turns≤1000、cost≤$20、patch≤1MB、changed_files≤32），allowed/read paths≤64 条，AC≤上限，seed_patches≤8，所有字符串 maxLength；RELATIVE_PATH/GLOB 模式拒绝绝对路径/`..` 段/控制字符（≤512 字符）——无无界数组/字符串的 DoS 面
- [x] turn prompt 尺寸推导：stateless 注入内容全部有界——objective≤4096、AC 条数 capped、action contract 定长、manifest≤32 文件×512 字符、feedback≤16 条、turn results 受 read/search 字节预算与 max_results≤1000 约束；单轮 prompt 上限由构成部分闭式求和可得，不存在随任务历史增长的注入项（manifest 是增量态非累积日志）

### 深审第十五轮（2026-08-01）：canonical JSON 哈希基岩

- [x] canonical.mjs 全层复核定谳：深递归键排序（根键 replacer 模式明文禁止，R1-F0-01/06 教训）、非标量/稀疏数组/Symbol 键/非 plain object/孤代理对全部响亮拒绝、域分隔 + frame 版本前缀；canonicalJson→parse→canonicalJson 往返稳定（verifyJournalChain 重推的前提成立）
- [x] journal payload 的 undefined 通路排查：recordIdempotent 调用点 `?? null` 归一；理论漏网值会在事务内抛错→回滚→响亮失败（fail-closed 方向），不会写入半态
- [x] 修复浪潮后 live canary 复跑 PASS（证据 docs/evidence/real-claude-canary-2026-08-01-r2.json）：真实 sonnet 5 turns/3 actions/0 malformed/$0.10/78s wall，checkpoint 一致、候选应用+复测通过、源工作区零变化——第七至十五轮全部行为修复（控制点绑定、协作取消、turnCapsFor、全链审计、finish 选取、boot 收窄）实机无回归，boot 恢复新语义经真实服务器启动路径验证

### 深审第十六轮（2026-08-01）：spec 修订路径与 consult 资格门

- [x] request_changes/approve_scope 的 revised_spec 逐闸核对定谳：server 管理字段拒绝 → 全 schema 重验 → 身份/seed 五字段跨修订不可变（task_key/workspace_root/base_revision/profile/seed_patches）→ 保护路径重查 → 与其他活跃任务写域相交重查（TASK_SCOPE_CONFLICT）→ command_ids 对 live 策略重绑定（VERSION_DRIFT command_policy 恢复路径）；Codex 经修订扩宽写域属控制面固有权限（等价于新建更宽任务），非绕控洞
- [x] capability-gate.mjs 全层复核（R2 run 继承的 consult 门）：TOCTOU 稳定报告读取（O_NOFOLLOW + fstat 前后比对 + 尺寸校验）、symlink/越界拒绝、S0-S2 逐段绑定重推导、stale/未资格化/宿主档案不匹配各自拒绝码、无票据缓存（调用方须即用即评）——R1 审计基件，R2 继承无回归

### 深审第十七轮（2026-08-01）：turn 循环逐行重读与墙钟预算缺口

- [x] **命令执行时间不计入 max_wall_time_ms**：wall 预算原只累计模型 duration_ms，patch_test 任务的命令执行（单命令可达其定义 timeout）在 loop-top 检查间完全逃账——命令密集型任务可超墙钟预算数倍而不触发 BUDGET_EXHAUSTED。修复：命令证据 duration_ms 与模型时间同账借记，下一个 loop-top 即阻断；回归测试（120s 假命令 vs 60s 墙预算 → blocked，stash 验证可捕获）
- [x] turn 循环主体逐行复核（接第八轮取消修复后首次全读）：无状态 brief 每轮重携（objective/AC/contract）、ACTION_CONFLICT 转 turn 反馈、批次整拒不留痕 + 部分结果回注、pending-patch 控制点先于任何字节写入、候选补丁累积渲染与 manifest 重哈希同事务——与 §5.3-5.5 逐点吻合

### 深审第十八轮（2026-08-01）：隔离工作区与候选补丁渲染

- [x] task-workspace.mjs 全文件定谳：--no-local 对象库隔离、detach 精确 base、submodule/LFS/symlink/特殊文件硬拒绝（dirent+lstat 双判）、seed 链快照前零模糊应用（hash 绑定即授权）、merkle 快照一次计算——§6 逐步吻合
- [x] renderCumulativePatch 边界情形：git add -A 收编未跟踪文件、--full-index/quotepath=false 输出确定性；命令 writable_paths 产出的二进制文件在候选补丁中退化为 "Binary files differ" 占位——git apply 在 Codex 侧响亮失败（fail-closed，无静默损坏），文本产出不受影响
- [x] **real Codex trace 复跑 PASS**（证据 docs/evidence/real-codex-trace-2026-08-01.json，codex-cli 0.146.0-alpha.3.1）：真实 Codex 自主完成全旅程（create→run→result→新 clone 应用→复测），任务 awaiting_review、checkpoint 一致、**journal_chain 全链 13 条目实机验证通过**、源工作区零变化——第七至十八轮全部修复在真实控制面下端到端无回归

### 深审第十九轮（2026-08-01）：修复面回归审查（批次/动作重放语义）

- [x] 批次级重放短路核实：相同 batch_id+payload 在执行前判重、原样返回已录结果（先于 STALE_CHECKPOINT 判定——真实重试带旧 checkpoint 不死循环）——§5.3 吻合
- [x] **副作用动作的逐条同 payload 重放会真实重执行**：预检只拒分歧复用，相同 action_id+payload 的 run_registered_command 在新批次中会先执行（命令跑两遍）commit 阶段才判 replayed；apply_patch 靠 zero-fuzz 上下文失配自防御但语义不明。修复：副作用动作（run_registered_command/apply_patch）的任何 ID 复用执行前拒绝（ACTION_CONFLICT 反馈换新 ID），纯动作（read/search）保留重放宽容；finish/request_scope 天然幂等不受影响；回归测试（执行计数=1 + trace 含 ACTION_CONFLICT，stash 验证可捕获）；§5.1 补 v3.1 细化注记

### 深审第二十轮（2026-08-01）：action-gate 全文件通读——search 授权旁路

- [x] **search 每文件授权用模型自选 scopeGlobs 而非 read_paths——读面可扩权**：子集预检 literalPrefix 为空前缀的授权 glob（如 `*.ts`、`**/*.md`）会放行任意请求 scope；随后逐文件判定 `isPathAuthorized(rel, scopeGlobs)` 用的是模型自选 glob——read_paths=['*.ts']（意图仅根级 ts）下模型可 paths:['src/**'] 读遍 src。**这是第七轮"逐文件授权在真实路径上执行故无洞"定谳的漏网**：`..` glob 维度正确，但 scopeGlobs 替代 read_paths 的维度未查。修复：逐文件判定追加 read_paths 硬门（子集检查降级为纵深），回归测试（src/** 下 0 命中 + 授权文件仍可达，stash 验证可捕获）
- [x] ReDoS 护栏补强：量化交替组 `(a|aa)+` 指数回溯（gate 同步运行于 bridge 事件循环，挂起即全插件停滞）——与嵌套量化组同级拒绝；read/search 其余边界（read 窗口截断旗标、search 尺寸/二进制/结果上限、.git 跳过）复核吻合

### 深审第二十一轮（2026-08-01）：patch-transaction 全文件通读——原子性残余漏洞

- [x] **phase 3 写期失败只回滚已存在文件的备份，新建文件残留**：writes 顺序由补丁给出（模型可控）——先建文件 A 成功、后续写失败（如父路径是既有文件导致 mkdir 抛错）时 catch 仅恢复 backups，A 残留于 clone；manifest 无记录，但被拒补丁的内容会经下一次成功补丁的 `git add -A` 折进 candidate.patch——违反 §7 step 8"失败补丁不留树变更"。修复：按写入时存在性追踪 created（含 rename 目标——其 existed 标记指源文件，旧逻辑同样漏）统一 rm 回滚；回归测试（制造 phase-3 中段失败断言零残留，stash 验证可捕获）
- [x] 解析器/零模糊应用其余路径复核：rename 双头一致性与双路径授权、hunk 计数校验、-0,0 新文件边界、`\ No newline` 归一化（桥自身写文件故 candidate 一致）、.json 后像语法检查、重复目标拒绝——与 §5/§7 吻合

### 深审第二十二轮（2026-08-01）：command-runner 全文件通读

- [x] 执行器主体复核吻合：固定 PATH 解析、cwd 限 clone 内、任务私有 HOME + 环境白名单 hash、进程组 TERM→grace→KILL 残留计数（存活即报绝不隐藏）、abort/超时的范围违规优先判定（更重证据先行）、stdout 超帽丢弃不积内存、每命令全树前后哈希（20 万文件上限 fail-closed）
- [x] 残余风险立档（非缺口）：侦探式树哈希排除 `.git/`——Seatbelt 预防层（patch_test 强制合格档）挡 `.git` 写入；仅 `writable_paths:["**"]` 时 `.git` 可写且不可侦测（如 `.git/info/exclude` 可影响后续 git add -A 渲染）。威胁链需 Codex 注册命令本身作恶/失察，属控制面策略评审职责；§8 补 v3.1 注记明示该盲点的归属

### 深审第二十三轮（2026-08-01）：continueTask 决策路径全量复核 + 控制点可观测性缺口

- [x] continueTask 七类决策逐路径定谳：approve_test_modification（blocked_reason 绑定 + commitApprovedPatch 重校验）、reject_test_modification（对称 + 强制 feedback）、approve_scope（强制 revised_spec 走五闸修订）、request_changes（feedback 规则）、resume（零残留扫描）、retry（仅可重试原因）、cancel（幂等）——与 §4.3/§4.4 吻合
- [x] **taskStatus 对 blocked 任务不暴露控制点描述符——重启后裁决信息断供**：待决测试文件清单（TEST_MODIFICATION_APPROVAL_REQUIRED）与请求 scope（SCOPE_APPROVAL_REQUIRED）只在阻断时的 run 响应里；bridge 重启后 Codex 只剩 blocked_reason 一个枚举值，无法知道要批准什么。修复：taskStatus 补有界 control_point 描述符（test_modification → 从 pending-patch.json 读 files；scope_approval → 从 recentJournal(16) 扫最新 requested_scope；均不落补丁正文，符合 §13 有界元数据）；回归测试×2（阻断中可见 + 决议后消失，stash 验证可捕获）

### 深审第二十四轮（2026-08-01）：command-policy / sandbox-backend / runTask 三个未通读面

- [x] command-policy.mjs 全文件通读定谳：argv 仅数组（shell 字符串不可表示）、argv[0] 裸名走固定 PATH、cwd 双重限域（loader 拒绝对/`..` + resolveCommandCwd 运行期包含校验）、network 枚举仅 deny、writable_paths 结构性校验、环境白名单即凭据/代理过滤器、definition hash 绑定原始定义（重绑定路径一致）——与 §8 逐条吻合；策略文件无尺寸上限属控制面输入（非模型面），立档非缺口
- [x] sandbox-backend.mjs 全文件通读：SBPL deny-default 轮廓（process*/signal 同沙箱/sysctl-read/mach-lookup/读全开/写仅 HOME+writable 静态前缀）逐行复核；writable glob → 静态前缀翻译只缩不扩（中段 glob 塌缩为不存在字面路径，fail-closed）；读全开的模型面外泄论证成立（argv 固定/env 白名单/禁网，模型对执行零输入）；5 个 hostile fixture 判定式复核。修两处：`backendIdentityHash` 文档注释虚称绑定 probe outcome（运行期字符串本不可哈希，载荷实为 id+platform+arch）；`loadSandboxQualification` 尾部 `qualified: true` 字面量改回计算值——**bypass 静态守卫（capability-gate.test.mjs）按字面 regex 扫描 mcp/，该"冗余"实为守卫要求，首次清理即被测试捕获**（守卫有效性反向实证）
- [x] runTask 主体通读定谳：OCC expected_checkpoint、interrupted/failed 显式 continue 门禁、runnable 状态集、§16 漂移扫描先于执行、model_policy 可执行身份绑定（不可验证即 MODEL_UNAVAILABLE fail-closed）、懒 clone 含 seed 链重验、created→running CAS、每调用轮帽 1–200 钳制、patch_test 执行器资格门（未合格即 undefined 拒命令）、abort/ModelTurnError 路径与 RETRYABLE_TERMINAL_REASONS 闭环一致——与 §4.3/§4.4/§16 吻合

### 深审第二十五轮（2026-08-01）：process-supervisor 通读 + command-runner 直子进程升级缺口

- [x] process-supervisor.mjs 全文件通读定谳：env 白名单（非名单键丢弃+审计行、显式 null 删除基值）、首因仲裁、超帽即终止+UTF-8 安全截断、detached 进程组 TERM→grace→KILL→close 双观察、EPERM 保守判存活、残留组检测（close 已观察而组仍存活即残留）、raw pgid 防御变体标注 unverified 不作资格证据——与 §8 进程组管理吻合
- [x] **command-runner 未复用 supervisor 且缺直子进程 KILL 升级——抗 TERM 注册命令可永久挂死 run**：第二十二轮"进程组 TERM→grace→KILL"定谳对直子进程不成立——timeout/abort 只发 SIGTERM，随后无限等 close，grace→KILL 升级仅在 close 之后为残留组存在；`trap '' TERM` 型命令使 run 永不返回（墙钟预算在 turn 边界记账，turn 不结束即不借记；可用性缺口，argv 固定故非模型面安全缺口）。修复：termGroup() 统一 TERM+武装 KILL 升级定时器（2s grace），close 后解除；回归测试（SIGTERM-trapping node 进程，3.5s 内 bounded 返回 timed_out=true；**stash 验证以挂死形式实证**—— buggy 代码 120s 不返回被强杀，挂死本身就是缺陷证明；教训：hang 类缺陷的 stash 验证需 shell 级超时护栏，node --test 的 per-test timeout 救不了永不 resolve 的 await）

### 深审第二十六轮（2026-08-01）：runtime-adapter / task-model / errors 通读（纯分析，零代码变更）

- [x] runtime-adapter.mjs 全文件定谳：一次性密封调用构造（`--tools ''`/空 MCP/disableAllHooks/无 memory/无 git instructions/临时 cwd 用后即焚/进程组监督）与 §2.2"sessions are not state"吻合；截断即 OUTPUT_TOO_LARGE fail-closed（截断 envelope 不可信）；auth stderr 识别、envelope 版本门、extractUsage 空值安全；outputSchema 缺省的 undefined 入 argv 边界会被 spawn 同步抛错兜住（fail-closed，内部 API 不设防）
- [x] task-model.mjs 全文件定谳：每轮独立密封调用、协议专用系统提示（无工具幻觉）、turnCapsFor 每轮 CLI 上限绑定任务余额（.toFixed(4) 序列化）、ModelTurnError 与 runTask 的 MODEL_INVOCATION_FAILED/可重试集闭环——与 §5.4 吻合
- [x] errors.mjs 全文件定谳：code→recommended_handler_action 全表双射、retryable 闭集（仅 QUEUE_FULL/QUEUE_TIMEOUT）、detail 字段白名单带类型校验、未知码 fail-closed do_not_retry——与 §13 稳定错误模型吻合

### 深审第二十七轮（2026-08-01）：server.mjs 全文件通读（纯分析，零代码变更）

- [x] 启动配置面定谳：integerConfig 全部环境数值有界、HOST_ID 白名单非法即抛（boot fail-closed）、invokedDirectly realpath 双判定
- [x] 请求面定谳：consult 管线顺序正确（schema→workspace→sources→**secret 扫描先于 capsule 构建**→尺寸界→adapter→结果校验）；工具列表按资格门动态暴露（§9/§16），R2 任务工具仅门 node:sqlite——run 时 modelFactory 无资格即 null → MODEL_UNAVAILABLE，创建/运行分离语义正确；重复活跃请求 ID 多点拒绝；INTERNAL_ERROR 客户端屏蔽但 stderr+bridge-error.log 双通道落盘（trace 教训的固化）；setup 成功发布后发 tools/list_changed 通知
- [x] 生命周期面定谳：notifications/cancelled → scheduler.cancel → run abort 通道；响应 commit 协议（writer 失败即 shutdown）；beginShutdown 单例 draining + deadline 强退 + ledger best-effort close

### 深审第二十八轮（2026-08-01）：createTask / continueTask 主体逐行通读（纯分析，零代码变更）

- [x] createTask 逐行定谳：server 字段先拒、protected/seed 路径校验、seed hash 先验后建（§6 step 6）、命令策略冻结+p 补丁档创建时资格门（§16）、写域相交检查跳过同身份重放（含 seed_set_hash 四元组）、clone 拒绝即 failed+证据（§4.1 documented 边）、身份冲突 TASK_CONFLICT——与 §4.2/§6/§8/§12.1 吻合
- [x] continueTask 六决策逐行定谳：feedback 结构化校验（summary 强制/hash 形状）、revision 五闸（server 字段/全 schema/身份五字段不可变/保护路径/写域相交）、命令重绑定走 LIVE 策略（§16 恢复语义）、resume 零残留门（-1 fail-closed）、retry 可重试集、approve/reject/approve_scope 各自 blocked_reason 绑定、request_changes 反馈强制规则（awaiting_review 必须反馈、blocked 可裸修订走预算路径）——与 §4.3/§4.4 吻合
- [x] 疑点排除：approve/reject/approve_scope/request_changes 的 transitionState 返回值未检（resume/retry 检了）——看似并发 CAS 漏检，实则 handler 全同步（node:sqlite 同步 + 无 await），单事件循环内状态检查与迁移之间不可能插入第二个请求；非缺陷，立档说明

### 深审第二十九轮（2026-08-01）：schema/task-protocol.mjs 全文件通读（纯分析，零代码变更）

- [x] 四个线形 schema 逐字段定谳：TaskSpec 全字段有界（预算绝对上限 turns≤1000/wall≤2h/cost≤$20/files≤32/patch≤1MiB）、model_policy 三元组（§2.1）、Action 六类型参数逐一有界（patch 绝对 1MiB 上限与预算双层）、Batch ≤32 + 批内 action_id 唯一 + task_id 一致、ResultBundle 全必填有界——与 §4.2/§5.3/§5.5/§11/§12 吻合
- [x] 语义校验器定谳：depends_on 去重+自环拒绝（跨任务环属 Codex DAG 职责 §10）、command_ids 仅 patch_test、seed 仅补丁档、criterion id 唯一、read 行窗有序、finish 覆盖必须引 artifact_hash 或 evidence_hash（§5.5）；未知 action 类型无验证器即 fail-closed；TASK_PROTOCOL_SCHEMA_HASH 绑定协议身份（§16）
- [x] 路径模式复核：RELATIVE/GLOB 拒绝绝对/`..`/控制字符（`\x7f` 无害）；反斜杠在 macOS 非分隔符不构成逃逸——第十四轮边界定谳维持

### 深审第三十轮（2026-08-01）：live canary 实机复验（第十九至二十八轮修复的总验收）

- [x] real Claude canary 复跑 **PASS**（证据 docs/evidence/real-claude-canary-2026-08-01-r3.json）：真实 sonnet 7 turns/4 actions/0 malformed/$0.16/130s，候选 patch 独立应用干净、复测通过、源工作区零变化——重放拒绝（19）、search 硬门（20）、补丁回滚（21）、控制点描述符（23）、KILL 升级（25）全部执行语义修复实机无回归

### 深审第三十一轮（2026-08-01）：turn-runner.mjs 端到端通读

- [x] 主循环逐行定谳：loop-top 顺序（abort→协作取消→四维预算→本次轮帽）、模型调用后即记账、await 期间落取消则整轮输出丢弃不执行、malformed 双阈值 3/6、批次重放先于 OCC 短路、sole-action 规则、动作 ID 预检（19 轮修复在案）、批次拒绝带 partial_results+checkpoint_unchanged、命令路径资格门+COMMAND_SCOPE_VIOLATION 终态、补丁控制点先阻断后落 pending、finish 强制覆盖+证据池绑定、提交段 checkpoint 逐动作穿线——与 §5.3/§5.4/§5.5/§7/§8 逐点吻合
- [x] commitApprovedPatch 逐行定谳：持久批次零信任（重校验/重规划/当前树下重放/当前 checkpoint 提交，漂移 fail-closed）、isTestFile 关闭恰因批准即决议——与 §4.3 批准语义吻合
- [x] 修一处反馈消息失真：sole-action 拒绝消息漏列 run_registered_command（规则实际覆盖四类，消息只列三类——live trace 证明这类消息是模型自纠的主要依据，失真即误导）

### 深审第三十二轮（2026-08-01）：task-ledger.mjs 端到端通读——生产 retry 路径死亡缺陷

- [x] **terminal_reason 列从未在生产失败路径落值——§4.4 retry 对真实任务全灭**：全部 4 个 `to:'failed'` 生产调用点（turn-runner×2、runTask ModelTurnError、clone 拒绝）只把原因写进 journal payload，而 retry 门读的是 `terminal_reason` 列——列恒为 NULL，真实 MODEL_INVOCATION_FAILED 任务 retry 必被拒（"terminal_reason null is not retryable"）。**测试为何绿：retry 测试用手工 `terminalReason:` 选项构造 failed 态——生产从未使用的载体，测试与生产脱节**。修复：transitionState 对 failed 接受列或 payload 双载体并镜像入列、无理由失败迁移 INVALID_TRANSITION fail-closed；clone 拒绝点补 terminal_reason: 'CLONE_REJECTED'；回归测试×2（生产 ModelTurnError 全路径：run→failed→列断言→retry→running；无理由失败拒绝；stash 验证可捕获）
- [x] 其余逐行定谳：身份四元组 ON CONFLICT + changes 检查、recordIdempotent 单事务 replay/conflict/stale、recordPatch/CommandAction 与 manifest 换入同事务（§7 step 9/§8）、journal 追加+checkpoint 推进单事务（§5.2）、verifyJournalChain 全链重推含 seq 连续性、sealSnapshot 幂等/冲突、reviseTaskSpec 修订号 CAS、lease 后置列——与 §5.1/§5.2/§12 吻合
- [x] 文件头 docstring 同步：boot 恢复旧表述"all non-terminal → interrupted"与第十二轮收窄语义不符，改为 running-only（第十三轮三处注释修复的漏网——第四处在本文件头部）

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
| 2026-07-31 | M4：Seatbelt sandbox 后端（deny-default SBPL、realpath 化、node 运行时最小放行）+ 5 个 hostile fixture 本机全部拒绝 + backend identity hash 资格门控（7 天过期）；475 项测试全绿 |
| 2026-07-31 | M5：Codex E2E 确定性集成测试——create→run→result→独立 clone 应用候选 patch→复测失败→request_changes 返工→复测通过→STALE_CHECKPOINT 版本漂移→cancel 幂等/终态→重启后 ledger/journal/checkpoint 兼容；476 项测试全绿；real Claude canary 与 real Codex trace 待实机 |
| 2026-07-31 | real Claude canary 实机执行（`scripts/canary-managed-task.mjs`）：第一轮暴露无状态注入缺陷（后续轮 prompt 只有裸结果，模型丢失任务上下文 request_scope）；修复后第二轮暴露 action contract 缺陷（apply_patch 参数形状/format 枚举未逐轮声明，3 次 malformed）；两处修复提交后 canary PASS——真实 sonnet 5 turns/3 actions/0 malformed/$0.11，候选 patch 应用+复测通过，证据入库 |
| 2026-07-31 | real Codex new-task trace 实机执行（`scripts/trace-codex-e2e.mjs`）：逐个攻破 codex exec MCP 审批门（auto-cancel → readOnlyHint + per-server approve）、资格绑定失效（源码变更 → 重发布）、内部错误可观测性（bridge-error.log）；最终 PASS——真实 Codex 自主完成全旅程，任务 awaiting_review、checkpoint 一致、复测通过、源工作区零变化。✅ 方案全部完成，按规则 3 暂停循环 |
| 2026-07-31 | 方案深审（代码 vs v3 文档逐节对照）：4 功能缺口（decide 终态/预算 blocked/reject 对称/model_policy 绑定）+ 4 部分偏差（blocked_reason、§18 实机化等）；用户批准 6 项修复清单，/loop 每小时监督恢复 |
| 2026-07-31 | 缺口 1-5 闭环：decide（0ac20dc）、预算 blocked+修订（859f2a9）、reject_test_modification（3023b08）、model_policy（ded5b96+236f569，含一次 typecheck 被管道掩盖的事故教训——必须用 grep -c "error TS" 验证）、blocked_reason 结构化（0e1f895）；486 项测试全绿 |
| 2026-07-31 | 缺口 6 §18 场景实机化：确定性集成测试走真实 Seatbelt 执行器（控制点阻断/批准、失败证据 checkpoint 绑定、返工通过、独立 clone 验证、decide accept 绑 artifact、目标漂移 Codex 侧 repair 任务、重启裁决可验证）；修复 fixture 命令 argv（node --test 需显式文件）；489 项测试全绿，提交 dbd97a4。6 项明确剩余任务全部完成，转入持续深审对比 |
| 2026-07-31 | 深审后续：A1 resume/retry 显式门禁 + 零残留证据（1b6ac7e）、A3 genesis 公式绑定（ef70ded）、A2 VERSION_DRIFT 漂移迁移 + 命令策略重绑定恢复（27eb45e）、B5 结构化 feedback（b8a690d）、C8 显式 TTL 清理 job（b0b333a）、方案文本修订 v3.1；505 项测试全绿（503 pass + 2 skip）|
| 2026-07-31 | 深审第三轮：§4.1 boot recovery 主动回收残留进程（4ce578d + v3.1 机制注记 f91dd8a，修复 zombie 存活误判）；§7–§12 复查零新偏差；507 项测试全绿。方案 v3.1 与实现逐节对齐，深审进入维护性巡检 |
| 2026-07-31 | 维护性巡检：补救浪潮后重跑 real Claude canary（af3ba66，证据 docs/evidence/real-claude-canary-2026-07-31.json）——生产路径 5 turns/3 actions/0 malformed/$0.11，候选应用+复测通过，源工作区零变化，实机确认无回归 |
| 2026-07-31 | 深审第四轮（实机 trace 驱动）：action_id 跨轮复用改 turn 反馈（b37aa64，修真实崩溃）；turn-trace.jsonl 旁路可观测性 + PATCH_CONTEXT_MISMATCH 行级反馈（26f3057）；real Codex trace 复跑 PASS——8/16 轮内含 2 次补丁拒绝自纠 + 1 次 ACTION_CONFLICT 自纠，turn-trace 证实反馈环闭环；再据 trace 把 PATCH_PARSE_ERROR 头部提示补强（77a3bc0），证据 docs/evidence/real-codex-trace-2026-07-31-r2.json |
| 2026-08-01 | 深审第五轮（数据模型/测试矩阵逐行核对）：§15 矩阵全类别有测试（SPECIAL_FILE_PRESENT 判定不可达纵深防御）；§13 载体注记补 TEST_RESULT_UNKNOWN/COMMAND_NOT_REGISTERED；§4.2 惰性 clone、§4.4 approve_scope 补入方案；ActionRecord 补 batch_id（75d2bd4）；**任务身份补 seed_set_hash 四元组 + 存量库表重建迁移（31832f7）**——修复同 key 换 seed 链误撞 TASK_CONFLICT 的 DAG 断点；§11 结果包字段全覆盖定谳；509 项测试全绿 |
| 2026-08-01 | 深审第六轮（§7/§16 复查 + 身份修复连锁）：create 时 patch_test 能力门 SANDBOX_UNAVAILABLE（8221003）；写域相交幂等跳过补 seed_set_hash 四元组；live canary PASS（10bc68a，生产库表重建迁移 + boot reaper 实机首跑验证，证据 real-claude-canary-2026-08-01.json）；514 项测试全绿 |
| 2026-08-01 | 深审第七轮（控制点绑定深挖）：approve/reject/approve_scope 三决策绑定各自 blocked_reason（8190a7f，陈旧 pending-patch 无法错解控制点）；懒重建 clone 重放 seed 链（95a5aa6）；action-gate read/search 深挖定谳无洞；515 项测试全绿 |
| 2026-08-01 | 深审第八轮（取消并发与预算执行面）：turn 边界协作式取消（842815d，跨取消 turn 输出丢弃、不再烧模型调用）；turnCapsFor 每轮 CLI 上限绑定任务余额（0e3c8a7）；516 项测试全绿 |
| 2026-08-01 | 深审第九轮（journal 全链审计）：verifyJournalChain 全链重推（def32a4，中间条目篡改可检出，trace 证据接 journal_chain）；turn 模型子进程环境白名单核对定谳无泄漏；516 项测试全绿 |
| 2026-08-01 | 深审第十轮（错误模型/数据模型/预算/GC）：§13 补 BUDGET_EXHAUSTED 载体注记；§12.3 移除孤儿字段 batch_type；§12.1/12.2 全对齐；lease 后置启用符合方案；预算计量信任链（CLI 计量 + 每轮余额上限）与 journal 事务一致性定谳；task-gc 防逃逸到位 |
| 2026-08-01 | 深审第十一轮（decide/result/档位/注入面）：**修复 taskResult 返工后绑定首轮 finish 的陈旧 summary/AC 缺陷（4afe3f4，回归测试 stash 验证可捕获）**；decide 双绑定与终态一次性逐行定谳；taskView 无泄漏；§9 档位双门一致；反馈注入面定谳；517 项测试全绿 |
| 2026-08-01 | 深审第十二轮（状态机边集/boot 恢复）：**修复 boot 恢复静默翻转全部非终态任务**——收窄为仅 running→interrupted 且逐条 boot_interrupted journal 落账（blocked 控制点上下文不再被重启抹掉）；§4.1 补三条运行期边 + 收窄注记；517 项测试全绿 |
| 2026-08-01 | 深审第十三轮（身份/漂移/注册面）：workspace_identity_hash 派生、genesis 公式、detectVersionDrift 三面、工具注册门全部定谳；boot recovery 三处陈旧注释与 §4.1 主文同步收窄语义；517 项测试全绿 |
| 2026-08-01 | 深审第十四轮（schema 边界/prompt 尺寸）：TaskSpec/Batch/Action 全部字段有界定谳（无 DoS 面）；路径模式拒绝绝对/`..`/控制字符；turn prompt 构成闭式有界（无随历史增长的注入项） |
| 2026-08-01 | 深审第十五轮（canonical JSON 基岩）：深排序/域分隔/标量拒绝全层定谳，往返稳定；journal undefined 通路 `?? null` 归一；**live canary 复跑 PASS**（real-claude-canary-2026-08-01-r2.json，5 turns/$0.10/0 malformed），第七至十五轮修复实机无回归 |
| 2026-08-01 | 深审第十六轮（修订路径/资格门）：revised_spec 五闸（server 字段拒绝/全 schema 重验/身份五字段不可变/保护路径/写域相交）+ 命令重绑定定谳；capability-gate TOCTOU 稳定读取与逐段绑定复核无回归 |
| 2026-08-01 | 深审第十七轮（turn 循环重读）：**修复命令执行时间逃墙钟预算（b389256，duration_ms 与模型时间同账借记，回归测试 stash 验证）**；turn 循环主体与 §5.3-5.5 逐点吻合；518 项测试全绿 |
| 2026-08-01 | 深审第十八轮（隔离工作区/实机总验收）：task-workspace 与候选补丁渲染定谳；**real Codex trace 复跑 PASS**（real-codex-trace-2026-08-01.json）——真实 Codex 全旅程、journal_chain 13 条目全链实机验证、源工作区零变化，第七至十八轮修复端到端无回归 |
| 2026-08-01 | 深审第十九轮（修复面回归审查）：**修复副作用命令动作同 payload 重放双执行**（执行前拒绝 ID 复用，§5.1 补纯度区分注记；回归测试 stash 验证）；批次级重放短路核实吻合；519 项测试全绿 |
| 2026-08-01 | 深审第二十轮（action-gate 通读）：**修复 search 授权旁路——逐文件判定误用模型自选 scopeGlobs，空字面前缀 read_paths（如 '*.ts'）下读面可任意扩权**（第七轮定谳的漏网维度）；ReDoS 护栏补量化交替组拒绝；520 项测试全绿 |
| 2026-08-01 | 深审第二十一轮（patch-transaction 通读）：**修复 phase-3 写期失败的新建文件残留**（被拒补丁内容可经下一次 git add -A 折进 candidate.patch，违反 §7 step 8；created 追踪含 rename 目标）；521 项测试全绿 |
| 2026-08-01 | 深审第二十二轮（command-runner 通读）：执行器主体定谳（固定 PATH/cwd 限域/进程组回收/超帽丢弃/全树前后哈希）；`.git/` 侦探盲点立档并补 §8 v3.1 注记（归属 Codex 策略评审）；521 项测试全绿 |
| 2026-08-01 | 深审第二十三轮（continueTask 全路径 + 控制点可观测性）：七类决策路径定谳；**修复 taskStatus 不暴露控制点描述符——重启后 Codex 无法得知待决内容**（control_point 有界描述符：pending 测试文件/请求 scope，回归测试×2 stash 验证）；523 项测试全绿 |
| 2026-08-01 | 深审第二十四轮（command-policy/sandbox-backend/runTask 通读）：command-policy 与 §8 逐条吻合、runTask 主体与 §4.3/§4.4/§16 吻合；sandbox-backend 修文档注释虚称 + 误清"冗余"被 bypass 静态守卫当场捕获（守卫有效性反向实证，恢复计算值写法）；523 项测试全绿 |
| 2026-08-01 | 深审第二十五轮（process-supervisor 通读）：supervisor 全文件定谳；**修复 command-runner 缺直子进程 TERM→grace→KILL 升级——抗 TERM 注册命令永久挂死 run**（第二十二轮定谳的误判面；stash 验证以 120s 挂死形式实证）；524 项测试全绿 |
| 2026-08-01 | 深审第二十六轮（runtime-adapter/task-model/errors 通读）：三面全文件定谳零缺口——密封调用构造与 §2.2 吻合、截断即 fail-closed、turnCapsFor 余额绑定闭环、错误注册表 code↔action 双射 + retryable 闭集；524 项测试全绿（纯分析轮） |
| 2026-08-01 | 深审第二十七轮（server.mjs 通读）：启动配置/请求管线/生命周期三面定谳零缺口——secret 扫描先于 capsule、资格门动态工具暴露、创建/运行分离语义、INTERNAL_ERROR 双通道落盘、取消与关闭路径闭环；524 项测试全绿（纯分析轮） |
| 2026-08-01 | 深审第二十八轮（createTask/continueTask 逐行通读）：六决策路径与 §4.3/§4.4 逐点吻合；transitionState 未检返回值疑点证伪（handler 全同步、单事件循环不可交错，非缺陷）；524 项测试全绿（纯分析轮） |
| 2026-08-01 | 深审第二十九轮（task-protocol schema 通读）：四线形全字段有界定谳、语义校验器与 §5.5/§10 吻合、路径模式边界维持第十四轮定谳；524 项测试全绿（纯分析轮） |
| 2026-08-01 | 深审第三十轮（live canary 复验）：真实 sonnet 7 turns/4 actions/0 malformed/$0.16，候选应用+复测通过、源工作区零变化（证据 real-claude-canary-2026-08-01-r3.json）——第十九至二十八轮执行语义修复实机无回归 |
| 2026-08-01 | 深审第三十一轮（turn-runner 端到端通读）：主循环与 commitApprovedPatch 逐行定谳；修 sole-action 拒绝消息漏列 run_registered_command 的反馈失真；524 项测试全绿 |
| 2026-08-01 | 深审第三十二轮（task-ledger 端到端通读）：**修复 terminal_reason 列生产路径恒 NULL——retry 门读列而生产只写 payload，§4.4 retry 对真实失败任务全灭**（测试用手工载体构造故全绿，测试与生产脱节）；failed 迁移双载体镜像 + 无理由 fail-closed；头部 docstring 同步 running-only；526 项测试全绿 |
