# 问题 04 实施报告：Hash Domain、Error Envelope、Output Schema

## 1. 结论

问题 04 已按两轮设计评审结论完成 TDD 实施。项目现在使用单一受控 canonical JSON/hash framing、显式语义 domain 和对象专属 hash core；consult structured output 使用版本化 Schema SSOT；业务失败统一为严格单层 FailureEnvelope；fake Claude 与生产 envelope/parser/schema 走同一契约。

迁移是 fail-closed 的：旧 evaluator-v1 report 被分类为 `historical`，缺少 `hash_algorithm` 的旧 artifact manifest 被拒绝，不存在双算法兼容回退或环境变量绕过。

## 2. TDD 证据

### 2.1 T04-1 Canonical JSON、domain framing 与显式 hash core

RED 覆盖深层键顺序、嵌套字段变更、domain 分离、精确 framing、Unicode/lone surrogate、`-0`、sparse array、undefined、BigInt、非有限数字、Date/class/Buffer/symbol-key 等边界。

GREEN 后：

- algorithm ID 固定为 `codex-cc-domain-sha256-v2`；
- framing 固定为 `codex-cc:<semantic-domain>:v2\0<canonical-json>`；
- semantic domain 不再嵌入 `/v1` 或 `/v2`；
- capsule block/content/identity 使用显式 core，随机 capsule/turn identity 不污染 content hash；
- source id/path/range/content、profile/model 等安全语义仍被 content hash 绑定；
- report writer 提升 evaluator version并写入 hash algorithm；旧 evaluator report 明确 historical；
- artifact manifest 要求 hash algorithm，且 artifact hash 绑定 schema version、算法、descriptor、requirements 和有序文件记录。

补充 RED/GREEN 证明仅修改 manifest `schema_version` 会改变 artifact hash。

### 2.2 T04-2 受控 JSON Schema 与 consult output v1

RED 首先证明旧 result parser 只做手写局部校验，不能完整约束版本、未知字段、嵌套类型和预算。

GREEN 实现项目内零运行时依赖的 JSON Schema 2020-12 受控子集编译器：

- 支持当前项目所需 object/array/string/integer/number/boolean/null、enum、required、additionalProperties、items 和长度/数值预算；
- schema 在 compile 时完整检查；未知 keyword、错误 keyword/type 组合、矛盾 bounds、enum/type 不一致或重复 enum 一律失败；
- runtime 不做类型 coercion、不注入 default、不修改输入；
- object/array enum 暂不属于受控子集，避免伪装成完整 Draft validator。

`CONSULT_OUTPUT_SCHEMA_VERSION=1` 要求完整的 `schema_version/status/summary/findings/uncertainties/recommended_actions`。golden valid/invalid fixture、fake output、runtime fixture 和 server fixture全部共用该契约。source id、line range和 high/critical evidence 仍由 result parser 的语义 gate 负责。

### 2.3 T04-3 ErrorDetail 与 FailureEnvelope

RED 覆盖 unknown code、caller action/retryable 覆盖、未知 detail 字段、double nesting、detail 冒充 envelope、code/action 不匹配、raw stdout/stderr 泄漏及各 runtime 故障分类。

GREEN 后：

- `createErrorDetail` 只生成 detail，code/action/retryable 由 registry 唯一决定；
- `failureEnvelope` 只生成 `{status:'failed', error:{...}, request_id?}`；
- ErrorDetail 和 FailureEnvelope 分别有严格 schema/validator；
- runtime adapter 区分 not found、cancelled、timeout、output limit、auth、nonzero 和 invalid envelope；
- server 在发送 adapter failure 前再次执行 FailureEnvelope assertion；
- source resolver 的底层异常不再把绝对路径或 OS message 带入 MCP 响应，改用稳定分类消息；
- setup auth/canary probe 不再返回 `stderrHint`，测试注入 secret 后确认整个序列化结果无泄漏。

JSON-RPC transport 层的标准 protocol error 保持协议原形，不错误包装为 tool FailureEnvelope。

### 2.4 T04-4 Fake Claude 与生产解析契约

RED/GREEN 形成以下可判别 fault matrix：

- `success` / `slow`：正式 Claude `result/success` envelope +合法 consult output v1；
- `invalid-json`：破坏 CLI JSON 层；
- `schema-error`：CLI envelope 合法，只破坏 structured output schema；
- `auth-error`：空 stdout、认证类 stderr、nonzero；
- `non-zero`：普通进程失败；
- `overflow`：有界输出压力；
- 非 success subtype：生产 parser fail-closed。

fake 子进程测试通过 stdin capsule、生产 parser 和生产 result validator，不再维护平行的伪格式。

### 2.5 T04-5 迁移与落地复核

第二轮落地复核新增 5 个先失败的测试，分别命中：auth stderr hint、canary stderr hint、enum/type 编译矛盾、artifact schema version 未入 hash、server source path 泄漏。实现修正后全部转绿。

真实 `reports/stages/S3/S3-report.json` 未被伪造升级。执行生产 verifier 得到：

- `classification: historical`；
- `valid: false`；
- `computed_status: provisional`；
- 进程退出码 2。

该报告不能开启任何能力，S0–S3 的真实重建仍留到问题 08。

## 3. 主要文件

- `mcp/schema/canonical.mjs`
- `mcp/schema/json-schema.mjs`
- `mcp/schema/consult-result.mjs`
- `mcp/schema/error-envelope.mjs`
- `mcp/capsule.mjs`
- `mcp/report-record.mjs`
- `mcp/report-verifier.mjs`
- `mcp/plugin-manifest.mjs`
- `mcp/errors.mjs`
- `mcp/runtime-adapter.mjs`
- `mcp/result-parser.mjs`
- `mcp/setup-probe.mjs`
- `mcp/fake-claude.mjs`
- `mcp/server.mjs`
- `test/unit/canonical.test.mjs`
- `test/unit/json-schema.test.mjs`
- `test/unit/consult-result-schema.test.mjs`
- `test/unit/error-envelope.test.mjs`
- `test/unit/runtime-error-paths.test.mjs`
- `test/unit/fake-claude.test.mjs`
- `test/fixtures/consult-output-v1-valid.json`
- `test/fixtures/consult-output-v1-invalid-extra.json`

## 4. 最终验证结果

- `npm test`：183 passed / 0 failed；
- `npm run test:audit`：26 passed / 0 failed；
- `npm run verify:artifact`：3 passed / 0 failed，覆盖打包、解包启动和重新资格后的 sealed consult；
- `npm run typecheck`：0 error；
- `npm run lint`：本地 fallback checks 通过；依赖未安装，完整 ESLint 未执行，不能把 fallback 表述为 ESLint 全绿；
- 生产代码扫描：不存在 `stderrHint/stdoutHint/buildError` 遗留，不存在带版本后缀的 hash domain 调用。

## 5. 保留边界

- process-tree TERM→KILL、pre-abort、孙进程和 fully-reaped：问题 05；
- source handle、symlink、range和 aggregate budget：问题 06；
- MCP queue/inflight/cancel/status/shutdown/structured result：问题 07；
- S0–S3 真实报告与 marketplace/cache lifecycle：问题 08。

## 6. 完成判定

问题 04 的独立可验证能力范围已闭合，可以进入问题 05 的两轮技术设计。整个 R1、F5–F7 和项目总目标仍未完成。
