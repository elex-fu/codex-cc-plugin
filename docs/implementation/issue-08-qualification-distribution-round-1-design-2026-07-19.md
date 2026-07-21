# 问题 08 第一轮设计：R1 资格报告与安装 Cache 生命周期

## 1. 目标与范围

本问题只处理 `codex-cc-plugin` 的 R1 分发闭环：

1. 让插件 manifest、artifact 和 marketplace 形成可验证契约；
2. 让安装后的 `claude_setup` 能生成当前 artifact/Host/Claude 身份绑定的 S0→S2 报告链；
3. 从真实 Codex plugin cache 副本启动 MCP，而不是把普通解包目录命名为 cache；
4. 验证安装、重装、失败更新、关闭后卸载和 cache/source 隔离；
5. 只在真实新任务证据存在时签发 S3，不用文档、内存状态或人工布尔值代替 Host 行为。

不分析或修改 Claw Desktop；不提前实现 S4–S12、写操作、session/job 或 repair loop。

## 2. 当前实现审计

### 2.1 Plugin descriptor 不是现行发布契约

当前 `.codex-plugin/plugin.json`：

- 缺少 `author.name`；
- `interface`缺少`longDescription`、`developerName`和`defaultPrompt`；
- 含 plugin-creator ingestion validator 不接受的顶层 `requirements`；
- 单元测试只检查字段存在，没有运行现行 validator；
- `requirements.platforms=["macOS"]`与代码中大量跨平台primitive及实际Host声明混在同一非官方字段中。

官方现行文档允许 minimal manifest，但本项目目标是可分发插件，且 plugin-creator 的交付门要求通过更严格 validator。因此采用 richer manifest，不用“官方字段可选”作为保留不完整元数据的理由。

### 2.2 Artifact descriptor binding 不完整

`artifact-manifest`当前只直接绑定`name/version/requirements`。虽然`.codex-plugin/plugin.json`也作为普通文件进入逐文件hash，`description/interface/skills/mcpServers`变化会间接改变artifact hash，但manifest没有独立`plugin_descriptor_hash`，不能证明解析到的descriptor与被声明descriptor一致。

### 2.3 真实报告链不存在

`reports/stages`只有过期的 evaluator-v1 S3 和 historical S1/S2：

- 没有当前 S0/S1/S2 evaluator-v2 报告链；
- S3无S2 dependency，缺全部required bindings；
- 多个required evidence key缺失；
- V-S3-02/V-S3-04被skipped；
- capability gate会正确拒绝这些报告。

这是安全上的正确失败，但也意味着当前安装插件只能列出setup/status，不能在正常setup后开放consult。

### 2.4 `claude_setup`与授权报告脱节

`claude_setup`只写一个S1形状报告到`process.cwd()/.tmp/setup-reports`；capability gate读取的是`CODEX_CC_REPORTS_ROOT`或plugin root下`reports/stages`。二者目录和报告契约都不一致。安装cache中没有packaged reports，也没有生产runner生成完整S0→S2 chain。

### 2.5 旧 S3 verifier 不是安装测试

现有`verify-s3.mjs`：

- 直接从tar解包目录启动server；
- 把普通解包副本描述成“Plugin cache copy”；
- 使用`setStatus()`制造host matrix；
- 没有调用`codex plugin marketplace add/add/remove`；
- 没有记录真实installed/cache path；
- 没有证明source修改在重装前不影响cache；
- 没有真实新任务skill trigger/non-trigger证据；
- 没有执行upgrade/rollback/uninstall。

因此只能保留为offline artifact integration，不能签发S3。

### 2.6 本机Host面与最新文档存在版本差异

本机`codex-cli 0.132.0`支持`plugin add/list/remove`与marketplace add/list/remove/upgrade，但不支持最新文档中的`--json`和`plugin list --available`。生命周期runner必须先探测命令面，不能把最新CLI输出格式硬编码为0.132.0前提。

## 3. 官方约束基线

按2026-07-19可获取的OpenAI官方文档：

- repo marketplace位置为`$REPO_ROOT/.agents/plugins/marketplace.json`，personal marketplace为`~/.agents/plugins/marketplace.json`；
- local `source.path`相对marketplace root解析，必须保持在root内；
- Host把本地plugin复制到`~/.codex/plugins/cache/$MARKETPLACE/$PLUGIN/$VERSION/`，local source的目录版本可能为`local`；
- plugin实际从cache副本运行，不直接从marketplace source运行；
- 新skills/MCP需要新chat或新CLI session；
- CLI的新版本提供`plugin add/list/remove --json`，但旧版本必须降级到受控文本/文件系统证据；
- Desktop安装和真实新任务测试不能由tar staging替代。

参考：

- <https://learn.chatgpt.com/docs/build-plugins>
- <https://learn.chatgpt.com/docs/plugins>
- <https://learn.chatgpt.com/docs/reference/commands#local-plugin>

## 4. 分层架构

### 4.1 Distribution contract

新增纯模块负责：

- plugin descriptor校验与canonical hash；
- marketplace schema、duplicate/name/source/path/policy校验；
- source path以marketplace root为基准的containment；
- marketplace hash绑定catalog JSON和resolved plugin artifact hash；
- semver base/cachebuster兼容与禁止版本倒退的比较。

生产代码不把外部Python validator当runtime依赖；测试同时调用纯JS contract和plugin-creator validator，防止本项目规则与Host ingestion规则漂移。

### 4.2 Reproducible marketplace staging

不复制整个工作仓库作为plugin，也不把源码root直接冒充安装包。`build-local-marketplace`应：

