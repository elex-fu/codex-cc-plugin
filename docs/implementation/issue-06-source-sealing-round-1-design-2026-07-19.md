# 问题 06 第一轮技术设计：Source Handle、Symlink、Range 与聚合预算

## 1. 目标和范围

本问题闭合 `codex-cc-plugin` 的 sealed-context输入边界：workspace/allowed-root规范化、source逐段symlink检查、最终文件handle读取、前后identity验证、严格line range、重复文件别名、单源/聚合/capsule预算，以及用于S2工作区不变性证据的workspace manifest安全遍历。

不实现Claude自主workspace read、snapshot、patch、test runner或MCP dispatcher；这些属于后续R2–R4或问题07。

## 2. 当前实现检查

### 2.1 已有基础

- server先canonicalize请求workspace并做allowed-root分隔符边界检查；
- source拒绝绝对路径、`..`、敏感path、二进制和单文件size超限；
- source id在input validator和capsule builder有重复检查；
- capsule只选取逻辑path/range/content，不把absolute path送给Claude；
- inline与file最终都经过server secret scan。

### 2.2 Source resolver缺陷

1. `realpath(absPath)`会跟随final/intermediate symlink；只要target仍在allowed root内就被接受，违反“source path不含symlink”契约。
2. `stat(real)→readFile(real)→stat(real)`三次按path操作，没有持有同一file handle；校验后替换和中间目录切换仍有窗口。
3. 读后`stat`失败时`afterStat=null`，当前逻辑继续接受，而不是fail closed。
4. 只比较inode和size，不比较device、mtime、ctime、mode；同inode同size原地修改可能被接受。
5. `normalize()`先折叠输入，导致`a//b`、`a/./b`等alias不再被识别；NUL和反斜杠歧义未显式拒绝。
6. `readFile(..., 'utf8')`会把非法UTF-8替换为U+FFFD，不是严格UTF-8验证。
7. `Math.max/Math.min`静默把0/负数/超EOF range夹到合法范围；只拒绝最终start>end。
8. hard-link alias可绕过敏感basename；没有nlink策略或duplicate inode检查。
9. 返回before/after stat来自path，不是已打开handle，不能作为seal evidence。

### 2.3 Input和聚合预算缺陷

- `SOURCE_MAX_BYTES`已定义但server调用resolver时没有传SSOT limit；
- source id可为空，path/content/label没有长度或kind-specific检查；
- line_start/end没有minimum=1且inline也可携带range/path；
- context string/array类型、数量和bytes没有完整执行；
- task只按UTF-16 length，不按UTF-8 bytes；
- server用`Promise.all`先读完全部source，没有total bytes/lines预算；
- 同一文件不同path alias或hard link可重复进入capsule；
- capsule生成后没有serialized byte硬上限。

### 2.4 Workspace manifest缺陷

`buildWorkspaceManifest()`使用`statSync`，会跟随symlink目录/文件，可能逃逸或形成循环；遇到不可读路径/特殊文件时多处静默continue；没有max files、total bytes、depth；readFile仍是path-based race。

该manifest用于“调用前后workspace未变化”证据，不能把“扫描没看到/读不到”当作unchanged。

## 3. Source protection能力声明

Node标准库能提供final `O_NOFOLLOW` + FileHandle/fstat，但不能跨平台表达从root fd逐段`openat(O_NOFOLLOW)`的原子语义。因此本轮实现必须标记：

- `source_protection='best_effort_trusted'`；
- `final_handle_verified=true`；
- `intermediate_openat_verified=false`；
- `toctou_residual='intermediate_component_race'`。

它只服务当前显式allowed roots的个人受信workspace。不能写成`native_handle_verified`，也不能为未来共享/不受信workspace开启file source。`source_policy_hash`必须绑定protection mode和limit版本；真实S2报告留到问题08重建。

若目标平台没有`O_NOFOLLOW`或FileHandle bigint stat，则file source为`unsupported`并fail closed；inline source仍可用。

## 4. 路径和handle算法

### 4.1 Policy/root初始化

