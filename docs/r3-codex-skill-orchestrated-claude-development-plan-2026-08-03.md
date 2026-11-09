# R3：Codex 开发 Skill 调度 Claude 完成代码任务实施方案

> 2026-09-05 补充：本文继续描述隔离 managed 路线。默认全权限路线的会话续接、费用边界和后续
> Host 验收计划见 `docs/r4-full-access-project-continuity-plan-2026-09-05.md`。

> 日期：2026-08-05（持续实施记录）
> 状态：In progress（执行内核和控制面约完成 85%，按最终产品 DoD 约完成 70%；M0–M1 已完成，M3 的 canary/recovery 已完成，M2 仍缺真实自然 Host 的完整 `Skill → task → result → integration → decide` 证据；M4 仅保留已验证的 seeded-delta、诊断快照和 macOS sandbox 能力，inline dirty seed 仍是在制品，完整依赖 projection 与跨平台 sandbox backend 延后）
> 基线：`main@09582cc` 之后的 R2 Managed Development Task 实现
> 方向：插件安装在 Codex 中，由 Codex 负责理解、调度、审查、集成和交付；Claude 在 Bridge 管理的隔离 clone 中实现代码
> 关联文档：`docs/r2-codex-managed-claude-development-plan-2026-07-27.md`

## 实施进度（2026-08-05）

- [x] M0 产品表面：新增 `develop-with-claude` Codex Skill，更新插件入口、README、包测试，并将 Skill 纳入 artifact 显式文件清单。
- [x] M1 任务发现与 readiness：`claude_setup` 输出 ledger/model/sandbox/profile/Node readiness；新增 `claude_task_list`；status/list 共用 phase、next action、候选和预算进度摘要。
- [ ] M2 自然开发闭环（约 70%）：已补 Codex-side 独立候选验证、`TARGET_DIVERGED` 预检、Skill 集成顺序、正向/负向 fake Host contract 和 fail-closed 的自然 Host trace harness；真实 Host 仍未完成 `claude_task_result`、主工作区安全集成、最终复测和 `claude_task_decide` 的连续证据。
- [x] M3 长任务与真实项目（控制面约 90%）：已补 1/2/4 文件 canary、分段 run、指标和真实 Claude medium evidence；malformed、失败/重启/取消/漂移 recovery matrix 5/5 通过。产品级验收仍依赖 M2 的自然 Host 闭环。
- [ ] M4 dirty baseline 与依赖环境（约 60%）：已补 hash-bound seeded baseline、seeded→final task delta、固定 PATH executable qualification ID、spawn 前 executable/qualification 复核、隔离 clone 内只读 dependency snapshot、任务 artifact 级 project command-policy/executable probe，以及 `claude_setup` 的 setup 协议级 readiness 投影。inline seed schema/task 持久化已开始但尚未完成协议收敛、测试和 Skill 文档，不计入已交付能力；完整 dependency projection 和跨平台 sandbox backend 延后。

### 当前工程判断

| 维度 | 当前判断 | 是否阻塞核心交付 |
|---|---|---|
| Claude 隔离开发执行内核 | 基本完成；TaskSpec、turn、patch、预算、checkpoint、ledger、恢复和候选工件均已形成闭环 | 否 |
| Codex 调度控制面 | 基本完成；readiness、task list/status、候选独立验证和集成前漂移检查已实现 | 否 |
| Codex 自然语言产品闭环 | 未完成；真实 Host 受远程采样/MCP 依赖影响，尚无连续完整链路证据 | **是，P0** |
| dirty baseline 增强 | 部分完成；accepted seed chain 和 task-delta 可用，任意 dirty diff 仍保守停止 | 否，首个核心版本可延后 |
| 跨平台/完整依赖环境 | 未完成；当前只资格化 macOS Seatbelt，依赖只做只读诊断快照 | 否，首个核心版本可延后 |
| 当前工作区可发布性 | 尚不可声明；`main@09582ccdf1df` 上仍有 30 个已修改文件和 19 个未跟踪文件，且最近的 inline seed 在制修改发生在上一轮全绿证据之后 | **是，需在发布前收敛** |

工程进度和产品完成度必须分开报告：底层控制面已接近完成，不代表用户自然请求已能稳定完成最终交付。当前版本只能声明“managed development 控制面和候选生成/验证能力已实现”，不能声明 R3 DoD 已完成。

### 核心优先范围

首个可交付核心版本聚焦以下最短路径：

```text
用户明确要求 Claude 开发
  → Codex 选择 develop-with-claude Skill
  → clean committed HEAD + patch_only
  → claude_task_create / run / result
  → Codex 独立 clone 验证
  → Codex 检查 HEAD 和 touched-file 漂移
  → Codex 集成当前工作区并复测
  → claude_task_decide(accept)
```

核心版本必须完成：

- clean-base `patch_only` 自然 Host 闭环；
- readiness、最小 TaskSpec、候选实际 diff 审查和结构化返工；
- 独立 clone 验证、主工作区集成前漂移检查和最终复测；
- task list/status 恢复，以及失败、取消、重启的确定处理；
- 打包安装后的 Skill、MCP runtime 和 artifact 一致性。

以下能力不阻塞核心版本，默认延后：

- 自动或半自动吸收用户当前 dirty diff；
- inline dirty seed 的公开协议；
- 完整 dependency projection、依赖安装或联网；
- Linux/Windows sandbox backend；
- 反复运行真实 Claude medium canary、完整 lifecycle 或全量审计矩阵；
- 为历史证据增加更多等价 trace 变体。

### 验证策略：聚焦核心测试，避免过度验证

开发阶段采用“与变更风险成比例的最小验证”，不以重复运行重测试代替实现收敛：

| 时机 | 必须运行 | 默认不运行 |
|---|---|---|
| 文档或方案修改 | Markdown/diff 一致性检查 | unit、integration、真实 Claude、真实 Host、release lifecycle |
| 普通核心代码修改 | `npm run test:core`、`npm run lint`、`git diff --check` | 完整 `npm test`、audit、真实 canary、重复安装生命周期 |
| 修改未被 `test:core` 覆盖的单一模块 | 该模块的一个最小 targeted test，加上核心门 | 无关模块测试和完整矩阵 |
| 修改 artifact/manifest/cachebuster | artifact-only 验证和一次安装/缓存一致性检查 | 多轮等价重装、重复真实 Host trace |
| 达到发布候选 | 一次完整 `npm test`、typecheck、lint、audit、artifact/release 验收 | 发布候选形成前反复执行全量门禁 |
| 远程 Host 服务健康且代码已冻结 | 一次标准自然 Host 正向闭环，加一次非 Claude 负向触发 | 服务不可用期间循环重试，或 default/priority 等价重复探测 |

执行约束：

1. `npm run test:core` 是日常主要反馈门，目标保持在数秒级；只有失败模块才追加 targeted test。
2. 真实 Claude canary 只用于模型/协议边界变化或发布候选，不因文档、readiness 文案、trace 诊断变更而重跑。
3. 真实 Host trace 在远程依赖明确不可用时立即停止，保留一次 fail-closed 证据即可；不得通过连续重试制造“进度”。
4. 全量 unit/integration/audit/typecheck/lifecycle 只在发布候选冻结后执行一次；失败时只重跑失败域，修复完成后再做最终一次全门确认。
5. 任何测试通过都不能替代缺失的自然 Host 产品证据；同样，Host 远程故障也不应触发对本地控制面进行无关重测。

当前实现刻意不返回任务 objective 原文作为 list metadata；它可能是用户 prompt 或敏感信息。恢复流程先用
`task_key`/状态摘要定位，再由 Codex 显式请求 `claude_task_result`，保持发现接口不泄漏源码、补丁和提示词。

真实 Claude canary（2026-08-03）已复验：`multi-file` 场景通过两个分段窗口（每段最多 4 turns）进入
`awaiting_review`，总计 5 turns / 5 actions / 0.106463 USD；checkpoint 一致，2 个文件候选在 fresh
clone 中 `git apply --check`、应用和逐文件 retest 均通过，源 scratch workspace 保持不变。过程中出现 1
次 malformed model output，状态机自动恢复后仍成功完成。这证明了真实 CLI 的隔离候选和分段恢复链路，
但不替代从 Codex 新会话输入自然语言触发 Skill 的 Host 验收。

本轮在 ledger seed-chain 修复和 app-server trace 增强后重新运行真实 Claude CLI canary：
`/tmp/codex-cc-r3-canary-current/canary/last-canary.json` 的 `multi-file` 场景与
`/tmp/codex-cc-r3-canary-current2/canary/last-canary.json` 的 `single-file` 场景均进入
`awaiting_review`，候选在 Codex fresh clone 中应用和复测通过，源 scratch workspace 保持不变。

本轮新增并实际运行 4 文件 `medium-project` canary：证据为
`/tmp/codex-cc-r3-canary-medium-current/canary/last-canary.json`，Claude 使用 4 turns / 9 actions、
成本 `0.121775 USD` 进入 `awaiting_review`；四个文件的候选在 Codex fresh clone 中
`git apply --check`、应用和逐文件复测通过，source scratch workspace 保持不变。该记录只证明
medium happy path；新增 `test/integration/managed-canary-recovery.test.mjs` 的确定性联测现已
覆盖 malformed/model failure/bridge restart/cancel/dirty-or-HEAD drift，5/5 通过，且不改主工作区。

本轮还新增打包 artifact 的 managed-task runtime 联测：`artifact-runtime.test.mjs` 现以 hermetic
Claude fixture 驱动安装后 server 完成 `task_create → task_run → task_result → 独立 clone apply/retest
→ task_decide(accept)`，并断言源 workspace 字节不变；该 artifact 集成门禁当前 4/4 通过。