1. 调用deterministic packager；
2. 在空的临时marketplace root创建`plugins/claude-delegator/`；
3. 只把已验证artifact内容放入该目录；
4. 生成`.agents/plugins/marketplace.json`，source固定`./plugins/claude-delegator`；
5. 写distribution manifest，绑定marketplace hash、artifact hash和archive hash；
6. 从catalog重新解析plugin并复核所有hash。

这样既符合plugin-creator的scaffold布局，也避免仓库根plugin为了marketplace永久复制一份易漂移源码。

### 4.3 Runtime state/report root

报告是host/runtime状态，不能作为发布artifact的预签资格，也不应污染artifact manifest。报告根选择顺序：

1. 显式`CODEX_CC_REPORTS_ROOT`；
2. Host实际提供时使用`PLUGIN_DATA`或`CLAUDE_PLUGIN_DATA`；
3. 项目定义fallback：`$CODEX_HOME/plugins/data/claude-delegator/reports/stages`；
4. `CODEX_HOME`缺失时使用`~/.codex`。

fallback是本项目约定，不冒充官方MCP环境保证。status/setup只公开root来源枚举和report hash，不公开home绝对路径。

### 4.4 R1 qualification runner

新增生产资格runner，`claude_setup(dry_run=false)`显式触发；`dry_run=true`只诊断，不生成qualified报告。

Runner必须：

1. 重新derive当前installed root、Claude executable、surface和source-policy bindings；
2. 运行S0 deterministic/supervisor/error/leak/protocol checks；
3. 运行S1真实identity/auth/surface/minimal canary；
4. 运行S2固定小型sealed consult、source/capsule/result/workspace/no-leak检查；
5. 按S0→S1→S2顺序写临时报告，逐级独立verify；
6. 只在完整链通过后原子发布到reports root；
7. 任一步失败时不保留“半条新链覆盖旧链”的状态。

所有evidence只含hash、count、布尔值、版本和状态，不含prompt/source/token/stdout/stderr正文。

### 4.5 Installed-cache lifecycle runner

生命周期runner默认使用隔离`CODEX_HOME`，避免修改真实个人配置：

1. probe CLI version/help，选择JSON或legacy adapter；
2. `codex plugin marketplace add <generated-root>`；
3. `codex plugin add claude-delegator@<marketplace>`；
4. 从CLI证据和cache filesystem交叉定位installed root；
5. 从cache root复核artifact manifest，启动其MCP server；
6. 执行strict initialize/list/setup/consult/cancel/EOF；
7. 修改marketplace source但不重装，确认cache hash/行为不变；
8. 使用单一cachebuster后重装，确认cache切换；
9. 注入invalid update，确认命令失败且不会被报告为升级成功；
10. 关闭MCP并确认child残留0，再执行plugin remove和marketplace remove；
11. 新CLI session确认plugin不可见。

runner绝不直接写`~/.codex/plugins/cache`或`config.toml`，所有变更必须经Codex CLI。

### 4.6 S3 evidence boundary

S3分成三种结论：

- `offline_distribution_verified`：manifest/artifact/marketplace staging通过；
- `codex_cli_cache_verified`：隔离CODEX_HOME真安装/cache/MCP lifecycle通过；
- `codex_desktop_new_task_verified`：真实Desktop重启、新任务skill trigger/non-trigger与卸载可见性通过。

前两者不能推出第三者。没有真实新任务trace时，V-S3-02、Desktop V-S3-05和restart evidence必须保持skipped/provisional。

## 5. TDD任务顺序

### T08-1 Plugin descriptor

RED：现有manifest被plugin-creator validator拒绝；unsupported field、missing publisher/interface、component path escape、不存在target均失败。

GREEN：修正manifest；把runtime requirements移到`package.json engines`和项目文档，不放在未支持manifest字段。

### T08-2 Artifact descriptor v3

RED：只改description/interface但复用旧manifest core时descriptor hash不变；descriptor hash mutation未被verify拒绝。

GREEN：artifact manifest增加`plugin_descriptor_hash`并在artifact hash中绑定；迁移schema且旧schema只作historical验证。

### T08-3 Marketplace contract/staging

RED：duplicate plugin、name mismatch、source escape/symlink/missing root、非法policy、catalog swap均拒绝。

GREEN：纯validator、generator、distribution manifest和3次byte-identical build。

### T08-4 State root与S0→S2 qualification

RED：setup报告与gate目录脱节；partial chain覆盖；失败canary仍开放consult；report中出现canary/raw path；binding drift未关闭。

GREEN：统一state root、transactional chain publisher、完整manifest evidence、setup/gate接线。

### T08-5 Isolated Codex CLI cache lifecycle

RED：staging启动不能通过；source edit立即影响“installed”行为的假cache测试必须失败；CLI 0.132被错误传`--json`必须识别为surface mismatch。

GREEN：surface adapter、真CLI install、cache byte verify、source isolation、cachebuster reinstall、failed update、remove/new session。

### T08-6 S3 evidence与真实Host导入

RED：`setStatus()`、文档note或普通解包目录不能满足任何required S3 evidence key；unknown host/product/version和raw transcript均拒绝。

GREEN：结构化trace schema、hash-only evidence、S2 dependency、installed/cache/host/lifecycle bindings。没有Desktop新任务证据时报告自然provisional。

### T08-7 Release gate

执行unit/contract/fault/artifact/audit、isolated install/cache和报告链验证。任何report由evaluator计算状态，脚本无`qualified=true`入口。

## 6. 第一轮完成判定

第一轮确认：问题08不是单一`verify-s3`修补，而是descriptor、marketplace、runtime qualification、installed cache和Host evidence五个边界。可自动化部分可以TDD完成；真实Desktop新任务/skill trigger必须由用户在重装后的新任务执行，当前任务不得伪造。