新增固定`SOURCE_POLICY_V2`和limits SSOT。server启动时一次性：

1. 每个allowed root必须是absolute、存在的directory；
2. `realpath` canonicalize，去重并按byte排序；
3. 记录canonical roots，不在每个source重复信任原始env string；
4. 请求workspace也canonicalize，再用`relative(root,candidate)`判断containment；
5. workspace root必须是directory。

allowed root本身可由管理员配置的symlink alias指向canonical directory，但source相对路径中的任何symlink一律拒绝。

### 4.2 Raw path验证

- 非空relative string；
- 拒绝absolute、NUL、反斜杠、空segment、`.`、`..`；
- 以`/`分段，不先normalize掩盖非法输入；
- 限制UTF-8 path bytes和segment bytes；
- deny pattern先应用于logical relative path；
- 逐段`lstat`：intermediate必须directory且不是symlink；final必须regular file且不是symlink。

### 4.3 Final handle读取

1. final path `lstat`得到pre-open identity；
2. 用`open(path, O_RDONLY | O_NOFOLLOW)`；
3. 对handle执行bigint `fstat`，要求regular file；
4. 比较pre-open lstat与handle的dev/ino/mode；不一致拒绝；
5. 默认拒绝`nlink>1`，防止hard-link敏感alias和重复identity；
6. pre-read size必须在单文件scan budget内；
7. 从同一handle分块读取，读取中最多保留`maxSourceBytes+1`，不能依赖初始size；
8. 使用fatal UTF-8 decoder；NUL/不可打印比例继续拒绝；
9. handle post-fstat必须成功，并比较dev/ino/size/mtimeNs/ctimeNs/mode/nlink；
10. 任一变化返回`SOURCE_CHANGED_DURING_READ`；
11. `finally`关闭handle，close失败也fail closed；
12. 只从已读bytes生成content和content hash。

rename替换path不改变已打开handle的读取对象；pre-open identity对比防止final lstat→open窗口切换。intermediate component仍有剩余窗口，所以能力只能是best-effort trusted。

### 4.4 Resolver构造seam

提供`createSourceResolver(fsOps)`，生产`resolveSource`使用默认Node fs实现。测试可注入：

- pre/post fstat变化；
- post-fstat失败；
- open后path替换；
- close失败；
- O_NOFOLLOW不可用。

fsOps只在模块构造时注入，不来自MCP request。

## 5. Strict range和source metadata

File source：

- line_start/end必须是safe integer且>=1；
- start>end立即拒绝；
- start或end超过实际EOF拒绝，不夹取；
- omitted start默认1，omitted end默认实际total lines；
- 返回实际line_start/line_end、total_lines、selected bytes/lines；
- selected content不能静默truncate。

Inline source：

- 只允许id/kind/label/content；path和line range拒绝；
- line_start固定1，line_end为完整content行数；
- 同样执行strict UTF-8 byte、line和secret boundary。

Resolved source新增：

- `content_hash`；
- 内部`file_identity_hash`（dev/ino经domain hash，不暴露raw）；
- `source_protection`；
- `selected_lines/bytes`；
- `truncated=false`。

capsule绑定content hash语义所需path/range/content，但不加入raw inode/dev/absolute path。

## 6. 聚合resolver与预算

新增`resolveSources(rawSources, policy)`替代server的`Promise.all`：

1. 先校验count、ID唯一、kind shape和静态bytes；
2. 按用户输入顺序逐个resolve，保留source顺序语义；
3. 每个file读取前用lstat size做preflight，但最终以handle读取实测值记账；
4. 每加入一个source更新total selected bytes/lines；首次超过立即停止；
5. 用file identity hash拒绝同一inode的不同path alias；
6. 聚合成功才返回immutable sealed source list和budget evidence。

建议固定初值：

- max sources：20；
- max scanned/selected bytes per source：1 MiB；
- max lines per source：50,000；
- max total source bytes：3.5 MiB；
- max total source lines：100,000；
- task UTF-8 bytes：32,000（同时保留8,000 code-unit schema上限）；
- context UTF-8 bytes：256 KiB；
- serialized capsule bytes：4 MiB；
- source id：1–128 UTF-8 bytes；label：512 bytes；path：4096 bytes。

