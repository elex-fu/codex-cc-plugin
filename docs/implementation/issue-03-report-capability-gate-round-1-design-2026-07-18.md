# 问题 03 第一轮技术设计：Report / Capability Gate

## 1. 问题边界

本轮关闭修复顺序中的第三个问题：

> 没有有效 S0–S2 资格链时，不注册或拒绝 `claude_consult`。

本轮不补齐 S0–S2 全部真实证据，也不实现 Claude qualification cache、MCP queue/cancel/shutdown。它只保证能力暴露和调用决策真正消费问题 02 的 authoritative verifier。

## 2. 当前风险

`mcp/server.mjs` 当前在任何环境下都无条件：

- `tools/list` 返回 `claude_consult`；
- `tools/call` 执行 consult；
- 不读取 S0/S1/S2 report；
- 不比较报告 bindings 与当前代码、Claude executable 或 source policy；
- report 缺失、historical、expired、Host 不匹配时仍可调用。

因此问题 02 即使能识别假报告，也没有进入运行时授权路径。

## 3. 能力模型

首版只有两个 capability：

| Capability | 对应工具 | 最低依赖 |
|---|---|---|
| `setup_diagnostics` | `claude_setup` | 无；始终可见，但只读且不自动修复 |
| `sealed_consult` | `claude_consult` | S0→S1→S2 valid + current + qualified，Host/profile/bindings 匹配 |

默认状态为 unavailable。没有报告不能解释为“开发模式”；源码目录、测试环境和安装 artifact 使用同一默认规则。

## 4. Gate 决策

```text
tools/list
  -> always include claude_setup
  -> evaluate sealed_consult
     -> qualified: include claude_consult
     -> otherwise: hide claude_consult

tools/call claude_consult
  -> re-evaluate immediately before source/runtime work
     -> qualified: continue
     -> otherwise: CAPABILITY_UNAVAILABLE
```

`tools/list` 的结果不是授权票据；从 list 到 call 之间 report 可能过期或 binary 可能变化，所以 call 必须重新判断。

直接调用隐藏工具不能返回 JSON-RPC “tool not found”，否则 Host 无法区分版本缺失和资格失效。返回稳定业务错误：

```text
CAPABILITY_UNAVAILABLE / rerun_setup
```

错误只包含 reason code、stage、computed status、report hash 摘要和 next action，不泄露绝对凭据路径、report evidence、Claude stderr 或 source。

## 5. Current Binding Resolver

只验证 report 自身不够；gate 必须把报告中的 bindings 与当前运行对象比较。

### 5.1 S0 bindings

- `source_tree_hash`：对实际 plugin root 的生产 runtime tree 做 path/content/mode 聚合；范围为 `mcp/**/*.mjs`、qualification manifests、plugin/MCP descriptors、skills。
- `lockfile_hash`：`package-lock.json` 原始 bytes；发布 artifact 必须携带此构建输入。

### 5.2 S1 bindings

- 复用 S0 source/lock；
- `claude_executable_hash`：canonical executable 的当前 file hash；
- `claude_surface_hash`：对受限 `--help` probe 的 normalized capability surface 做 domain hash。

### 5.3 S2 bindings

- `server_artifact_hash`：实际加载的 `mcp/server.mjs` bytes；
- `capsule_schema_hash`：capsule/consult input/result/error schema 相关文件聚合 hash；
- `source_policy_hash`：source resolver、secret policy 与 canonical allowed roots 的聚合 hash。

所有聚合输入包含 domain/version 和排序后的 `{path,size,sha256,mode}`；symlink、special file、missing file fail closed。

## 6. Gate 输入与信任边界

配置：

- `CODEX_CC_REPORTS_ROOT`：报告根；未配置时使用 `<plugin-root>/reports/stages`，安装 artifact 通常不存在，因此默认 unavailable。
- `CODEX_CC_HOST_ID`：`codex_cli | codex_desktop`；未配置/未知时 consult unavailable。
- runtime profile 固定 `stateless-r1`。
- `CLAUDE_EXECUTABLE`、canonical allowed roots 使用 server 已有配置。

reports root 是本地个人版信任存储，不等同签名。即使攻击者能写 report，fixed manifest + current bindings 仍阻止直接复用旧代码/旧 binary 报告；但能同时执行代码和伪造测试 evidence 的本地攻击者超出裸 hash 模型。

## 7. Gate API

```text
deriveCurrentBindings({ pluginRoot, claudeExecutable, allowedRoots })
  -> { S0, S1, S2, binding_fingerprint }

evaluateCapability({
  capability: "sealed_consult",
  pluginRoot,
  reportsRoot,
  hostId,
  runtimeProfile,
  claudeExecutable,
  allowedRoots,
  now
})
  -> {
       available,
       reason_code,
       computed_status,
       verified_stages,
       report_hash,
       evaluated_at
     }
```

生产 server 使用真实 binding provider；单元测试可以向 pure gate 函数传已计算 bindings，但 server 不接受环境变量直接注入 binding 值或 bypass flag。

## 8. TDD 顺序

### RED-A：默认无能力

- 无 report root、空 root、只有 S0、historical S1、provisional S2、expired S2 时，list 只有 setup，direct consult 返回 CAPABILITY_UNAVAILABLE。

### RED-B：完整链

- hermetic S0→S1→S2 qualified chain + current bindings + Host/profile 匹配时，list 出现 consult，call 可到达原 handler。
- 一个 Host 的报告不能开放另一个 Host。

### RED-C：binding mutation

- 修改任一 runtime file、lockfile、Claude executable、surface output、allowed root/source policy 后，下一次 call unavailable。

### RED-D：TOCTOU / list-call

- list 时 qualified，call 前 report 过期/文件改变，call 拒绝。
- direct call 从不信任此前 list 结果。

### RED-E：错误和隐私

- failure 使用唯一错误码/action；不包含 report evidence、source、token、完整绝对路径。

### GREEN / REFACTOR

1. binding resolver；
2. pure capability evaluator；
3. server list/call 接线；
4. setup 诊断附带 gate summary；
5. artifact/server/audit tests 生成 hermetic qualification bundle，不增加 bypass；
6. package artifact 加入 lockfile/build binding 输入。

## 9. 验收

- 当前仓库真实 report 状态下：`claude_consult` 不可见，direct call 拒绝；
- hermetic qualified bundle：source tree与解包 artifact 各完成一次 consult；
- mutation matrix 全部 fail closed；
- 不存在 `DISABLE_GATE`、`SKIP_REPORT_CHECK` 等生产 bypass；
- package/archive tests、server boundary tests、audit、typecheck 全绿；
- S3 仍 provisional，不能因 S0–S2 测试 bundle 而改变真实报告。

## 10. 非目标

- 本轮每次重新探测的性能可先保守；F2 qualification cache 后续优化，但不能缓存过期授权结果。
- 本轮不处理 MCP 并发/取消/shutdown；gate 必须先于这些数据面动作。
- 本轮不签发真实 S0–S2 report。
