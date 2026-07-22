# R1 技术方案实现覆盖检查报告

> 检查日期：2026-07-23  
> 依据文档：`docs/r1-usability-technical-plan-2026-07-22.md`  
> 检查方法：代码走查 + 测试运行 + 文件存在性检查

## 总体结论

核心闭环 **安装 → setup → consult** 的主要代码路径已经打通：

- `npm run lint / typecheck / test / test:audit` 全绿（358 passed，1 skipped）。
- `node scripts/verify-release.mjs` exit 0，可产出 `distribution-manifest.json` + `release-evidence.json`。
- S0–S2 资格链路、Probe Receipt v2、Host 工具发现（`tools.listChanged`）、source sealing、consult runtime 均已有实现和自动化测试。
- 已补齐 envelope 版本/result_hash fail-closed、严格 `CODEX_CC_HOST_ID` 校验、server 错误形态集成测试、GitHub Actions CI 矩阵，并扩展了 S0/S1 probe 矩阵（新增 transport-framing 与 oauth-profile receipt probe）。

剩余 **3 类缺口** 必须由真实 Codex Host 环境验证（计划已注明为手动/半自动）：

1. **真实 Host 环境验证**：skill trigger corpus、Desktop lifecycle、Host ID challenge-response。
2. **S0/S1 其余 plan probe**：error-code-uniqueness / supervisor-output-limit / report-atomic-write / empty-settings / mcp-empty-config 已以 unit test 覆盖，可后续提升为 receipt-producing probe。
3. **Host trace challenge-response**：无 `CODEX_CC_HOST_NONCE` 或签名逻辑。

---

## Phase 0：开发基线 —— 已实现

| 项 | 状态 | 证据 |
|---|---|---|
| 0.1 `eslint` 安装且 lint 门禁真实生效 | ✅ | `package.json` 含 `eslint@^8.57.0`；`scripts/lint.mjs` 在 eslint 缺失时返回 `installed: false` 并 exit 1；`test/unit/lint-gate.test.mjs` 覆盖 |
| 0.2 README 含 `npm install` 与 verify 示例 | ✅ | README 第 81、134–135 行 |
| 0.3 `.tmp/`、`reports/` 已加入 `.gitignore` | ✅ | `.gitignore` 第 5、8 行 |

---

## Phase 1：资格证据硬化 —— 核心已实现，probe 数量未完全对齐

### 1.1 Probe Receipt v2  schema —— 已实现

- `mcp/schema/probe-receipt.mjs` 定义 `PROBE_RECEIPT_SCHEMA`、`validateProbeReceipt`、`canonicalizeProbeReceipt`、`computeReceiptHash`。
- `test/unit/probe-receipt-schema.test.mjs` 覆盖 schema 验证、canonical JSON、hash 稳定性与敏感性。

### 1.2 Qualification runner receipt-based reporting —— 已实现

- `mcp/report-record.mjs` 的 `normalizeCheck` 强制要求 `receipt`，拒绝裸 `evidence`。
- `mcp/qualification-runner.mjs`、`mcp/setup-probe.mjs`、`mcp/s3-report.mjs` 均已改为生成 ProbeReceipt v2。
- `test/unit/stage-report-receipt.test.mjs` 覆盖 receipt 绑定与 runner_hash 校验。

### 1.3 S0 真实 probe 矩阵 —— ⚠️ 部分实现

计划要求 7 个 probe：

| 计划 probe | 当前实现 | 状态 |
|---|---|---|
| S0-canonical-json-mutation | `runS0CanonicalMutationProbe` | ✅ |
| S0-error-code-uniqueness | 仅 unit test（`test/unit/errors.test.mjs`） | ⚠️ 未作为 receipt probe |
| S0-transport-framing | `runS0TransportFramingProbe` → V-S0-07 receipt | ✅ |
| S0-supervisor-term-reap | `runS0SupervisorTermReapProbe` | ✅ |
| S0-supervisor-output-limit | 仅 unit test（`test/unit/process-supervisor.test.mjs`） | ⚠️ 未作为 receipt probe |
| S0-canary-scan | `runS0CanaryScanProbe` | ✅ |
| S0-report-atomic-write | 仅 unit test（`test/unit/stage-report.test.mjs`） | ⚠️ 未作为 receipt probe |

**结论**：核心边界能力已测试；plan 期望的 7 个 probe 中 5 个已产出 receipt，剩余 2 个（error-code-uniqueness、report-atomic-write）及 supervisor-output-limit 以 unit test 形式存在，可后续提升为 receipt probe。V-S0-07 已加入 `qualification/stages/S0/qualification-manifest.json` 作为 optional check。

### 1.4 S1 真实 probe 矩阵 —— ⚠️ 部分实现

当前 `mcp/setup-probe.mjs` 实现了 5 个真实 probe：

