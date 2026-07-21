# 问题 06 第二轮技术检查：Best-effort Source Handle 与有界 Sealing

## 1. 评审结论

第一轮方向正确，但必须收窄能力声明并修正若干接口。修正后可按 T06-1→T06-5 TDD实施：本轮提供`best_effort_trusted-v1`，不提供`native_handle_verified`；所有file source、workspace manifest和成功结果必须披露该档位。

## 2. 对第一轮的修正

### 2.1 FileHandle不等于openat安全路径

`O_NOFOLLOW`只保护final component；逐段lstat仍存在intermediate component被替换的窗口。因此：

- capability名固定`best_effort_trusted-v1`；
- evidence字段固定`final_handle_verified=true`、`intermediate_openat_verified=false`；
- 不使用“完全TOCTOU关闭”“原子root-relative open”等表述；
- 共享/不受信workspace的file source保持unsupported；
- allowed roots在当前R1被定义为管理员/用户显式信任的个人workspace policy，不由每次tool参数提升信任。

### 2.2 O_NOFOLLOW/backend缺失必须零读取

启动policy时检查`fs.constants.O_NOFOLLOW`和FileHandle bigint stat能力。缺失时：

- file source返回`SOURCE_PROTECTION_UNAVAILABLE`；
- inline source仍可用；
- source policy mode变为`inline_only`；
- 不允许静默退化为普通open。

新增registry code：

- `SOURCE_PROTECTION_UNAVAILABLE`→request_policy_change；
- `SOURCE_HANDLE_CLEANUP_FAILED`→do_not_retry。

close失败使用独立错误，不能伪装成content mutation；server仍以固定脱敏消息返回。

### 2.3 Hard link策略明确为兼容性换安全性

首版固定`allow_hard_links=false`，final handle `nlink !== 1`即`SOURCE_DENIED`。这会拒绝少量合法hard-linked源码，但能避免敏感文件经无害basename重链接进入allowed root，也使duplicate identity规则可解释。

未来若放宽，必须有inode授权索引或snapshot policy，不能只关掉测试。directory的nlink不应用该规则。

### 2.4 同设备边界加入policy

workspace root记录`dev`；逐段directory和final file默认要求同device，拒绝workspace内部mount point。该规则固定`allow_cross_device=false`并进入policy hash。

APFS大小写/Unicode alias通过canonical root和dev/ino identity归并；不能依赖字符串lowercase或自行Unicode normalize判断安全。

### 2.5 Pre-open和handle identity必须使用bigint字段

比较字段固定：

- dev、ino、mode type；
- size；
- mtimeNs、ctimeNs；
- nlink。

pre-open lstat与first fstat至少比较dev/ino/type；first/last fstat比较全部字段。post-fstat缺失/失败直接拒绝。content hash不能替代metadata检查，因为读中混合内容仍需识别。

### 2.6 Bounded read不能用初始size分配整文件

使用固定64 KiB buffer循环`handle.read()`，累计到`maxScannedBytes+1`：

- 超过立即`CONTEXT_TOO_LARGE(source_bytes)`；
- EOF后fatal UTF-8 decode；
- 不在invalid sequence中截断；
- 不支持`truncate=true`，所有超限都是拒绝。

读取position由同一handle维护；不再调用path readFile。

### 2.7 Range语义固定，不改变历史行号定义

为避免无关迁移，保留当前`content.split('\n')`语义：以newline结尾的文本会有最后一个空logical line，空文件有line 1。严格规则只改变非法范围不再clamp：

- safe integer >=1；
- start<=end；
- start/end<=total_lines；
- inline禁止caller range。

selected line count与selected UTF-8 bytes进入聚合预算；file scan bytes单独受1 MiB限制。

### 2.8 Aggregate preflight不能按整文件size累计selected budget

整文件lstat size只用于per-file scan拒绝；total source bytes按实际selected content累计。否则四个大文件各选一行会被错误拒绝。

resolver必须顺序执行并在每个source后记账，不能Promise.all先读完。source顺序保持并进入capsule hash。

### 2.9 Duplicate identity在聚合层判断

单source resolver返回内部`file_identity_hash`；aggregate resolver维护集合并拒绝第二次出现。这样可以覆盖：

- `a/../`等raw alias（更早被path validator拒绝）；
- APFS case/Unicode alias；
- hard link（通常更早被nlink拒绝）；
- 不同logical path指向同一inode。

错误不回显两个path。

### 2.10 Budget SSOT与数值修正

确认固定limits：

- sources 20；
- scanned bytes/source 1,048,576；
- selected bytes/source 1,048,576；
- lines/source 50,000；
- total selected source bytes 3,670,016（3.5 MiB）；
- total selected lines 100,000；
- task schema chars 8,000、UTF-8 bytes 32,000；
- context UTF-8 bytes 262,144；
- capsule compact JSON bytes 4,194,304；
- ID 128 bytes、label 512 bytes、path 4,096 bytes、segment 255 bytes。

`SOURCE_POLICY_V2`包含这些值、protection mode、hard-link/cross-device策略和path规则。`source_policy_hash`必须显式绑定descriptor；`mcp/schema/consult-schema.mjs`加入source policy file aggregate。

