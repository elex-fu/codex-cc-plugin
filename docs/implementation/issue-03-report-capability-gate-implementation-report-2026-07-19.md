# 问题 03 实施报告：Report / Capability Gate

## 1. 结论

问题 03 已按两轮设计确认结果完成 TDD 实施。`claude_consult` 现在是默认关闭能力：只有生产 verifier 判定 S0→S2 报告链 valid、current、qualified，且 Host、runtime profile、当前源码/lockfile、Claude executable/surface、server/schema/source policy bindings 全部匹配时，MCP 才暴露并执行该工具。

`claude_setup` 不受门禁影响，始终可见。`tools/list` 的结果不作为授权票据；每次 direct `tools/call` 会重新读取报告和计算 bindings。

## 2. TDD 证据

### 2.1 T03-1 Runtime binding resolver

RED：`test/unit/capability-bindings.test.mjs` 首次运行因 `mcp/capability-bindings.mjs` 不存在失败。

GREEN：实现固定范围聚合和 fail-closed 解析：

- S0：生产 runtime tree 与 `package-lock.json`；
- S1：S0 + Claude executable bytes + bounded `--help` surface；
- S2：server bytes、capsule/schema 聚合、source policy + canonical allowed roots；
- path/content/mode 进入聚合记录；
- symlink、special、missing、root canonicalization 失败均拒绝；
- `package-lock.json` 同步进入发布 artifact 清单。

### 2.2 T03-2 Pure capability evaluator

RED：`test/unit/capability-gate.test.mjs` 首次运行因 gate 模块不存在失败。

GREEN：实现稳定 report 读取、生产 `verifyThrough('S2')` 接线和稳定状态映射：

- `REPORT_MISSING`；
- `REPORT_INVALID`；
- `REPORT_STALE`；
- `REPORT_NOT_QUALIFIED`；
- `HOST_PROFILE_MISMATCH`；
- `BINDING_UNAVAILABLE`；
- `QUALIFIED`。

报告读取拒绝目录/文件 symlink 和特殊文件，通过 `open/fstat/read/fstat` 检查读期间 inode/size/mtime/ctime 稳定。对外结果不返回 verifier errors、evidence、绝对报告路径或底层异常。

GREEN 过程中新增回归：未提供 `now` 时曾错误地 `Date.parse` 毫秒字符串，生产 server 会降级为 `BINDING_UNAVAILABLE`；新增默认时钟测试后修复为直接使用 `Date.now()`。

### 2.3 T03-3 Server list/call gate

RED 明确证明旧行为：

- list 无条件返回 `claude_consult`；
- direct call 在无资格时进入 `INVALID_INPUT`；
- error registry 不认识 `CAPABILITY_UNAVAILABLE`。

GREEN 后：

- list 无资格时只返回 `claude_setup`；
- direct consult 在任何输入/source/runtime 动作前重新 gate；
- 拒绝统一为 `CAPABILITY_UNAVAILABLE / rerun_setup`，附脱敏 reason code；
- list 后篡改 S2 report，再 call 会得到 `REPORT_INVALID`，不能复用旧 list 结果；
- 不存在 environment-controlled gate/qualification bypass。

### 2.4 T03-4 Hermetic qualification bundle

`test/helpers/qualification-bundle.mjs` 使用生产 `createReportWriter`、固定 authoritative manifests 和 evaluator 生成临时 S0→S2 链。它只位于临时目录，不写入真实 `reports/stages`，不声称真实 Claude/Host 已资格。

覆盖 qualified、provisional、expired、binding drift、Host mismatch、tamper、symlink、binding provider failure 状态。

### 2.5 T03-5 Artifact integration

`test/integration/artifact-runtime.test.mjs` 在解包根执行两个独立状态：

1. 无报告：server 可启动、list 只有 setup、direct consult 返回 `CAPABILITY_UNAVAILABLE/REPORT_MISSING`；
2. 对解包根重新计算 bindings，并使用解包 artifact 内的生产 report writer 生成临时资格链：list 暴露 consult，真实子进程 fixture 完成 sealed consult。

源码目录计算的 bindings 不复用到 artifact。archive 现在显式携带 `package-lock.json`、capability gate/binding 模块及完整 server ESM closure。

## 3. 主要文件

- `mcp/capability-bindings.mjs`
- `mcp/capability-gate.mjs`
- `mcp/server.mjs`
- `mcp/errors.mjs`
- `mcp/schema/error-envelope.mjs`
- `scripts/lib/plugin-artifact.mjs`
- `test/helpers/qualification-bundle.mjs`
- `test/unit/capability-bindings.test.mjs`
- `test/unit/capability-gate.test.mjs`
- `test/unit/server.test.mjs`
- `test/integration/artifact-runtime.test.mjs`
- `audit/round2-boundaries.audit.mjs`

## 4. 验证结果

- `npm test`：全绿；
- `npm run test:audit`：26 passed / 0 failed；
- `npm run typecheck`：0 error；
- `npm run lint`：fallback checks 通过；完整 ESLint 仍因依赖未安装而属于后续 F0 闭环项；
- 解包 artifact 双态启动/consult 集成：3 passed / 0 failed。

## 5. 保留边界

- 本项没有生成或升级真实 S0–S3 资格证据；代码变化会使旧真实 bindings 失效，按问题 08 统一重建。
- Claude surface 每次 list/call 都重新 probe，安全正确但有延迟；资格 cache 属于问题 08/F2 生命周期任务，不能通过缓存最终授权绕过 report expiry。
- source handle/TOCTOU 全量闭合、supervisor process-tree、MCP queue/cancel/shutdown 分别留在问题 5–7，未在本项扩张实现。

## 6. 完成判定

问题 03 的独立可验证能力范围已闭合，可以进入问题 04 的两轮技术设计；整个 R1 和项目总目标仍未完成。
