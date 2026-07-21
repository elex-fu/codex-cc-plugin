# 问题 05 第一轮技术设计：Supervisor 取消、进程组清理与 Reap 证据

## 1. 目标与边界

本问题只闭合 `codex-cc-plugin` 的子进程监督能力：pre-abort、first-terminal-cause-wins、TERM→KILL、同一 POSIX process group 内的后代清理、direct child close/reap 观察和 cleanup failure。它不实现 MCP queue/status/shutdown control lane，也不生成真实 S0–S3 资格报告。

目标不是“调用过 kill 就算完成”，而是：`spawnProcess()` 返回前必须得到可验证的 direct child 与 process group 清理结论；清理失败不能返回业务成功。

当前 artifact 只声明 macOS。本阶段把实现边界明确为 POSIX process-group backend；非 POSIX 平台 fail closed，不以同一代码路径伪装已支持。

## 2. 当前实现检查

### 2.1 已有正确基础

- `spawn(..., {shell:false, detached:true})`，POSIX 下 child 成为独立 process group leader；
- stdout/stderr 以 Buffer 计 byte，超限会发起终止；
- runtime adapter 已透传 AbortSignal；
- env 使用固定 allowlist；
- normal/timeout/overflow 基础测试全绿。

### 2.2 必须修正的问题

1. **pre-abort 丢失**：已 aborted 的 signal 在 listener 注册后不会重新派发事件，当前仍会启动 child，并可能一直等到 timeout。
2. **终止原因非原子**：timeout、abort、stdout/stderr overflow 可分别修改多个 boolean 并重复调用 `shutdown()`，没有唯一 terminal cause。
3. **重复 shutdown timer/listener**：每次 `shutdown()` 都创建 grace timer 和 `close` listener，竞态可产生多次 TERM/KILL 与悬挂 listener。
4. **父进程 close 被误当成整组消失**：`child.close` 会清除 KILL timer。父进程响应 TERM 先退出、孙进程忽略 TERM 时，剩余 group 不会升级 KILL。
5. **`waitForExit` 返回 `null` 后继续成功路径**：2 秒后 `terminateTree()` 最多发送信号，但没有证明 direct child close 或 group absence；调用方仍能得到普通结果。
6. **错误被吞掉**：`process.kill` 除“目标已不存在”外的 EPERM/其他异常也被当作 gone；无法区分清理成功与无权清理。
7. **`reapProcessGroup` 只等待固定 grace**：发送 KILL 后不观察 group absence，返回 `true` 只表示曾发送 TERM，不表示 residual=0。
8. **fake 缺少真实孙进程模式**：注释提到 child-process，但 `FAKE_MODES` 没有该模式；`ignore-term` 的 subprocess keeper 被 `unref()`，不能把“持续存活”作为可靠契约。
9. **结果缺少清理证据**：现有 `killed/timedOut` 不能说明信号序列、direct close、group absence、cleanup deadline 或失败原因。

## 3. 核心模型

### 3.1 原因与清理结果分离

`terminal_cause` 记录第一个终止原因，一旦设置不再改变：

- `natural_exit`
- `spawn_error`
- `cancelled`
- `timeout`
- `stdout_limit`
- `stderr_limit`

`cleanup_status` 单独记录：

- `not_started`：pre-abort，未创建 child；
- `not_required`：direct child close 且 group 已不存在；
- `completed`：发现 residual group，TERM/KILL 后确认消失；
- `failed`：deadline 内无法证明 direct close 或 group absence，或 signal/probe 出现非 ESRCH 错误。

cleanup failure 不改写原始 terminal cause，但覆盖最终业务成功并返回独立 supervisor error。

### 3.2 状态机

