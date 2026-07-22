# R1 Sealed-Consult 真实可用技术方案

> 日期：2026-07-22  
> 范围：codex-cc-plugin R1 核心能力（安装 → setup → consult）  
> 状态：技术方案 / 待实施

---

## 0. 设计原则

1. **聚焦 R1**：只解决「安装 → setup → consult」一次性只读第二意见的核心闭环，不进入 S4–S12。
2. **用户可用优先**：所有技术工作必须转化为「用户能成功调用一次 `claude_consult` 并拿到可信结果」。
3. **证据驱动**：资格报告必须由真实 probe receipt 计算，不能自证。
4. **Fail closed**：任何未验证的 Host、未完成的资格、漂移的运行时，都拒绝 consult。
5. **可测试**：每个阶段都有可自动验证的 RED/GREEN 测试和退出标准。

---

## 1. 目标与范围

### 1.1 目标状态（R1 Ready）

用户在真实 Codex CLI/Desktop 新任务中：

```text
1. 安装插件
   codex plugin marketplace add <marketplace-root>
   codex plugin add claude-delegator@codex-cc-local

2. 首次 setup（一次性）
   → 调用 claude_setup(dry_run=false)
   → 插件自动完成 S0–S2 资格
   → tools/list 出现 claude_consult

3. 使用 consult
   用户说："Ask Claude to review mcp/process-supervisor.mjs for race conditions"
   → Codex 调用 claude_consult
   → 插件 sealed source、运行 Claude、返回结构化结果
```

### 1.2 明确不做

| 不做 | 原因 |
|---|---|
| S4 typed review / S5 session / S6 job | 超出 R1 核心场景 |
| S7–S9 patch/feedback | 需要写权限和任务状态机 |
| S10–S12 sandbox/test/repair | 需要受控执行环境 |
| 多模型并发调度增强 | R1 默认并发 1 已够用 |
| 复杂 UI/进度通知 | MCP 2025-06-18 基础协议已支持 |

---

## 2. 现状差距 → 技术方案映射

| 现状差距 | 影响的用户体验 | 方案聚焦点 |
|---|---|---|
| ESLint 未安装，lint 回退通过 | 代码质量门禁失效 | Phase 0 开发基线修复 |
| README 缺 npm install、verify 用法 | 新开发者/用户不知如何开始 | Phase 0 文档与脚本闭环 |
| 资格 runner 自报 evidence | setup 可能"假通过"，consult 实际不可用 | Phase 1 资格证据硬化 |
| S1/S2 缺负向/真实 probe | 用户遇到边界 case 时行为不可预测 | Phase 1 Probe Receipt v2 |
| 无 tools.listChanged | setup 后 consult 不出现，用户困惑 | Phase 2 Host 集成与发现 |
| Host trace 可伪造 | 一个 Host 的资格被误用到另一 Host | Phase 2 Host 分级 trace |
| Source sealing best-effort | 恶意工作区可能逃逸 | Phase 3 运行时加固（明确声明为 trusted workspace） |
| 取消/清理边界有竞态 | 用户取消后子进程残留 | Phase 3 supervisor 边界强化 |
| 错误信息不一致 | Host 解析失败，用户看到混乱错误 | Phase 4 统一错误模型与可观测性 |
| Release readiness 可欺骗 | 发布版本质量不可信 | Phase 5 发布自动化 |

---

## 3. 分阶段技术方案

### Phase 0：开发基线修复（1 周）

目标：让 `npm test / typecheck / lint` 在干净环境真实通过，README 可跟随操作。

#### 0.1 修复 lint 门禁

**改动**：
- `package.json` 增加 devDependency：
  ```json
  "devDependencies": {
    "@types/node": "^22.0.0",
    "typescript": "^5.6.0",
    "eslint": "^8.57.0"
  }
  ```
- `scripts/lint.mjs` 修改提示：当 eslint 不存在时返回非零退出码，或在安装后调用真实 eslint。
- 运行 `eslint .` 修复现有违规。

**验收**：
```sh
npm install
npm run lint   # 非零退出 = 失败；通过 = 0
```

#### 0.2 README 与脚本用法补齐