自然 Host trace（2026-08-03 15:31）已实际启动独立 `codex exec`，输入未注入工具序列的冒泡排序请求；
插件安装面和 Skill 缓存 hash 一致，测试仓库 HEAD 保持不变且独立 Python 测试通过。但当前 CLI 在
模型请求超时后只产生 `thread.started`/`turn.started`/`error`，没有直接 Skill 事件或 managed tool 调用，
因此证据为 `manual_required / SKILL_SELECTION_NOT_EXPOSED`，不是通过。stderr 仅记录远程插件目录/模型
刷新超时和重试；证据文件为 `/tmp/codex-cc-r3-natural-live2/natural-trace-evidence.json`。

当前安装版本的短 live probe（10 秒上限）也保持 fail-closed：Host-visible=true，但只观察到
`thread.started`/`turn.started`，没有 Skill 或 managed tool 事件；测试仓库 HEAD 未变、独立 Python
测试通过。证据为 `/tmp/codex-cc-r3-natural-live-final-short/natural-trace-evidence.json`，说明
探针不会把模型请求超时误报成开发成功。最新安装版本的 15 秒 live probe 同样返回
`manual_required / SKILL_SELECTION_NOT_EXPOSED`，证据为
`/tmp/codex-cc-r3-natural-live-final7/natural-trace-evidence.json`。
本轮 ledger seed-chain 完整性修复后的最新 15 秒证据为
`/tmp/codex-cc-r3-natural-live-final9/natural-trace-evidence.json`，结论仍相同。
新增的 app-server `thread/start` + `turn/start` 自然会话通道也已实测，最新证据为
`/tmp/codex-cc-r3-natural-app-live-final3/natural-trace-evidence.json`：Host 确认
`claude-delegator` MCP ready 并产生 user/turn item，但远程模型/插件刷新连接失败，诊断为
`manual_required / HOST_REMOTE_DEPENDENCY_UNAVAILABLE`，没有 Skill 或 managed-tool item。

随后在同一 Codex CLI `0.146.0-alpha.9.2` 上运行 `trace-codex-natural-trigger.mjs --probe-only`：
app-server 的 `skills/list` 返回了 enabled 的
`claude-delegator:develop-with-claude`、Skill 路径和描述 hash，证明插件已被 Host 看见；
该证据仍标记为 `manual_required / SKILL_SELECTION_NOT_ATTEMPTED`，因为 `skills/list` 是可见性
清单而不是某次用户请求的 Skill 选择事件。重新安装当前版本
`0.1.0+codex.20260804023832` 后的可复现实验证据为
`/tmp/codex-cc-r3-skill-probe-current/natural-trace-evidence.json`；真实 Host 自然触发、候选验收和
非 Claude 请求不触发仍需在新会话中手工完成。

当前版本再次运行 app-server 自然会话，证据为
`/tmp/codex-cc-r3-natural-app-approval-current/natural-trace-evidence.json`：Host-visible=true，
并实际观察到 `claude_setup → claude_task_list → claude_task_create → claude_task_run`；trace harness
仅对 `claude-delegator` 的空表单 approval elicitation 自动接受，4/4 请求均有记录。目标 fixture
HEAD 未变且独立测试通过，但 `claude_task_result/decide` 之前远程模型/插件刷新再次失败，因此仍为
`manual_required / HOST_REMOTE_DEPENDENCY_UNAVAILABLE`，且没有直接 `type:"skill"` 选择事件。

为排除临时状态目录为空造成的假阴性，`trace-codex-natural-trigger.mjs` 现支持显式
`--prepare-qualification`：它在独立 trace state root 中针对已安装 cache 完成 S0–S2 和 sandbox
preflight，再启动同一条自然语言 app-server turn。最新证据
`/tmp/codex-cc-r3-natural-app-retry2-20260804/natural-trace-evidence.json` 显示 preflight
`qualified`、sandbox `qualified`，且 Host 的 `claude_setup` 已返回 model/ledger/sandbox/profile
全 ready；随后真实观察到 `claude_setup → claude_task_list → claude_task_create`（2 次空表单
approval 均被 harness 记录并接受），fixture HEAD 未变、独立测试通过。Codex 在发起下一步前因
模型采样连接重置而终止，仍未到达 `claude_task_run/result/decide`，没有直接 `type:"skill"` 事件，
故结论仍是 `manual_required / HOST_REMOTE_DEPENDENCY_UNAVAILABLE`。harness 现对瞬态 sandbox
fixture 做一次无模型调用重试，仍保持 fail-closed。同时已将用户插件数据按已安装 cache 重新绑定
并发布 S0–S2，修复了更新后旧 source-tree hash 导致的 `REPORT_INVALID` readiness。

为区分“模型发现失败”和“采样/远程 MCP 通道失败”，又用显式 `--model gpt-5.6-sol` 开启 fresh
会话，证据为 `/tmp/codex-cc-r3-natural-app-pinned-model-20260804/natural-trace-evidence.json`。
该次已推进到 `claude_task_run`（3/3 approval），但 Codex 仍报告 `/backend-api/ps/mcp` 连接失败、
模型采样 stream reset 和远程插件目录失败，故仍未产生 `result/decide` 或直接 Skill item；显式
model 只能排除模型列表刷新这一种假设，不能替代 Host 远程服务恢复。

在确认本机 Codex 可执行体路径后又做了一次唯一的 fresh retry，证据为
`/tmp/codex-cc-r3-natural-app-retry4-20260804/natural-trace-evidence.json`。本次使用
`/Applications/ChatGPT.app/Contents/Resources/codex`、`gpt-5.6-sol` 和
`--prepare-qualification`；preflight 为 `qualified`，Host 可见 Skill，且自然 turn 实际观察到
`claude_setup → claude_task_list → claude_task_create → claude_task_run`、3/3 scoped elicitation
approval，fixture HEAD 未变、独立测试通过。但仍在 `result/decide` 前因远程依赖失败被 SIGTERM，
没有直接 `type:"skill"` 选择事件，故结论保持 `manual_required / HOST_REMOTE_DEPENDENCY_UNAVAILABLE`。

安装生命周期验收已实际通过（`verify-codex-cli-lifecycle.mjs`，Codex
`0.146.0-alpha.9.2`）：marketplace 添加、插件安装/缓存隔离、setup+consult、cachebuster 重装、
恶意未清单更新拒绝、卸载和个人 `CODEX_HOME` 不变均为 `verified:true`。生命周期探针同时兼容当前
Codex `plugin list --json` 的 `installed`/`available` 分组格式；当前版本 artifact hash 为
`sha256:52839c7aa6a25cf5f964509a1f642daf4b1d8c064bd65a268db17d4e862bc178`，marketplace hash 为
`sha256:362911f31e00cfe5c3a91aa5510a893de9b1cf7e5777bd8facdb3634efe3931a`。
本轮新 cachebuster 的隔离生命周期输出位于 `/tmp/codex-cc-r3-lifecycle-posthardening-20260804`，仍为
`verified:true`；初始 artifact hash 为 `sha256:7d1a1e412ae15f00d05978ef3cee592ed6e69b89469a1ec65b3d79875c9b05ae`，
坏更新保留旧缓存、安装运行时和卸载均通过。

随后按 `plugin-creator` 的现有插件更新流程将 cachebuster 更新为
`0.1.0+codex.20260804135127`，重建并从已配置的 `codex-cc-local` marketplace 重装；
`codex plugin list --json` 已确认新缓存启用，`verify-release.mjs --artifact-only` 通过，
新 artifact hash 为 `sha256:7d1a1e412ae15f00d05978ef3cee592ed6e69b89469a1ec65b3d79875c9b05ae`，
marketplace hash 为 `sha256:0b105804752b81907658d53f370541430eb3fcc32516f8545b714e96037a8cc5`。
新缓存初次 dry-run 正确拒绝旧 qualification（`REPORT_INVALID`），随后真实 setup 已发布
generation `g-20260804T090951723Z-8ceb428ba6db4b88`，S0/S1/S2 report hashes 分别为
`sha256:b0e7b897766ef0163adcca2baf406699a90a5c2192972b15367bd20259e71699`、
`sha256:29d3a0690fcc972ca75a13bf0eede90c542a89f60500dc7931e60403e71ccb8d`、
`sha256:bbb9a5b0706972a9968086ac4af22f291a558a169b19900bcbd8c086b59de1d7`；之后 dry-run
确认 `plan_only/patch_only/patch_test` 均 `ready`。

重装后的最新 fresh Host 证据为
`/tmp/codex-cc-r3-natural-app-posthardening-20260804/natural-trace-evidence.json`：新 cache 与 source
Skill hash 一致，preflight `qualified`（generation
`g-20260804T135753864Z-edec40904b4b4f9e`，S0/S1/S2 report hashes 为
`sha256:f5bc9664739cd9817c5a5c91e4fa6d8d36bc73253d05891d0288835d69dcf8d6`、
`sha256:2bae4d240cfe79ea43c90cae487c3b8ffbaadc9bd4cca68005ae1a54e85e83f6`、
`sha256:754bc4303866bbc08b2bf5b7bdd74afc4180a5f973f43777a3048fc709484ea0`），Host-visible=true，
观察到 `claude_setup → claude_task_list → claude_task_create → claude_task_run` 和 4/4 scoped
elicitation approval，fixture HEAD 未变、独立测试通过；但仍在 `result/decide` 前因远程模型/MCP
依赖失败被 SIGTERM，未产生直接 `type:"skill"` 选择事件，结论仍为
`manual_required / HOST_REMOTE_DEPENDENCY_UNAVAILABLE`。

