# 问题 07 实施报告：MCP Dispatcher、取消、背压与关闭

## 1. 结论

问题 07 已按两轮设计和 T07-1→T07-6 的顺序完成。当前 stdio server 不再是无界逐行 callback：transport、MCP lifecycle、FIFO scheduler、typed in-flight registry、标准取消、status control lane、single writer、structured result projection 与 shutdown drain 已形成独立可验证闭环。

协议基线固定为 MCP `2025-06-18`。取消只接受标准 `notifications/cancelled`；有效取消在响应提交前获胜时不发送原 request response。stdio shutdown 使用 stdin EOF 或 OS signal，不新增私有 shutdown/cancel RPC。

## 2. TDD 实施证据

### 2.1 T07-1 result projection

新增 `tool-result-projection.mjs` 和独立 `mcp-tool-result` hash domain：

- 所有 tool 都声明同一 `outputSchema`；
- `structuredContent` 与唯一 canonical JSON text fallback 表示同一对象；
- `tool_result_schema_version=1`；
- `result_hash`只哈希不含自身的core，避免自引用；
- structured/text/hash任一突变均由verifier拒绝；
- caller不能覆盖transport保留字段。

### 2.2 T07-2 transport 与 lifecycle

新增有界 JSONL reader/writer 和严格 lifecycle：

- frame按UTF-8 bytes计量，默认上限32 MiB；
- 支持fragmented input和一个chunk内多frame；
- malformed UTF-8、JSON和batch分别拒绝，oversized frame持续discard到LF后恢复；
- writer使用单一Promise链，避免并发response字节交织；
- `initialize`要求protocolVersion、capabilities和clientInfo；
- 必须完成`initialize → notifications/initialized`后才开放业务请求；
- draining/closed不再接收新业务。

### 2.3 T07-3 scheduler 与 backpressure

新增有界 FIFO scheduler：

- concurrency默认1、可配置1–4；queue默认8、可配置0–64；
- queue admission、queue timeout和running计数由一个状态机维护；
- request ID按`string`/`number`分域，`1`和`"1"`不冲突；
- active duplicate ID拒绝但不替换原job；
- handler throw只失败当前job，下一FIFO job继续；
- status走control lane，在data queue满时仍可观测非敏感计数；
- queue full/timeout返回稳定`QUEUE_FULL`/`QUEUE_TIMEOUT`，`claude_started=false`且可重试动作固定为`retry_fresh_request`。

### 2.4 T07-4 cancellation 与response commit

queued/running cancellation共用typed registry和AbortController：

- queued cancel不执行handler且不发原response；
- running cancel立即abort，但entry只在handler/supervisor cleanup完成后释放；
- handler完成到writer提交前的cancel仍可获胜；
- `commitResponse()`成功后晚到cancel被忽略，确保恰好一个terminal response；
- unknown、malformed或已完成request的cancel静默忽略；
- 未增加`claude_cancel`工具或协议外任务模型。

### 2.5 T07-5 signal 与shutdown drain

同一job signal已贯穿 capability binding/gate、setup identity/auth/surface/canary/sandbox probe 和one-shot runtime。黑盒测试在 capability `--version` probe挂起时取消，确认probe process group消失、原response被抑制且下一consult恢复成功。

runtime临时目录清理从fire-and-forget改为返回事务的一部分：

- 返回前必须等待recursive cleanup；
- cleanup失败返回`PROCESS_CLEANUP_FAILED`，不得返回业务成功；
- 不输出临时路径或底层异常详情。

EOF、SIGTERM和writer failure均停止admission、取消queued/running、等待scheduler idle和writer flush。EOF/SIGTERM在child运行时退出0；stdout writer failure执行fatal drain、退出1；三类场景均实测process group残留为0。

### 2.6 T07-6 server/artifact integration

server composition root现包含：

- `claude_setup`、`claude_bridge_status`，资格有效时再列出`claude_consult`；
- `tools/list`和setup/consult均进入bounded data scheduler；
- status和ping走control path；
- strict lifecycle、protocol error隔离和single writer；
- thin direct-entry guard，并以双方realpath比较兼容macOS `/var`与`/private/var`别名；
- setup report显式省略未观测字段，不再以`undefined`污染canonical projection。

burst黑盒在`concurrency=2, queue=8`下同chunk提交10个request（含number `80`和string `"80"`），全部得到完整、可校验、互不交织的canonical response。解包artifact用同一严格握手、资格gate和sealed consult通过。

## 3. 固定运行边界

- protocol version：`2025-06-18`；
- max frame：默认33,554,432 bytes，可配置1–64 MiB；
- max concurrent：默认1，范围1–4；
- max queue：默认8，范围0–64；
- queue timeout：默认30 s，范围1 ms–300 s；
- shutdown timeout：默认15 s，范围1–120 s；
- status不公开request ID、task、path、prompt或child PID；
- sync stdio request不持久化，server重启后不提供恢复语义。

## 4. 主要文件

- `mcp/jsonl-transport.mjs`
- `mcp/mcp-lifecycle.mjs`
- `mcp/request-scheduler.mjs`
- `mcp/tool-result-projection.mjs`
- `mcp/server.mjs`
- `mcp/runtime-adapter.mjs`
- `mcp/setup-probe.mjs`
- `mcp/capability-bindings.mjs`
- `mcp/capability-gate.mjs`
- `mcp/errors.mjs`
- `test/unit/jsonl-transport.test.mjs`
- `test/unit/mcp-lifecycle.test.mjs`
- `test/unit/request-scheduler.test.mjs`
- `test/unit/tool-result-projection.test.mjs`
- `test/unit/server-lifecycle.test.mjs`
- `test/integration/artifact-runtime.test.mjs`

## 5. 最终验证

- server lifecycle/dispatcher黑盒：11 passed / 0 failed；
- `npm test`：265 passed / 0 failed；
- `npm run test:audit`：26 passed / 0 failed；
- `npm run verify:artifact`：3 passed / 0 failed；
- `npm run typecheck`：0 error；
- `npm run lint`：fallback checks通过；ESLint依赖未安装，不能表述为完整ESLint通过。

额外故障证据包括：queue full、queue timeout、queued/running cancel、capability probe cancel、duplicate active ID、malformed request恢复、setup projection、typed burst、EOF、SIGTERM、writer EPIPE fatal drain和临时目录cleanup failure。

## 6. 保留限制

- 不实现异步job get/result/cancel、MCP Tasks或progress notification；
- 不持久化in-flight registry；
- `ping`与status是control lane，但不会绕过lifecycle或成为资格票据；
- process-level `uncaughtException`与`unhandledRejection`使用同一fatal drain，当前可重复黑盒故障入口采用writer failure，不引入生产测试后门；
- 真实S0–S3报告尚未基于新source tree/bindings重建，留到问题08；
- marketplace安装、cachebuster、升级/回滚/卸载生命周期尚未闭合，留到问题08。

## 7. 完成判定

问题07的独立可验证能力范围已闭合，可以进入问题08的两轮设计与TDD。项目总目标、问题08、R1总体验收和F5–F7仍未完成。
