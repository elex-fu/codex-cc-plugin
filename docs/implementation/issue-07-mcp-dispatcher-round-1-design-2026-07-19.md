# 问题 07 第一轮技术设计：MCP Dispatcher、Control Lane 与 Structured Result

## 1. 范围与结论

本问题只闭合`codex-cc-plugin`的stdio MCP运行控制面：串行解帧、初始化状态机、bounded queue、受控并发、in-flight registry、标准取消、只读status、EOF/信号shutdown、异常隔离和structured/text同源结果。

不实现异步job/session、不新增`claude_cancel`、不新增伪标准`shutdown` RPC、不生成真实S0–S3报告。MCP 2025-06-18明确使用`notifications/cancelled`取消原请求；stdio shutdown没有协议消息，由client关闭stdin，必要时再SIGTERM/SIGKILL。因此本项目把EOF/SIGTERM/SIGINT作为shutdown入口，把`claude_bridge_status`作为明确的项目只读工具，而不是冒充标准MCP method。

## 2. 当前实现缺口

`mcp/server.mjs`当前有以下问题：

1. `stdin.on('data', async ...)`的EventEmitter不会等待async callback；多个data event可并发修改共享buffer。
2. 同一个chunk内`await dispatch()`会把cancel排在长consult之后；另一个chunk虽可能并发进入，却没有registry和AbortController。
3. 没有initialized状态、version negotiation、重复initialize/active request ID规则。
4. 没有queue/concurrency上限；多个data callbacks可启动任意多个gate/probe/Claude进程。
5. stdin EOF、SIGTERM/SIGINT不会停止接单并取消in-flight child。
6. 顶层handler rejection可能形成unhandled rejection；未知输入与业务异常边界混在一起。
7. stdout没有集中writer/backpressure；当前虽单线程write，仍没有可证明的frame串行化和关闭语义。
8. tool result只有text fallback，没有`structuredContent`、`outputSchema`或`result_hash`。
9. capability gate、source resolver和runtime已支持fail-closed，但server没有把MCP request ID关联到runtime `AbortSignal`。

## 3. 协议决策

### 3.1 初始化状态机

状态固定：

```text
pre_init -> awaiting_initialized -> ready -> draining -> closed
```

- 第一条业务交互必须是`initialize`；`ping`可在非closed状态处理。
- client请求`2025-06-18`时原样协商；请求其他版本时server返回自身支持的`2025-06-18`，由client决定是否断开。
- 第一条有效`notifications/initialized`进入ready。
- ready之前的tools请求返回JSON-RPC server-not-initialized错误，不进入数据队列。
- active initialize重复请求返回Invalid Request；重复initialized notification忽略且不回复。
- request ID只接受string或safe integer；同一方向active ID不可重复。终态清理后允许后续复用，但不会把复用当作幂等重放。

### 3.2 标准取消

- method固定`notifications/cancelled`；参数`requestId`保留string/number类型，不做字符串化碰撞。
- unknown、malformed、already-terminal取消按规范忽略且不回复。
- queued请求：标记cancelled并从可运行集合移除，handler调用次数为0。
- running请求：触发其AbortController；runtime supervisor完成process-group cleanup。
- 一旦有效cancel赢得竞态，原请求不再发送JSON-RPC response，即使内部最终得到`CANCELLED` FailureEnvelope。
- 若response已由集中writer接受，后到cancel视为unknown/terminal；不得撤销或再发第二终态。

### 3.3 Shutdown

- 标准入口：stdin EOF；本机安全入口：SIGTERM/SIGINT；fatal入口：uncaughtException/unhandledRejection。
- 首次shutdown cause胜出，server进入draining并拒绝新data请求。
- queued全部取消且不执行；running全部abort；等待所有supervisor cleanup和writer flush后退出。
- graceful EOF/signal目标exit 0；fatal目标exit 1；超过固定shutdown deadline时写一条脱敏stderr并exit 1。
- shutdown期间不新增`shutdown` response；client已经通过transport终止表达意图。

## 4. Transport设计

新增`mcp/jsonl-transport.mjs`：

- 按Buffer接收stdin，严格按LF解帧，兼容CRLF；
- 单frame最大8 MiB，超限后进入fatal draining，避免无newline内存增长；
- 完整frame使用fatal UTF-8 decode；
- JSON array/batch直接Invalid Request，因为MCP 2025-06-18已移除batch；
- parse error返回`-32700`、invalid request返回`-32600`、unknown method返回`-32601`；
- notification永不产生response；
- writer只有一个promise chain，等待`drain`处理backpressure，每次只写一条`JSON.stringify(message)+'\n'`；
- server业务代码不能直接写stdout，日志只能写stderr。

reader只串行完成“bytes→frame→parse→分类”，不会await长任务。解析出的control消息立即处理；data request只提交scheduler，因此同一stdin chunk中的cancel也能越过队列。

## 5. Scheduler与Registry

新增`mcp/request-scheduler.mjs`，默认配置：

- `maxConcurrent=1`；
- `maxQueue=8`；
- `queueTimeoutMs=30_000`；
- 上限由进程启动配置读取，不允许MCP request覆盖；配置无效时启动失败。

registry entry：

```text
{ typedRequestId, state: queued|running|responding,
  controller, enqueuedAt, startedAt?, cancelled, responseCommitted }
```

