# 问题 04 第二轮技术检查：Hash、Error、Output Schema

## 1. 检查结论

第一轮识别的方向正确，但必须经过以下反向检查后才能开发。修正后的结论为：**方案确认，可以按 T04-1→T04-5 严格 TDD 开发。**

## 2. 反向检查与修正

### 2.1 不能把算法版本重复塞进 domain

旧常量有 `report/v2.1`，若直接套新 prefix 会得到难以解释的 `...report/v2.1:v2`。domain 只表达语义对象；算法版本只在 framing 和对象 `hash_algorithm` 字段中出现。

确认的 algorithm ID：`codex-cc-domain-sha256-v2`；framing version 固定 `v2`。

### 2.2 content core 不能靠字段名启发式删除

递归删除所有 `*_id` 会误删 `source_id`、finding ID、dependency ID 等安全绑定。删除项必须在每种对象的显式 core builder 中列出；generic `hashContent` 不再被安全对象直接使用。

capsule content只排除本次随机身份和 self hashes，不排除 source identity、range、path、checkpoint 或 model/profile。

### 2.3 strict canonicalizer 不能静默模拟 JSON.stringify

对象中的 undefined 若被静默丢弃、数组 undefined 若变 null，会让两个不同调用输入碰到同一 canonical value。所有非 JSON/JCS 子集值统一拒绝。调用者必须先显式 normalize/omit optional field。

`-0`→`0` 是确认的 canonical 语义；Unicode 不 normalization，但 lone surrogate拒绝，避免不同 UTF-8 encoder产生漂移。

### 2.4 report兼容不能只靠“hash 不匹配”

旧报告若仍标 schema v2/evaluator v1，只显示 generic mismatch 不足以表达迁移。writer提升 evaluator version并写 algorithm ID；verifier在 hash校验前把旧 evaluator分类 historical。真实报告不在本项伪造升级。

### 2.5 artifact必须显式声明算法

artifact schema version 2 可以保留，但 `hash_algorithm` 成为必需字段并进入 artifact hash core。旧 manifest缺字段或算法不匹配时 invalid；不能偷偷按两套算法尝试并接受任一结果。

### 2.6 零依赖 schema compiler是有意约束，不是假装完整 Draft 2020-12

实现必须命名/记录为“项目受控子集”，并对未实现 keyword fail at compile time；不能忽略 keyword后声称 schema 已执行。`$schema/$id/title/description/default` 是允许的 annotation，其他未知 keyword拒绝。

这保持 archive 自包含；未来若 vendored/锁定标准 validator，必须用同一 golden corpus证明等价后替换。

### 2.7 output schema与语义 gate必须分层

JSON schema只判断 shape/type/enum/budget；source ID存在性、line range、evidence要求属于 result parser的语义 gate。不能为了消除重复把 runtime source state塞进通用 schema compiler。

`critical` severity应纳入schema，和发布质量指标一致；证据语义规则同步按 high/critical处理。finding ID、重复/冲突结论等完整质量 gate仍留给后续 F3.4，不在本项虚假声称完成。

### 2.8 setup canary schema与consult schema不能混用

`claude-2.1.206-success.json` 的 `{status,nonce}` 是 S1 minimal canary，不是 consult output。保留独立 canary validation；新增 consult golden fixtures，不能修改 canary fixture来“让同一 schema通过”。

### 2.9 fake schema-error必须只破坏一层

- `invalid-json`：破坏 CLI JSON/envelope层；
- `schema-error`：CLI envelope完全合法，只让 `structured_output` 违反 consult schema；
- `auth-error`：空 stdout + 已知认证 stderr + nonzero；
- `non-zero`：非认证 nonzero；
- `success/slow`：同一合法 consult output factory。

这样 fault classification才有判别力。

### 2.10 ErrorDetail 不能被当作 FailureEnvelope

probe observation可存 ErrorDetail，但 MCP/tool/runtime result必须存 envelope。validator分别提供 `validateErrorDetail` 与 `validateFailureEnvelope`；测试必须确认 detail单独不能通过 envelope validator。

自动 flatten 必须删除。builder生成非法 shape是程序错误，应在测试/启动时暴露，不能修复后继续发送。

### 2.11 未知底层 error不能成为未知业务 code

底层 `err.code` 不能直接透传。runtime/server使用显式映射；未知异常统一 `INTERNAL_ERROR` 或 `CLAUDE_PROCESS_FAILED`。只有 registry code可进入 outgoing detail。

### 2.12 默认错误不能携带 raw hints

移除 `stdoutHint/stderrHint`，消息不得拼接 raw Claude stderr/stdout、source正文或绝对凭据路径。auth分类使用小型稳定 classifier，但默认message固定。debug telemetry若未来需要，必须另设受限、脱敏通道。

### 2.13 JSON-RPC transport error是明确例外

`-32700/-32601` 遵循 MCP/JSON-RPC framing，不包装成 tool `FailureEnvelopeV1`。所有 `tools/call` 返回的业务失败和 runtime adapter失败必须使用统一 envelope。

### 2.14 不提前吞并后续任务

- TERM→KILL、pre-abort、孙进程、fully-reaped：问题 05；
- source symlink/handle/range/aggregate budget：问题 06；
- queue/inflight/cancel/status/shutdown/MCP structured result：问题 07。

问题 04测试可暴露这些分支，但不能用本项的“schema已统一”声称后续能力完成。

## 3. 确认后的实现顺序

1. **T04-1 RED/GREEN**：canonical golden + domain framing +显式 cores +迁移版本。
2. **T04-2 RED/GREEN**：schema subset compiler + consult output SSOT + golden fixtures。
3. **T04-3 RED/GREEN**：strict error detail/envelope +所有现有外部错误路径迁移。
4. **T04-4 RED/GREEN**：fake executable/production parser parity和故障分类。
5. **T04-5**：artifact/report migration回归、全量验证和实施报告。

每一步先让对应新测试以契约原因失败，再写最小生产实现；一步全绿后再进入下一步。

## 4. 开发准入检查

- [x] hash framing与semantic domain职责分离。
- [x] capsule不使用启发式 identity stripping。
- [x] canonical JSON超出子集 fail closed。
- [x] report/artifact有明确算法迁移语义。
- [x] schema compiler不忽略未知 keyword。
- [x] fake与real consult output共享SSOT。
- [x] canary schema保持独立。
- [x] ErrorDetail/FailureEnvelope分层且禁止flatten。
- [x] raw stdout/stderr不进入默认错误。
- [x] JSON-RPC transport error明确豁免。
- [x] 后续问题边界保持不变。
- [x] 只修改和验证 `codex-cc-plugin`。

**准入结论：第二轮检查通过，下一步从 T04-1 RED 开始。**
