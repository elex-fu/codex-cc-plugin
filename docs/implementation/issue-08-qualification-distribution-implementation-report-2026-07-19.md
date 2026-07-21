# 问题 08 实施与复核报告：资格、分发和安装缓存闭环

> 日期：2026-07-19  
> 范围：仅 `codex-cc-plugin`  
> 结论：自动化实现完成，真实 Host 资格与资格证据深化未完成

## 1. 结论

问题 08 的代码工作已覆盖 plugin descriptor、artifact descriptor v3、marketplace、状态目录、S0→S2 原子发布、Codex CLI 0.132 适配、真实隔离安装缓存生命周期、S3 报告边界和 release-readiness 计算。安装缓存中的 MCP server 可以完成 setup，并能从缓存目录之外的显式用户项目读取密封 source 后执行 consult。

但问题 08 不能整体标记为“正式发布已完成”：

1. 没有来自真实新 Codex 任务的 skill trigger/non-trigger trace，S3 必须保持 `provisional`；
2. Host trace 当前只有无密钥内容 hash，能证明内容未变，不能独立证明事件确实由 Host 产生；
3. `qualification-runner` 的部分 S0/S1/S2 evidence 是摘要或常量声明，没有执行深化设计规定的完整故障矩阵；
4. ESLint 未列入 devDependencies，`npm run lint` 当前通过的是项目内 fallback，不是完整 ESLint 门禁。

因此准确状态是：

- R1 runtime / artifact / CLI-cache 自动化候选：通过；
- R1 原方案完整资格证据：未通过；
- R1 对外 release-ready：否；
- S4 以后能力：未在问题 08 中提前开放。

## 2. TDD 实施结果

### 2.1 T08-1 Plugin descriptor

已完成：

- `.codex-plugin/plugin.json` 使用现行可接受字段；
- 补齐 author、interface 和 defaultPrompt；
- component 路径保持相对、存在且受 containment 检查；
- 删除不受 ingestion contract 接受的顶层 runtime requirements；
- plugin-creator validator 实际通过。

验证：

```text
Plugin validation passed: /Users/wuzhou/play/codex-cc-plugin
```

### 2.2 T08-2 Artifact descriptor v3

已完成：

- artifact manifest 单独绑定完整 plugin descriptor hash；
- artifact hash 绑定 schema、descriptor 和逐文件内容；
- descriptor 声明与打包的 `plugin.json` 不一致时拒绝；
- 缺文件、重复路径、路径穿越、symlink 和内容变化均 fail closed；
- 相同输入生成 byte-identical artifact。

主要实现：

- `mcp/plugin-manifest.mjs`
- `scripts/lib/plugin-artifact.mjs`
- `scripts/package-plugin.mjs`
- `test/unit/plugin-manifest.test.mjs`
- `test/integration/artifact-runtime.test.mjs`

### 2.3 T08-3 Marketplace contract 与 staging

已完成：

- marketplace schema、identity、source containment 和 policy 校验；
- catalog hash 绑定解析后的 artifact identity；
- 空 staging 中只放验证后的 plugin payload；
- 连续构建可重复；
- 本机 Codex CLI 通过 marketplace add/list/remove 使用生成目录。

主要实现：

- `mcp/plugin-marketplace.mjs`
- `scripts/build-local-marketplace.mjs`
- `test/unit/plugin-marketplace.test.mjs`
- `test/integration/local-marketplace.test.mjs`

### 2.4 T08-4 Runtime state 与 S0→S2 原子资格链

已完成的机制：

- runtime state 与安装 artifact 分离；
- root 优先级为显式 reports root、plugin data、隔离 `CODEX_HOME`、home fallback；
- qualification 使用 transaction、不可变 generation 和单一 `current.json` 指针；
- 文件与目录采用 containment、no-symlink、stable metadata 和 hash 校验；
- S0/S1/S2 只在整条链 evaluator-qualified 且 binding 未漂移时发布；
- 失败或取消删除 transaction，保留上一个 current generation；
- `claude_setup` 默认 dry-run，不产生模型调用；显式 `dry_run=false` 最多进行两个有预算的模型阶段；
- gate 每次 list/call 前重新计算当前 code、lockfile、Claude executable、surface 和 source policy bindings。

主要实现：

- `mcp/runtime-state.mjs`
- `mcp/qualification-store.mjs`
- `mcp/qualification-runner.mjs`
- `mcp/capability-bindings.mjs`
- `mcp/capability-gate.mjs`
- `mcp/server.mjs`

保留问题：资格报告结构和原子性已经可靠，但部分 evidence 的“采集动作”仍不够强，详见第 5 节。

### 2.5 T08-5 Isolated Codex CLI 0.132 cache lifecycle

已完成真实 CLI 自动化：