**改动**：
- README 安装流程前加入 `npm install`。
- `npm run verify:through -- S2` 和 `npm run verify:report -- reports/stages/S2/S2-report.json` 给出示例。
- 增加「快速验证」章节：
  ```sh
  npm install
  npm test
  npm run typecheck
  npm run lint
  node scripts/package-plugin.mjs --pack
  node scripts/build-local-marketplace.mjs
  ```

#### 0.3 清理 .tmp 残留

**改动**：
- 测试/脚本在 `finally` 中清理自身创建的 `.tmp/<suite>` 子目录。
- `.gitignore` 确认包含 `.tmp/`、`reports/`、`dist/`。

**验收**：
```sh
npm test
# .tmp 中只保留当前运行所需，无历史残留
```

---

### Phase 1：资格证据硬化（3 周）

目标：让 `claude_setup` 产出的 S0–S2 报告真实反映当前运行时能力，杜绝自证。

#### 1.1 设计 Probe Receipt v2

新增 schema `mcp/schema/probe-receipt.mjs`：

```js
{
  probe_id: "S0-canonical-mutation-001",
  runner_hash: "sha256:...",      // 执行 runner 的代码 hash
  fixture_hash: "sha256:...",     // 输入 fixture hash
  start_time: "2026-07-22T...",
  end_time: "2026-07-22T...",
  outcome: "passed" | "failed" | "not_run",
  sanitized_log: ["line1", "line2"],  // 已脱敏的 probe 日志
  receipt_hash: "sha256:..."      // 以上字段的 canonical hash
}
```

#### 1.2 改写 qualification-runner

**当前问题**：`qualification-runner` 直接构造 evidence object。

**新约束**：
- `stage-report` writer 只接受 `probe_receipts` 数组，不再接受裸 `{residual_processes:0}`。
- 每个 required check 必须对应一个 receipt。
- receipt 的 `runner_hash` 必须等于当前 `qualification-runner.mjs` 的内容 hash。
- receipt 的 `outcome=passed` 必须由实际 probe 函数返回，不能硬编码。

#### 1.3 S0 真实 probe 矩阵

| Probe ID | 真实执行内容 |
|---|---|
| S0-canonical-json-mutation | 修改嵌套字段后 capsule hash 必须变化 |
| S0-error-code-uniqueness | 每个错误码只对应一个 handler action |
| S0-transport-framing | JSONL 大帧/坏帧/EOF 边界 |
| S0-supervisor-term-reap | 真实子进程 TERM→grace→KILL→reap |
| S0-supervisor-output-limit | stdout 超限必须终止进程 |
| S0-canary-scan | secret canary 命中必须拒绝整请求 |
| S0-report-atomic-write | 报告原子写入与回滚 |

#### 1.4 S1 真实 probe 矩阵

| Probe ID | 真实执行内容 |
|---|---|
| S1-binary-identity | `claude` realpath + version + file hash |
| S1-auth-status | `claude auth status` 解析，redact token |
| S1-help-surface | `--help` 检测 documented flags |
| S1-minimal-canary | 真实 one-shot consult 返回合法 JSON |
| S1-empty-settings | `--setting-sources user` 下 hooks/plugins/memory 禁用 |
| S1-mcp-empty-config | `--strict-mcp-config` 配空 config |
| S1-oauth-profile | 若未 authenticated，标记 `provisional` 而非 `passed` |

#### 1.5 S2 真实 probe 矩阵

| Probe ID | 真实执行内容 |
|---|---|
| S2-source-relative-only | 绝对路径拒绝 |
| S2-source-path-escape | `..` 拒绝 |
| S2-source-symlink | symlink 拒绝且不读目标 |
| S2-source-fifo | FIFO 不阻塞拒绝 |
| S2-source-hard-link | hard link 拒绝 |
| S2-source-deny-pattern | `.env`、`*.pem` 拒绝 |
| S2-source-budget | 20 sources / 1 MB / 3.5 MB total |
| S2-cancel-reap | 运行中 consult 取消后进程组不存在 |
| S2-result-schema | structured output 必须含 evidence source_id + line range |
| S2-workspace-manifest | 调用前后工作区文件集合无变化 |

