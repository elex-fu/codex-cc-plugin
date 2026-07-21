# 问题 07 第二轮技术检查：MCP 竞态、兼容与停机语义

## 1. 评审结论

第一轮方向正确，但需按本轮修正后实施。核心边界不变：标准`notifications/cancelled`、无伪shutdown RPC、bounded data/metadata lane、只读status control lane、EOF/信号drain、同源structured/text projection。

## 2. 第一轮修正

### 2.1 8 MiB frame上限不足

source aggregate允许3.5 MiB UTF-8；反斜线/引号会2倍JSON转义，control code可能6倍，再加context/task/path/label，8 MiB会在业务validator前错误杀死可分类请求。

修正：单frame固定32 MiB。超过后reader进入discard-until-LF，仅返回一次frame-too-large协议错误并保持buffer有界；不因一个超大frame自动杀server。32 MiB不是业务输入授权，后续schema/aggregate/capsule 4 MiB gate仍照常拒绝。

### 2.2 tools/list不是无限制control

当前`tools/list`调用`evaluateCapability -> deriveCurrentBindings -> Claude --version/--help`，会启动外部进程。若绕过所有限流，攻击者可用并发list拖垮bridge。

修正：

- 真正control lane仅initialize/initialized、cancel、ping、`claude_bridge_status`和transport shutdown；
- tools/list、claude_setup、claude_consult都进入同一bounded scheduler；
- tools/list admission失败使用JSON-RPC server-busy错误；tools/call admission失败使用可见tool FailureEnvelope；
- capability check位于job内部；每次consult仍即时重验，不把旧list结果当授权票据。

### 2.3 Gate/probe也必须可取消

只把signal传给`runOneShotConsult`不足以满足shutdown cleanup：tools/list/setup/call gate中的identity/surface/auth/canary也可能有child。

修正：signal沿以下链传递：

```text
dispatcher job controller
  -> consultCapability/evaluateCapability/deriveCurrentBindings
  -> resolveExecutableIdentity/probeClaudeSurface
  -> spawnProcess

dispatcher job controller
  -> runClaudeSetup
  -> identity/auth/surface/canary/sandbox probes
  -> spawnProcess
```

每个串行阶段前后检查abort。abort后不得写setup report或启动下一probe。

### 2.4 Cancel-vs-response分界必须可定义

“handler完成”不等于client已收到response。若完成后、writer排队前cancel到达，仍可能双重解释。

修正：

- handler result先回到registry；
- 若entry未cancel，dispatcher原子地设置`responseCommitted=true`并把完整frame交给single writer；
- commit之前cancel赢：abort/suppress，原response数0；
- commit之后cancel视为terminal/unknown，已提交response继续写；
- registry只在writer settle后最终删除，重复active ID在此之前仍拒绝。

不尝试撤销已交给writer的frame。

### 2.5 Queue状态与timer清理

queue长度只计算等待项，不含running。`maxQueue=0`表示只允许立即取得slot的请求。

- queue full在admission时判断；
- queue timeout只适用于queued；开始running前clear timer；
- cancel queued、shutdown和handler terminal都必须clear timer且只settle一次；
- queue使用entry对象/tombstone，drain时跳过terminal项并定期压缩，不能用永不清理的ID set；
- scheduler counters使用单线程状态转换更新，不从Promise数量猜测。

### 2.6 QUEUE_FULL的错误语义

新增`QUEUE_FULL`，action=`retry_fresh_request`，`retryable=true`。错误registry新增统一`isRetryableErrorCode()`；FailureEnvelope validator不能继续写死只有`QUEUE_TIMEOUT`可重试。

`QUEUE_TIMEOUT`保持同一action/retryable。queue full/timeout都保证`claude_started=false`，该字段进入允许的ErrorDetail。

### 2.7 初始化兼容策略

规范要求initialize先行并随后initialized。实施时测试和artifact harness全部改为真实顺序：

```text
initialize request -> initialize response -> notifications/initialized -> operation
```

不保留“直接tools/call也执行业务”的legacy路径。缺少/非法JSON-RPC id、method、params按协议错误处理。initialize params必须是object；`protocolVersion`缺失按当前旧harness兼容为server版本只会掩盖真实Host缺陷，因此明确拒绝。

### 2.8 Result projection schema不能和业务union冲突

consult success、FailureEnvelope、setup report和status的`status`集合不同。给所有tool声明一个伪精细union会产生schema谎言。

修正：公共transport output schema只要求：

- `tool_result_schema_version: 1`；
- `result_hash: sha256:<64hex>`；
- object允许业务字段。

细粒度业务shape仍由consult output、FailureEnvelope和setup validators负责。projection拒绝caller已有`result_hash/tool_result_schema_version`，避免字段覆盖；hash core包含schema version和完整业务对象，不含hash自身。

### 2.9 stdout writer失败是fatal transport错误

single writer的write/drain/error任一失败意味着无法保证响应完整性。不能只让该request失败后继续。