### 2.11 Context/task必须验证Unicode和真实bytes

所有进入canonical capsule的string拒绝lone surrogate。context：

- user_goal必须string；
- confirmed_facts/constraints/questions必须string array；
- 每类maxItems和单项maxLength；
- 统一累计UTF-8 bytes。

不能等canonical hash抛异常后让top-level handler崩溃。input validator先给稳定INVALID_INPUT/CONTEXT_TOO_LARGE。

### 2.12 Capsule budget在构建后按实际compact JSON计算

只估算source bytes不足以覆盖block hashes、path、labels和context。server必须：

1. aggregate resolve完成；
2. buildCapsule；
3. `JSON.stringify(capsule)`计算UTF-8 bytes；
4. 超限返回CONTEXT_TOO_LARGE且`claude_started=false`；
5. runtime直接复用已测量的serialized string或确认相同serialization，避免检查一种格式、发送另一种格式。

为避免本轮扩大runtime API，可先保证runtime使用同一compact `JSON.stringify`，并对测试捕获stdin bytes。

### 2.13 Protection disclosure必须有三个落点

- capsule source block：`source_protection`、`truncated=false`；
- completed tool result `limits/source_policy`元数据：source count、selected bytes/lines、capsule bytes、protection mode；
- S2 `source_policy_hash`：完整policy descriptor。

raw dev/ino、absolute path、OS error不进入capsule/MCP result。

### 2.14 Workspace manifest遇到symlink必须reject

不能先按denylist跳过`.env` symlink，否则before/after都忽略同一越界入口并错误声明unchanged。顺序固定：

1. lstat entry；
2. symlink/special/cross-device立即失败；
3. regular directory/file再应用deny policy：敏感regular path可skip；
4. 非敏感regular file handle读取。

manifest error使验证check failed，不返回partial manifest。默认limits固定并进入返回的`policy`摘要；rootHash只在complete scan后生成。

### 2.15 Workspace manifest和source resolver共享primitive但不共享权限结论

可以复用path/handle stat比较helper，不能让manifest的“扫描root”自动成为Claude source authorization。source resolver只消费server canonical allowed-root policy；manifest只生成workspace不变性证据。

## 3. 最终TDD顺序

1. **T06-1 RED/GREEN**：input kind/range/Unicode/byte约束；aggregate count/bytes/lines/duplicate identity；capsule byte gate。
2. **T06-2 RED/GREEN**：raw path segment、final/intermediate symlink、loop、directory/FIFO/socket、hard link、cross-device策略。
3. **T06-3 RED/GREEN**：FileHandle bounded read；pre/open/post identity；same-size mutation、path replace、post-stat/close失败、invalid UTF-8。
4. **T06-4 RED/GREEN**：workspace manifest lstat/handle walker、symlink/special fail-closed和files/bytes/depth limits。
5. **T06-5 RED/GREEN**：server顺序resolver、secret按source计数、spawn-before-budget=0、protection/budget metadata、binding mutation和artifact integration。

每一步先取得契约性RED；selected测试全绿后再进入下一项。真实报告只在问题08生成。

## 4. 验收矩阵

| 场景 | 预期 |
|---|---|
| final/intermediate symlink或loop | SOURCE_DENIED/PATH_ESCAPE，0 content |
| FIFO/socket/device/directory | UNSUPPORTED_SOURCE_ENCODING，0 read blocking |
| hard link / nlink>1 | SOURCE_DENIED |
| O_NOFOLLOW/backend缺失 | SOURCE_PROTECTION_UNAVAILABLE，file未打开 |
| pre-open identity变化 | SOURCE_CHANGED_DURING_READ |
| post-fstat变化/失败 | SOURCE_CHANGED_DURING_READ |
| handle close失败 | SOURCE_HANDLE_CLEANUP_FAILED |
| invalid UTF-8/NUL/binary | UNSUPPORTED_SOURCE_ENCODING |
| range 0/负数/reversed/>EOF | INVALID_INPUT |
| duplicate ID/file identity | INVALID_INPUT/SOURCE_DENIED |
| 单项/aggregate/capsule超限 | CONTEXT_TOO_LARGE，Claude未启动 |
| manifest symlink/special/race/limit | manifest整体失败，无partial rootHash |
| 正常file source | best_effort_trusted-v1 + handle evidence + deterministic content hash |

## 5. 准入清单

- [x] 不把FileHandle冒充openat/native seal。
- [x] O_NOFOLLOW缺失零读取。
- [x] hard-link和cross-device策略明确。
- [x] bigint identity字段和post-stat失败fail closed。
- [x] bounded handle read，无静默truncate。
- [x] range不再clamp，历史line split语义保留。
- [x] selected budget和scan budget分离。
- [x] protection/limits进入binding、capsule和result。
- [x] manifest先reject symlink/special，再处理deny skip。
- [x] 不把manifest scan转成source授权。
- [x] 不提前实现问题07。
- [x] 只修改和验证`codex-cc-plugin`。

**准入结论：第二轮检查通过，下一步从T06-1 RED开始。**
