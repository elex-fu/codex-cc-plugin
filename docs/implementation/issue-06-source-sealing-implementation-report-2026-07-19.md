# 问题 06 实施报告：Source Handle、严格范围与有界 Sealing

## 1. 结论

问题 06 已按两轮设计和 T06-1→T06-5 的 TDD 顺序完成。`claude_consult` 不再使用 `Promise.all + realpath + readFile(path)`：输入边界、raw path grammar、逐段类型门禁、final `O_NOFOLLOW` handle、有界读取、bigint identity、严格行范围、aggregate budget、capsule byte gate、workspace manifest 和 capability binding 已形成端到端闭环。

能力声明严格限定为 `best_effort_trusted-v1`。final component由同一FileHandle验证，intermediate component仍是逐段`lstat`，没有POSIX `openat`/directory-handle链；因此不声称`native_handle_verified`或完全关闭不受信workspace中的intermediate replacement窗口。`O_NOFOLLOW`缺失时file source为`SOURCE_PROTECTION_UNAVAILABLE`且零open，inline能力降为并披露`inline_only`。

## 2. TDD 实施证据

### 2.1 T06-1 输入、范围与aggregate预算

RED固定了以下缺口：公开schema无range minimum/string bounds，运行时接受空ID和kind混用字段，file range会clamp，缺少顺序aggregate resolver、duplicate identity和总预算。

GREEN后：

- `consult-schema`同时约束字符数、UTF-8 bytes、lone surrogate、context类型/数组/总bytes；
- ID 128 bytes、label 512 bytes、path/workspace root 4,096 bytes，path segment 255 bytes；
- task 8,000 chars/32,000 bytes，context 262,144 bytes；
- file range只接受safe integer >=1、start<=end且不超过EOF，不再clamp；
- 保留历史`split('\n')`语义：尾换行产生最后一个空logical line；
- inline禁止path/range，file禁止content；
- `resolveSources()`顺序解析并保持caller顺序，拒绝duplicate ID/file identity；
- 单source scan/selected/line和总selected bytes/lines分别记账。

### 2.2 T06-2 path、symlink、special与link策略

RED证明旧resolver会接受`a//b`、final/intermediate symlink和hard link。

GREEN后：

- raw path拒绝空段、`.`、`..`、反斜线、NUL、绝对路径和过长segment；
- 每个component先`lstat`，任何symlink（含loop）都失败；
- intermediate必须是directory，final必须是regular file；
- directory、FIFO和其他special file在read前拒绝，不会阻塞；
- workspace root与全部component默认同device；
- `nlink !== 1`固定拒绝，明确以少量hard-link兼容性换取首版安全边界。

### 2.3 T06-3 FileHandle、identity与cleanup

RED覆盖了缺失backend、pre/open inode替换、读中增长、same-size metadata变化、post-fstat失败、close失败、malformed UTF-8和stable fstat下premature EOF。

GREEN后的file协议：

1. 确认`O_NOFOLLOW`和FileHandle backend存在；
2. bigint pre-open `lstat`；
3. `O_RDONLY | O_NOFOLLOW`打开final file；
4. first `fstat`比较dev/ino/type并再次验证regular、nlink；
5. 固定64 KiB buffer读取到`max+1`，不按initial size分配整文件；
6. last `fstat`比较dev/ino/mode/size/mtimeNs/ctimeNs/nlink；
7. 实际bytes必须与稳定fstat size一致；
8. fatal UTF-8 decode和binary-ish检查；
9. 无论成功/失败都close；close失败单独映射`SOURCE_HANDLE_CLEANUP_FAILED`。

返回证据只公开hash和布尔能力：`final_handle_verified=true`、`intermediate_openat_verified=false`、pre/first/last state hash、`truncated=false`；raw dev/ino和absolute path不进入capsule/MCP result。

### 2.4 T06-4 workspace manifest

RED证明旧`statSync/readFileSync` walker会跟随symlink、静默忽略special/I/O失败且无预算。

GREEN后：