修正：writer rejection触发fatal draining、abort全部data job、固定stderr诊断和exit 1；禁止再尝试在损坏stdout上发送JSON-RPC错误。

### 2.10 Status字段与可观测边界

status可公开：lifecycle state、limits、queued/running和accepted/completed/cancelled/rejected/failed计数。不得公开active IDs、任务、workspace/source、PID/PGID、report路径、错误message或时间戳明细。

tools/list在未资格时返回`claude_setup + claude_bridge_status`；资格通过再增加`claude_consult`。status tool本身不触发capability probe。

### 2.11 Shutdown deadline与退出

- 第一次shutdown cause固定；重复EOF/signal幂等。
- 停止reader admission后才cancel queue/running，避免新entry插入drain窗口。
- 等待scheduler idle、所有supervisor cleanup及writer已有frames完成。
- EOF/SIGTERM/SIGINT正常drain exit 0；fatal或deadline exit 1。
- deadline timer不因child close提前被错误取消；成功drain必须clear timer和所有signal listener。
- 测试不得只断言server process退出，还要用fixture marker/PID probe证明child/process group absent。

### 2.12 单请求异常与process-level fatal分开

- handler throw：tools/call投影`INTERNAL_ERROR`，tools/list返回JSON-RPC internal error；server继续。
- malformed/unknown request：协议错误；server继续。
- programmer-level unhandled rejection/uncaught exception、writer failure：fatal drain并退出1。
- 外部错误只返回固定分类；stderr不打印stack、source、child stderr或token。

## 3. 修正后的模块边界

### 3.1 `jsonl-transport.mjs`

bounded reader、strict UTF-8、batch rejection、single backpressure writer；无业务逻辑。

### 3.2 `request-scheduler.mjs`

FIFO、queue/concurrency/timer、typed ID registry、AbortController、snapshot、shutdown；不理解MCP tool内容。

### 3.3 `tool-result-projection.mjs`

schema version、domain hash、canonical text、structuredContent、verifier；不调用Claude。

### 3.4 `server.mjs`

薄composition root：lifecycle、message classification、business handler、signal/EOF/fatal wiring。可测试primitive不依赖import server entry触发main。

## 4. 最终TDD顺序

1. **T07-1 RED/GREEN**：projection/outputSchema/hash mutation/text parity。
2. **T07-2 RED/GREEN**：reader/writer、32 MiB discard、batch、init/version/ping。
3. **T07-3 RED/GREEN**：scheduler FIFO/concurrency/full/timeout/status/exception。
4. **T07-4 RED/GREEN**：queued/running cancel、no-response、typed ID、commit竞态。
5. **T07-5 RED/GREEN**：signal贯穿gate/setup/runtime、EOF/SIGTERM/fatal drain、residual=0。
6. **T07-6 RED/GREEN**：server stress、stdout purity、artifact integration、全量回归。

每步先保留契约性RED，再最小GREEN；未通过当前步不得进入下一步。

## 5. 验收矩阵

| 场景 | 唯一结果 |
|---|---|
| pre-init tools request | JSON-RPC not-initialized，0 job |
| duplicate active ID | Invalid Request，原job不受影响 |
| queue full tools/call | QUEUE_FULL + claude_started=false |
| queue full tools/list | JSON-RPC server busy |
| queue timeout | QUEUE_TIMEOUT + 0 handler |
| cancel queued | 0 handler、0原response |
| cancel running before commit | signal aborted、cleanup complete、0原response |
| cancel after writer commit | 忽略cancel、恰好1 response |
| unknown/malformed cancel | 忽略、0 response、server存活 |
| status under full queue | 立即response，计数一致 |
| handler throw | 单request失败，下一request成功 |
| stdout writer error | fatal drain、exit1 |
| EOF/SIGTERM with child | stop admission、abort、group absent、exit0 |
| fatal with child | abort、group absent、exit1 |
| structured/text mutation | hash verifier失败 |
| unpacked artifact | 同一lifecycle矩阵通过 |

## 6. 不提前实现

- 不新增异步job get/cancel/result；
- 不持久化inflight状态；stdio server重启后没有可恢复同步request；
- 不实现MCP Tasks草案；
- 不提供progress notification，除非后续Host资格证明需要且另行设计token预算；
- 不把status工具变成资格或授权票据；
- 不重建真实S0–S3报告，留到问题08。

## 7. 准入清单

- [x] 标准cancel后不回复原request。
- [x] shutdown使用transport/OS，不伪造协议method。
- [x] tools/list外部probe也受bounded scheduler和cancel约束。
- [x] response commit竞态有单一分界。
- [x] frame和业务预算分层，内存有硬上限。
- [x] setup/gate/runtime全部消费同一job signal。
- [x] result hash不自引用，所有tool output schema真实可满足。
- [x] writer failure与handler failure分层。
- [x] status无敏感inflight详情。
- [x] 不提前进入问题08或异步job。

**第二轮结论：修正后准入T07-1 RED。**
