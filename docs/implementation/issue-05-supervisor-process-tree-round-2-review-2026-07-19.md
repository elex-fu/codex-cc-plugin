# 问题 05 第二轮技术检查：Supervisor 取消与 POSIX Process Group

## 1. 评审结论

第一轮识别的问题和 TDD 主线正确，但有几处保证范围和接口必须修正。修正后的方案可进入 T05-1 RED；验收声明限定为：**direct child 被 close/reap 观察，且 supervisor 创建的 POSIX process group 在返回前确认不存在。**

不能把该结果夸大为对主动 `setsid()`/重新建组的恶意后代提供通用 OS 级进程树保证。真实 Claude/Node launcher 的同组行为必须在后续 S0/S1 资格探针中验证。

## 2. 对第一轮的修正

### 2.1 `terminal_cause` 与 cleanup override不能混为一谈

first cause只记录业务生命周期触发源：natural exit、spawn error、cancel、timeout、stdout/stderr limit。cleanup failure是监督结果，不参与 first-cause竞争。

若 cause=cancelled但清理失败：

- supervisor evidence仍保留 `terminalCause='cancelled'`；
- 最终 `error.code` 必须是 `PROCESS_CLEANUP_FAILED`；
- runtime先检查 cleanup failure，再检查 CANCELLED/TIMEOUT；
- 不能向调用者谎报“取消已完成”。

### 2.2 `killed` 不等于 cleanup完成

兼容字段 `killed` 只表示进入了 signal termination路径；资格和调用逻辑不得用它判断 residual=0。唯一可用于本 backend 清理结论的是：

- `cleanup.status === 'completed' | 'not_required'`；
- `cleanup.directChildCloseObserved === true`（真实 child启动时）；
- `cleanup.processGroupAbsent === true`；
- `cleanup.backend === 'posix-process-group-v1'`。

pre-abort 是例外：没有 child，status=`not_started`，close/group字段为 `not_applicable`，不能伪造 true。

### 2.3 cleanup deadline必须覆盖 direct close

不能只在 SIGKILL 后等待 group absence，再无界等待 `close`。KILL escalation后使用同一个绝对 cleanup deadline同时等待：

- process group absent；
- direct child `close`；
- stdout/stderr close/drain完成。

deadline到达后无论哪一项缺失都 cleanup failed。硬上限按 `killGraceMs + cleanupDeadlineMs` 计算；所有 timer在 finally清除。

### 2.4 normal exit也必须检查 residual group

child exit 0不是跳过 cleanup的理由。direct close后立刻 probe `-pgid`：

- group absent：`not_required`；
- group仍存在：设置 `residualGroupDetected=true`，执行 TERM→KILL；
- 清理成功后可保留原 exit code/result，但 lifecycle证据必须记录发生过 residual cleanup；
- 清理失败则覆盖成功。

这正好覆盖“parent正常/响应TERM退出，grandchild仍活着”的当前缺陷。

### 2.5 process group不是任意完整进程树

`detached:true` 创建独立 POSIX group，同组 descendant可由负 PGID信号覆盖。但 descendant若主动 `setsid()` 或改变 process group，会逃出该范围。Node 标准库在macOS上也没有 cgroup/subreaper语义。

因此：

- evidence命名为 `processGroupAbsent`，不命名为 `completeTreeReaped`；
- S0 check只能声明 `residual_processes_in_supervised_group=0`；
- 真实 Claude launcher probe必须确认 wrapper/native child未脱组；未证明时保持 provisional；
- 本轮 child fixture必须继承 PGID，用来验证承诺范围，不制造超出后端能力的setsid场景。

### 2.6 裸 PID `reapProcessGroup` 不能成为资格证明

事后仅拿一个 PID/PGID清理存在 PID重用和误杀无关进程的风险。当前导出函数没有调用方，测试也没有真正使用它。

修正方案：

- production `spawnProcess` 只在仍持有本次 ChildProcess句柄和刚创建的 PGID时执行 cleanup；
- 删除或明确 deprecated现有裸 PID reaper，不把其 boolean返回用于 report evidence；
- 若为了内部失败清扫保留 helper，命名为 `attemptProcessGroupCleanup`，返回结构化 attempt evidence，并明确不等于 ownership/qualification proof；
- 测试失败的 `t.after` 可在同一短生命周期中使用记录的本次 PGID兜底，但不能写入资格报告。

### 2.7 signal error分类必须严格

signal/probe统一分类：

- ESRCH：目标已不存在，成功的 absence observation；
- EPERM：目标存在但无权操作，cleanup failed；
- 其他错误：cleanup failed；
- signal调用返回成功：仅表示 delivered，不表示进程已退出。

不得使用空 catch把 EPERM当作“already gone”。外部 FailureEnvelope使用固定脱敏消息，不拼接底层 OS error/path/PID。

### 2.8 non-POSIX必须在spawn前 fail closed

默认 backend只接受 `darwin/linux/freebsd` 等具备负 PGID signal语义的平台。非 POSIX且未提供已资格 backend时：

- 不调用 spawn；
- 返回 `PROCESS_SUPERVISION_UNAVAILABLE`；
- cleanup.status=`not_started`；
- error action=`request_policy_change`。

pre-abort优先于 backend检查：用户已取消的请求稳定返回 CANCELLED且不启动进程；它不需要宣称 backend能力。

### 2.9 spawn error 与真实 child必须分开

spawn `error`且没有 PID时不存在可清理child，记录 `terminalCause='spawn_error'`、cleanup=`not_started`。若已经取得 PID后再出现error，仍必须按真实 group执行cleanup。