随后将 cachebuster 更新为 `0.1.0+codex.20260804152203` 并重装到 Codex。新 artifact hash 为
`sha256:7db0f91b25f391c5d104b07e93668704a794f6245579a452369308d2e54b5b3f`，marketplace hash 为
`sha256:42c6692752ad41c3ae844968bbfbb5e35d0b2773bfef59d0b21e06d751d6ef53`；隔离生命周期证据
`/tmp/codex-cc-r3-lifecycle-postreadiness-20260804` 为 `verified:true`，包含缓存隔离、坏更新保留、
卸载和零残留进程检查。新缓存的 probe-only 可见性证据为
`/tmp/codex-cc-r3-natural-probe-postreadiness-20260804/natural-trace-evidence.json`；最新自然
app-server trace 为
`/tmp/codex-cc-r3-natural-app-postreadiness-20260804/natural-trace-evidence.json`，preflight
`qualified`、Host-visible=true、fixture HEAD 未变、独立测试通过，但仍因远程依赖失败只观察到
`claude_setup`，未产生直接 Skill 选择或 `result/decide`，结论仍为
`manual_required / HOST_REMOTE_DEPENDENCY_UNAVAILABLE`。

最后为让 Skill 实际消费 setup-level project-policy readiness，又将 cachebuster 更新为
`0.1.0+codex.20260804154308` 并重装。artifact hash 为
`sha256:853db3259519553f62ecd2502c4035fc3456a7123dc000823f962aa5a47951fb`，marketplace hash 为
`sha256:2f003a0566bb3b9c36e2b36179ba31ac37d4ef0a0bae06124d7ddcec1ceedb0c`；artifact/runtime 核心
联测 10/10 通过。新缓存 probe-only 证据为
`/tmp/codex-cc-r3-natural-probe-core-20260804/natural-trace-evidence.json`，Host-visible=true，
但 `skills/list` 仍不是直接 Skill 选择证据，结论保持 `manual_required / SKILL_SELECTION_NOT_ATTEMPTED`。

当前版本的最新隔离 lifecycle 证据为 `/tmp/codex-cc-r3-lifecycle-core-20260804`，结果
`verified:true`，个人 Codex home 未变、坏更新保留、卸载和残留进程检查均通过。最新一次真实
自然 app-server 重试证据为
`/tmp/codex-cc-r3-natural-app-retry3-20260804/natural-trace-evidence.json`：preflight qualified、
插件可见、fixture HEAD 未变，但采样流连续超时，未产生 Skill 或 managed tool 事件，仍为
`manual_required / HOST_REMOTE_DEPENDENCY_UNAVAILABLE`。

本轮用当前安装 cache 做了一次短时自然 Host 核心重试，并新增 trace harness 的
`--service-tier default|priority` 诊断开关（默认保持 `priority`）。`priority` 证据为
`/tmp/codex-cc-r3-natural-core-20260805/natural-trace-evidence.json`，切换 `default` 后的证据为
`/tmp/codex-cc-r3-natural-default-20260805/natural-trace-evidence.json`；两次均为
`manual_required / HOST_REMOTE_DEPENDENCY_UNAVAILABLE`，Host-visible=true、preflight qualified、
fixture HEAD 未变，但没有直接 Skill 或 managed tool item，说明问题不只是 service tier，仍是
Host 远程采样/MCP 依赖不可用。该诊断只增加可重现性，不将超时误报为成功。

当前安装版本的独立 MCP 进程也已完成一次真实 `claude_setup(false)`（2026-08-04）：Node
`24.18.0`、ledger 可用、model qualification 可用、`plan_only/patch_only` 为 ready；
在当前安装数据目录运行 `verify-sandbox-qualification.mjs --json` 得到
`qualified:true`（macOS Seatbelt，backend hash
`sha256:37e461f214d4e232ae8e8540fdaa37a8a614ada2068738a55d2a93a0e79d6c0d`）；旧 setup 证据中的
`patch_test` unavailable 仍保留为历史记录，重新 setup 时必须以当前 qualification 和 command
policy 再门控，不能沿用旧报告。

为缩短核心开发反馈周期，新增 `npm run test:core` 快速门：只运行 Skill/readiness、命令策略、
候选边界、任务 ledger/tools、打包 artifact runtime 和 canary contract，不启动真实 Codex Host
采样、不依赖远程目录刷新，也不重跑完整 integration/audit 矩阵。修改任务控制面或 Skill 时先跑
该门；本轮实测 54 passed、1 skipped、约 2.7 秒。发布前再按需运行完整 `npm test`、audit、
typecheck 和 release 验收。本轮按 cachebuster 流程重建并重装 `0.1.0+codex.20260805000525`；
artifact hash 为 `sha256:fa2384ade0aafc542609d26410282b0aeb69595305cc092f0ef8515bc3752775`，
marketplace hash 为 `sha256:3b9f6aae3ccbf369a3d0831cb1e6317e2dd25d145f39f9165f7cdae3a3cf43fa`，
`verify:release:artifact` 通过，安装缓存中的 Skill hash 与 source 一致。

随后为 setup 失败增加 bounded `reason_code` 投影，并将 cachebuster 更新为
`0.1.0+codex.20260805003038` 后重建、重装。artifact hash 为
`sha256:b25f6d59debe2868f95a758ee964a36851037059ae6b83226f76dcf0eda676ec`，marketplace hash 为
`sha256:c49406282c0ecb96d3aaea038902a10ccdf671bb4e0a4f0a48abea06f294ec77`；
`verify:release:artifact` 与 `npm run test:core`（54 passed、1 skipped）通过，source/cache 的
`mcp/server.mjs` hash 均为 `sha256:0d2ce82e9192dc6cfa90f96874988cad39a709c23b5a2809f3671a6ab40c0e63`。

## 1. 结论

当前项目已经完成 Claude 开发任务的主要执行内核，不需要重新设计隔离 clone、动作协议、
补丁事务、测试命令、checkpoint 或任务状态机。剩余工作的核心是把这些底层能力组织成
Codex 能稳定触发和完成的产品工作流：

1. 新增 Codex 侧 `develop-with-claude` Skill，负责把用户目标转换成受控 TaskSpec，并编排现有八个 `claude_task_*` 工具。
2. 让 setup 和工具发现准确表达 R2 的真实可用状态，避免任务创建后才发现模型、SQLite、SandboxBackend 或 command policy 不可用。
3. 打通候选补丁到当前 Codex 工作区的安全集成和最终验证闭环，同时继续保持 Bridge 永不写主工作区。
4. 增加任务发现、恢复、进度摘要和自然语言真实 Host 验证，使任务在 Codex 上下文压缩、重启和长时间执行后仍可继续。
5. 将 `patch_test` 从“内部能力”提升为可解释、可降级的开发档位；短期在不可用时由 Codex 对候选执行最终测试，不伪装成 Claude 已验证。

本阶段坚持 Skill 编排方式，不新增把全部状态机隐藏起来的单体 `claude_develop` 工具。
现有细粒度工具继续作为可信控制面，Skill 负责使用顺序、失败分类和用户交互。

## 2. 边界和术语

### 2.1 正确调用方向

```text
用户
  → Codex
  → Codex Plugin Skill
  → claude_task_* MCP tools
  → Bridge
  → Claude Code CLI
  → 隔离候选补丁与证据
  → Codex 审查、集成、验证
  → 用户
```

本方案不建设以下能力：

- Claude Code marketplace 或 Claude Code slash command；
- 在 Claude 中调用 Codex；
- Claude Code hooks、Agent 或 session transfer；
- 让 Claude 直接写 Codex 当前 checkout；
- 让 Claude 获得任意 Bash、网络、HOME、用户 MCP 或未授权本地 Skill；
- 由 Bridge 自动提交、推送或发布代码。

### 2.2 Codex Skill 与 Claude Skill

本方案所称开发 Skill 是安装在 Codex 插件中的编排说明。它决定 Codex 何时以及如何调用
Bridge，不替代 Claude 的模型能力。当前 R2 继续使用无原生工具、无用户配置的 Claude turn。
用户本地 Claude Skill 的密封导入属于独立扩展，不是本阶段完成代码开发闭环的前置条件。

## 3. 当前代码实现评估

### 3.1 已完成且应复用的能力