错误统一使用`CONTEXT_TOO_LARGE`或具体path/range code，message指出`source_bytes/total_source_bytes/total_lines/task_bytes/context_bytes/capsule_bytes`类别，不回显正文、绝对路径或token。

capsule构建后、启动Claude前计算compact JSON UTF-8 bytes；超过`CAPSULE_MAX_BYTES`直接失败，`claude_started=false`。

## 7. Input Schema SSOT修正

advertised schema增加可表达约束：

- source id/path/label/content maxLength；
- line_start/end minimum=1；
- context arrays maxItems，items maxLength；
- workspace_root maxLength。

kind-specific mutual exclusion、UTF-8 bytes、aggregate和capsule bytes由同一模块的runtime semantic validator执行。不能因JSON Schema子集缺少`oneOf`就忽略这些约束。

## 8. Workspace manifest安全遍历

把manifest walker改为fail-closed：

- canonical root并`lstat`；
- `readdir`逐项，使用`lstat`不跟随symlink；
- symlink、FIFO、socket、device和未知type直接抛稳定错误；
- sensitive path可明确skip，但在打开前判断；
- regular file使用`open(O_NOFOLLOW)→fstat/read/fstat→close`；
- identity变化、读取/close失败均使manifest失败；
- max files、max total bytes、max depth硬限制；
- entries按UTF-8 byte path排序；
- root hash绑定path/content hash/bytes，不绑定scan timestamp。

这仍是best-effort trusted traversal，不冒充openat原子walk。

## 9. TDD任务顺序

### T06-1 Input/range/aggregate contract

RED：0/负数/超EOF、inline path/range、empty/duplicate ID、duplicate file alias、total bytes/lines/task/context/capsule超限。

GREEN：schema+semantic validator、`resolveSources`和server接线；不改handle实现前先锁定可见契约。

### T06-2 Symlink/special/hard-link边界

RED：final symlink、intermediate symlink、symlink loop、FIFO、directory、hard link、logical alias。

GREEN：raw path分段验证、逐段lstat、O_NOFOLLOW、nlink和identity去重。

### T06-3 Handle与TOCTOU

RED：path在open后替换、same-size mutation、mtime/ctime变化、post-fstat/close失败、非法UTF-8。

GREEN：单handle bounded read、bigint fstat前后对比和fatal decoder。

### T06-4 Workspace manifest walker

RED：symlink逃逸/loop、FIFO、特殊文件、文件数/bytes/depth、读中替换。

GREEN：fail-closed handle walker和bounded manifest。

### T06-5 Server/capsule integration

RED：聚合超限时Claude fixture marker不得出现；重复alias不能进入capsule；capsule bytes超限在spawn前失败；错误响应不含source path/content。

GREEN：server统一调用aggregate resolver，secret scan按source计数，capsule budget gate和严格FailureEnvelope。

最后运行完整test/audit/typecheck/lint/artifact，并连续重放race fixtures。真实report不在本项升级。

## 10. 第一轮验收

- source path中的symlink/special/hard-link接受率0；
- range非法值接受率0，无静默clamp/truncate；
- 所有file bytes来自同一opened handle；
- pre/post identity任一变化接受率0；
- post-stat/read/close失败均fail closed；
- duplicate ID和duplicate file identity接受率0；
- 单项和聚合预算超限均在Claude启动前拒绝；
- manifest walker不跟随symlink且资源有界；
- 输出不包含source正文、绝对路径或secret；
- protection mode如实为best_effort_trusted；
- 不分析或修改Claw Desktop。

## 11. 第一轮结论

方向可行，但第二轮必须反向检查：O_NOFOLLOW的平台可用性、nlink策略的兼容代价、close failure是否能安全判定、task/context/capsule预算是否重复计量，以及workspace manifest遇到symlink时应reject还是skip。