```mermaid
stateDiagram-v2
    [*] --> validating
    validating --> not_started: signal already aborted
    validating --> starting
    starting --> running: child + process group created
    starting --> exited: spawn error / no child
    running --> terminating: cancel / timeout / stdout limit / stderr limit
    running --> observing_cleanup: direct child close
    terminating --> observing_cleanup: TERM sent
    observing_cleanup --> killing: group remains after grace
    killing --> exited: direct close observed + group absent
    observing_cleanup --> exited: direct close observed + group absent
    observing_cleanup --> cleanup_failed: deadline / signal / probe failure
    killing --> cleanup_failed: deadline / signal / probe failure
    not_started --> [*]
    exited --> [*]
    cleanup_failed --> [*]
```

关键点：direct child `close` 与 process group absence 是两个独立条件。`close` 不能取消对 residual group 的 KILL escalation。

### 3.3 SpawnResult 扩展

保持现有字段兼容，并增加：

```js
{
  terminalCause,
  supervisorState,
  cleanup: {
    status,
    backend: 'posix-process-group',
    pid,
    processGroupId,
    signalSequence: [
      { signal: 'SIGTERM', outcome: 'delivered' },
      { signal: 'SIGKILL', outcome: 'delivered' }
    ],
    directChildCloseObserved,
    processGroupAbsent,
    killGraceMs,
    cleanupDeadlineMs
  }
}
```

`timedOut`、`outputLimitHit`、CANCELLED error 均从唯一 cause 派生，不能由竞争回调独立置位。`killed` 表示监督器确实进入了 signal cleanup，不表示 cleanup 已成功。

新增稳定错误：

- `PROCESS_SUPERVISION_UNAVAILABLE`：平台/backend不能提供所需语义；
- `PROCESS_CLEANUP_FAILED`：不能在 deadline 内证明清理完成。

两者进入 error registry；runtime adapter 映射为严格 FailureEnvelope。

## 4. POSIX 清理算法

### 4.1 pre-abort

完成参数校验后、调用 spawn 前检查 `signal.aborted`。若已取消：

- 不调用 spawn；
- 返回 `terminalCause='cancelled'`；
- error.code=`CANCELLED`；
- cleanup.status=`not_started`；
- pid/processGroupId 不存在。

spawn 与 abort listener 注册之间没有 `await`；listener 注册后再检查一次 aborted，消除边界竞态。所有 listener/timer 在 `finally` 中移除。

### 4.2 first cause wins

实现单一 `claimTerminalCause(cause)`：仅第一次从 unset 切换成功。timeout、abort、两路 output limit 和 child close/error 全部调用它；失败的后续 claim 不改状态、不再发信号。

child `close` 先赢时 cause=`natural_exit`；之后到达的 abort/timeout不能把成功退出改成 cancelled/timeout。abort先赢时，即使 child 随后 exit 0，cause仍为 cancelled。

### 4.3 group probe

POSIX 使用 `process.kill(-pgid, 0)`：

- success：group 存在；
- `EPERM`：group 存在但无权限，不能当作 absent；
- `ESRCH`：group 不存在；
- 其他错误：probe failure。

不得以 `process.kill(pid, 0)` 代替 group probe，因为 leader 退出不代表孙进程退出。

### 4.4 TERM→grace→KILL→deadline

无论终止由 cancel/timeout/limit 触发，还是 natural exit 后发现 group 仍存在，均使用同一 cleanup primitive：

1. probe group；不存在则不发信号；
2. 发送 group SIGTERM 并记录 outcome；
3. 在 `killGraceMs` 内事件/短轮询等待 group absence；
4. group 仍存在则发送 SIGKILL并记录 outcome；
5. 在独立 `cleanupDeadlineMs` 内等待 group absence；
6. 同时要求 direct child `close` 已观察；
7. 任一条件无法证明则 cleanup failed。

总硬上限为 `killGraceMs + cleanupDeadlineMs + 固定调度容差`。不能固定 sleep 后无检查返回。

Node 的 ChildProcess `close` 表示 direct child 已由 libuv观察退出且 stdio 已关闭；项目不声称 Node 能对非 direct grandchildren 执行 waitpid，而是以 group absence 作为 residual=0 证据。

### 4.5 cleanup fault injection