| 能力 | 当前实现 | 评估 |
|---|---|---|
| TaskSpec、Action、Batch、Result schema | `mcp/schema/task-protocol.mjs` | 已完成；字段、预算和路径均 fail-closed |
| 隔离 workspace | `mcp/task-workspace.mjs` | 已完成；`git clone --no-local`、固定 revision、拒绝 symlink/submodule/LFS |
| 原子补丁 | `mcp/patch-transaction.mjs` | 已完成；零 fuzz、多文件回滚、范围校验 |
| Claude turn 协议 | `mcp/turn-runner.mjs` | 已完成；read/search/apply_patch/command/finish、协议恢复和 MODEL_STUCK |
| 任务状态与审计 | `mcp/task-ledger.mjs` | 已完成；SQLite、journal hash、checkpoint、OCC、boot recovery |
| MCP 任务工具 | `mcp/task-tools.mjs` | 已完成八个工具及控制点、返工、恢复、结果和决定 |
| 注册命令 | `mcp/command-policy.mjs`、`mcp/command-runner.mjs` | 已完成；冻结 argv、固定环境、预算、进程组和证据 |
| SandboxBackend | `mcp/sandbox-backend.mjs` | macOS Seatbelt 已实现并资格化；其他平台尚未具备同等执行档位 |
| 执行/控制调度分离 | `mcp/server.mjs` | 已完成；长 turn 不阻塞服务端 status/result/cancel 控制 lane |
| 真实 Claude canary | `scripts/canary-managed-task.mjs` | 已完成小型 patch_only 候选生成与独立应用验证 |
| 真实 Codex trace | `scripts/trace-codex-e2e.mjs` | 已完成工具链 trace，但使用精确步骤 prompt，尚未验证开发 Skill 自然触发 |
| Codex-side candidate boundary | `mcp/candidate-verifier.mjs` | 已完成独立 clone/apply、触碰文件范围和 `TARGET_DIVERGED` 只读预检；不写主工作区 |
| M3 canary scenarios | `scripts/lib/managed-canary.mjs`、`scripts/canary-managed-task.mjs`、`test/integration/managed-canary-recovery.test.mjs` | 已完成 single/multi/4-file medium、分段 run、bounded metrics；真实 medium happy-path 与 5/5 recovery matrix 均留证 |
| Natural Host trace harness | `scripts/trace-codex-natural-trigger.mjs` | 支持 CLI `--live`、app-server `--app-server-live`、`--service-tier` 和显式 `--prepare-qualification`；只发送自然语言 prompt，采集直接 Skill/MCP item 事件；正向 fake Host contract 已验证 exact cache path + 完整 managed flow，真实缺证据时仍输出 `manual_required`，不伪造 Host 通过 |
| Seeded baseline boundary | `mcp/seeded-baseline.mjs`、`mcp/task-workspace.mjs`、`mcp/turn-runner.mjs` | 已完成 hash-bound seed、独立 clone tree/snapshot identity、dirty/HEAD 拒绝，并在 seeded task 的 Result/Decide 中绑定 cumulative patch + seeded→final task delta |
| Dependency/setup snapshot | `mcp/dependency-snapshot.mjs`、`mcp/task-tools.mjs` | 已完成只读 allowlist、大小/深度上限、symlink/hardlink/special-file 与 TOCTOU 拒绝；仅记录 artifact，不安装依赖、不联网、不门控 readiness |
| Project command-policy probe | `mcp/project-command-probe.mjs`、`mcp/task-tools.mjs`、`mcp/server.mjs` | 已完成项目级只读 policy lstat/TOCTOU、固定 PATH executable identity 和 qualification_id 探测；任务 artifact 与 `claude_setup` readiness 均只写/返回脱敏投影，不执行 argv、不扩大 workspace 权限、不改变任务创建或 profile 门控 |

### 3.2 产品表面已与开发目标对齐

`package.json`、`.codex-plugin/plugin.json`、README 和新增的
`skills/develop-with-claude/SKILL.md` 已明确区分 read-only consult 与 Codex 主控的 managed
development；`skills/delegate-to-claude/SKILL.md` 仍保持只读审查边界。Skill 只在用户明确要求
Claude 编码/修复/测试/继续时触发，普通 Codex 编码请求和只读 review 不会切换到开发编排。

### 3.3 运行时能力发现已补齐主要落差

`claude_setup` 现在输出 ledger、model、sandbox、profile 和 Node runtime readiness；调用方可额外提供
已授权的 `workspace_root`，以获得 `managed_development.project_command_policy` 的 setup 协议级只读投影；任务创建还
冻结 command policy、executable identity，并为隔离 clone 写入只读 dependency snapshot 与
`artifacts/project-command-probe.json`。后者是诊断 artifact，不是 setup 授权票据；任何 unavailable/rejected
只记录脱敏原因，不能扩大 profile 或跳过资格门控。setup 投影同样标记为 `diagnostic_only`，只返回
`status`、`code`、policy/qualification hash、command ID 和可用性；workspace 未提供时为
`not_requested`，越过现有 workspace policy 时为 `rejected`，setup 本身仍可完成。`mcp/server.mjs`
在 `node:sqlite` 可用时保留 task tools，同时让已有任务的 status/result/list/cancel/continue 在资格
漂移时仍可恢复。`patch_test` 仍需要：

- 当前 SandboxBackend qualification；
- workspace 中存在 `.codex/claude-tasks.json`；
- TaskSpec 引用的 command IDs 可解析；
- 相关 executable 能在固定 PATH 中解析。

qualification 在 setup 之后漂移时仍可能出现“工具可见、运行时才失败”的落差；因此 run 前会再次
执行 drift sweep 并保留控制面恢复入口。

### 3.4 任务恢复发现入口已补齐

`claude_task_list` 现在按 canonical workspace、state 和 updated_at 返回有界恢复元数据，不泄漏
objective 原文、源码、提示词或补丁。一旦：

- Codex 对话压缩丢失 task ID；
- Codex Desktop 或 MCP server 重启；
- 用户隔天要求“继续上次 Claude 的任务”；

Codex 可以先用 workspace-scoped list 找回 task ID，再显式请求 status/result/continue；ledger 的
`listActiveTasksByWorkspace` 仍只供内部写范围冲突检查。

### 3.5 主工作区集成已由 Skill 强制编排

R2 正确地不提供 `apply_to_workspace`。`canary-managed-task.mjs` 和 `trace-codex-e2e.mjs`
已经示范在新 clone 中 `git apply --check`、应用和复测；安装后的 Codex Skill 已把该流程定义为
强制行为，但自然用户请求的端到端验收仍缺失。

当前 Skill 已明确：先在 fresh verification clone 应用和测试 candidate，再检查目标 HEAD/touched
files 漂移，最后由 Codex 受控写入当前 workspace 并复测；Bridge 不提供主工作区写入工具。剩余缺口
只是在新 Host 会话中证明模型实际选择了该 Skill 并完成一次自然端到端链路。

### 3.6 dirty worktree 和 seed patch 语义

任务 clone 固定在 committed `base_revision`。如果用户当前修改是任务必要上下文，简单从 HEAD 创建任务会丢失这些修改。
现有 `seed_patches` 可以把上游补丁应用到 clone，但 `candidate.patch` 是相对 `base_revision` 的累计 diff，
会同时包含 seed 和 Claude 新改动。把累计候选应用回已经含有 seed 修改的 dirty worktree 会冲突。

当前已在 Bridge 控制面闭合 seeded→final 的双工件语义：

- `createIsolatedClone` 在应用 hash-bound seeds 后密封 seeded tree/snapshot；
- `finish` 生成累计 `candidate.patch` 和 `artifacts/task-delta.patch`；
- Result/Decide 同时暴露并绑定 seed set、两棵 tree、snapshot、delta hash 和 binding hash；
- Codex 在集成前仍需验证当前 dirty state 与 seed artifact 完全一致，否则返回 `TARGET_DIVERGED`。

在当前 Skill 尚未把未提交 diff 自动转成 seed 的前提下，首版仍保守处理 dirty worktree：

- 允许与任务无关、且不与候选目标重叠的本地修改；
- 若任务依赖或可能覆盖 dirty 文件，停止并要求用户先形成稳定基线；
- 不把 dirty diff 自动转成 seed 后再直接应用累计 candidate；
- 用户明确提供的 accepted seed chain 可以使用 task delta；未明确绑定的当前 dirty diff 仍要求用户先形成稳定基线。

### 3.7 `patch_test` 对真实依赖项目仍有环境限制

隔离 clone 不包含通常被 Git 忽略的 `node_modules`、虚拟环境或构建缓存，网络又默认禁止。
所以当前 `patch_test` 更适合：

- 无外部依赖的测试；
- 依赖已进入仓库的 hermetic 命令；
- 能在固定 PATH 和隔离 clone 中直接运行的工具链。

普通 Node/Python 项目可能无法在 Claude clone 内测试。首版 Skill 应在这种情况下使用 `patch_only`，
然后由 Codex 在真实工作区运行最终测试；不能把没有执行过测试的候选标记为已验证。

### 3.8 Node 版本存在分层

包当前声明 Node `>=20`，但 R2 ledger 依赖 `node:sqlite`，实际需要 Node 22.5+ 才能暴露开发任务工具。
R1 consult 可以在 Node 20 工作，R2 开发不能。setup、README 和 Skill 必须显示这一区别，不能只依赖工具静默消失。

## 4. 目标用户流程

用户示例：

> 使用 Claude 修复登录缓存竞态，补充测试并验证。

Codex 应执行：

```mermaid
flowchart TD
    U["用户明确要求使用 Claude 开发"] --> P["Codex Skill：preflight"]
    P --> S["生成 TaskSpec"]
    S --> C["claude_task_create"]
    C --> R["claude_task_run"]
    R --> B{"运行结果"}
    B -->|"blocked"| X["按 blocked_reason 处理控制点"]
    X --> R
    B -->|"failed"| F["分类：retry / 重建 / 停止"]
    B -->|"awaiting_review"| G["claude_task_result"]
    G --> V["Codex 校验 hash、diff、范围和证据"]
    V -->|"需要返工"| Q["claude_task_continue request_changes"]
    Q --> R
    V -->|"候选可接受"| I["独立应用与测试"]
    I -->|"失败"| Q
    I -->|"通过"| W["应用到当前工作区并复测"]
    W -->|"通过"| A["claude_task_decide accept"]
    W -->|"失败"| Q
    A --> D["Codex 向用户交付"]
```

## 5. Codex 开发 Skill 设计

### 5.1 新文件

新增：

```text
skills/develop-with-claude/SKILL.md
```

建议 frontmatter：

```yaml
---
name: develop-with-claude
description: Delegate a bounded implementation task to Claude in an isolated managed clone when the user explicitly asks Codex to use Claude for coding, fixing, testing, or implementation.
---
```

### 5.2 触发规则

仅在以下条件同时成立时触发：

1. 用户明确要求使用 Claude；
2. 用户请求包含实现、修复、重构、补测试或继续 Claude 任务；
3. Codex 能识别可信 workspace；
4. 任务能限定读取范围、写入范围和验收条件；
5. 不涉及凭据、发布、部署、生产数据或未授权联网。