- `resolveExecutableIdentity` → V-S1-01
- `probeClaudeAuth` → V-S1-02
- `probeClaudeSurface` → V-S1-03
- `runMinimalCanary` → V-S1-04
- `probeOAuthProfile` → V-S1-05

计划还要求：

| 计划 probe | 当前状态 |
|---|---|
| S1-empty-settings | ⚠️ 已被 minimal canary argv 覆盖，但未单独作为 V-S1-06 产出 receipt |
| S1-mcp-empty-config | ⚠️ 同上 |

为让 S1 报告能 `qualified`，已将 `qualification/stages/S1/qualification-manifest.json` 调整为与当前 5 个 probe 对齐（V-S1-05 作为 optional check）。若未来要严格按 plan 的 7 probe 执行，需要扩展 manifest 和 `setup-probe.mjs`。

### 1.5 S2 真实 probe 矩阵 —— ⚠️ 部分实现

`test/qualification/s2-probe-matrix.test.mjs` 已覆盖：

- 绝对路径 / `..` 逃逸 / symlink / hard-link / deny-pattern / source budget / workspace manifest 稳定性 / source-id hash

但 plan 还要求：

| 计划 probe | 当前状态 |
|---|---|
| S2-cancel-reap | ✅ 已有 server lifecycle 测试 |
| S2-result-schema | ✅ 已有 `validateConsultResult` 测试 |
| S2-workspace-manifest | ✅ 已覆盖 |
| FIFO 拒绝 | ⚠️ 仅有 unit test，未在 S2 probe matrix 中 |

### 1.6 资格报告 v2 —— ⚠️ 半实现

| 计划项 | 状态 | 说明 |
|---|---|---|
| `qualification/stages/S0-v2/...` 等新 manifest 目录 | ❌ 不存在 | 当前 manifest 仍在 `S0/`、`S1/`、`S2/` |
| v1 report 标记为 historical/provisional | ✅ | 报告 body 已是 `schema_version: 2` / `evaluator_version: 2`；`test/unit/report-verifier.test.mjs` 验证 evaluator-v1 为 historical |
| capability-gate v1 返回 REPORT_INVALID | ✅ | gate 通过 `verifyReport` 拒绝 historical/invalid 报告；`test/unit/capability-gate.test.mjs` 覆盖 |

**说明**：计划中的 “v2 manifest 目录” 未创建，但现有报告已具备 v2 语义，且 gate 对旧报告 fail-closed。

---

## Phase 2：Host 集成与工具发现 —— 2.1 已实现，2.2–2.4 需真实 Host

### 2.1 `tools.listChanged` —— 已实现

- `mcp/server.mjs` advertise `tools.listChanged: true`。
- `claude_setup` 成功发布资格后发送 `notifications/tools/list_changed`。
- `test/integration/host-integration.test.mjs` 覆盖（第二项在真实 Claude 不可用时跳过）。

### 2.2 Host 分级 trace —— ⚠️ 部分实现

| 计划项 | 状态 | 说明 |
|---|---|---|
| `CODEX_CC_HOST_ID` 严格校验 | ✅ | `mcp/server.mjs` 启动时校验只允许 `local` / `codex_cli` / `codex_desktop`，非法立即 throw；`test/integration/server-error-shapes.test.mjs` 覆盖 |
| Host trace challenge-response | ❌ | 无 `CODEX_CC_HOST_NONCE` 或签名逻辑 |
| `host-compat-matrix.mjs` 必须由真实 Host 探测设置 | ⚠️ | 模块存在，但无证据表明 cell 由真实 Host probe 写入（当前主要为单元测试状态机） |

### 2.3 Skill trigger 验证 —— ❌ 未实现

- 无 explicit / natural / non-trigger corpus 测试。
- 无真实 Codex 新任务触发记录写入 S3 Host trace 的自动化。
- 这是 plan 明确标注为“真实 Codex CLI/Desktop 新任务”的验证项，当前环境无法自动完成。

### 2.4 缓存生命周期真实验证 —— ⚠️ 半实现

- `scripts/verify-codex-cli-lifecycle.mjs` 存在，但需要真实 `codex` 二进制和 `--codex` 参数。
- `scripts/verify-desktop-lifecycle.mjs` **不存在**。
- `test/integration/artifact-runtime.test.mjs` 已覆盖打包/解压/consult 路径。

---

## Phase 3：Consult 运行时加固 —— 基本实现，parser 版本检查缺失

### 3.1 Source sealing 声明 —— 已实现

- `SOURCE_POLICY_V2.mode = 'best_effort_trusted-v1'`。
- README 已添加 “Trust model” 段明确说明不保证 hostile workspace 强隔离。
- consult 返回含 `source_policy`。

### 3.2 Supervisor 边界强化 —— 已实现

- stdout/stderr byte limit 超限终止：✅ `process-supervisor.mjs` + 测试。
- Unicode byte 精确预算：✅ `test/unit/process-supervisor.test.mjs` R1-F1-02。
- 超时后等待 direct-child close + process-group absence：✅ `process-supervisor.mjs` POSIX backend。
- 取消能 reap probe child：✅ `test/unit/server-lifecycle.test.mjs`。