#### 1.6 资格报告 v2

- 新增 `qualification/stages/S0-v2/qualification-manifest.json` 等。
- v1 report 永久标记为 `historical/provisional`，不能升级为 `qualified`。
- `capability-gate.mjs` 优先读取 v2 report，v1 直接返回 `REPORT_INVALID`。

**验收**：
```sh
# 注入一个漏跑的 probe，qualification-runner suite 必须失败
node --test test/qualification/runner-receipt.test.mjs
node --test test/qualification/s0-probe-matrix.test.mjs
node --test test/qualification/s1-probe-matrix.test.mjs
node --test test/qualification/s2-probe-matrix.test.mjs
```

---

### Phase 2：Host 集成与工具发现（2 周）

目标：真实 Codex Host 安装后，setup 完成能立即调用 consult，non-trigger 不误触发。

#### 2.1 实现 `tools.listChanged` capability

**改动**：
- `server.mjs` 在 `initialize` 时 advertise：
  ```json
  "capabilities": {
    "tools": { "listChanged": true }
  }
  ```
- `claude_setup` 成功发布资格后，server 发送：
  ```json
  { "jsonrpc": "2.0", "method": "notifications/tools/list_changed" }
  ```
- 如果 Host 不支持该通知，则回退到「始终 advertise consult，调用前再检查 gate」。

#### 2.2 Host 分级 trace

**改动**：
- 新增 `CODEX_CC_HOST_ID` 严格校验：只接受 `local` / `codex_cli` / `codex_desktop`。
- Host trace 增加 challenge-response：
  - S3 probe 由 Host 生成一个 nonce，runner 用 nonce + artifact hash 签名。
  - 当前用 Host 环境变量 `CODEX_CC_HOST_NONCE` 注入，后续可升级为 Host 插件签名。
- `host-compat-matrix.mjs` 每个 cell 必须由真实 Host 探测设置，禁止代码内复制 `qualified`。

#### 2.3 Skill trigger 验证

**改动**：
- 在 Codex CLI/Desktop 新任务中跑三类语料：
  1. **Explicit trigger**："Ask Claude to review this file"
  2. **Natural trigger**："What would Claude think about this design?"
  3. **Non-trigger**："Fix this bug", "Add a test"
- 记录每个语料是否触发 skill，写入 S3 Host trace。
- Non-trigger 误触发率必须 = 0。

#### 2.4 缓存生命周期真实验证

**当前已有**：CLI cache lifecycle 自动化。  
**补齐**：
- Desktop 安装缓存副本启动验证。
- 升级、回滚、卸载验证。
- 重启 Host 后资格是否仍然有效。

**验收**：
```sh
# 在真实 Codex CLI 环境
node scripts/verify-codex-cli-lifecycle.mjs
# 在真实 Codex Desktop 环境（手动或自动化）
node scripts/verify-desktop-lifecycle.mjs
```

---

### Phase 3：R1 Consult 运行时加固（2 周）

目标：让单次 consult 在真实使用场景中稳定、安全、可取消。

#### 3.1 Source sealing 明确声明

**改动**：
- `SOURCE_POLICY_V2.mode` 保持 `best_effort_trusted-v1`。
- README 和能力描述中明确：本插件只适用于**用户已信任的工作区**，不保证 hostile workspace 强隔离。
- 在 `claude_consult` 返回中增加 `source_policy` 字段，说明当前保护级别。

#### 3.2 Supervisor 边界强化

**改动**：
- stdout/stderr 超出 byte 预算时**终止进程**。
- Unicode 截断按 byte 精确处理，避免预算绕过和结果损坏。
- 超时后必须等待 direct-child close + process-group absence 才能返回。
- 取消信号必须能 reap probe child。

#### 3.3 Runtime env 最小化

**改动**：
- `runtime-adapter.mjs` 的 env 只保留 `PATH/HOME/USER/TMPDIR/LANG/TERM`。
- 禁止传入 `CLAUDE_*` 等可能改变 Claude 行为的变量（除非是用户显式配置的 `CLAUDE_EXECUTABLE`）。
- cwd 使用 `mkdtemp` 创建的隔离目录，不继承 bridge cwd。