1. 使用临时 `CODEX_HOME`，不改个人 `~/.codex`；
2. 探测 0.132 legacy surface，不向它发送未声明的 `--json`；
3. 真实执行 marketplace add、plugin add、list；
4. 交叉校验 installed cache containment、descriptor、embedded manifest 和逐文件 bytes；
5. 从 cache copy 启动 MCP，执行 initialize、list、full setup、consult 和 clean EOF；
6. 修改 marketplace source，证明已安装 cache 不变化；
7. 使用单一 cachebuster 重装，证明 cache identity 变化；
8. 注入未进入 manifest 的坏更新，证明 verifier 拒绝且现有 cache 不变化；
9. clean shutdown 后执行 plugin remove 和 marketplace remove，并验证 cache 消失；
10. 对比个人 config hash，确认测试没有触碰个人 Codex home。

本轮新增的关键回归：MCP 仍从 plugin cache 目录启动，但 consult 的 `workspace_root` 指向 cache 外的 `User Project 空格`，并真实读取其中的 `README.md`。fixture 会在 source 未进入 capsule 时以非零状态退出，因此不是空 source 假通过。

主要实现：

- `mcp/codex-plugin-cli.mjs`
- `scripts/verify-codex-cli-lifecycle.mjs`
- `test/integration/codex-cli-lifecycle.test.mjs`

### 2.6 T08-6 S3 evidence 与 Host 边界

已完成：

- CLI cache automation 只填充自身实际观测项；
- 没有 Host trace 时，trigger 和 Host matrix required checks 为 skipped，S3 自然为 provisional；
- trace schema 拒绝原始 transcript、绝对路径、未知 Host、未知 version、额外字段和 artifact mismatch；
- S3 绑定精确 S2 dependency、plugin artifact、marketplace、Host identity 和 lifecycle hash；
- CLI 自动化证据不能继承为 Desktop/new-task 资格。

主要实现：

- `mcp/host-qualification-trace.mjs`
- `mcp/s3-report.mjs`
- `scripts/verify-s3.mjs`
- `test/unit/host-qualification-trace.test.mjs`
- `test/unit/s3-report.test.mjs`

### 2.7 T08-7 Release readiness

已完成一个 fail-closed 的纯策略计算器：

- 任一声明失败的自动门禁使分类为 `failed`；
- 自动门禁都通过、但无 qualified S3 + Host trace 时只能为 `conditional`；
- 只有完整输入才可能得到 `ready`；
- caller 不能直接传 `release_ready=true`。

但它接收的自动门禁结果仍是调用方提供的枚举，而不是自行执行并绑定命令证据。因此它是“汇总规则”，不是可信 release orchestrator。

### 2.8 T08-8 安装后工作区授权修复

本轮真实场景复核发现：旧实现把未设置 `ALLOWED_WORKSPACE_ROOTS` 时的允许根默认为 `process.cwd()`。plugin 的 `.mcp.json` 使用 `cwd: "."`，安装后该 cwd 是 plugin cache；实际用户项目会被拒绝。此前 cache lifecycle 以 cache 本身作为 workspace，未发现此问题。

采用以下策略修复：

- 未配置环境变量：`request_scoped_explicit_v1`；
- 只接受调用参数中显式的绝对、存在、可 canonicalize 的目录；
- source 仍必须是该目录内明确列出的相对路径，不开放目录枚举或 Claude 直接文件工具；
- 当前调用只把该 canonical workspace 传给 source resolver，遵循最小权限；
- S2 资格绑定策略版本和模式，不绑定 plugin 启动 cwd 或某一个用户项目；
- 配置 `ALLOWED_WORKSPACE_ROOTS` 时使用 `configured_roots_v1`，canonicalize 后严格执行管理员白名单；
- 两种模式都拒绝 relative、dot-dot、不可访问和非目录 workspace。

主要实现：

- `mcp/workspace-policy.mjs`
- `mcp/server.mjs`
- `mcp/capability-bindings.mjs`
- `mcp/capability-gate.mjs`
- `mcp/qualification-runner.mjs`
- `test/unit/workspace-policy.test.mjs`
- `test/unit/server.test.mjs`
- `scripts/verify-codex-cli-lifecycle.mjs`

该默认模式依赖 Host 对 MCP tool arguments 的用户可见授权边界。共享或不受信 workspace 应设置严格 `ALLOWED_WORKSPACE_ROOTS`；当前 source protection 仍是 `best_effort_trusted-v1`，不应扩大宣传为 hostile-workspace native containment。

## 3. 最终自动验证

2026-07-19 本机结果：

