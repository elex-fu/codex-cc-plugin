# 问题 03 第二轮技术检查：Report / Capability Gate

## 1. 检查结论

第一轮方案方向正确，经反向检查后需要以下收紧。修正后状态为：**已确认，可进入 TDD 开发**。

## 2. 反向检查

### 2.1 不能只在进程启动时判断

启动时 qualified 不能覆盖整个 server 生命周期。report 会过期、binary/runtime file 会被替换。`tools/list` 和每次 `tools/call` 都重新验证；后续 cache 只能缓存 binding 计算，不能缓存最终授权超过最短 report expiry。

### 2.2 不能使用环境变量注入“已资格”

`QUALIFIED=true`、`DISABLE_GATE` 或直接注入 binding JSON 都会成为发布后门。测试必须生成真实 evaluator report chain，并让 production binding resolver 对临时 plugin root/fixture 计算真实值。

### 2.3 source tree hash 范围不能递归包含 report/.tmp

否则每次生成 report 都改变 source binding，形成自引用和永远 stale。固定范围只包含 runtime payload + descriptors + qualification manifest + lockfile；排除 reports、docs、test、audit、`.tmp`。

### 2.4 artifact 与源码目录的 binding 不应相同

源码含测试 runtime/fake 等，发布 artifact 是最小闭包。两者应分别计算；source report 不能资格化安装 cache。artifact gate 的测试 bundle必须在解包后计算 bindings并生成，不能复用源码 bundle。

### 2.5 allowed root 必须 canonicalize

若 report 的 source policy hash使用 raw `/var/...` 而实际调用使用 `/private/var/...`，合法能力会漂移；若不绑定 canonical root，又可能跨 workspace 外推。binding resolver先 `realpath`、排序、去重，再进入 source policy hash。canonicalize 失败则 unavailable。

### 2.6 Claude surface probe 必须受 supervisor 预算

不能用无界 `exec`；复用 bounded `probeClaudeSurface`/supervisor，限制 wall time/stdout/stderr/env。unknown envelope/help failure使 binding unavailable，不沿用旧 surface。

### 2.7 list 隐藏仍需 direct-call 错误

某些 Host 缓存 tool descriptor 或直接调用旧工具。server 必须在 handler 前再次 gate，并返回 CAPABILITY_UNAVAILABLE；隐藏 list 不是唯一安全边界。

### 2.8 setup 不能被 gate 阻塞

没有资格时用户正需要 setup。`claude_setup` 始终注册，但 setup 的 probe report本身不能自动开放 consult；只有 report chain 写入、重新验证且 current bindings匹配后才能开放。

### 2.9 qualified test bundle 不是发布证据

hermetic fixture bundle只证明 gate状态机可达，不代表真实 Claude/Host qualified。测试报告必须写临时目录，不复制到 `reports/stages`，S3真实报告保持 provisional。

### 2.10 report root 交换与符号链接

gate加载一条链时应 canonicalize root、拒绝 report symlink/special file，并对每个 report执行 `open/fstat/read/fstat` 或等价稳定读取。至少在本轮拒绝 symlink并在读取前后比较 inode/size/mtime；完整句柄读取可与 source 句柄任务复用实现。

### 2.11 错误对象不能泄露 verifier 全量 errors

内部日志可记录脱敏 reason code/hash；MCP 返回只给稳定类别：missing / invalid / stale / not-qualified / host-mismatch / binding-unavailable。不能返回 report绝对路径或 evidence。

### 2.12 setup/list 的重复 probe 成本

安全优先；首版可以每 call探测。但 tools/list若每次都运行 Claude `--help` 会带来明显延迟。实现可拆两层：

- 每次调用都重验 report hash/expiry和 runtime file stat/hash；
- Claude surface完整 probe设极短 TTL，TTL key包含 executable identity；binary stat改变立即失效。

若本轮不实现 cache，测试记录开销但不能绕过。

## 3. 状态映射

| verifier/binding 结果 | Gate reason | list | direct call |
|---|---|---|---|
| S0/S1/S2 file missing | `REPORT_MISSING` | hide | CAPABILITY_UNAVAILABLE |
| historical/hash/schema invalid | `REPORT_INVALID` | hide | CAPABILITY_UNAVAILABLE |
| expired/current binding drift | `REPORT_STALE` | hide | CAPABILITY_UNAVAILABLE |
| valid provisional/failed | `REPORT_NOT_QUALIFIED` | hide | CAPABILITY_UNAVAILABLE |
| Host/profile mismatch | `HOST_PROFILE_MISMATCH` | hide | CAPABILITY_UNAVAILABLE |
| binding derivation失败 | `BINDING_UNAVAILABLE` | hide | CAPABILITY_UNAVAILABLE |
| all current + qualified | `QUALIFIED` | expose | execute |

## 4. 确认后的任务分解

### T03-1 Runtime binding resolver

RED：path/content/mode mutation、symlink/special/missing、lockfile、Claude file/surface、allowed root alias。GREEN：固定范围聚合和 bounded probe。

### T03-2 Pure capability evaluator

RED：missing/historical/provisional/expired/invalid/Host mismatch/qualified matrix。GREEN：load stable reports + `verifyThrough(S2)` + reason mapping。

### T03-3 Server list/call gate

RED：无报告只列 setup；direct consult拒绝；list后 mutation再 call拒绝；qualified bundle可达 handler。GREEN：在 dispatch内接线，不改变 setup可用性。

### T03-4 Test qualification bundle

RED：任何 bypass env被搜索测试拒绝。GREEN：测试 helper 用 production writer/evaluator生成 S0→S2临时链，bindings来自 production resolver。

### T03-5 Artifact integration

RED：解包 artifact无报告时隐藏 consult；为解包 root生成临时 qualified bundle后 consult成功；源码 bundle不能复用。GREEN：package lock/build inputs进入 artifact，测试 fixture支持 version/help/consult。

## 5. 开发准入

- [x] default no capability。
- [x] list和call均重新 gate。
- [x] 无测试/开发 bypass。
- [x] current bindings来自实际文件与bounded probe。
- [x] Host/profile/allowed roots不外推。
- [x] setup始终可用，且不能自行越过gate。
- [x] 临时测试资格与真实发布证据隔离。
- [x] 只修改/验证 `codex-cc-plugin`。

**准入结论：方案确认，下一步从 T03-1/T03-2 RED 开始。**