- `WORKSPACE_MANIFEST_POLICY_V2`固定files/file bytes/total bytes/depth及link/device策略；
- 先`lstat`判定symlink/special/cross-device/hard-link，再对合法regular path执行deny skip；
- regular file使用`O_NOFOLLOW + fstat/read/fstat`，identity或byte count变化整体失败；
- readdir/stat/read/open/close失败均fail closed，不生成partial `rootHash`；
- 成功manifest返回policy与files/bytes/max-depth metrics。

manifest walker与source resolver共享安全原则，但manifest扫描权限不提升Claude source authorization。

### 2.5 T06-5 server、capsule与binding接线

RED黑盒证明server仍并行解析、secret按hit计数、成功结果无budget/protection、escape-heavy capsule超过4 MiB仍会启动Claude。

GREEN后：

- server使用顺序`resolveSources()`；
- secret命中按受影响source ID去重计数；
- source block包含`source_protection`和`truncated=false`，并进入block/capsule hash；
- build后使用compact `JSON.stringify`测量真实capsule bytes；
- 超过4,194,304 bytes返回`CONTEXT_TOO_LARGE`、`claude_started=false`，fixture确认启动/捕获文件均不存在；
- runtime复用同一已测量serialized string，不重新检查另一种格式；
- completed result公开source count、selected bytes/lines、capsule bytes及source policy version/protection；
- `source_policy_hash`显式绑定`SOURCE_POLICY_V2`、`WORKSPACE_MANIFEST_POLICY_V2`、allowed roots和source-policy文件集合；修改`consult-schema`会同时使capsule schema/source policy binding失效。

## 3. 固定预算

- sources：20；
- scanned bytes/source：1,048,576；
- selected bytes/source：1,048,576；
- logical lines/source：50,000；
- total selected source bytes：3,670,016；
- total selected lines：100,000；
- task：8,000 chars / 32,000 UTF-8 bytes；
- context：262,144 UTF-8 bytes；
- compact capsule：4,194,304 UTF-8 bytes；
- manifest：100,000 files、64 MiB/file、1 GiB total、depth 64。

超限全部拒绝，不支持silent truncate。

## 4. 主要文件

- `mcp/sources.mjs`
- `mcp/schema/consult-schema.mjs`
- `mcp/secret-canary.mjs`
- `mcp/capsule.mjs`
- `mcp/server.mjs`
- `mcp/runtime-adapter.mjs`
- `mcp/result-parser.mjs`
- `mcp/capability-bindings.mjs`
- `mcp/errors.mjs`
- `test/unit/sources.test.mjs`
- `test/unit/source-handle.test.mjs`
- `test/unit/consult-input-schema.test.mjs`
- `test/unit/secret-canary.test.mjs`
- `test/unit/server.test.mjs`

## 5. 最终验证

- 问题06定向矩阵：73 passed / 0 failed；
- `npm test`：227 passed / 0 failed；
- `npm run test:audit`：26 passed / 0 failed；
- `npm run verify:artifact`：3 passed / 0 failed；
- `npm run typecheck`：0 error；
- `npm run lint`：本地fallback checks通过；ESLint依赖未安装，不能表述为完整ESLint通过。

黑盒server测试还实际证明：正常请求启动Claude并捕获同一capsule；capsule byte overflow时Claude启动次数为0；一个source内两个secret hits只报告一个受影响source。

## 6. 保留限制

- intermediate component没有directory-handle/openat链，受信个人workspace之外的file source仍不受支持；
- APFS/网络文件系统提供的mtime/ctime语义取决于OS，当前通过dev/ino/type/size/times/nlink和byte count组合检测，但不声称内核级snapshot；
- source content hash和identity evidence用于完整性/去重，不等同于授权；
- server lifecycle、inflight/queue/cancel/status/shutdown属于问题07；
- 本项没有重建或升级真实S0–S3报告，binding变化后的报告统一留到问题08。

## 7. 完成判定

问题06的独立可验证能力范围已闭合，可以进入问题07的两轮设计与TDD。项目总目标、问题07–08、R1总体验收和F5–F7仍未完成。