| 门禁 | 结果 |
|---|---:|
| `npm test` | 308 passed / 0 failed / 0 skipped |
| `npm run test:audit` | 26 passed / 0 failed |
| `npm run verify:artifact` | 3 passed / 0 failed |
| `npm run typecheck` | passed |
| `npm run lint` | fallback passed；ESLint 未安装 |
| plugin-creator validator | passed |
| real Codex CLI lifecycle | passed，Codex 0.132.0，真实 install/cache/update/remove |
| cache 外 workspace source | passed |
| personal `~/.codex` untouched | passed |

测试是在 Node `v23.11.0`、macOS arm64 上运行。`package.json` 声明 Node `>=20`，但本轮没有 Node 20/22 运行矩阵。

## 4. 已达到的能力

目前可以客观声明：

1. 插件 artifact 和 marketplace 可以确定性构建并被 Codex CLI 0.132 安装；
2. 安装 cache 与 marketplace source 相互隔离；
3. MCP server 能完成规范化 initialize、tools、取消、背压和关闭；
4. 显式 full setup 可以在同一 server 进程内生成原子 S0→S2 chain，并在重新 list 后开放 consult；
5. consult 是一次性、无工具、临时 cwd、白名单 env、有限输出、结构化结果的 sealed-context 调用；
6. source、capsule、result、process tree、artifact 和 report 的大量负向边界已有测试；
7. 未取得真实 Host trace 时，代码不会把 S3 自动提升为 qualified。

## 5. 尚未达到的资格要求

### 5.1 Qualification evidence 采集动作不足

`qualification-runner.mjs` 当前存在以下“报告形状正确，但证据动作不足”的情况：

- `V-S0-03 residual_processes=0` 直接写入，没有在该次资格运行中启动 TERM-resistant process tree 并确认 reap；
- `V-S0-04 leak_count=0` 直接写入，没有对该次 runner 的 result/report/log 运行 canary scanner；
- `V-S0-05` 只解析 malformed Claude envelope，没有运行完整 MCP invalid UTF-8/JSON/batch/oversize matrix；
- `V-S1-02` 只 hash 当前 auth/surface/canary 观察，不是 empty/user/bare/profile 完整场景矩阵；
- `V-S1-03` 与 `V-S1-05` 主要是常量结论；
- `V-S1-07` hash 固定协议描述，没有消费真实 event/epoch trace；
- `V-S2-02`、`V-S2-04` 直接写零，没有执行本次未密封 canary、资源残留检查；
- `V-S2-03` 只记录成功 schema/source 数，不是 symlink/FIFO/deny/range/cancel/queue 负向矩阵；
- `V-S2-05` hash 的是一个 source descriptor，不是 workspace before/after manifest。

因此 evaluator 能防止“缺字段报告”，但暂时不能防止“runner 对 evidence 语义自报通过”。这是 R1 正式资格的最高优先级遗留项。

### 5.2 Host trace 没有来源证明

`trace_hash` 是普通 SHA-256 domain hash，不是 Host 签名、受保护事件流或 runner challenge-response。任何能构造完整 JSON 的调用方都能重算 hash。当前 schema 能防误填、漂移和正文泄漏，不能防伪造来源。

在引入 Host-owned trace producer 或明确人工签署流程前，应把它称为 `imported/user-attested Host trace`，不应单独作为机器可信发布证明。

### 5.3 同任务 tools/list 刷新未在真实 Host 证明

未资格时 server 隐藏 `claude_consult`；full setup 后测试会再次调用 `tools/list`。server 没有声明 `tools.listChanged` 或发送 `notifications/tools/list_changed`。真实 Codex Host 是否在 setup 后主动刷新 tool list 尚未验证。新任务重启后会从已发布 reports 看到 consult，但“同一任务 setup 后立即 consult”仍需要真实 Host 测试。

### 5.4 完整 lint 与 runtime matrix 未闭环

- `eslint` 不在 devDependencies，fallback 只检查少量项目不变量；
- 当前 release-readiness 可把 fallback 结果当作 `lint=passed`；
- Node `>=20` 声明只在 Node 23.11 实测；部分验证脚本使用 `import.meta.dirname`，应测试最低 Node minor 或提高 engines 下限。

## 6. 问题 08 最终状态

| 子任务 | 状态 |
|---|---|
| T08-1 descriptor | 完成 |
| T08-2 artifact v3 | 完成 |
| T08-3 marketplace | 完成 |
| T08-4 state/transaction/gate 机制 | 完成 |
| T08-4 qualification evidence 语义 | 部分完成 |
| T08-5 CLI cache lifecycle | 完成 |
| T08-6 S3 automation boundary | 完成 |
| T08-6 real Host/new-task qualification | 未执行 |
| T08-7 readiness rule | 完成，但不是证据采集器 |
| T08-8 cache 外 workspace | 完成 |

最终判定：问题 08 的工程机制和自动化路径已完成，正式资格与发布证明仍需后续阶段收口；不得把本报告解释为 R1 已发布。