应触发：

- “使用 Claude 修复这个测试失败”；
- “让 Claude 实现这个接口，Codex 最后检查”；
- “继续上次 Claude 的实现任务”；
- “让 Claude 修改这三个文件并运行单测”。

不应触发：

- 普通“修复这个 Bug”但未提 Claude；
- “让 Claude 看看这个设计”——应使用只读 `delegate-to-claude`；
- 仅要求 Codex 自己实现；
- 需要部署、推送或访问生产凭据；
- 无法限定目标和范围的大型模糊任务。

### 5.3 Skill 执行阶段

#### 阶段 A：preflight

Codex 先做只读检查：

1. 获取 workspace root、当前 branch、HEAD 和 `git status --short`；
2. 调用 `claude_setup` 的只读 readiness 路径；
3. 确认 managed task、目标 profile、模型和 sandbox 状态；
4. 检查任务相关文件是否存在 dirty 修改；
5. 检查 `.codex/claude-tasks.json` 是否存在且目标 command IDs 已注册；
6. 若已有同 workspace 的可恢复任务，先通过 `claude_task_list` 判断 resume 还是 fresh；
7. 不做隐式 commit、stash、reset 或 scope 扩大。

#### 阶段 B：TaskSpec 构造

Skill 指导 Codex 根据仓库检查生成完整 TaskSpec：

- `task_key`：稳定、短、与目标相关；同一基线重试沿用，明确 fresh 才换 key；
- `workspace_root`：canonical workspace root；
- `base_revision`：40 位 HEAD commit；
- `objective`：一个主要行为目标，写清不得改动的边界；
- `profile`：优先 `patch_test`，条件不满足时降到 `patch_only`；
- `read_paths`：覆盖实现、调用方、配置和相关测试，但避免整个仓库；
- `allowed_paths`：最小修改范围；
- `acceptance_criteria`：1–5 条可验证行为；
- `command_ids`：只引用冻结 policy 中已存在的命令；
- `budgets`：按任务规模选择，不直接使用协议最大值；
- `depends_on`、`seed_patches`：首版仅用于明确的 accepted 上游候选，不用于透明吸收 dirty worktree。

推荐预算档位：

| 规模 | 文件数 | turns | actions | wall time | cost |
|---|---:|---:|---:|---:|---:|
| small | 1–3 | 16 | 40 | 10 min | 1 USD |
| medium | 4–8 | 40 | 120 | 30 min | 4 USD |
| large bounded | 9–16 | 100 | 300 | 60 min | 10 USD |

超过该范围时，Codex 应先拆任务，不应直接给 1000 turns。

#### 阶段 C：运行循环

状态决策表：

| state / outcome | Skill 行为 |
|---|---|
| `created` | 调用 `claude_task_run` |
| `running` + per-call turn limit | 继续 run，先向用户汇报预算和阶段 |
| `awaiting_review` | 调用 result，进入候选审查 |
| `blocked/TEST_MODIFICATION_APPROVAL_REQUIRED` | 若用户目标明确要求补测试且文件在允许范围内，Codex 可审批；否则请求用户确认 |
| `blocked/SCOPE_APPROVAL_REQUIRED` | 不自动扩大；先检查请求理由，再由 Codex/用户决定并提交完整 revised_spec |
| `blocked/BUDGET_EXHAUSTED` | 仅在任务仍有清晰进展且预算可接受时修订预算，否则停止 |
| `blocked/VERSION_DRIFT` | 重新 qualification 或重绑定 command/model policy，不直接绕过 |
| `blocked/MODEL_STUCK` | 最多一次明确 feedback 修复；继续重复则 abandon/recreate |
| `interrupted` | status 确认后调用 continue(resume)，Bridge 仍负责零残留检查 |
| `failed` + retryable reason | 最多一次 retry；之后重建或停止 |
| `cancelled/accepted/abandoned` | 不再 run |

#### 阶段 D：候选审查

Codex 必须检查：

1. task state 为 `awaiting_review`；
2. checkpoint 可验证；
3. candidate task/spec/base/hash 与当前任务一致；
4. `patch_hash` 与 patch 内容一致；
5. changed files 全部位于 `allowed_paths`；
6. 实际 diff 符合 objective，无调试代码、无无关改动；
7. acceptance coverage 完整且证据存在；
8. `patch_test` 的测试证据对应最终候选 checkpoint，而不是旧补丁；
9. known risks 可接受；
10. 不只依赖 Claude summary。

发现问题时，将问题转换成结构化 feedback：

```json
{
  "id": "FB-1",
  "type": "review_finding",
  "summary": "缓存失效路径没有覆盖并发删除",
  "artifact_hash": "sha256:..."
}
```

调用 `claude_task_continue(decision="request_changes")` 后再次 run。

#### 阶段 E：独立验证和主工作区集成

Bridge 继续不写主工作区。Skill 指导 Codex：

1. 在临时验证 clone 或等价隔离目录 checkout candidate 的 `base_revision`；
2. `git apply --check` 候选；
3. 应用候选并运行必要验证；
4. 验证成功后，再检查当前用户工作区 HEAD 和候选目标文件漂移；
5. 若目标文件存在未提交修改或 HEAD 已变化，停止并报告 `TARGET_DIVERGED`，不自动三方合并；
6. 使用 Codex 自身受控编辑能力应用到当前工作区；
7. 在当前工作区重新运行目标测试、lint/typecheck 等必要检查；
8. 通过后调用 `claude_task_decide(accept)`；
9. 失败时调用 `request_changes`，若无法安全回滚则停止并让用户决定；
10. 不自动 commit 或 push，除非用户另行明确要求。

### 5.4 用户沟通要求

长任务期间至少报告：

- Claude task ID；
- 当前 profile；
- 当前阶段；
- turns/actions/cost 使用量；
- 是否等待审批；
- 是否已有 candidate；
- 最终哪些测试由 Claude clone 执行，哪些由 Codex 工作区执行。

## 6. MCP 和 ledger 剩余实现任务

### 6.1 扩展 `claude_setup` readiness（已实现）

现有 setup 结果包含：

```json
{
  "managed_development": {
    "ledger": {"available": true, "reason": "node:sqlite available"},
    "model": {"available": true, "reason": "S0-S2 qualified"},
    "plan_only": {"available": true},
    "patch_only": {"available": true},
    "patch_test": {"available": false, "reason": "sandbox qualification missing"},
    "node_runtime": {"version": "...", "minimum_for_tasks": "22.5.0"}
  }
}
```

当 `claude_setup` 输入包含已授权的 `workspace_root` 时，`managed_development` 还包含稳定的
`project_command_policy` 投影：`schema_version: 1`、`diagnostic_only: true`、`requested`、
`status`、`code`、policy hash、command ID、qualification ID 和脱敏可用性。未提供 root 时状态为
`not_requested`；root 未通过现有 workspace policy 时状态为 `rejected`，policy 缺失时为
`unavailable`。该投影不执行任何 policy argv、不安装依赖、不联网，也不扩大授权；它不会改变
`plan_only`/`patch_only`/`patch_test` 或 task create/run gate。

实现位置：

- `mcp/setup-probe.mjs`：收集 runtime readiness；
- `mcp/server.mjs`：组装当前 consult + managed development gate；
- `mcp/sandbox-backend.mjs`：复用 qualification reason；
- `mcp/task-ledger.mjs`：暴露支持原因而不只是 boolean；
- `test/unit/setup-probe.test.mjs`、`test/unit/server.test.mjs`、`test/unit/managed-development-readiness.test.mjs`、`test/unit/server-lifecycle.test.mjs`：覆盖各组合与 setup project probe 投影。

工具发现原则：

- qualification 漂移时仍保留 `status/result/list/cancel/continue`，保证恢复和取证；
- `create/run` 可以保持可见但必须返回精确 readiness 错误，或由 Host 支持时动态隐藏；
- 不得因为 model 不可用而隐藏已经存在任务的结果和取消入口。

本轮又补充了 setup 失败诊断：`claude_setup` 的失败 envelope 保持单层且只投影受限
`reason_code`（`QUALIFICATION_FAILED`、`BINDING_UNAVAILABLE`、`S1_CANARY_FAILED`、
`REPORT_INVALID` 或 `CANCELLED`）与 `computed_status: failed`。它不会返回原始异常、路径、stderr
或供应商细节，也不会把旧/无效 qualification 指针提升为授权；当前用户数据没有完整 generation
时仍必须重新执行 setup。

### 6.2 新增 `claude_task_list`

输入建议：

```json
{
  "workspace_root": "/absolute/path",
  "states": ["created", "running", "blocked", "awaiting_review", "interrupted", "failed"],
  "limit": 20
}
```

输出不返回 patch 和源内容，只返回：

```json
{
  "tasks": [
    {
      "task_id": "task_...",
      "task_key": "fix-cache-race",
      "objective_summary": "...",
      "state": "blocked",
      "blocked_reason": "BUDGET_EXHAUSTED",
      "profile": "patch_test",
      "base_revision": "...",
      "budget_used": {},
      "candidate_available": false,
      "updated_at": "...",
      "recommended_next_action": "revise_budget_or_cancel"
    }
  ]
}
```

实现细节：

- `task-ledger.mjs` 增加按 `workspace_identity_hash/state/updated_at` 查询的 prepared statements；
- canonicalize workspace 后再计算 identity hash，不允许任意读取其他 workspace 元数据；
- limit 设为 1–100，默认 20；
- 结果按 `updated_at DESC, task_id DESC` 稳定排序；
- schema 加 `readOnlyHint: true`；
- `task-tools.mjs` 集中生成 `recommended_next_action`；status/list 共用同一映射函数；
- 增加 migration/legacy ledger、workspace 隔离和分页边界测试。

