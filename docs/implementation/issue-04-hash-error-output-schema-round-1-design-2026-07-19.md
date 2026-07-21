# 问题 04 第一轮技术设计：Hash Domain、错误路径与 Fake/真实输出 Schema

## 1. 问题边界

本轮关闭修复顺序中的第四项：

> 修复 hash domain、所有错误路径和 fake/真实输出 schema。

问题 01–03 已建立 artifact、report evaluator 和 runtime capability gate，但进一步代码审计证明 F0.1/F0.2 仍未完全闭合：canonical bytes、domain framing、错误对象层级和 Claude consult structured output 仍存在可被当前测试漏掉的分叉。

本轮不实现 process-tree reap、source handle、MCP queue/cancel/shutdown 或最终 `structuredContent` transport；它们分别属于问题 05–07。

## 2. 当前实现缺口

### 2.1 Hash/canonicalization

- `hashDomain()` 当前对 `{domain,value}` 做普通 canonical JSON hash，没有使用方案要求的 `codex-cc:<domain>:v2\0<canonical-bytes>` framing。
- domain 常量自身混用 `/v1`、`/v2`、`/v2.1`，无法清楚区分“对象语义 domain”与“hash 算法版本”。
- `hashContent()` 错误地使用 `DOMAIN_IDENTITY`，generic content 与 identity 实际处于同一个 domain。
- capsule 依赖启发式递归删除所有 `*_id`；这可能删除安全相关的 `source_id`，同时又通过 `block_identity` 间接把 identity 混回 content hash。
- `canonicalize(undefined)` 静默变成 `null`；symbol/function/稀疏数组/非 plain object 等 JSON 外输入没有统一拒绝。
- artifact hash 使用 raw canonical SHA，而 report/capsule 使用另一套 domain 逻辑，缺少统一算法标识。

### 2.2 Error plane

- runtime adapter 的空 executable 路径返回 `{error: buildError(...)}`，形成 `error.error.code`。
- setup executable identity 也把完整 failure envelope 塞进 `error` 字段；probe detail 和工具 failure envelope 未分层。
- result parser 手工构造 `INVALID_STRUCTURED_OUTPUT`，其 action 为 `fix_input`，与错误注册表中的 `do_not_retry` 冲突。
- server secret/source/runtime 分支仍有手写 error object。
- `failureEnvelope()` 会“自动压平”嵌套 error；这会隐藏生产构造错误，而不是 fail-fast。
- runtime adapter 返回 raw `stderrHint/stdoutHint`，默认错误路径可能泄露 Claude 输出或 source/prompt 片段。
- 未知 error code/action 组合可被 builder 构造；现有测试只检查注册 code 能映射到某个 action，没有验证 outgoing envelope。

JSON-RPC method/tool-not-found 和 parse error 属于 MCP transport error，不是 tool result，不强行包装成业务 `FailureEnvelopeV1`。

### 2.3 Fake/real output schema

- `CONSULT_OUTPUT_SCHEMA` 位于 result parser 内，fake Claude 没有消费同一 SSOT。
- fake success 的 `structured_output` 是 `{status,request_id,result:{...}}`，真实 consult schema 却要求 `{status,summary,findings,...}`；现有 fake 测试只验证 fake 自己的错误形状。
- fake `schema-error` 输出的是不带 Claude CLI envelope 的 direct JSON，adapter 会分类为 invalid envelope，不能证明“CLI envelope 合法但业务 schema 不合法”。
- output validator 是 result parser 内部的宽松手写 walker；schema 要求与实际 validator 能力没有编译期一致性保证。
- 当前 output schema 仅要求 `status`，`{status:'completed'}` 会被当成合法 consult 输出，无法形成稳定的 fake/真实 parity。

## 3. 目标架构

### 3.1 Canonical JSON v2

`mcp/schema/canonical.mjs` 继续作为唯一 canonical/hash 实现，但契约收紧为 JSON/JCS-compatible 子集：

- 接受：`null`、boolean、有限 number、有效 Unicode string、dense array、plain object；
- `-0` canonical 为 `0`；不做 Unicode normalization；object key 按 UTF-16 code unit 排序；
- 拒绝：`undefined`、BigInt、symbol、function、NaN/Infinity、稀疏数组、lone surrogate、Date/Buffer/TypedArray/class instance、symbol-key property；
- canonical bytes 是 UTF-8 的无空白 JSON。

统一 hash framing：

```text
SHA-256("codex-cc:" + semantic-domain + ":v2\0" + canonical-json-bytes)
```

semantic domain 不再携带算法 `/v1`/`/v2` 后缀。raw file byte hash 仍为 raw SHA-256，因为它标识原始 bytes，不属于 canonical object hash。

### 3.2 精确 hash cores

- block content：完整 block payload，不能启发式删除 `source_id/path`；
- block identity：显式 locator core，不包含正文；
- capsule content：显式排除随机 `capsule_id/turn_id` 和 self hash，保留 source IDs、path/range/content、profile/model/checkpoint；
- capsule identity：绑定随机 IDs + capsule content hash，不包含 self identity hash；
- report content/identity：沿用显式 core，但使用新 domain framing；
- artifact：descriptor + sorted file records 使用 artifact domain；逐文件 bytes 保持 raw hash；
- capability aggregate：去除 domain 字符串中的旧版本后缀，全部消费 framing v2。