stdin listener必须在write前安装，吸收/分类 EPIPE；child的 `error/exit/close` listener在spawn后立即安装，避免极快退出丢事件。

### 2.10 fault injection不能制造真实泄漏

`createProcessSupervisor(deps)` 是确认的测试 seam，但 cleanup failure测试优先使用 synthetic child/backend；若使用真实 child，必须在 `t.after` 用默认 backend和本次 PGID兜底清理。

factory只接受构造时依赖，不把 kill/probe函数放入每次 `spawnProcess` 的 tool/runtime options，防止生产caller意外替换安全 primitive。

### 2.11 fake child fixture必须先ready再进入故障窗口

`child-process` parent必须等待 grandchild完成 SIGTERM handler安装并写ready marker后，才写 parent ready marker并保持运行。测试给足 timeout并验证两个 marker；若未ready，测试失败而不是把“没产生孙进程”误判为清理成功。

fixture的 marker目录由受控argv传入并由测试创建；fake不得创建任意命令、解释 shell或读取额外source。

### 2.12 竞态测试同时需要确定性单元层和真实子进程层

只做 20 次定时race会flaky，只测纯 arbiter又无法证明信号路径。采用两层：

1. cause arbiter单元测试按明确事件顺序穷举，保证一次提交；
2. 真实 subprocess分别验证 natural-first、abort-first、timeout、overflow；
3. 小规模重复只作为稳定性回归，不依赖“同一毫秒谁先”作为固定预期。

listener泄漏使用 `node:events.getEventListeners(signal, 'abort')` 在返回后断言恢复为调用前数量。

## 3. 最终接口决策

### 3.1 兼容字段

保留：`exitCode/exitSignal/stdout/stderr/*Bytes/*Truncated/timedOut/killed/outputLimitHit/error`。

派生规则：

- `timedOut = terminalCause === 'timeout'`；
- `outputLimitHit` 仅由 stdout/stderr limit cause设置；
- CANCELLED error仅在 cause=cancelled且cleanup成功时设置；
- cleanup failure具有最终错误优先级；
- nonzero natural exit仍由 runtime映射为 `CLAUDE_PROCESS_FAILED`。

### 3.2 新字段

```json
{
  "terminalCause": "cancelled",
  "supervisorState": "exited",
  "cleanup": {
    "status": "completed",
    "backend": "posix-process-group-v1",
    "signalSequence": [
      {"signal":"SIGTERM","outcome":"delivered"},
      {"signal":"SIGKILL","outcome":"delivered"}
    ],
    "directChildCloseObserved": true,
    "processGroupAbsent": true,
    "residualGroupDetected": true,
    "killGraceMs": 100,
    "cleanupDeadlineMs": 1000
  }
}
```

PID/PGID可在内部结果中用于测试/诊断，但server/runtime默认不把它们投影到MCP FailureEnvelope。

## 4. 修正后的 TDD 顺序

1. **T05-1 RED/GREEN**：fake ignore-term ref修复、child-process ready/marker真实fixture。
2. **T05-2 RED/GREEN**：cause arbiter、pre-abort零spawn、listener/timer清理、non-POSIX零spawn。
3. **T05-3 RED/GREEN**：统一 POSIX group cleanup；ignore-term TERM→KILL；parent close + grandchild residual=0；normal-exit residual检查。
4. **T05-4 RED/GREEN**：EPERM/probe/deadline/direct-close fault injection；cleanup失败覆盖合法success；新增error registry/runtime映射。
5. **T05-5**：删除资格语义不成立的裸 PID boolean reaper，补结构化attempt helper或内部化；全量回归和实施报告。

每一项先运行selected测试取得契约性RED，再写最小实现；该项全绿后才进入下一项。

## 5. 最终验收矩阵

| 场景 | terminal cause | signal sequence | 返回前证据 | 最终业务分类 |
|---|---|---|---|---|
| pre-abort | cancelled | 无 | 未spawn | CANCELLED |
| normal exit、group absent | natural_exit | 无 | close + group absent | 按exit/envelope |
| normal exit、group residual | natural_exit | TERM，可选KILL | close + group absent | cleanup成功后按exit/envelope |
| timeout、响应TERM | timeout | TERM | close + group absent | TIMEOUT |
| ignore TERM | timeout/cancel | TERM→KILL | close + group absent | 原cause |
| stdout overflow | stdout_limit | TERM，可选KILL | close + group absent | OUTPUT_TOO_LARGE |
| parent先退出、grandchild忽略TERM | timeout/cancel | TERM→KILL | close + group absent + child PID gone | 原cause |
| EPERM/永久group/direct close缺失 | 原cause | attempt evidence | cleanup failed | PROCESS_CLEANUP_FAILED |
| 非POSIX | supervision unavailable | 无 | 未spawn | PROCESS_SUPERVISION_UNAVAILABLE |

## 6. 准入清单

- [x] first cause与cleanup outcome分离。
- [x] cleanup failure优先级高于cancel/timeout/model success。
- [x] direct close与group absence双条件。
- [x] normal exit也检查residual group。
- [x] TERM/KILL不因parent close取消。
- [x] ESRCH/EPERM严格区分。
- [x] pre-abort与non-POSIX均零spawn。
- [x] 裸PID reaper不作为资格证据。
- [x] 明确不承诺setsid逃逸进程。
- [x] fake child先ready，失败测试有兜底清理。
- [x] 不提前实现MCP dispatcher/shutdown。
- [x] 只修改和验证 `codex-cc-plugin`。

**准入结论：第二轮检查通过，下一步从 T05-1 RED 开始。**