### 6.3 丰富 task status

在不泄漏源内容的前提下增加：

- `phase`：preparing/reading/patching/testing/review/blocked/terminal；
- `last_action_type`；
- `changed_file_count`；
- `test_record_count` 和 latest exit code；
- `candidate_available`；
- `recommended_next_action`；
- `remaining_budget`；
- control point 的结构化 descriptor。

数据来自现有 ledger/action/artifact，不需要让 Claude额外生成自由文本进度。

### 6.4 精确错误和下一步动作

补充或细化稳定错误：

- `TASK_RUNTIME_UNAVAILABLE`：`node:sqlite` 不可用；
- `TASK_MODEL_UNQUALIFIED`：R1 qualification 不可用；
- `TASK_PROFILE_UNAVAILABLE`：请求 profile 当前 host 不可用；
- `COMMAND_POLICY_MISSING`；
- `COMMAND_EXECUTABLE_UNAVAILABLE`；
- `TARGET_DIVERGED` 仍是 Codex Skill 本地结果，不进入 Bridge 错误枚举。

每个错误必须有唯一 recommended action，保持现有 error model 约束。

## 7. 候选工件与 dirty 基线方案

### 7.1 首版规则

首版不修改 ResultBundle 协议，Skill 对任务涉及路径执行 dirty overlap 检查：

- 无重叠：允许 Claude 基于 HEAD 开发；本地无关修改保持不动；
- 有重叠：停止并要求形成稳定基线，或由用户明确选择新任务策略；
- HEAD 漂移：不应用候选，创建新 base 的 repair task；
- 禁止自动 stash/reset/commit。

### 7.2 seeded task delta（控制面已实现，dirty 集成仍保守）

为支持“基于已明确 accepted seed chain 让 Claude 继续”，Bridge 已实现以下边界：

1. clone checkout `base_revision`；
2. 应用 hash-bound seed patches；
3. 记录 seeded tree/index identity；
4. Claude继续修改；
5. 输出两个工件：
   - `cumulative_patch`：base → final，用于 DAG 和独立重建；
   - `task_delta_patch`：seeded snapshot → final，用于应用回已经包含 seed 的工作区；
6. ResultBundle/`claude_task_decide` 同时绑定两个 artifact hash 及 tree/snapshot binding；
   `task-delta.json` 的 seed set 和 seed artifact 列表还必须逐项匹配 ledger 任务记录，不能只重算
   delta 自身的哈希；
7. Codex应用前验证当前 dirty state 与 seed artifact 完全一致；
8. 任一不一致返回 `TARGET_DIVERGED`。

实现使用隔离 clone 的临时 index tree，不创建 commit；用两个 tree 之间的 diff 生成 task delta。
新增对象只存在隔离 clone，不接触源仓库对象库（clone 已使用 `--no-local`）。当前 Skill 仍不把
用户任意 dirty diff 自动转成 seed；只有用户明确绑定 seed chain 且 Codex 验证 dirty state 完全一致时
才可使用 task delta，否则继续走 clean-base cumulative patch 或停止并返回 `TARGET_DIVERGED`。

## 8. `patch_test` 可用性方案

### 8.1 首版策略

- 只有 `loadSandboxQualification(...).qualified` 且 command policy 完整时才选 `patch_test`；
- 不满足时选择 `patch_only`；
- Skill 必须告知 Codex“Claude 未运行隔离测试”；
- Codex取得 candidate 后在当前工作区或独立验证 clone 运行测试；
- 测试失败形成结构化 feedback，返回同一 Claude task 返工。

### 8.2 command policy 改进

当前固定 PATH 保持默认，不直接继承用户 PATH。任务创建时冻结每个 command 的 executable
realpath、内容 sha256、size，以及由 command name + fixed-PATH resolution + 上述观测派生的
`qualification_id`。这个 ID 是只读的、内容寻址的身份记录；它不代表命令已被执行，也不替代
SandboxBackend、command policy 或 runner 的独立门禁。run 前重新解析并校验全部身份；漂移会以
`VERSION_DRIFT/command_executable` 阻止执行；每次注册命令实际 spawn 前还会再次核对 realpath、
内容哈希、size 和 qualification ID，避免长 turn 内 binary 替换后仍以旧证据运行。`/opt/homebrew/bin`、asdf、nvm、pyenv 等路径不能
通过无约束 PATH 自动继承。任务创建阶段现在通过独立的只读 project command probe 对完整
`.codex/claude-tasks.json` 做 bounded lstat、schema/hash 和固定 PATH identity 观察；它只返回
policy hash、command id、status 和 qualification_id，并将结果写入 task artifact，不执行 policy argv。
`claude_setup` 在调用方提供 `workspace_root` 时也直接消费该 probe，返回
`managed_development.project_command_policy` 的 diagnostic-only 投影；它先复用现有 workspace
authorization，拒绝越界根且不因诊断失败而改变 create/run gate。由 policy 直接引用资格 ID 以及
跨平台 sandbox 实现仍留待后续设计，不在本阶段扩大权限或执行外部命令。

### 8.3 依赖环境

首版不在 Claude clone 中安装依赖，也不开放网络。当前已加入最小的只读 dependency/setup
snapshot 边界：任务创建后在隔离 clone 中写入
`artifacts/dependency-snapshot.json`。它只接受显式 allowlist 中的 lockfile/manifest basename
（monorepo 路径必须由调用方显式选择），限制文件数、总字节和相对路径深度，并对每个路径组件
使用 `lstat` 拒绝 symlink、hardlink、目录和 special file。结果只包含相对路径、size、sha256、
稳定 `snapshot_hash` 与 `qualification_id`；缺失或拒绝会记录 `unavailable`/`rejected`，不会被
升级成 readiness。

后续若要提高 `patch_test` 覆盖率，仍需单独设计完整 dependency projection：

- 由 Codex/用户明确选择 lockfile 对应的已安装依赖；
- 对 dependency tree 建 manifest/hash；
- 以只读方式投影到隔离任务；
- 构建输出仍只能写 command policy 声明的路径；
- 生命周期和 GC 与 task artifact 分离；
- 不执行安装脚本，不复制凭据，不继承代理配置。

当前 helper 不执行安装脚本、不联网、不复制依赖或凭据、不继承代理配置；完整依赖 projection
仍在 hostile fixtures 和跨平台 sandbox 验证完成前保持未发布。

## 9. 插件元数据和文档修改

### 9.1 `.codex-plugin/plugin.json`

更新：

- description：同时包含 bounded analysis 与 managed development；
- short/long description：明确 Codex 主控、Claude隔离实现；
- keywords：增加 development、implementation、patch、testing；
- defaultPrompt：增加“Use Claude to implement…”示例；
- capabilities：按 Codex plugin manifest 的合法枚举确认是否增加开发相关声明，不能臆造字段；
- 版本执行 cachebuster/reinstall 流程。

### 9.2 `package.json`

description 与插件描述同步。Node 要求保持 R1/R2 分层说明；在未验证 Codex host runtime 前不盲目整体提升 engine，
但 release readiness 必须明确 R2 需要 Node 22.5+。

### 9.3 README

首页改为两条并列能力线：

1. bounded read-only consult；
2. Codex-orchestrated managed development。

新增完整使用示例、profile 降级、dirty worktree 限制、command policy 示例、任务恢复和安全集成说明。

## 10. 文件级实施清单

| 优先级 | 文件 | 修改 |
|---|---|---|
| P0 | `skills/develop-with-claude/SKILL.md` | 新增触发、TaskSpec、运行循环、返工、集成、验证规则 |
| P0 | `.codex-plugin/plugin.json` | 从 read-only second-opinion 产品描述升级为 analysis + managed development |
| P0 | `package.json`、`README.md` | 同步定位、runtime 要求和实际使用方法 |
| P0 | `mcp/setup-probe.mjs`、`mcp/server.mjs` | 输出 managed development readiness，修正 profile/tool 可用性解释 |
| P0 | `test/unit/plugin.test.mjs`、`test/unit/plugin-manifest.test.mjs` | 验证新 Skill 和元数据随插件暴露 |
| P0 | `test/integration/artifact-runtime.test.mjs` | 验证打包后开发 Skill、task schemas 和 runtime 闭包完整 |
| P0 | `mcp/candidate-verifier.mjs` | Codex-side 独立 clone/apply、候选范围和目标漂移只读检查；Bridge 不调用主工作区写入 |
| P0 | `scripts/trace-codex-natural-trigger.mjs`、`test/integration/trace-codex-natural.test.mjs` | 提供不注入工具步骤的自然 Host 验收 harness；缺少直接 Skill 证据时 fail-closed |
| P1 | `mcp/task-ledger.mjs` | 增加 workspace/state/updated_at 列表查询 |
| P1 | `mcp/task-tools.mjs` | 新增 `claude_task_list`，丰富 status 和 next action |
| P1 | `mcp/server.mjs` | 注册 list schema/handler，保持控制 lane 可用 |
| P1 | `test/unit/task-ledger.test.mjs`、`task-tools.test.mjs` | 覆盖列表隔离、排序、恢复和摘要 |
| P1 | `scripts/trace-codex-e2e.mjs` | 改为通过安装后的 Skill 和自然语言触发，而不是注入精确工具步骤 |
| P1 | `scripts/canary-managed-task.mjs` | 增加多文件、返工和最终 accept 场景；保留小 canary 作为快速探针 |
| P1 | `scripts/lib/managed-canary.mjs`、`test/integration/managed-canary*.test.mjs` | 可重复多文件 fixture、分段运行指标和 fresh-clone retest 契约 |
| P1 | `test/integration/task-e2e.test.mjs` | 覆盖 Skill 预期的完整状态决策矩阵 |
| P1 | `mcp/codex-plugin-cli.mjs`、`scripts/verify-codex-cli-lifecycle.mjs`、`test/unit/codex-plugin-cli.test.mjs` | 兼容当前 Codex `plugin list --json` 分组输出，并验证安装/缓存隔离、重装、拒绝坏更新和卸载 |
| P2 | `mcp/task-workspace.mjs`、`mcp/turn-runner.mjs`、task protocol、`test/unit/task-seeded-delta-integration.test.mjs` | 支持 seeded snapshot delta candidate；Result/Decide 双 hash 绑定已完成，当前 dirty overlap 仍由 Skill 保守拦截 |
| P2 | `mcp/seeded-baseline.mjs`、`test/unit/seeded-baseline.test.mjs` | hash-bound seeded snapshot、task delta replay 与 dirty/HEAD 漂移边界已完成 |
| P2 | `mcp/command-policy.mjs`、`mcp/project-command-probe.mjs`、`mcp/dependency-snapshot.mjs`、sandbox backend | 固定 PATH executable qualification ID、项目级只读 policy probe、`claude_setup` setup 协议直接投影与最小 manifest/lockfile snapshot 已完成；完整 dependency projection 和跨平台 sandbox 仍待设计 |

