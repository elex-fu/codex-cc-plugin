# 问题 05 实施报告：Supervisor 取消、POSIX Process Group 与 Cleanup Evidence

## 1. 结论

问题 05 已按两轮技术设计和严格 TDD 完成。`spawnProcess()` 现在具有 first-terminal-cause-wins、pre-abort零启动、非 POSIX fail-closed、TERM→grace→KILL、绝对 cleanup deadline、direct child close与process-group absence双重观察，以及 cleanup failure覆盖业务成功的完整监督路径。

保证范围被明确限定为 `posix-process-group-v1`：可以证明 supervisor 创建并持有的 PGID 已不存在；不把这一证据夸大为对主动 `setsid()`/重新建组的任意后代提供通用进程树保证。真实 Claude launcher是否保持同组仍需后续资格探针证明。

## 2. TDD 实施证据

### 2.1 T05-1 Fake lifecycle fixtures

RED：新增测试因 `FAKE_MODES` 不含 `child-process` 失败。

GREEN：

- `ignore-term` 使用ref'ed存活句柄，真实 subprocess持续存活到 SIGKILL；
- 新增 `child-process` executable-only故障模式；
- grandchild先安装 SIGTERM ignore handler并写 `grandchild-ready.json`；
- parent确认grandchild ready后再写 `parent-ready.json`；
- grandchild继承parent PGID，不执行setsid；
- `--parent-exit-after-ready` 可制造exit 0但遗留同组grandchild的场景；
- fixture只接受受控mode/marker参数，不解释shell或任意脚本。

### 2.2 T05-2 Pre-abort、backend gate 与唯一原因

RED：process supervisor尚未导出 backend factory/cause arbiter，测试模块在契约导入处失败。

GREEN：

- `createTerminalCauseArbiter()` 只接受第一个合法cause；
- cause集合：natural_exit、spawn_error、cancelled、timeout、stdout_limit、stderr_limit；
- pre-aborted signal在spawn前返回 CANCELLED，spawn计数为0；
- unsupported platform返回 PROCESS_SUPERVISION_UNAVAILABLE，spawn计数为0；
- `createProcessSupervisor(deps)` 提供构造级spawn/kill/platform测试seam，不把安全primitive放进每次runtime input；
- 新增错误registry项及唯一action：supervision unavailable→request_policy_change，cleanup failed→do_not_retry。

### 2.3 T05-3 Group cleanup、parent-close竞态与自然退出残留

RED：

- ignore-term结果没有signal/cleanup evidence；
- parent响应TERM先close后，旧grace timer被取消，grandchild仍存活；
- parent自然exit 0后旧supervisor不检查residual group，最终只能被timeout路径处理。

GREEN后的统一算法：

1. child以`detached:true`创建独立POSIX process group；
2. terminal cause第一次提交后冻结；
3. `kill(-pgid, 0)`区分present/ESRCH absent/EPERM present/其他probe failure；
4. group present时记录并发送 SIGTERM；
5. grace内短轮询group absence，不以parent close取消升级；
6. group仍存在则发送 SIGKILL；
7. 在`killGraceMs + cleanupDeadlineMs`硬上限内同时要求group absent和direct child close；
8. 任一条件无法证明则`supervisorState=cleanup_failed`。

覆盖并通过：ignore TERM、parent close + resistant grandchild、natural exit 0 + residual grandchild、stdout/stderr overflow、timeout和正常退出。

### 2.4 T05-4 Cleanup failure与runtime优先级

RED：supervisor注入SIGTERM=EPERM后能产生cleanup failure，但runtime把它降级为普通`CLAUDE_PROCESS_FAILED`。

GREEN：

- EPERM不再被空catch当作already gone；
- signal sequence记录delivered/already_absent/failed，不把“信号调用成功”等同于退出；
- cleanup failure返回稳定`PROCESS_CLEANUP_FAILED`；
- runtime在cancel/timeout/output/envelope解析前检查cleanup/supervision错误；
- 即使stdout是合法Claude success envelope，cleanup failed也只能返回严格FailureEnvelope；
- 注入“signal调用成功但进程不消失”验证deadline内返回`process_group_still_present`；
- external message固定脱敏，不拼接OS error、PID或私有stderr。

### 2.5 T05-5 Defensive cleanup与真实ENOENT

RED：新的`attemptProcessGroupCleanup()`契约不存在；旧`reapProcessGroup(pid)`只返回boolean，不能证明ownership或residual=0。

GREEN：

- 新group-only helper返回signal sequence和group absence；
- evidence固定标记`ownership='unverified'`、`qualificationCapable=false`；
- 旧boolean wrapper仅保留deprecated兼容，明确不能进入资格证据；
- 删除旧`waitForExit()`在deadline后返回null并继续成功的路径；
- 主监督路径只在仍持有本次ChildProcess handle/PGID时生成可用cleanup evidence。

补充故障测试还发现真实Node ENOENT通常通过child `error`事件而非同步throw返回。runtime现同时覆盖两条路径，并统一映射为`CLAUDE_NOT_FOUND`且不泄漏缺失路径。

## 3. 输出契约

兼容保留`exitCode/exitSignal/stdout/stderr/bytes/truncated/timedOut/killed/outputLimitHit/error`，新增：

- `terminalCause`：唯一生命周期原因；
- `supervisorState`：not_started/exited/cleanup_failed；
- `cleanup.status`：not_started/not_required/completed/failed；
- `cleanup.backend`：posix-process-group-v1；
- `cleanup.signalSequence`；
- `cleanup.directChildCloseObserved`；
- `cleanup.processGroupAbsent`；
- `cleanup.residualGroupDetected`；
- grace/deadline及内部PID/PGID诊断字段。

PID/PGID和底层cleanup detail不会被runtime/server投影进MCP FailureEnvelope。

## 4. 主要文件

- `mcp/process-supervisor.mjs`
- `mcp/fake-claude.mjs`
- `mcp/runtime-adapter.mjs`
- `mcp/errors.mjs`
- `test/unit/process-supervisor.test.mjs`
- `test/unit/fake-claude.test.mjs`
- `test/unit/runtime-error-paths.test.mjs`

## 5. 最终验证

- `npm test`：196 passed / 0 failed；
- `npm run test:audit`：26 passed / 0 failed；
- `npm run verify:artifact`：3 passed / 0 failed；
- `npm run typecheck`：0 error；
- `npm run lint`：本地fallback checks通过；依赖未安装，完整ESLint未执行，不能表述为ESLint全绿；
- supervisor故障套件连续重放：20/20 passed；
- selected supervisor/runtime/fake/error suite：46 passed / 0 failed。

当前环境的`pgrep`不可用，未把外部process listing作为验收依据。真实测试使用三类就地证据：本次PGID probe得到ESRCH、direct ChildProcess close已观察、grandchild正PID probe得到ESRCH。失败测试均带本次PGID的SIGKILL兜底。

## 6. 保留限制

- 主backend不承诺捕获主动setsid/重新建组的后代；后续S0/S1需要验证真实Claude wrapper/native child的PGID行为；
- Bridge SIGTERM/SIGINT/stdio EOF停止接单、inflight registry与批量cancel属于问题 07；
- 本项没有生成或升级真实S0–S3报告，代码变化会使旧binding失效，统一留到问题 08；
- source handle/symlink/range/aggregate budget属于问题 06。

## 7. 完成判定

问题 05 的独立可验证能力范围已闭合，可以进入问题 06 的两轮技术设计。项目总目标、问题 06–08、R1总体验收和F5–F7仍未完成。
