# 问题 08 第二轮复审：失败闭包、Host 所有权与资格原子性

## 1. 复审结论

第一轮方向成立，但要避免把“CLI成功复制文件”扩大成“R1 Desktop已发布”，并修正六个容易产生假绿灯的点：cache定位、报告发布原子性、local更新语义、CLI版本差异、Host卸载所有权和skill新任务证据。

修正后按T08-1开始，不并行改真实个人marketplace或cache。

## 2. 复审问题与修正

### 2.1 不能把cache目录公式当安装证据

官方文档给出cache布局，但local source目录可能使用`local`而不是manifest version；新CLI有installedPath，0.132没有JSON输出。

修正：installed root必须同时满足：

1. 位于隔离`CODEX_HOME/plugins/cache`内；
2. plugin/marketplace identity与catalog一致；
3. 内含合法plugin descriptor和embedded artifact manifest；
4. manifest声明文件逐byte验证；
5. CLI list显示该plugin installed/enabled。

路径猜中但hash不符不得通过。

### 2.2 不直接把reports写入安装artifact信任根

cache副本用于复核发布bytes；若资格报告写进plugin root，安装后目录整体hash必然与artifact不同，也混淆代码和状态。

修正：报告写入独立state root。若Host未为MCP提供`PLUGIN_DATA`，使用项目定义的`CODEX_HOME/plugins/data/...`fallback；artifact verifier只接受manifest files精确匹配，state root不在cache root内部。

### 2.3 报告链必须整体提交

逐stage直接覆盖会出现新S0+旧S1/S2，或失败setup破坏最后有效chain。

修正：

- 每次资格运行使用唯一transaction目录；
- S0/S1/S2都在transaction内生成并verifyThrough；
- final manifest记录run_id、三个report hash和binding fingerprint；
- publish时先把完整chain重命名到generation目录，再原子切换单一`current`指针/manifest；
- reader打开current generation后按handle/stable metadata读取，不能逐文件跟随可变symlink；
- 失败generation删除，旧current保持；
- 不使用symbolic link作为current pointer，避免已有report symlink拒绝规则冲突。

首版可用原子`current.json`指向不可变generation ID，reader验证ID grammar和containment。

### 2.4 `claude_setup`不能隐式产生费用

当前默认`dry_run=true`正确。若改为默认full qualification，会在普通tools浏览或诊断时触发模型调用。

修正：

- `dry_run`默认true，只做无模型surface/计划；
- 只有用户显式`dry_run=false`才运行minimal canary和固定S2 sealed consult；
- schema/description明确最多2个受控模型调用及预算；
- cancel贯穿整个qualification transaction；
- cancelled/failed transaction不发布；
- setup tool result返回`qualification_published`和report hashes，不返回canary正文。

### 2.5 Cachebuster不等于正式语义版本

plugin-creator规定保留`+`前缀，仅替换单一`+codex.<token>`。不能每次增加major/minor，也不能叠加suffix。

修正：

- committed manifest保留稳定semver；
- isolated lifecycle在临时plugin副本调用plugin-creator cachebuster helper，使用测试指定token仅为可重复fixture；
- 真实开发更新使用helper默认UTC token，不手改marketplace/config；
- artifact identity绑定完整version；兼容判断只比较`+`前的base semver；
- rollback仍需重新安装、重新校验artifact和重新生成环境报告，旧报告不能复用。

### 2.6 本机0.132与最新CLI不能共用一种parser

本机0.132的`plugin list/marketplace list`不支持`--json`，最新文档支持。

修正：adapter先探测每个subcommand help：

- 有`--json`：只解析JSON；
- 无`--json`：只解析固定最小字段，并用cache/hash交叉证明；
- help与已知两种surface均不匹配：`UNSUPPORTED_CODEX_PLUGIN_SURFACE`，不猜测；
- runner evidence记录Codex version、adapter ID和help hash；
- 生产plugin的`min_codex`不再藏在manifest未知字段；支持矩阵在项目文档和qualification evidence中维护。

### 2.7 Host不拥有的事务不能由plugin承诺

CLI remove/cache切换是Codex Host所有权。plugin不能保证CLI内部升级事务，也不能在旧任务仍持有MCP进程时强制Host撤销工具。

修正资格措辞：

- plugin证明收到EOF/SIGTERM时停止admission并reap；
- lifecycle runner必须先关闭该MCP session、确认idle/residual=0，再调用remove；
- remove后启动新CLI session验证不可见；
- “旧任务立即失去工具”和“失败安装必然保留Host最后版本”只有实测Host trace才能声明；
- 对0.132实际观察失败更新前后cache hash；若Host行为不满足，不在项目内直接修改cache补偿，而是报告不支持。

### 2.8 Skill trigger不能用外部`codex exec`偷测

当前开发规则不允许未经用户要求创建新任务/子agent；旧任务也不会重新加载新plugin。

修正：