实现 `createProcessSupervisor(deps)`，默认注入 Node `spawn/process.kill/timer/platform`；生产导出的 `spawnProcess` 使用默认依赖。测试通过 factory 注入 kill/probe failure，验证 EPERM、deadline 和 close 缺失不会返回成功。

依赖注入不是 MCP 输入，不暴露给 tool caller；它只是模块构造级测试/backend seam。

## 5. Fake executable 扩展

新增受控 `child-process` 模式：

- fake parent 在自己的 process group 内 spawn 一个 grandchild；
- grandchild安装 SIGTERM ignore handler并写入测试指定 marker directory；
- parent保持运行，但自身不忽略 TERM；
- timeout/cancel后 parent先 close，grandchild继续存活，迫使 supervisor按 group liveness 升级 SIGKILL；
- marker只记录 PID/ready，不记录环境 secret。

修正 `ignore-term`：保留 ref'ed interval，确保 subprocess真实忽略 TERM并持续存活到 SIGKILL。

受控参数仅允许 `--fake-mode` 和专用 `--marker-dir`；不接受任意脚本或 shell string。

## 6. TDD 任务顺序

### T05-1 Fake lifecycle fixtures

RED：

- `FAKE_MODES` 不含 child-process；
- ignore-term subprocess可能自行结束；
- child marker/grandchild不存在。

GREEN：实现真实 ignore-term 和 child-process fixture。fixture测试只验证故障行为，不绕过 production supervisor做最终清理断言。

### T05-2 Pre-abort 与唯一原因

RED：

- pre-aborted signal + injected spawn counter证明旧代码仍调用 spawn；
- abort/timeout/overflow竞争可同时得到多个标志；
- listener未完全释放。

GREEN：实现 cause arbiter、pre-abort和派生兼容字段。增加自然退出先赢、abort先赢两种顺序测试。

### T05-3 TERM→KILL 与 residual=0

RED：

- ignore-term必须出现 `['SIGTERM','SIGKILL']`；旧结果无证据；
- child-process中 parent close 后 grandchild仍存活，旧 supervisor提前返回；
- `process.kill(-pgid,0)` 在返回后仍成功。

GREEN：统一 group cleanup；测试等待 marker ready，调用生产 `spawnProcess`，返回后断言 group absent、direct close、grandchild PID消失、总耗时在硬上限内。

### T05-4 Cleanup failure fail-closed

RED：注入 EPERM、group永久存在、direct close不出现，旧 API无法区分并可能成功。

GREEN：返回 `PROCESS_CLEANUP_FAILED`、cleanup.status=`failed`；runtime adapter不得解析/接受即使 stdout里已有合法 success envelope。

### T05-5 Legacy reaper 与全量回归

把 `reapProcessGroup` 改为复用相同 cleanup primitive并返回结构化 evidence；若保留 boolean兼容 wrapper，不能再被资格检查当作 residual=0 证据。

运行 supervisor/fake/runtime selected tests、完整 `npm test`、audit、typecheck、lint、artifact unpack integration。真实 report不在本项升级。

## 7. 验收条件

- pre-abort 启动子进程数为 0；
- 每次调用只有一个 terminal cause；
- TERM/KILL signal sequence可观测且无重复；
- direct child close observed为 true；
- timeout/cancel/overflow/ignore-term/child-process后 process group absent为 true；
- cleanup failure接受率为0，合法 model stdout也不能覆盖清理失败；
- 超限/取消到 fully-cleaned硬上限由 grace+deadline计算；
- 非 POSIX backend不启动 child并稳定失败；
- 主测试、审计、类型和 artifact集成零回归；
- 不分析或修改 Claw Desktop。

## 8. 第一轮结论

当前 supervisor 只能证明“direct child大概率被终止”，不能证明同组后代 residual=0。建议按 T05-1→T05-5 实施，但必须先进行第二轮反向评审，重点检查“process group absence是否被过度表述为完整进程树 reap”、natural exit遗留后代、cleanup fault injection与跨平台声明。