#### 3.4 Result parser fail-closed

**改动**：
- 只接受已知版本的 Claude envelope（当前 2.1.206）。
- 未知 major envelope 版本返回 `UNSUPPORTED_OUTPUT_FORMAT`。
- 结构化输出必须包含 `result_hash`，且与投影一致。
- finding evidence 必须引用真实 source_id 和 line range，否则 `INVALID_STRUCTURED_OUTPUT`。

**验收**：
```sh
node --test test/fault/supervisor-output-limit.test.mjs
node --test test/fault/supervisor-cancel-reap.test.mjs
node --test test/fault/runtime-env-leak.test.mjs
node --test test/fault/result-envelope-version.test.mjs
```

---

### Phase 4：统一错误模型与可观测性（1 周）

目标：用户和 Host 能稳定理解每次失败原因。

#### 4.1 统一 error envelope

**当前问题**：`error.error.code` vs `error.code` 不一致。

**改动**：
- 所有 tool result 使用同一 envelope：
  ```json
  {
    "isError": true,
    "content": [{
      "type": "text",
      "text": "{\"error\":{\"code\":\"CAPABILITY_UNAVAILABLE\",\"message\":\"...\",\"details\":{...}}}"
    }]
  }
  ```
- MCP 层错误码与业务错误码分离：MCP 错误用 `error.code`，业务错误包在 `result.error.code`。
- 更新所有 fixture 和测试。

#### 4.2 非敏感状态与日志

- `claude_bridge_status` 暴露 queue/running/counters，不包含 source 内容或 prompt。
- stderr 日志脱敏：不打印 source path、workspace root、prompt 片段、token。
- 增加 request_id 全链路透传。

#### 4.3 用户可解释的失败

`claude_setup` 返回中增加 `next_steps`：
```json
{
  "next_steps": [
    "Claude executable not authenticated: run `claude auth login`",
    "Codex CLI not found: install Codex CLI >= 0.132.0"
  ]
}
```

**验收**：
```sh
node --test test/unit/error-envelope.test.mjs
node --test test/integration/server-error-shapes.test.mjs
```

---

### Phase 5：发布自动化（1 周）

目标：一条命令产出可发布的 artifact 和 distribution manifest。

#### 5.1 `verify-release` 编排器

新增 `scripts/verify-release.mjs`：

```sh
node scripts/verify-release.mjs
```

执行：
1. `npm install`
2. `npm run lint`
3. `npm run typecheck`
4. `npm test`
5. `npm run test:audit`
6. `node scripts/package-plugin.mjs --pack`
7. `node scripts/build-local-marketplace.mjs`
8. `node scripts/probe-claude.mjs`（若环境有 Codex CLI）
9. 生成 `distribution-manifest.json` 和 `release-evidence.json`

#### 5.2 Release evidence 防篡改

`release-evidence.json` 包含：
- argv、exit code
- runner hash（`scripts/verify-release.mjs` 自身 hash）
- artifact hash
- report hash（若运行了 setup）
- Node version、平台
- timestamp

调用方不能传入 `passed/failed` 改变结果。

#### 5.3 CI 矩阵

在 GitHub Actions / 等价 CI 中跑：
```yaml
node: [20.x, 22.x, 24.x]
os: [macos-latest, ubuntu-latest]
```

**验收**：
```sh
node scripts/verify-release.mjs
# exit 0 且 distribution-manifest.json 有效
```

---

## 4. 测试分层设计

新增/重组测试目录：

```text
test/
  unit/              # 单个模块契约（已有）
  contract/          # schema、error envelope、canonical JSON 跨模块契约
  integration/       # server 生命周期、scheduler、queue（已有）
  fault/             # 故障注入：supervisor、source、runtime、parser
  qualification/     # S0/S1/S2 probe matrix 和 receipt
  host/
    codex_cli/       # 真实 Codex CLI 生命周期
    codex_desktop/   # 真实 Desktop 新任务（手动 + 半自动）
```