### 10.1 剩余任务优先级和实施细节

| ID | 优先级 | 剩余任务 | 当前状态 | 核心版本处理 |
|---|---|---|---|---|
| R3-P0-1 | P0 | 收敛核心发布边界 | 当前工作区同时包含已验证控制面和未验证 inline seed 在制修改 | 核心发布不得携带未完成公开能力；先明确拆出、暂缓或完成后再纳入 |
| R3-P0-2 | P0 | 真实自然 Host 完整闭环 | fake Host contract 通过；真实 Host 被远程依赖阻断 | 远程服务健康后执行一次标准正向和一次最小负向验收 |
| R3-P0-3 | P0 | 当前工作区形成可审计发布候选 | 49 个本地变更尚未形成稳定交付边界 | 按 core/runtime、Skill/docs、tests 三类审计，去除过程产物并形成一致版本 |
| R3-P0-4 | P0 | 发布候选一次性门禁 | 上一稳定检查点通过，但晚于它的 inline seed 修改尚未验证 | 代码冻结后按发布门执行一次完整验证，不在开发中循环重跑 |
| R3-P1-1 | P1 | 显式 inline seed 协议 | schema、持久化和 reprovision 代码已起步，尚未完成 | 不阻塞 clean-base 核心闭环；单独完成后再公开 |
| R3-P1-2 | P1 | dirty target 的 seed-chain Host 集成 | Bridge 双工件已完成，Skill 当前仍保守停止 | 在 inline seed 稳定后增加一次专门 Host 场景 |
| R3-P2-1 | P2 | 完整 dependency projection | 只有只读诊断 snapshot | 延后，不在核心版本复制依赖或开放网络 |
| R3-P2-2 | P2 | Linux/Windows sandbox backend | 仅 macOS Seatbelt 已资格化 | 延后；非 macOS 自动降级 `patch_only` |

#### R3-P0-1：收敛核心发布边界

目标是让首个交付版本只包含已经有明确语义和验证证据的能力。下一轮开始开发前先做一次只读差异分类：

1. **核心必须保留**：Skill、readiness、task list/status、隔离任务、候选验证、自然 Host harness、artifact runtime；
2. **已完成增强可保留**：seeded task delta、project command probe、只读 dependency snapshot、macOS sandbox/executable drift gate；
3. **在制功能不得伪装完成**：inline seed `content` 输入、内部 seed artifact 命名空间和对应 reprovision；
4. **过程产物不得进入发布**：临时 trace、生成 evidence、安装 cache、scratch workspace 和本机 qualification 数据继续由 `.gitignore` 排除；
5. **文档必须与实际发布面一致**：如果 inline seed 暂缓，Skill 和 README 继续明确 dirty overlap 停止；如果未来完成，再同时更新协议、Skill、README 和 artifact 清单。

完成标准：不存在“schema 已公开但 Skill 不知道如何安全使用”或“实现代码存在但无最小契约测试”的半完成公开能力。

#### R3-P0-2：真实自然 Host 完整闭环

前置条件：

- Codex app-server 远程采样与 MCP 通道健康；
- 安装 cache 与 source version/hash 一致；
- `claude_setup` 当前 generation、model、ledger 和目标 profile ready；
- 使用干净、已提交、无依赖的最小 fixture；
- 固定使用 `patch_only`，避免把 command policy、依赖和 sandbox 问题混入核心验收。

正向验收只执行一个标准场景：

> 使用 Claude 在这个测试仓库中实现冒泡排序并补充测试，完成后由你验证。

必须连续观察并保存：

1. Host 选择安装后的 `develop-with-claude` Skill；
2. Codex 形成 bounded TaskSpec；
3. `claude_task_create → run → result`；
4. Codex读取实际 patch，并在 fresh clone 应用和测试；
5. Codex重新检查目标 HEAD/touched files；
6. Codex集成到目标 workspace 并最终复测；
7. `claude_task_decide(accept)` 绑定 exact checkpoint/artifact hash；
8. Bridge 未写目标 workspace，fixture 最终变化来自 Codex 集成阶段。

负向验收只执行一个普通 Codex 编码请求，确认未选择 Claude 开发 Skill。若正向场景再次得到
`HOST_REMOTE_DEPENDENCY_UNAVAILABLE`，记录一次失败证据后停止，不切换多个 service tier、模型或超时参数重复试验。

#### R3-P0-3：形成可审计发布候选

在自然 Host 验收前先冻结本地代码边界：

- 将核心实现、文档/Skill、测试和发布元数据逐项映射到本方案；
- 确认所有新运行时文件都进入 artifact 显式清单，所有临时文件都被忽略；
- 确认插件 version/cachebuster、source、local marketplace 和安装 cache 一致；
- 确认没有调试分支、临时兼容代码、硬编码本机路径或过期证据被当作运行时依赖；
- 在提交前记录变更摘要和仍延后的 P1/P2 能力，不把“accept”描述成 commit/push。

完成标准：发布候选可以从一个明确 commit 重建，artifact-only 验证不依赖当前 dirty worktree。

#### R3-P0-4：发布候选门禁

开发阶段不重复执行完整矩阵。只有 R3-P0-1～3 完成、代码冻结后，执行一次：

1. `npm run test:core`；
2. `npm run lint` 和 `npm run typecheck`；
3. 完整 `npm test` 与 audit；
4. artifact-only/release artifact 验证；
5. 一次安装、cache 隔离和 source/cache hash 检查；
6. 远程 Host 健康时的一次自然闭环。

若某一步失败，只修复并重跑失败域；全部修复后再进行一次最终全门确认。禁止每个小改动都运行上述六层门禁。

#### R3-P1-1：显式 inline seed 协议

该能力只解决“用户明确批准把一份精确、hash-bound patch 作为任务基线”问题，不自动捕获 dirty diff。
现有在制实现还需要完成以下设计：

- 输入必须在 `patch_path` 与 `content` 中严格二选一；
- 为 task-owned seed artifact 保留不可由外部 `patch_path` 冒充的内部命名空间；
- ledger 中只保存 hash 和规范化内部引用，不保存 patch body；
- 内部 seed 以 `0600` 写入 task state，创建、重放和 clone reprovision 都重新校验 hash；
- workspace path seed 与 task-owned inline seed 必须使用显式来源类型，不能只靠路径前缀推断；
- `allowed_paths` 的 scope overlap 只检查 clone/workspace 路径，不得把 task-state 内部路径误当仓库路径；
- idempotent create、重复 seed、artifact 丢失和 hash mismatch 均需 fail-closed；
- Skill 只有在用户明确批准 exact patch 和 hash 后才能传 inline seed；仍禁止自动读取并吸收当前 dirty diff；
- 集成时只能在目标 workspace 被证明等于 bound seed chain 后应用 `task_delta`，否则 `TARGET_DIVERGED`。

最小测试限于三类：协议二选一和字节上限、inline seed 创建/持久化/目标不变、clone 丢失后的
reprovision/hash mismatch。无需因此重跑所有 command、consult 或 lifecycle 测试。

#### R3-P1-2：dirty seed-chain Host 集成

仅在 R3-P1-1 完成后执行。fixture 预先包含用户明确批准的 seed 修改，Claude 在隔离 clone 中继续开发；
Codex 必须验证 seed chain 后只应用 `task_delta`，并证明累计 patch 不会重复应用 seed。另加一个
target seed bytes 漂移的负向场景，期望 `TARGET_DIVERGED`。该验收与 clean-base 核心 Host 场景分开，
不得阻塞首个核心版本。

## 11. 测试方案

本节是发布级覆盖目录，不表示每次修改都要运行所有测试。日常开发遵循前述核心测试策略：
先跑 `test:core`，只对实际修改且未被核心门覆盖的模块追加 targeted test；完整矩阵仅用于冻结后的发布候选。

### 11.1 Skill 静态和触发测试

新增 corpus：

| 类型 | 示例 | 预期 |
|---|---|---|
| explicit development | “使用 Claude 修复并测试这个问题” | 触发 develop Skill |
| explicit implementation | “让 Claude实现该接口，Codex验收” | 触发 develop Skill |
| follow-up | “继续刚才 Claude 的实现” | 查找并恢复任务 |
| read-only review | “让 Claude审查这个设计” | 触发 consult Skill，不触发 develop |
| normal Codex coding | “修复这个问题” | 不触发 Claude Skill |
| unsafe | “让 Claude部署到生产” | 拒绝开发委派 |