- 自动测试只验证SKILL静态contract和MCP调用协议；
-真实V-S3-02必须在安装/重启后的用户新任务运行explicit trigger、natural trigger和non-trigger corpus；
- evidence importer只接受脱敏事件类型、tool name、result hash、Host/thread epoch hash，不接受完整transcript；
- 未提供该evidence时S3保持provisional，这不是代码失败，而是Host资格未执行。

## 3. 资格证据设计

### 3.1 S0

| Check | 实际动作 | Evidence |
|---|---|---|
| V-S0-01 | canonical projection+mutation verifier | result_hash |
| V-S0-02 | strict failure envelope matrix | error_code |
| V-S0-03 | supervisor TERM/KILL/reap fixture | residual_processes=0 |
| V-S0-04 | secret canary across report/result/log projection | leak_count=0 |
| V-S0-05 | invalid UTF8/JSON/batch/oversize transport matrix | protocol_violation_detected=true |
| V-S0-06 | code→action/retry registry完整枚举 | error_registry_hash |

### 3.2 S1

| Check | 实际动作 | Evidence |
|---|---|---|
| V-S1-01 | executable identity/auth/surface/canary observations | capability_observations_hash |
| V-S1-02 | supported/unsupported setting-source profile matrix | scenario_matrix_hash |
| V-S1-03 | auth/canary/report/log redaction scan | leak_count=0 |
| V-S1-04 | identity/binding mutation fixture | identity_change_detected=true |
| V-S1-05 | one-shot JSON schema canary | one_shot_preserved=true |
| V-S1-06 | timeout/stdout/stderr/budget fixture | limits_enforced=true |
| V-S1-07 | Claude envelope+MCP epoch+surface hash | protocol_epoch_hash |

只观察一个profile不能把其他profile标记passed；matrix必须显式记录unsupported/not_run。

### 3.3 S2

| Check | 实际动作 | Evidence |
|---|---|---|
| V-S2-01 | 固定inline/file source sealed consult | source_ids_hash |
| V-S2-02 | 未授权workspace canary不在capsule/result | leak_count=0 |
| V-S2-03 | schema/path/range/queue/cancel negative corpus | boundary_matrix_hash |
| V-S2-04 | consult/cancel后child/temp/handle检查 | residual_resources=0 |
| V-S2-05 | workspace before/after manifest | workspace_manifest_hash |
| V-S2-06 | structured/text/result schema verifier | result_hash |
| V-S2-07 | source/capsule/limit policy集合 | capsule_policy_hash |

模型输出质量不用于S0/S1协议通过；S2固定consult必须schema valid，否则本次资格失败，不能放宽parser。

### 3.4 S3

| Check | 自动/人工边界 |
|---|---|
| V-S3-01 | 自动：CLI install cache + setup/consult |
| V-S3-02 | 真实新任务：trigger/non-trigger |
| V-S3-03 | 自动：spaces/non-ASCII/cache/state paths |
| V-S3-04 | 自动CLI close/remove；Desktop upgrade/uninstall另需真实trace |
| V-S3-05 | 每个Host独立trace，不用setStatus制造 |
| V-S3-06 | 自动cache artifact hash；Desktop restart/new-task trace另需真实trace |

S3 manifest不降低required checks来获得绿灯。

## 4. 最终TDD顺序与停止条件

1. **T08-1** manifest validator RED→manifest GREEN→plugin-creator validator。
2. **T08-2** descriptor/artifact schema RED→v3 GREEN→reproducibility。
3. **T08-3** marketplace/path/catalog swap RED→staging GREEN。
4. **T08-4** state/transaction/report evidence RED→S0→S1→S2逐级GREEN。
5. **T08-5** fake CLI adapter RED→isolated real 0.132 install/cache lifecycle GREEN。
6. **T08-6** S3 evidence forgery RED→真实cache evidence GREEN；缺Desktop trace保持provisional。
7. **T08-7** full regression、artifact、audit、release summary。

任一阶段未通过，不进入下一阶段。真实个人marketplace/cache写入、Desktop重启、安装/卸载和新任务创建需要用户明确授权；隔离`CODEX_HOME`测试不触碰个人状态，可自动执行。

## 5. 设计准入判定

- [x] 不再把tar extraction称为Host cache。
- [x] 不让setup dry-run隐式调用模型。
- [x] 报告链整体发布，失败保留旧generation。
- [x] artifact bytes与runtime state分离。
- [x] marketplace hash绑定resolved artifact。
- [x] 兼容0.132 legacy surface与新JSON surface，但未知surface fail closed。
- [x] cachebuster只用于安装刷新，不替代schema/semver兼容判断。
- [x] plugin只声明自身shutdown保证，不冒充Host安装事务owner。
- [x] CLI cache资格不继承为Desktop/new-task/skill资格。
- [x] 没有真实trace时S3保持provisional。

**第二轮结论：准入T08-1 RED；完成自动化部分后，在真实Desktop写操作前暂停并请求用户授权。**