每个新增测试遵循：
1. **RED**：先写测试，在未实现时稳定失败。
2. **GREEN**：最小实现。
3. **NEGATIVE**：至少一个反例。
4. **EVIDENCE**：生成对应 report-v2 check receipt。

---

## 5. 数据模型变更

### 5.1 Probe Receipt

```js
// mcp/schema/probe-receipt.mjs
export const PROBE_RECEIPT_SCHEMA = {
  type: 'object',
  required: ['probe_id', 'runner_hash', 'fixture_hash', 'start_time', 'end_time', 'outcome', 'receipt_hash'],
  properties: {
    probe_id: { type: 'string', pattern: '^S[0-9]-[a-z0-9-]+$' },
    runner_hash: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
    fixture_hash: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
    start_time: { type: 'string', format: 'date-time' },
    end_time: { type: 'string', format: 'date-time' },
    outcome: { enum: ['passed', 'failed', 'not_run'] },
    sanitized_log: { type: 'array', items: { type: 'string' }, maxItems: 100 },
    receipt_hash: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
  },
};
```

### 5.2 Stage Report v2

```js
// qualification/stages/S2-v2/qualification-manifest.json 结构
{
  "schema_version": 2,
  "stage_id": "S2",
  "status": "provisional",  // 只能由 evaluator 计算，不能调用方设置
  "environment": {
    "host_id": "codex_cli",
    "runtime_profile": "stateless-r1",
    "binary": { "realpath_hash": "...", "version": "...", "file_hash": "..." }
  },
  "checks": [
    { "id": "S2-source-relative-only", "required": true, "receipt": { ... } }
  ],
  "report_hash": "sha256:...",
  "generated_at": "..."
}
```

---

## 6. 实施路线图

| 阶段 | 周期 | 交付物 | 退出标准 |
|---|---|---|---|
| Phase 0 | 1 周 | lint 修复、README 更新、.tmp 清理 | `npm install && npm test && npm run typecheck && npm run lint` 全绿 |
| Phase 1 | 3 周 | Probe Receipt v2、S0/S1/S2 probe matrix、report v2 | qualification-runner 在注入漏跑 probe 时失败；真实 setup 可生成 v2 report |
| Phase 2 | 2 周 | tools.listChanged、Host trace、skill trigger 验证 | 真实 Codex CLI 新任务可 setup→consult；non-trigger 不误触发 |
| Phase 3 | 2 周 | supervisor 强化、runtime env 最小化、result parser fail-closed | fault 测试全通过；取消后无残留进程 |
| Phase 4 | 1 周 | 统一 error envelope、可观测性、next_steps | 所有错误码有单一 handler action；日志脱敏 |
| Phase 5 | 1 周 | verify-release、CI 矩阵 | 一条命令产出 distribution manifest；CI 全绿 |

**总计：10 周**，可并行：
- Phase 0 与 Phase 1 的 schema 设计可并行。
- Phase 2 Host 验证可与 Phase 3 并行（只要接口稳定）。
- Phase 4 可与 Phase 3 并行。

---

## 7. 不做的事情（防止发散）

| 不做 | 替代方案 |
|---|---|
| 实现 session/job registry | R1 不需要；每次 consult 独立 |
| 实现 patch/write 工具 | 保持 `--tools ''` 和只读 |
| 实现受控测试执行 | S10/S11 不在 R1 |
| 实现 repair loop | S12 不在 R1 |
| 多模型并发 >4 | 默认 1，最大 4 已够用 |
| 持久化数据库 | R1 无状态，不需要 SQLite |
| 复杂 UI/进度流 | MCP 基础通知已足够 |

---

## 8. 验收声明（R1 Ready 定义）

完成以上阶段后，项目可宣称：

> **R1 Ready**：在 macOS/Linux、Node 20/22/24、Codex CLI ≥0.132 环境下，用户可通过标准 marketplace 安装插件，运行一次 `claude_setup` 完成资格，随后在任何新 Codex 任务中通过自然语言触发 `claude_consult`，对显式授权的小量 source 获得一次性、结构化、带证据引用的 Claude 只读第二意见。整个过程 fail-closed：资格失效、Host 不匹配、source 越界或结构化输出不合格时均拒绝执行。