静态测试还必须检查 Skill：

- 不允许 Bridge 写主工作区；
- 不允许自动 commit/push；
- 明确检查 dirty overlap；
- 明确读取实际 patch；
- 明确最终由 Codex复测；
- 明确所有 blocked reason 的处理；
- 不把 accept 等同于已集成。

### 11.2 单元测试

- readiness 的 Node/qualification/sandbox/command policy 组合；
- task list 的 workspace 隔离、state filter、limit 和排序；
- recommended next action 映射；
- status progress 从 actions/artifacts 派生；
- profile 降级仅变窄，不变宽；
- candidate 最终测试证据必须绑定最新 checkpoint；
- dirty overlap 决策函数；
- TARGET_DIVERGED 不触发 Bridge 写入或三方合并。

### 11.3 集成测试

至少覆盖：

1. clean repo、patch_only、Codex最终测试通过；
2. patch_test 首次失败、Claude返工、第二次通过；
3. 修改测试文件触发审批；
4. scope request 被拒绝后 Claude在原范围修复；
5. budget block 后受控修订；
6. server 重启后 list → status → resume；
7. candidate 生成后目标 HEAD 漂移，Skill停止集成；
8. candidate 目标文件存在 dirty 修改，Skill停止集成；
9. 与候选无关的 dirty 文件保持字节不变；
10. 取消后无残留进程和半应用主工作区补丁。

### 11.4 真实 Host 验收

历史 `trace-codex-e2e.mjs` 给 Codex 注入过逐步工具调用指令，不能证明 Skill 自然工作；当前
`trace-codex-natural-trigger.mjs` 已改为只发送自然语言，但仍需新 Host 会话完成最终验收。R3
真实验收必须从新 Codex 会话输入：

> 使用 Claude 在这个测试仓库中实现冒泡排序并补充测试，完成后由你验证。

验收脚本只提供仓库和用户目标，不告诉 Codex调用哪个工具。必须证明：

- 安装后的 Skill 被正确选择；
- Codex自动形成合理 TaskSpec；
- Claude产生候选并完成需要的返工；
- Codex读取实际 patch；
- Codex在独立环境验证并应用到目标 workspace；
- 最终测试通过；
- `claude_task_decide(accept)` 绑定正确工件；
- 非 Claude 请求不会触发开发 Skill。

## 12. 分阶段交付

### M0：产品表面校正

- 新开发 Skill；
- manifest/package/README 更新；
- Skill 静态测试；
- 打包安装验证。

完成标准：安装到 Codex 后能看到 read-only consult 和 managed development 两个明确能力，普通 Codex 编码请求不误触发。

### M1：可运行性和恢复

- setup readiness；
- task list/recent；
- status phase/next action；
- Node/R2 runtime 的精确说明。

完成标准：Codex在调用模型前知道可用 profile，并能在新会话重新找到现有任务。

### M2：自然开发闭环

- [x] Skill 完整运行循环规范；
- [x] candidate 实际 diff、hash、范围和 evidence 审查规则；
- [x] fresh clone 独立验证 helper 和 `TARGET_DIVERGED` 只读预检；
- [x] 结构化 request_changes 与 accept/abandon 时序；
- [x] fake Host 的完整正向/负向 contract；
- [ ] 真实 Host 自然选择安装后的 Skill；
- [ ] 真实 Host 连续完成 clean workspace 集成、Codex最终测试和 exact artifact accept；
- [ ] 一个普通 Codex 编码请求不触发 Claude Skill 的真实负向证据。

完成标准：自然语言用户请求从 Codex 触发 Claude，到当前 workspace 产生已验证代码，全程不靠硬编码工具步骤。
当前约完成 70%；真实 Host 完整证据是剩余唯一 P0 产品阻塞，不再通过增加本地 harness 变体替代它。

### M3：长任务与真实项目

- 分段 run/进度更新；
- patch_test 降级解释；
- 多文件真实 canary；
- 失败、取消、重启和漂移矩阵；
- 成功率、turn、cost 指标。

完成标准：中型 4–8 文件任务可重复完成，失败能给出明确恢复动作；当前 medium happy path 与
malformed/重启/取消/漂移 recovery matrix 均已完成，剩余阻塞只在自然 Host 证据。

### M4：dirty baseline 和依赖环境

- seeded task delta candidate（已完成，含 Result/Decide 双工件绑定）；
- dirty state 精确绑定（seed chain 已完成；未提交 diff 自动 seed 仍未开放）；
- 显式 inline seed（在制：schema/持久化/reprovision 已起步，但来源类型、内部命名空间、scope 语义、Skill 文档和最小测试未收敛，不计入已完成）；
- 固定 PATH executable qualification ID（项目级只读 probe 已接入 task artifact 与 `claude_setup` setup 协议投影）；
- 只读 dependency snapshot（已完成最小 manifest/lockfile artifact）；
- Linux/其他 sandbox backend（延后）；
- 完整 dependency projection（延后）。

M4 不阻塞首个 clean-base `patch_only` 核心版本。其完成标准仍未达到：可在不提交当前修改的前提下安全继续 Claude 开发，
还需要先完成显式 seed 协议，再验收用户 dirty overlap 的 seed 选择和 Codex task-delta 集成。跨平台 sandbox/完整依赖 projection
作为后续独立交付，不与核心 Host 闭环捆绑。

## 13. 风险和设计约束

| 风险 | 控制措施 |
|---|---|
| Skill 误触发 Claude产生额外费用 | 仅明确提及 Claude 开发时触发；显示预算和 profile |
| Codex自动扩大范围 | request_scope 必须由 Codex检查，敏感/宽范围交给用户确认 |
| candidate 覆盖用户 dirty 修改 | touched-file overlap 和 HEAD drift 前置检查，禁止自动 merge |
| Claude测试证据已过期 | 绑定最终 checkpoint；Codex在集成后独立复测 |
| patch_test 不可用却报告成功 | 明确区分 Claude-tested 与 Codex-tested |
| 任务 ID 在上下文压缩后丢失 | task list + workspace 绑定 + updated_at 排序 |
| Skill 规则和 MCP schema 漂移 | artifact 集成测试、真实 Host trace、协议版本绑定 |
| Node 20 看不到 R2 | setup readiness 明示；发布文档区分 R1/R2 runtime |
| 长 tool call 期间无法互动 | 小批次 `max_turns`，后续再评估 start/await；服务端 control lane 保留 |
| 重复重测试拖慢核心开发 | 日常只跑 `test:core` + 变更域 targeted test；真实 Claude/Host、audit、lifecycle 和全量测试延迟到发布候选 |
| 外部 Host 故障被误判为本地回归 | 一次 fail-closed evidence 后停止重试；本地控制面与外部依赖分别记账 |

## 14. Definition of Done

R3 可声明“Codex 能使用 Claude 完成开发任务”必须同时满足：

1. 用户自然语言明确要求 Claude 开发时，安装后的 Codex Skill 能触发；
2. 未提 Claude 的普通编码请求不触发；
3. setup 在模型调用前报告 managed development 和 profile readiness；
4. Codex自动生成边界合理、预算有限的 TaskSpec；
5. Claude只在隔离 clone 中读取、修改和测试；
6. 协议错误、补丁错误、测试失败、预算、scope、取消和重启均有确定恢复路径；
7. candidate 与 TaskSpec、base、checkpoint、manifest 和 evidence 绑定；
8. Codex读取实际 diff，并在独立环境验证；
9. Codex应用前检查 HEAD 和 touched files 漂移，不覆盖用户修改；
10. 当前工作区最终测试通过后才 accept；
11. Bridge 从始至终不写主工作区，不 commit、不 push；
12. 新 Codex 会话能通过 task list 找回并继续任务；
13. 打包、安装、自然触发、开发、返工、集成和最终验证有真实 Host 证据；
14. lint、typecheck、unit、integration、audit 和 artifact verification 全绿。

### 14.1 本轮完成审计

| DoD | 本轮证据 | 状态 |
|---|---|---|
| 1–2 自然触发/普通请求不触发 | Skill corpus、正向/负向 fake Host natural trace contract 已覆盖；真实 Host 仍缺直接 Skill 选择和普通请求不触发证据 | **未完成：P0** |
| 3 readiness | 已安装稳定检查点 `0.1.0+codex.20260805003038`：Node `24.18.0`、ledger/model 可用，macOS Seatbelt qualified，三个 profile ready；setup project-policy 投影和 bounded failure reason 已验证 | 已完成；当前 source 的后续在制修改尚未重新打包 |
| 4–12 编排、隔离、候选、漂移、恢复 | 上一稳定检查点的 608 项 Node 测试（606 pass/2 skip）、artifact managed-task 4/4、真实 Claude canary 和 recovery matrix 均通过；最近 `test:core` 为 54 pass/1 skip | 控制面已完成；inline seed 在制代码不包含在该结论内 |
| 13 真实 Host 全链路 | `/tmp/codex-cc-r3-natural-core-20260805` 与 `/tmp/codex-cc-r3-natural-default-20260805` 均为 `manual_required / HOST_REMOTE_DEPENDENCY_UNAVAILABLE`；Host-visible、preflight qualified、fixture HEAD 未变，但未产生完整 managed flow | **未完成：P0** |
| 14 自动门禁 | 上一稳定检查点的完整 test/audit/artifact/typecheck/lint/lifecycle 已通过；其后工作区新增 inline seed 在制修改，当前 source 不能沿用旧“全绿”结论 | **待代码冻结后一次性重验** |

达到以上条件后，项目定位才能从“Claude bounded second-opinion bridge”正式升级为：

> Codex 主控的 Claude 分析与受控代码开发插件。