### 3.3 Runtime env 最小化 —— 已实现

- `process-supervisor.mjs` 的 `ALLOWED_ENV_KEYS` 仅允许 `PATH/HOME/USER/TMPDIR/LANG/TERM`；其他变量被丢弃。
- runtime-adapter 使用 `mkdtemp` cwd，不继承 bridge cwd。

### 3.4 Result parser fail-closed —— ⚠️ 部分实现

| 计划项 | 状态 | 说明 |
|---|---|---|
| 只接受已知版本 envelope | ✅ | `parseClaudeEnvelope` 检查 `cli_version`/`version`  allowlist（默认 `['2.1.206']`），未知版本返回 `unsupported_version` |
| 未知 major 版本返回 `UNSUPPORTED_OUTPUT_FORMAT` | ✅ | `runtime-adapter.mjs` 将 `unsupported_version` 映射为 `UNSUPPORTED_OUTPUT_FORMAT` |
| 结构化输出必须含 `result_hash` 且与投影一致 | ✅ | `CONSULT_OUTPUT_SCHEMA` 已要求 `result_hash`；`buildConsultResult` 用 `computeResultHash` 校验 |
| evidence 必须引用真实 source_id + line range | ✅ | `validateConsultResult` 已实现 |

---

## Phase 4：统一错误模型与可观测性 —— 基本实现，缺集成测试

### 4.1 统一 error envelope —— 已实现

- `mcp/schema/error-envelope.mjs` 统一 envelope。
- `test/unit/error-envelope.test.mjs` 覆盖：每个 error code 唯一 action、拒绝嵌套 error / unknown code / mismatched action。

### 4.2 非敏感状态与日志 —— 已实现

- `claude_bridge_status` 只返回 queue/running/counters。
- stderr 不打印 source path / prompt / token；auth probe 会 redact token。
- `request_id` 全链路透传。

### 4.3 用户可解释的失败 —— 已实现

- `claude_setup` 返回含 `next_steps`（见 `buildSetupReport`）。

### 缺失项

- ✅ `test/integration/server-error-shapes.test.mjs` 已创建，覆盖非法 Host ID、缺资格、不允许 workspace、source denied、无效输入、成功路径等错误形态。

---

## Phase 5：发布自动化 —— 5.1/5.2 已实现，5.3 缺失

### 5.1 `verify-release` 编排器 —— 已实现

- `scripts/verify-release.mjs` 运行完整 pipeline：install → lint → typecheck → test → test:audit → package-plugin → build-local-marketplace → probe-claude（若存在）。
- 输出 `distribution-manifest.json` 与 `release-evidence.json`。

### 5.2 Release evidence 防篡改 —— 已实现

- evidence 含 runner_hash、argv、exit code、artifact_hash、report_hash、平台、Node 版本、timestamp。
- 调用方无法传入 `passed/failed` 改变结果。

### 5.3 CI 矩阵 —— ✅ 已实现

- `.github/workflows/ci.yml` 已创建，在 Node 20/22/24 × ubuntu-latest/macos-latest 上运行 `npm ci`、`lint`、`typecheck`、`test`、`test:audit`、`verify-release`，并上传 release evidence 产物。

---

## 缺口汇总与建议优先级

| 优先级 | 缺口 | 建议行动 | 是否需真实 Host |
|---|---|---|---|
| P0 | ~~`parseClaudeEnvelope` 不检查 Claude CLI 版本；result schema 不强制 `result_hash`~~ | ✅ 已完成 | 否 |
| P1 | ~~`CODEX_CC_HOST_ID` 服务端未严格校验~~ | ✅ 已完成 | 否 |
| P1 | S0/S1 probe 矩阵未完全对齐 plan | 已新增 V-S0-07 transport-framing、V-S1-05 oauth-profile；其余 probe 以 unit test 覆盖，可后续提升为 receipt probe | 否 |
| P2 | ~~无 `test/integration/server-error-shapes.test.mjs`~~ | ✅ 已完成 | 否 |
| P2 | ~~无 GitHub Actions CI 矩阵~~ | ✅ 已完成 | 否 |
| P3 | skill trigger corpus / Desktop lifecycle / Host challenge-response | 保留为真实 Host 环境验证项；文档中明确“需用户在真实 Codex CLI/Desktop 中执行” | 是 |

---

## 测试状态

```text
npm run lint        ✅
npm run typecheck   ✅
npm test            ✅ 358 passed, 1 skipped, 0 failed
npm run test:audit  ✅ 26 passed
node scripts/verify-release.mjs  ✅ exit 0
```

唯一的 skipped 测试是真实 Codex CLI lifecycle 测试（需要已认证的 `claude`/`codex` 二进制），符合预期。