report writer 增加 hash algorithm 标识并提升 evaluator version；旧 evaluator report 被 verifier 分类为 historical，不能资格化新 runtime。artifact manifest 同样记录 hash algorithm；旧 manifest 对新 verifier 无效。

### 3.3 Schema SSOT 与受控 compiler

新增 `mcp/schema/json-schema.mjs`：实现项目所需、冻结的 JSON Schema 2020-12 子集 compiler。原因是发布 artifact 当前是零 runtime dependency，packager 会拒绝未 vendored bare dependency；引入外部 validator 会破坏问题 01 的自包含门禁。

compiler：

- module load 时递归检查 schema；未知/不支持 keyword 直接抛错，server 启动失败；
- 支持 object/array/string/integer/number/boolean/null、properties、required、additionalProperties=false、items、enum、min/maxLength、min/maxItems、minimum/maximum；
- 生成统一 path/keyword/message error；不做 coercion/default 注入。

`mcp/schema/consult-result.mjs` 成为 Claude `structured_output` 的 SSOT，导出 schema 和 compiled validator；result parser、server、fake tests 和 golden fixtures全部消费它。

稳定 consult output 最低要求：`status`、`summary`、`findings`、`uncertainties`、`recommended_actions` 全部存在；unknown property、非法 enum/类型、数组/字符串预算均拒绝。evidence 的 source/range 语义验证仍由 result parser 第二层完成。

### 3.4 统一错误构造

错误分两层：

```text
createErrorDetail(code, message, detailFields) -> ErrorDetail
failureEnvelope(code, message, {request_id, ...detailFields}) -> FailureEnvelopeV1
```

- `createErrorDetail` 只接受 registry 中 code；action 从 registry 内部写入，调用者不能覆盖；
- 未知 code、未知 detail field、action 不一致、嵌套 `error` 直接抛出；
- probe identity 的 `error` 字段只存 `ErrorDetail`，不存完整 envelope；
- tool/runtime result 只使用 `FailureEnvelopeV1`；
- outgoing validation同时检查 schema 与 code/action 一致性；
- raw stderr/stdout 不进入默认 result；仅返回稳定分类和布尔/计数元数据。

runtime mapping 至少覆盖：empty/ENOENT→`CLAUDE_NOT_FOUND`、abort→`CANCELLED`、timeout→`TIMEOUT`、output limit→`OUTPUT_TOO_LARGE`、known auth failure→`CLAUDE_AUTH_REQUIRED`、nonzero→`CLAUDE_PROCESS_FAILED`、bad CLI envelope→`INVALID_CLAUDE_ENVELOPE`、bad structured output→`INVALID_STRUCTURED_OUTPUT`。

## 4. TDD 任务

### T04-1 Canonical/hash contract

RED：framing golden、nested mutation、key insertion、array order、domain separation、`-0`、Unicode/newline、undefined/BigInt/nonfinite/sparse/lone-surrogate/non-plain rejection。

GREEN：strict canonicalizer、domain registry/framing、精确 capsule/report/artifact cores、版本迁移。

### T04-2 Output schema compiler/SSOT

RED：schema compiler unknown keyword；missing/extra/enum/type/budget；fake success 不能通过当前 real validator；schema-error 必须是合法 CLI envelope + 非法 structured output。

GREEN：受控 compiler、consult-result schema、result parser迁移、golden valid/invalid fixtures。

### T04-3 Error registry/envelope

RED：枚举所有外部 failure builder 路径，断言 single-level、known code、唯一 action、无 raw hint；空 executable 和 setup identity 先暴露嵌套错误。

GREEN：detail/envelope 分层、严格 validator、迁移 server/runtime/result/setup。

### T04-4 Fake/real parity integration

RED：把 fake success/stdout 送入 production `parseClaudeEnvelope + validateConsultResult`；当前必须失败。auth/schema/nonzero/invalid-json 分别断言不同稳定 code。

GREEN：fake 统一构造正式 CLI envelope；success 与真实 schema相同；fault mode只改变其声明的协议层。

### T04-5 Migration/regression

- 旧 evaluator report historical；旧 hash algorithm不能过 capability gate；
- artifact manifest携带新 hash algorithm且解包验证/consult继续通过；
- 全量 unit/contract/integration/audit/typecheck/lint fallback；
- 不更新真实 S0–S3 report，留到问题 08统一重建。

## 5. 验收

- 安全相关 nested mutation hash 变化率 100%；
- 同内容不同 semantic domain digest 不同；
- 所有新发出的业务 failure 均通过同一 validator，`error.error` 数量为 0；
- registry code/action 不一致接受率 0；
- fake success 对 production consult output schema 合规率 100%；
- fake schema-error 对 CLI envelope 合规、对 structured output 不合规；
- invalid envelope 和 invalid structured output 不混为一类；
- 默认返回不含 raw Claude stdout/stderr；
- artifact/report兼容迁移 fail closed；
- 不提前实现问题 05–07。