规则：

- FIFO启动，最多`maxConcurrent`个running；
- queue满立即返回tool error `QUEUE_FULL`，不创建Claude child；
- queue等待超时返回`QUEUE_TIMEOUT`，不执行handler；
- handler throw只转换该tools/call为`INTERNAL_ERROR`，registry在finally清理并继续拉取下一项；
- queued cancel采用tombstone/显式remove，timer和entry都必须释放；
- snapshot只返回state、limit、queued/running和累计计数，不返回request ID、task、source、PID或错误正文。

`tools/list`、`ping`、initialize/cancel和`claude_bridge_status`走control lane；`claude_consult`和`claude_setup`走data scheduler。capability gate放在data job内部，避免未受限并发probe。

## 6. Status工具

新增always-available只读工具`claude_bridge_status`：

```json
{
  "status": "completed",
  "request_id": "bridge-generated-uuid",
  "bridge": {
    "state": "ready",
    "max_concurrent": 1,
    "max_queue": 8,
    "running": 1,
    "queued": 4,
    "accepted": 10,
    "completed": 5,
    "cancelled": 0,
    "rejected": 0
  }
}
```

它由tools/call承载但dispatcher按tool name识别为control，不进入data queue。它不提供cancel/shutdown能力，不暴露request ID列表。

## 7. Structured result与hash

新增`mcp/tool-result-projection.mjs`：

1. 接收一个JSON-safe业务envelope；
2. 加入`tool_result_schema_version=1`；
3. 对不含`result_hash`的完整core使用新domain `mcp-tool-result`计算hash；
4. 附加`result_hash`；
5. 使用deep canonical JSON生成唯一text fallback；
6. `structuredContent`复用同一projected object；
7. 返回`{content:[text], structuredContent, isError}`。

不能对含自身的对象直接hash，也不能分别构造text/structured结果。验证函数会删除`result_hash`后重算；任一nested mutation必须失败。

所有工具统一使用最小transport output schema：object、required `tool_result_schema_version`和`result_hash`、允许业务字段。`claude_consult`、`claude_setup`和status都声明`outputSchema`；业务级更细schema仍由现有consult/report validator负责。

## 8. 业务handler接线

- `handleConsult(input, {signal})`在source/capsule阶段检查abort，并把signal传入`runOneShotConsult`。
- `runOneShotConsult`已有pre-abort零spawn和running abort→supervisor cleanup能力。
- `runClaudeSetup`及identity/auth/surface/canary探针新增signal透传，保证setup也可取消和shutdown。
- capability unavailable、queue full/timeout、handler exception都产生稳定FailureEnvelope，再统一projection。
- 新增`QUEUE_FULL -> retry_fresh_request`；现有`QUEUE_TIMEOUT`继续使用。

## 9. TDD任务顺序

### T07-1 result projection

RED：tool descriptor无outputSchema；结果无structuredContent/hash；nested mutation无法检测。

GREEN：projection、hash verifier、consult/setup/status同源text/structured结果。

### T07-2 transport与lifecycle

RED：fragmented/multi-frame、invalid UTF-8、batch、重复initialize、ready前request、并发writer。

GREEN：bounded JSONL reader、single writer、状态机、version negotiation、ping。

### T07-3 scheduler/backpressure/status

RED：maxConcurrent、FIFO、queue full、queue timeout、handler throw、control status latency。

GREEN：bounded scheduler、registry snapshot、稳定QUEUE_FULL/QUEUE_TIMEOUT。

### T07-4 cancellation

RED：cancel queued/running/unknown/terminal、cancel-vs-response竞态、typed ID碰撞、listener/timer清理。

GREEN：queued零执行、running AbortSignal、有效cancel后原请求零response、无双终态。

### T07-5 EOF/signal/fatal shutdown

RED：EOF或SIGTERM时slow/ignore-term/child-process仍存活；新请求仍被接收。

GREEN：drain、abort all、supervisor reaped、writer flush、deadline和正确exit code。

### T07-6 server/artifact stress

RED：同chunk并发call+cancel、queue overflow、异常请求、structured/text parity、stdout purity。

GREEN：真实subprocess与解包artifact完整生命周期回归。

## 10. 验收

- 任何时刻running ≤ configured max；queued ≤ configured max；
- status/cancel/ping不随data queue长度线性等待；
- cancel queued启动数0；cancel running最终process group absent；
- 有效cancel后原request response数0；未取消request恰好一个response；
- EOF/SIGTERM后所有child/temp dir清理；
- 多请求stdout可逐行解析，无额外字节、stack或child stderr；
- `structuredContent`与text parse深相等，result hash重算一致；
- 单handler异常不杀server；fatal process-level异常安全shutdown；
- unpacked artifact重复同一矩阵。

## 11. 官方依据

- MCP 2025-06-18 Cancellation：`notifications/cancelled`、有效取消后应停止并不回复原请求；
- MCP 2025-06-18 Lifecycle：stdio shutdown无专用消息，使用stdin close/等待/SIGTERM/SIGKILL；
- MCP 2025-06-18 Tools：structuredContent应同时提供serialized JSON text fallback；声明outputSchema后server结果必须符合。

**第一轮结论：方向可实施，进入第二轮竞态与兼容性审查。**
