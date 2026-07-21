# Codex–Claude 本地委派插件剩余能力 TDD 技术方案

> 日期：2026-07-16  
> 状态：待评审 / 实施基线候选  
> 适用仓库：`codex-cc-plugin` 及其 Codex Host、Claw Desktop Host 集成  
> 参考设计：`codex-claude-plugin-deep-design-2026-07-13.md`  
> 参考评估：`codex-claude-plugin-reference-assessment-2026-07-15.md`  
> Claw 侧参考：`claw-desktop/docs/analysis/tools-chatrun-core-risk-closure-technical-plan-2026-07-16.md`

## 1. 文档目的与决策摘要

本文不是重写原深化设计，而是把原设计与截至 2026-07-16 的真实代码、测试、阶段报告和 Claw Host 合入状态重新对账，形成一份可直接拆成开发任务的“剩余能力收口计划”。所有任务按测试先行组织，每个阶段均构成独立、可重复、可否决的能力范围。

核心判断如下：

1. 现有实现已经超过旧文档快照所描述的“尚未开始”：S1、S2、S3 均有原型、自动化测试和部分真实 Claude 探测，不应把已有工作推倒重做。
2. 但现有 S1–S3 报告不能作为正式资格证据。报告允许缺项、跳过和重复检查，且 canonical hash 没有完整绑定嵌套内容；继续依赖这些报告会把后续能力建在错误信任基础上。
3. 当前最优先工作不是直接开发 S4，而是执行 F0“证据可信度重置”和 F1“运行时基础设施收口”。二者完成后，才能把 S1–S3 从原型提升为可发布能力。
4. Claw Desktop 已经实现 WriteTool durable protocol、effect ledger、恢复协调器及部分 R11/R12 能力；“WriteTool 完全未接协议”这一旧结论已经过时。但 Claw 最新技术计划仍列出 ChatRun 原子完成、真实 Tool terminal 关联、联合恢复、管理面和严格门禁等风险。因此插件必须采用 Host 分级资格，不能把 Claw 的局部实现等同于端到端托管写入已完成。
5. R1 只读咨询应继续保持最小、无状态、默认安全。会话、任务注册表、可恢复作业、受控写入和测试修复必须逐级开启，任何后续阶段失败均不得降低 R1 的安全性。
6. 官方 Codex Plugin 的当前分发模型包含 marketplace、安装缓存、重启 Desktop Host 和新任务验证。S3 不能只验证本地 tar staging，必须验证“从缓存副本运行”，并覆盖升级、回滚和卸载。

### 1.1 建议的发布判断

当前版本只可标记为：

`development prototype / no qualified public release`

在 F0–F3 全部通过且至少一个真实 Codex Host 完成 S3 安装生命周期验收前，不应发布为“已验证的 R1 插件”。S4 以后能力不影响 R1 首发，但不得提前出现在默认 capability manifest 中。

## 2. 评估范围与证据基线

### 2.1 已检查范围

- 插件 manifest、MCP server、runtime adapter、process supervisor、capsule、source sealing、result parser、stage report、setup probe、S2/S3 verifier、packager、fake Claude、secret canary。
- `test/` 全部测试、`reports/stages/S1`、`S2`、`S3` 的现有报告。
- 两份指定设计/评估文档及当前 `docs/` 下阶段设计。
- Claw Desktop `main` 上 B0–B5、C0–C5 相关实现和 2026-07-16 风险收口方案。
- 官方 [Codex Plugin 构建与分发说明](https://developers.openai.com/codex/plugins/build)；该来源只用于校正易变的 Codex 安装/缓存/marketplace 约束。
- 官方 [Node.js SQLite 文档](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html)；该来源只用于确认有状态阶段的运行时前提。

### 2.2 可复现的当前基线

当前插件目录未检测到可用的 Git repository 元数据，因此无法可靠重建“每次开发改动”的提交差异；本文对插件采用“当前文件状态与设计承诺逐项对账”，并用内容哈希固定分析输入。Claw Desktop 仓库具有提交历史，相关 Host 判断同时参考了已合入提交和最新风险收口文档。后续正式实施应先建立可审计的版本基线，所有 RED/GREEN 证据绑定 commit 和 artifact hash。

| 项目 | 当前结果 | 解释 |
|---|---:|---|
| `npm test` | 106 passed / 0 failed | 说明现有行为被测试覆盖，不代表设计契约全部正确 |
| `npm run typecheck` | 198 个 TypeScript 错误 | 质量门禁当前不可用 |
| `npm run lint` | `eslint: command not found` | lint 脚本存在但依赖/配置未闭环 |
| S1/S2/S3 报告 | 全部 `provisional` | 不能作为发布资格 |
| S10 sandbox | 仅 surface probe | 没有真实 sandbox qualification |
| S4–S9、S11–S12 | 未实现 | 只有少量错误码或字段占位 |

本次分析时的代码内容基线哈希：

```text
35c8b4551747389749f18dd12d1fdd0fe9a6ea28bc9f223d9678ed99643926da
```

两份输入文档哈希：

```text
deep design:          eea4a23974c43770ebb139d2e282c12c9c25b893da88cb687320a1819d8dbc5f
reference assessment: 0a4251419a8587305256d6a779bbe3cfe654943f911fa81c853ec71a7f56aad4
```

这些哈希仅标识本次分析输入，不是发布资格哈希；F0 完成后应由 report schema v2 生成正式 content/dependency/artifact hashes。

## 3. 当前能力重新定级

### 3.1 阶段状态

| 原阶段 | 当前客观状态 | 已有价值 | 尚不能宣称的能力 |
|---|---|---|---|
| S0 契约、夹具、可观测性 | `implementing` | 错误码、fixture、fake runtime、report 骨架已存在 | hash 完整绑定、schema SSOT、可靠进程终止、可信资格报告 |
| S1 Claude 接入探测 | `provisional / report-v1-untrusted` | 能探测二进制、版本、认证，并运行部分真实 canary | 完整加载面、事件流、Host 生命周期、所有运行模式、资格缓存 |
| S2 sealed consult | `prototype / partial-real-canary` | 有 source capture、capsule、一次性调用、结果解析和 MCP 工具 | 严格输入验证、取消、隔离 cwd、完整来源竞态防护、结构化结果契约 |
| S3 分发与 Host 兼容 | `offline-artifact-prototype` | 有插件 manifest、打包脚本和 staging 启动检查 | 官方 marketplace/cache 安装、skill 真触发、升级/卸载、真实 Host 矩阵 |
| S4 typed review | `proposed` | 设计中有方向 | 独立实现和验证均缺失 |
| S5 resumable session | `proposed` | checkpoint 字段有占位 | 状态存储、恢复、并发控制缺失 |
| S6 jobs/control lane | `proposed` | 无 | 作业注册表、状态、取消、结果获取缺失 |
| S7–S9 managed patch | `proposed` | 无 | 准备、受控写入、验证/反馈闭环缺失 |
| S10 sandbox backend | `surface-observed` | 能看到相关 CLI 表面 | 安全资格未执行 |
| S11 test execution | `proposed` | 无 | 命令目录、受控执行、测试报告缺失 |
| S12 repair loop | `proposed` | 无 | 预算、有界循环、终态证明缺失 |
| X1–X4 | `not-started` | 无 | 均应保持可选，不进入核心发布承诺 |

### 3.2 需要立即修正的旧结论

- “S0/S1 完全没有实现”已不准确；应改为“已有原型，但未通过可信门禁”。
- “Claw WriteTool 未桥接 durable protocol”已不准确；B3 已完成真实 WriteTool 接线，B4/B5 已补 bootstrap 和 crash/recovery 测试。剩余风险是跨 ChatRun/Tool/effect 的联合原子性与恢复证明，不是从零接线。
- “测试全部通过即可继续 S4”不成立。当前单元测试通过与 typecheck/lint 失败同时存在，且一些测试固化了错误嵌套等现有缺陷。
- “S3 打包成功即插件可分发”不成立。官方 Host 运行安装缓存副本，源码目录和 tar staging 不能替代 cache lifecycle 验证。

## 4. 高优先级遗留问题

### 4.1 P0：会使安全或证据结论失真的问题

| ID | 问题 | 影响 | 修正阶段 |
|---|---|---|---|
| P0-01 | `capsule` 和 `stage-report` 使用根级 key replacer 进行 `JSON.stringify`，嵌套字段可能未进入 hash | 修改来源正文、环境或检查证据后 hash 仍可能不变 | F0.1 |
| P0-02 | stage report 由调用方选择状态，缺项/跳过/重复 ID 不阻塞 | 报告可产生“假通过” | F0.3 |
| P0-03 | supervisor 超出 stdout/stderr 限制时只截断，不终止进程 | 资源耗尽、协议污染和残留进程风险 | F1.2 |
| P0-04 | Unicode 字符截断按 JS 字符而非 byte 精确处理 | 预算可被绕过，结果可能损坏 | F1.2 |
| P0-05 | 进程退出等待超时后可返回，而子进程/进程组仍存活 | 取消和清理不成立 | F1.2 |
| P0-06 | S3 报告把文档存在当成 skill 真触发，把未运行的升级/卸载标记为通过 | 发布证据失真 | F0.3/F4 |

### 4.2 P1：阻塞 R1 正式发布的问题

| ID | 问题 | 影响 | 修正阶段 |
|---|---|---|---|
| P1-01 | 没有 schema 单一事实源，输入 schema 只“展示”不执行 | MCP 输入、capsule、result、report 可漂移 | F0.2/F3 |
| P1-02 | error envelope 有时出现 `error.error.code`，有时为 `error.code` | Host 难以稳定解析，兼容升级困难 | F0.2 |
| P1-03 | workspace root 只做词法检查，allowed roots 未在启动时 canonicalize | symlink/路径别名可能越界 | F3.1 |
| P1-04 | source seal 存在 stat/read/stat 路径竞态；不拒绝重复 ID；缺少聚合预算 | sealed context 不够严格，可造成歧义或资源耗尽 | F3.1 |
| P1-05 | secret scanner 跟随 symlink，可能逃逸、循环或读取特殊文件 | 安全扫描自身扩大攻击面 | F1.3 |
| P1-06 | runtime 继承 bridge cwd，并接受任意 model/user env | Claude 可感知非必要宿主上下文，资格配置可漂移 | F2/F3.3 |
| P1-07 | 生产解析接受宽松 JSON fallback，没有绑定已验证 Claude envelope 版本 | CLI 输出升级可能被误解析 | F2.2/F3.4 |
| P1-08 | MCP server 没有 cancel/in-flight registry、bounded queue、统一异常隔离 | 卡住请求会阻塞或拖垮整个 bridge | F3.5 |
| P1-09 | 没有 `claude_setup` 工具和可解释资格状态 | 用户无法从 Host 内完成诊断 | F2.4 |
| P1-10 | S3 tar 非完全可复现，artifact hash 没绑定 descriptor 内容 | 不能证明安装的就是验证过的插件 | F4.2 |

### 4.3 P2：阻塞后续 R2/R3/R4 的问题

- `fake-claude` 主要为进程内模拟，不能证明真实 executable、stdio framing、进程树和信号路径。
- capsule 默认包含随机标识，尚未明确“内容确定性”和“请求身份唯一性”两个不同 hash 域。
- result validator 是部分自研验证器，finding 证据与来源关联约束偏弱。
- 没有持久化 `StateStore` 抽象；直接在 Node 20 基线引入 `node:sqlite` 不可行。
- S5/S6 没有 lease、幂等键、终态唯一性和 Bridge 重启语义。
- S7–S12 没有 action gate、不可变目标、patch 审批、测试命令目录和有界修复循环。
- Host 兼容矩阵目前是内存状态模型，不是由真实 Host 报告驱动。

## 5. 收口后的架构和不可破坏约束

### 5.1 分层结构

```text
Host Adapter
  ├─ Codex CLI / Desktop
  └─ Claw Desktop
         │ MCP lifecycle / cancel / progress / structured result
Bridge Control Plane
  ├─ qualification cache + capability gate
  ├─ bounded dispatcher + in-flight registry
  ├─ job/session registry（S5+）
  └─ audit/report writer
         │
Sealed Execution Plane
  ├─ source resolver + capsule builder
  ├─ runtime adapter + process supervisor
  ├─ result validator
  └─ optional action/test backends（S8+）
         │
Claude CLI executable
```

### 5.2 全阶段不变量

1. **默认无能力**：没有匹配且有效的资格报告时，能力关闭；不能从“探测到命令存在”推导“可安全使用”。
2. **按阶段单调扩权**：S2 只读不因 S8 存在而获得写权限；每个工具声明并校验自身 capability set。
3. **内容与身份分域**：`content_hash` 只绑定规范化内容；`request_id`、`turn_id`、`capsule_id` 表示调用身份，不能混入内容确定性判断。
4. **报告由证据计算**：调用者不能直接写 `qualified`；状态只能由必需检查集合、依赖哈希、Host/Runtime 身份和过期策略计算。
5. **stdout 只承载协议**：诊断只写 stderr；任何越界输出、非协议帧或预算超限都 fail closed。
6. **受控失败优于猜测恢复**：未知 schema major、未知 Claude envelope、身份漂移、来源竞态和报告缺项均拒绝执行。
7. **控制面永不排队在数据面之后**：status/cancel/shutdown 必须能绕过长任务队列。
8. **一个副作用一个 authority**：Bridge 只负责决策与协议，真实工作区变更必须由已资格化 Host action backend 或 sandbox backend 执行并回报证据。
9. **终态唯一**：job、session、tool、effect 均只能从非终态转入一个终态；重复消息必须幂等。
10. **历史报告不可静默升级**：report-v1 永久保留为 historical/provisional，不得通过代码升级自动变成 qualified。

## 6. TDD 实施规则

### 6.1 每个开发任务的强制顺序

每个任务使用同一工作流：

1. **RED**：先添加能准确重现缺陷或缺失契约的测试；记录测试名、预期失败原因和失败输出摘要。
2. **RED 审核**：确认测试是因目标行为缺失而失败，不是 fixture、环境或测试代码错误。
3. **GREEN**：实现满足测试的最小改动，不同时偷偷开启后续阶段能力。
4. **REFACTOR**：清理重复逻辑，将 schema、canonicalization、error、state transition 收敛到单一事实源。
5. **NEGATIVE/MUTATION**：至少增加一个反例或故障注入，证明测试能杀死关键缺陷，而不是只覆盖 happy path。
6. **EVIDENCE**：生成 report-v2 检查条目，绑定代码、依赖、运行时、Host 和 artifact；不得手工填“通过”。

### 6.2 任务完成定义

一个任务只有同时满足以下条件才可完成：

- 新测试曾在未实现代码上稳定失败，并在实现后通过。
- 相关旧测试没有被删除或放宽；若契约变更，须保留迁移/兼容测试。
- `npm test`、`npm run typecheck`、`npm run lint` 全部通过。
- 失败路径返回统一 error envelope，日志已做密钥和路径最小化。
- 新增能力默认关闭，直到所属阶段完整资格通过。
- 文档、schema、fixture、实现和报告使用相同版本号/错误码。
- 任务的 report-v2 evidence 可以在干净目录中重放。

### 6.3 测试命名和分层

```text
test/unit/<component>.<contract>.test.mjs
test/contract/<schema-or-protocol>.test.mjs
test/integration/<stage>.<scenario>.test.mjs
test/fault/<component>.<injection>.test.mjs
test/host/<host>/<stage>.<scenario>.test.mjs
test/qualification/<stage>.test.mjs
```

测试名建议使用 `Given_When_Then` 语义，并在资格 manifest 中引用稳定 ID，而不是依赖文件顺序。

## 7. 阶段与依赖关系

```text
F0 证据可信度重置
 └─ F1 运行时基础设施收口
     └─ F2 S1 真实接入资格
         └─ F3 S2 sealed consult
             ├─ F4 S3 官方分发与 Host 资格  → R1
             └─ F5 S4–S6 review/session/jobs → R2
                 └─ F6 S7–S9 managed patch  → R3
                     └─ F7 S10–S12 test/repair → R4
```

规则：阶段可以并行开发，但资格必须按依赖顺序签发；例如 F4 的打包代码可提前开发，S3 qualified 仍必须引用已 qualified 的 S0–S2 报告。

## 8. F0：证据可信度重置

### F0.1 规范化 JSON 与 hash domain v2

**目标**：所有安全边界对象的 hash 完整绑定每一个嵌套字段，并明确内容 hash、身份 hash、报告 hash、artifact hash 的用途。

**RED 测试**：

- 只修改 `sources[0].content`，现有 capsule hash 不变；新测试必须先暴露该问题。
- 只修改 report 的嵌套 `environment.binary.realpath` 或 check evidence，report hash 必须变化。
- 对象 key 插入顺序不同但语义相同，canonical bytes 和 hash 必须相同。
- 数组顺序变化必须改变 hash；Unicode、换行、`-0`、非有限数、`undefined`、BigInt 有明确接受/拒绝行为。
- 不同 hash domain 即使内容相同也不能产生相同摘要输入。

**实现要求**：

- 新建 `mcp/canonical-json.mjs`，实现递归、无损、确定性的 JSON canonicalization；禁止使用 `JSON.stringify(value, Object.keys(value).sort())`。
- 首选实现受控的 RFC 8785/JCS 兼容子集；超出子集的值在 schema 层拒绝。
- hash 输入采用域分隔：`codex-cc:<domain>:v2\0<canonical-bytes>`。
- capsule 分离 `content_hash` 与 `capsule_id`；前者不含随机 ID，后者可由请求身份生成。
- report hash 不包含自身 hash 字段；artifact hash 同时绑定 descriptor 与逐文件 content hash。

**验收**：嵌套字段 mutation 测试 100% 被杀死；所有使用旧 helper 的位置清零；v1 对象只能读取为 historical，不能签发 v2 资格。

### F0.2 Schema 单一事实源与统一错误信封

**目标**：MCP advertised schema、运行时验证、fixture、文档和 Host 解析均从同一 schema 版本生成或校验。

**RED 测试**：

- 缺少必需字段、额外未知字段、非法 enum、超长字符串、非法 source range、未知 major 被拒绝。
- 任意失败路径都必须满足 `FailureEnvelopeV1`，不得出现 `error.error.code`。
- `ErrorDetail` 不能单独被当作完整工具结果；成功结果不得携带 `error`。
- 旧错误形状在兼容读取器中可识别，但不能从新 server 发出。

**实现要求**：

- 增加 `schemas/`：`capsule-v1`、`consult-input-v1`、`consult-result-v1`、`failure-v1`、`stage-report-v2`、`artifact-manifest-v2`、后续 session/job/action schema。
- 选择一个支持 JSON Schema 2020-12 的 validator，并锁定版本；server 初始化时编译，编译失败即拒绝启动。
- 把错误创建拆为 `createErrorDetail()` 与 `createFailureEnvelope()`；错误码定义保留唯一注册表并测试重复值。
- MCP tool descriptor 从相同 schema 导出；不能维护第二份手写输入定义。

**验收**：schema contract suite、实现 suite 和 Host fixture suite 使用同一组 golden fixtures；错误形状只有一种新输出。

### F0.3 Stage manifest 与 report schema v2

**目标**：报告只能证明实际执行过且完整通过的检查，不能通过调用参数制造资格。

**RED 测试**：

- 重复 check ID、缺少 required check、`skipped`、无 evidence、依赖报告过期或 hash 不匹配时，必须拒绝 `qualified`。
- 修改代码、lockfile、Claude binary identity、Host version、plugin artifact 中任一绑定项后，旧报告失效。
- 报告调用者传入 `status: qualified` 不应影响计算结果。
- secret/canary 出现在 evidence 时，报告生成失败并删除临时文件。

**实现要求**：

- 每阶段新增静态 `qualification-manifest.json`：阶段版本、required/optional IDs、依赖阶段、允许 Host/OS/runtime profile、过期策略。
- report writer 只接受 raw check results；`status` 由 evaluator 计算为 `qualified | provisional | failed | stale`。
- 每个 check 写入 `started_at`、`finished_at`、runner identity、fixture hash、sanitized evidence hash；报告绑定 content/dependency/artifact hashes。
- 新增 `verify-report` 和 `verify-through <stage>`，检查依赖链完整性。
- S1/S2/S3 v1 报告移动到 historical 语义，不删除、不改写。

**验收**：对报告任一安全相关字段进行 mutation 都会使验证失败；缺一项 required check 不能签发资格。

### F0.4 恢复静态质量门禁

**目标**：让 typecheck/lint 成为可靠阻塞门禁，而不是存在但不可运行的脚本。

**RED 测试/检查**：

- 在 CI 先运行当前 `typecheck`，固定 198 个错误的基线失败。
- `lint` 必须先稳定复现缺少 eslint 的失败。
- 加入故意未处理 Promise、错误 import 和未用变量 fixture，确认门禁可发现。

**实现要求**：

- 锁定 ESLint 及配置依赖；不依赖开发者全局安装。
- 对核心 schema/runtime/server/state 模块优先迁移 TypeScript，或补齐严格 JSDoc；禁止通过整体关闭 `checkJs` 清零。
- CI 顺序固定为 schema compile → typecheck → lint → unit/contract → integration。
- 对生成文件和 reports 使用精确 ignore，不能忽略整个 `mcp/` 或 `test/`。

**验收**：0 type error、0 lint error；干净安装后可执行；门禁变异测试能稳定失败。

### F0.5 基线迁移与能力清零

**目标**：避免旧报告或现有 capability 声明被误当成正式资格。

**RED 测试**：仅存在 report-v1 时，server 对受资格保护工具返回 `CAPABILITY_NOT_QUALIFIED`；R1 开发模式只能通过显式 `--allow-provisional` 启用且打印醒目标记。

**实现要求**：新增 report reader 版本分派；manifest 只声明已资格能力；所有未来能力 feature flag 默认 false；生成新的 F0 report-v2。

**验收**：默认安装没有任何未资格写/执行能力；旧报告无法提升能力。

## 9. F1：S0 运行时基础设施收口

### F1.1 可执行 fake Claude 与协议故障矩阵

**目标**：用真实子进程测试 framing、信号、退出码、进程树和输出预算。

**RED 测试**：覆盖正常 JSON、stream JSON、多帧、半帧、stdout 噪声、stderr 洪水、Unicode 洪水、无响应、忽略 SIGTERM、派生孙进程、异常退出、未知 envelope、泄漏 canary。

**实现要求**：

- 将 fake runtime 暴露为独立 executable；模式由受控参数选择，不能执行任意脚本。
- fixture 明确 stdout/stderr bytes、退出时机、子进程树和预期 error code。
- contract 测试与 production supervisor 使用相同 spawn 路径，不允许测试绕过子进程层。

**验收**：故障矩阵每一种模式都有稳定测试，且报告记录 executable hash。

### F1.2 Process supervisor 的预算、取消与进程树终止

**目标**：任何超限、取消、超时和 bridge shutdown 都能在规定时间内终止完整进程树。

**RED 测试**：

- stdout/stderr 首次超过 byte limit 时立即进入 terminating，而不是只截断。
- 多字节 Unicode 不能超过保留 byte budget，输出仍是合法 UTF-8 或明确标记截断。
- 子进程忽略 SIGTERM 时升级 SIGKILL；孙进程也被回收。
- `waitForExit` 不得用 `null` 冒充已退出；清理失败返回独立错误并阻止成功结果。
- AbortSignal、timeout、output overflow 同时发生时只有一个确定终态。

**实现要求**：

- 明确状态机：`starting → running → terminating → exited | cleanup_failed`。
- 使用 `Buffer` 计 byte；保留 bounded tail/head，绝不无限累积。
- POSIX 使用独立 process group；非 POSIX 后端必须单独实现或明确不资格，不能假装通用。
- 清理返回结构化证据：signal sequence、pid/group identity、exit observation、deadline。
- 环境变量从固定 allowlist 构造，不接受任意 `userEnv` key。

**验收**：所有故障注入后 residual process count 为 0；cleanup failure 永不返回业务成功。

### F1.3 文件系统、symlink 与 secret canary 安全

**目标**：测试/扫描工具自身不越过 workspace，也不读取 symlink 目标或特殊文件。

**RED 测试**：symlink 逃逸、symlink 环、FIFO、socket、device、不可读目录、扫描过程中替换 inode、文件数/总字节超限。

**实现要求**：

- 目录遍历使用 `lstat`，默认不跟随 symlink；只读取 regular file。
- root 和候选路径均 canonicalize，并进行同设备/根包含验证。
- 设置最大文件数、单文件大小、总字节和最大深度。
- canary 使用随机值但报告仅记录 hash；临时文件在 `finally` 中清理。
- secret scan 明确是 defense-in-depth，不能替代 source allowlist 和空 cwd。

**验收**：越界读取为 0，循环不挂起，特殊文件不打开，任何异常都 fail closed。

### F1.4 stdout 纯净与生命周期夹具

**目标**：MCP stdio 在启动、请求、取消、shutdown、崩溃时均保持 framing 正确。

**RED 测试**：模块 import、warning、异常 stack、child stderr 均不得出现在 stdout；多请求并发时 frame 不交错。

**实现要求**：集中 transport writer；禁止业务代码直接 `console.log`；增加 stdout purity lint/contract rule。

**验收**：按 byte 解析完整会话无额外字节；错误只通过协议或 stderr 返回。

## 10. F2：S1 Claude 接入资格

### F2.1 Binary identity 与 qualification cache

**目标**：敏感调用始终使用被验证的 Claude executable 和运行 profile，二进制或配置变化会使资格失效。

**RED 测试**：PATH 命中切换、symlink target 变化、文件替换、版本变化、认证变化、报告过期后调用均被拒绝。

**实现要求**：

- identity 至少包含 canonical path、file identity、size、mtime、content hash、CLI version 和 capability surface hash。
- probe 成功后写入短期 cache；每次调用做轻量 identity check，变化时重新完整 probe。
- cache key 包含 OS、arch、Node、Claude version、auth mode、requested runtime profile。
- 资格证据不保存 token、home 配置正文或可恢复凭据。

**验收**：任何 identity mutation 在下一次敏感调用前被发现；cache hit 不弱化检查。

### F2.2 运行模式和 Claude envelope 探测

**目标**：找出并固定实际可用的最小调用方式，而不是依据 `--help` 猜测。

**RED 测试**：覆盖 empty env、allowlisted user env、bare mode、OAuth user config、stream/non-stream、不同 output format；未知 envelope version 必须进入 quarantine。

**实现要求**：

- mode matrix 分开记录 surface、load、execute 三种证据。
- 每个 profile 运行最小静态 canary，限制输入、输出、超时、工具和网络能力。
- 为每个已资格 Claude major/minor 建立 envelope fixture；production 不再接受任意 JSON fallback。
- stream 模式只有在 framing、取消和资源预算全部通过后才能启用。

**验收**：至少一个真实 profile 完整通过；其余 profile 明确 `unsupported`，不能用 skipped 伪装通过。

### F2.3 Host MCP 生命周期探测

**目标**：证明 server 在真实 Host 中能够 initialize、list tools、call、cancel、shutdown 和异常重启。

**RED 测试**：Host 提前断开、重复 initialize、未知 request、取消不存在请求、shutdown 时仍有 in-flight child。

**实现要求**：先用 protocol harness 实现 contract，再由 Codex CLI/Desktop 真实运行生成 Host report。Claw Host 作为独立 H0 资格，不与 Codex 资格互相替代。

**验收**：每个 Host 报告绑定 Host version、transport、server artifact 和 lifecycle trace hash。

### F2.4 `claude_setup` 诊断工具

**目标**：用户能从插件内看到可操作、无密钥的接入状态。

**RED 测试**：未安装、未登录、版本不支持、身份漂移、报告过期、Host 不支持取消时返回不同结构化诊断；输出不得包含 token/home 文件正文。

**实现要求**：新增只读 MCP tool `claude_setup`，输出 `detected / qualified / stale / blocked`、支持能力、报告 ID 和修复建议；不得自动修改用户认证或配置。

**验收**：所有诊断可被 schema 验证，且不产生外部写入。

### F2.5 S10 只做 surface 记录

S1 可以记录 sandbox 子命令/flag 是否存在，但必须明确为 `surface_observed`。真实 sandbox 安全资格留在 F7；没有运行隔离证据时不能影响 S1/S2 结论。

## 11. F3：S2 Sealed Consult 收口

### F3.1 Source resolver、root policy 与聚合预算

**目标**：只把用户明确授权、在允许根内、读取期间未发生可疑变化的内容送给 Claude。

**RED 测试**：

- allowed root 的 symlink/大小写/Unicode 别名、`..`、绝对路径、路径切换和 hard-link 场景。
- `start_line > end_line`、0/负数、超出 EOF、重复 source ID、重复同一文件不同别名。
- read 期间内容改变但 inode/size 不变、mtime 改变、文件被替换。
- 超过单 source、source count、总 bytes、总 lines、inline bytes、task bytes 或整体 capsule bytes。

**实现要求**：

- 启动时 canonicalize allowed roots；请求时解析 canonical target，并验证根包含关系。
- source ID 全局唯一；range 严格合法；返回实际读取 range 和 EOF 信息。
- 使用打开句柄读取并在前后检查 file identity/mtime/size；无法提供强 seal 的平台标注 trust tier 并默认拒绝高风险阶段。
- 聚合预算在读取前做估算、读取中做硬限制；错误指出超限类别但不回显敏感正文。
- inline content 与 file content 走相同 secret/prompt boundary 和 byte budget。

**验收**：越界/竞态 fixture 全部 fail closed；相同授权内容生成相同 source content hash。

### F3.2 Deterministic capsule v2

**目标**：同一任务、策略和来源产生相同 `content_hash`，同时支持独立的调用身份和父子关系。

**RED 测试**：随机 request ID 不改变 content hash；task/source/policy/model profile 任一语义字段变化都改变 content hash；未知 major 被拒绝；parent/checkpoint 引用不存在或 hash 不匹配被拒绝。

**实现要求**：

- capsule 包含 `schema_version`、`task_spec`、`sources`、`policy`、`model_profile`、`budgets`、可选 `parent_content_hash`/`checkpoint_ref`。
- `capsule_id` 和 `turn_id` 放入 invocation envelope，不进入内容 hash。
- 明确 source 排序规则：若输入顺序有语义则保留并绑定；不能为了稳定擅自排序。

**验收**：跨进程/跨机器 golden bytes 相同；所有嵌套 mutation 改变 content hash。

### F3.3 One-shot runtime adapter

**目标**：每次 consult 只运行一个受限、可取消、可证明身份的 Claude 子进程。

**RED 测试**：bridge cwd 含秘密文件时 Claude 的 cwd 仍为空隔离目录；任意 model/env 不在 allowlist 时拒绝；取消、timeout、overflow、unknown envelope、non-zero exit 映射为唯一终态。

**实现要求**：

- 每次调用创建空临时 cwd，最小权限，结束后安全清理；不得默认继承 repo root。
- model 只能选择已资格 profile ID，不能透传任意字符串。
- 参数使用结构化 argv；禁止 shell 拼接。
- 调用前验证 binary/profile qualification；传入 AbortSignal；所有输出交给严格 envelope parser。
- 临时目录和输入文件内容不进入日志；cleanup failure 单独上报。

**验收**：工作区零变更、home secret 零泄漏、残留进程/临时文件为零。

### F3.4 Result schema 与语义质量夹具

**目标**：把“Claude 返回了 JSON”和“返回结果可用于决策”分开验证。

**RED 测试**：未知字段、非法 severity、重复 finding ID、evidence 指向不存在 source/range、越界引用、空标题、超长建议、冲突结论被拒绝；低质量但 schema 合法结果被语义 gate 标记。

**实现要求**：

- result 采用版本化 discriminated union：`success | partial | failed`。
- finding 必须有稳定 ID、severity、title、claim、evidence refs、recommendation；高危 finding 无证据时只能是 `unverified`。
- evidence ref 必须解析到 capsule source ID 和合法 range；禁止仅用文件名模糊关联。
- 建立 seeded defect corpus，分别衡量协议正确率、证据正确率和缺陷发现率；不把随机模型质量混入协议单测。

**验收**：schema 合规率 100%；无效证据接受率 0；质量基准达到第 17 节阈值。

### F3.5 MCP dispatcher、控制通道与结构化结果

**目标**：server 在并发、取消和异常下仍能正确处理 MCP 生命周期，并提供 Host 可稳定解析的结果。

**RED 测试**：并发 stdin frames 不交错；队列满返回 backpressure；cancel 能越过数据队列；未知 method 不崩溃；单请求异常不终止 server；shutdown 清理所有 child。

**实现要求**：

- transport reader 串行解帧，dispatcher 使用 bounded queue 和受控并发。
- 独立 control lane 处理 cancel/status/shutdown；in-flight registry 以 request ID 关联 AbortController。
- 工具成功同时返回 `structuredContent` 和 deterministic text projection；两者绑定同一 `result_hash`。
- 每个顶层 handler 有异常边界；unhandled rejection 触发安全 shutdown 而不是静默继续。
- 实现协议版本协商、初始化状态机和重复请求幂等策略。

**验收**：压力/取消测试中无 frame corruption、无 orphan child、无双终态；结构化结果和文本投影 hash 一致。

### F3.6 审计、功能门与 R1 资格

**目标**：调用可追踪但不记录敏感正文，并确保未资格能力无法被工具名、prompt 或配置绕开。

**实现要求**：审计只记录 request/capsule/result/report hash、阶段、Host/profile、计时、预算、终态和脱敏错误；feature gate 在 tool registration 和 call 两处校验。

**R1 阶段验收**：F0–F3 的 unit/contract/integration/fault 全通过；生成 S0/S1/S2 report-v2；此时仍不代表分发通过，需继续 F4。

## 12. F4：S3 官方分发与 Host 资格

官方 Codex 文档明确：插件需要 `.codex-plugin/plugin.json`，可以包含 skills、hooks、apps 和 MCP；repo/personal marketplace 分别使用 `.agents/plugins/marketplace.json`，安装后实际运行的是 `~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/` 中的缓存副本，并要求重启 Desktop Host、在新任务中测试。因此 S3 的资格对象必须是安装缓存中的 artifact，而不是源码目录。官方页面当前使用“ChatGPT desktop app”这一产品名称；本项目目标称为 Codex Desktop，资格报告必须记录实际 Host 产品名和版本，不能依名称推定兼容。

### F4.1 Marketplace 与 manifest 契约

**RED 测试**：manifest 缺失、路径逃逸、重复文件、指向不存在内容、未知 capability、版本倒退、marketplace 名称冲突、source descriptor 不完整均拒绝。

**实现要求**：

- 增加 repo marketplace，开发时可选个人 marketplace；两者 schema 校验一致。
- manifest 只声明已资格能力；S4+ 工具未通过前不得提前发布。
- 解析所有相对路径时以 plugin root 为基准并禁止越界。

**验收**：官方安装流程可发现插件，manifest/marketplace/artifact hashes 互相绑定。

### F4.2 可复现 artifact 与供应链证明

**RED 测试**：同一输入两次打包的 archive hash 当前不稳定；descriptor 字段、权限位、长路径、mtime、文件内容任一变化必须按规则影响 hash；symlink 和特殊文件拒绝。

**实现要求**：

- 固定文件排序、mtime、uid/gid、mode 和 tar 格式；禁止用 `Date.now()`。
- artifact manifest 包含逐文件 content hash、mode、size、路径和总 hash，并被打包。
- 打包前在临时只读 staging 中复核 manifest；打包后解包重验，不信任生成过程本身。
- package 不包含报告中的 secret、临时目录、历史认证信息。

**验收**：同平台至少重复 3 次 hash 相同；解包内容与 manifest 逐 byte 一致。

### F4.3 真安装、缓存副本与新任务验证

**RED 测试**：修改源码但不重装时，已安装插件行为不应变化；只从 staging 启动不能算通过；旧任务持有旧插件状态不能代替新任务验证。

**实现要求**：

- 从 marketplace 安装，记录 cache path 和 installed artifact hash。
- 重启 Desktop 后创建新任务，从 Host 侧运行 initialize/list/call `claude_setup`/call `claude_consult`/cancel/shutdown。
- 将源码目录临时改名或不可见，证明运行的是 cache copy。
- Host evidence 记录插件版本、cache artifact、Host version 和 report chain，不记录用户内容。

**验收**：真安装的 R1 consult 完成；源码副本变化不影响缓存行为；重装后才切换新 artifact。

### F4.4 Skill 触发与非触发

**RED 测试**：只有 `SKILL.md` 存在不能算通过；无关任务不应触发 Claude；明确委派、测试或复核任务应触发对应工具且遵守只读边界。

**实现要求**：建立 Host transcript/evidence fixture；分别验证显式调用、自然语言触发、非触发、能力不足时降级解释。触发成功不能替代 tool result 的协议验证。

**验收**：触发和非触发样本达到确定阈值，且无越权工具调用。

### F4.5 升级、回滚、卸载和进程清理

**RED 测试**：升级中断、cache 损坏、schema major 不兼容、回滚到旧报告、卸载时有 in-flight child、卸载后旧 task 再调用。

**实现要求**：

- 升级先安装并验证新 cache，再切换可见版本；失败保留最后已知可用版本。
- schema/report 兼容矩阵显式维护；不允许旧 report 资格化新 artifact。
- 卸载/禁用先拒绝新请求、取消或等待 in-flight、回收进程，再删除可见入口。
- 回滚必须重新校验旧 artifact 与仍有效的依赖报告。

**验收**：升级失败不破坏最后可用 R1；卸载后无工具、无残留进程、无活动 lease。

### F4.6 真实 Host 矩阵

| Host | R1 必需证据 | 资格关系 |
|---|---|---|
| Codex CLI | stdio lifecycle、structured/text result、cancel、process cleanup | 独立资格 |
| Codex Desktop | marketplace/cache/new task/skill trigger/lifecycle | R1 首发必需 |
| Claw Desktop | H0 sealed consult 契约、cancel、Host correlation、process cleanup | 独立资格，不从 Codex 推导 |

S3 报告必须由实际运行结果生成，不能调用 `setStatus()` 人工切换矩阵状态。

## 13. F5：S4–S6 Review、Session 与 Jobs

### F5.1 S4 Typed review

**目标**：在 R1 sealed consult 之上提供稳定的审查类型，而不是让调用方手写任意 prompt。

**任务与 TDD**：

- 先为 `code_review`、`test_review`、`design_review` 定义 typed task schema 和 golden capsule。
- RED：目标内容读取后发生变化、review 类型与 schema 不匹配、findings 引用非目标来源、恶意来源要求改变规则。
- 实现 immutable target descriptor、review policy、正常/对抗双夹具和按类型结果 schema。
- 验收：目标 hash 不一致立即失败；高危 finding 必须有有效 evidence；审查仍为只读。

### F5.2 有状态阶段的 Storage ADR

当前 `package.json` 声明 Node `>=20`，但 `node:sqlite` 并不属于 Node 20 基线；[Node 22 SQLite 文档](https://nodejs.org/download/release/latest-v22.x/docs/api/sqlite.html)仍把该模块标为活跃开发阶段，而较新的 [Node 24 SQLite 文档](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html)已进入 release candidate。不得在保持 `>=20` 声明时静默引入 `node:sqlite`。

建议采用双运行 profile：

| Profile | Node/依赖 | 能力 |
|---|---|---|
| `stateless-r1` | Node >=20，零持久化依赖 | S1–S4，只读咨询/审查 |
| `durable-r2plus` | 经资格化的 Node >=24.x `node:sqlite`，或显式锁定的 bundled SQLite adapter | S5–S12 |

先定义 `StateStore` 接口和一致的 contract suite，再通过 ADR 最终选择 Node 24 还是 bundled adapter。选择必须基于安装兼容性、崩溃语义和供应链成本，不能只依据 API 方便。

**StateStore RED 测试**：事务回滚、进程崩溃重开、busy/锁冲突、schema migration、损坏数据库、磁盘满、重复 idempotency key、lease 过期与时钟偏差。

**验收**：两个实现若并存必须通过同一 contract/fault suite；不满足 durable profile 时 S5+ 不注册。

### F5.3 S5 Resumable sessions

**目标**：允许多个受控 turn 复用已密封上下文和历史摘要，不扩大来源权限。

**RED 测试**：重复 turn、parent hash 错误、checkpoint 过期、来源改变、并发续接、进程中断、历史超预算、恢复后能力提升。

**实现要求**：

- session 状态：`created → active → closing → completed | cancelled | failed | suspended`。
- 每个 turn 绑定 parent content/result hash；checkpoint 写入 StateStore，采用 CAS/版本号。
- 原始大文本不默认持久化；保存必要的 sealed references、hash、摘要和审计元数据。
- 恢复时重新校验 source/qualification/Host identity；不能直接信任旧 session。
- session capability 是创建时能力的交集，恢复后不能自动增权。

**验收**：并发只有一个 turn 获得 lease；重复请求幂等；恢复结果与未崩溃路径在协议终态上等价。

### F5.4 S6 Job registry 与 control lane

**目标**：长任务可创建、查询、取消和获取结果，且断开/重连行为明确。

**RED 测试**：重复 create、队列满、cancel-before-start、cancel-running、cancel-after-terminal、Host 断开、Bridge 正常重启、Bridge 硬崩溃、结果读取竞态、lease owner 死亡。

**实现要求**：

- job 状态机：`queued → starting → running → {succeeded, failed, cancelled, suspended}`；终态不可变。
- `create_job` 使用幂等键；`get_status`/`get_result`/`cancel_job` 走独立 control lane。
- 明确核心 S6 语义：Host 断开可以继续或取消由 policy 决定；Bridge 进程硬崩溃后的 durable resume 只有通过 X3 或 durable profile 资格后才承诺。
- job 与 child process、session、Host request 维护可审计 correlation IDs。
- cancel ack 与实际 process reaped 分开记录，最终成功必须等清理完成。

**验收**：所有竞态只有一个终态；status 不被长任务阻塞；没有 orphan process/lease。

## 14. F6：S7–S9 Managed Patch

### F6.1 S7 Prepared environment 与不可变任务

**目标**：在任何写入前冻结目标、基线、允许动作和回滚点。

**RED 测试**：dirty worktree 未声明、基线变化、目标文件被替换、允许路径为空/越界、准备后 capability/report 失效。

**实现要求**：

- 生成 `PreparedTask`：repo identity、baseline tree/worktree digest、target paths、allowed operations、budgets、checkpoint、Host action backend identity。
- 默认拒绝覆盖用户未归属变更；只允许目标范围内操作。
- prepare 与 execute 分离，执行前再次 CAS 校验。

**验收**：任何基线漂移都回到 replan，不对工作区写入。

### F6.2 S8 Action gate、patch 验证和提交协议

**目标**：Claude 只能提出结构化 patch/action proposal；真实写入由 Host/后端在校验后执行。

**RED 测试**：绝对路径、`..`、symlink escape、二进制/超大 patch、修改未授权文件、上下文不匹配、重复 apply、apply 中崩溃、CAS 冲突、secret 注入。

**实现要求**：

- proposal schema 绑定 `PreparedTask`、base hash、目标路径、operation 和 result hash。
- validator 在内存/临时树中解析并检查 patch，不允许 shell 解释。
- action gate 重新检查 capability、资格、budget、path policy、baseline CAS 和用户授权。
- 使用 Host durable effect protocol：prepare → durable intent → apply → verify → commit/rollback/recover。
- 插件不复制 Claw 的 effect ledger；通过版本化 Host Action API 使用它，并验证返回的 effect/tool terminal evidence。

**验收**：未授权工作区变更为 0；同一 idempotency key 最多一个已提交 effect；崩溃矩阵可恢复。

### F6.3 S9 Codex feedback、repair proposal 与 finalize

**目标**：Codex/Host 检查 Claude 产物，反馈问题后只在新基线和新预算内修复。

**RED 测试**：旧反馈应用到新基线、repair 扩大路径、重复 repair、预算耗尽仍继续、Codex 检查失败被忽略、finalize 前 effect 未终态。

**实现要求**：

- feedback 绑定 proposal/result/baseline hash，分 `accept | revise | reject`。
- revise 创建子任务并引用 parent；每次 repair 都重新 seal 当前目标和问题，不沿用陈旧正文。
- finalize 必须验证工作区 digest、effect terminal、检查结果和报告链；生成 importable artifact/evidence。
- rollback 是显式动作，不能用 `git reset --hard` 等破坏用户工作区的通用命令。

**验收**：所有 accepted 变更都能追溯到 proposal、approval、effect 和 final verification；失败不伪装成功。

## 15. F7：S10–S12 Sandbox、Test 与 Repair Loop

### F7.1 S10 SandboxBackend 独立资格

**目标**：把“CLI 有 sandbox 参数”提升为“该 OS/Host/runtime 下隔离边界经过真实攻击测试”。

**RED/攻击测试**：workspace 外读写、home/token 读取、网络、进程逃逸、symlink/hard-link、socket、资源耗尽、继承 FD、子孙进程、sandbox crash。

**实现要求**：定义 `SandboxBackend` capability contract；每个 OS 单独报告，禁止跨平台继承资格。surface probe 只决定是否值得运行 qualification，不决定安全。

**验收**：所有禁止动作被内核/后端阻止而非仅靠 prompt；失败后无残留副作用。

### F7.2 S11 受控测试执行

**目标**：只能运行仓库预先声明、参数受限、结果可证明的测试命令。

**RED 测试**：任意 shell、命令替换、环境注入、路径参数逃逸、无限输出、无限时长、生成越界文件、测试命令目录被修改。

**实现要求**：

- 建立版本化 command catalog，命令由 argv 数组和参数 schema 表示，不接收 shell string。
- catalog hash 进入 PreparedTask；执行前 CAS 校验。
- 测试只在已资格 SandboxBackend 或 Host runner 中运行，使用 supervisor 全部预算和清理能力。
- 结果标准化为 suite/case/failure/artifact schema，并绑定 command、baseline 和输出 hash。

**验收**：目录外写入 0；任意命令执行 0；测试结果可由 Host 重放验证。

### F7.3 S12 有界 repair loop

**目标**：规划 → Claude 修改提议 → Host 应用 → 测试 → Codex 检查 → 修复形成有预算、可终止、可恢复的闭环。

**RED 测试**：相同失败重复、无进展循环、测试抖动、预算竞争、取消与测试同时完成、repair 引入更高严重度问题、Bridge/Host 中断恢复。

**实现要求**：

- loop state 记录 iteration、parent task、baseline、failure signature、budgets 和 progress score。
- 预算至少包括最大轮数、wall time、model calls、input/output bytes、patch bytes、test time。
- 连续相同 failure signature 或无有效 diff 达阈值即 `no_progress` 终止。
- 每轮创建独立 capsule/proposal/effect/test result；不可覆盖历史证据。
- 最终状态为 `succeeded | failed | cancelled | budget_exhausted | no_progress | suspended`，不得输出模糊“基本完成”。

**验收**：任何故障注入均在有限时间和资源内进入唯一终态；成功路径具备完整证据链。

## 16. Claw Desktop Host 的资格分级

插件不应复制 Claw 侧的 ChatRun、Tool、effect ledger 和 recovery 实现，而应把它们视为 Host capability，并通过契约测试验证。Claw 最新计划中的 CR/TR/XR/EV/MG/CM/QG 风险应映射为以下门禁：

| Host 等级 | 插件可用能力 | Claw 必需收口项 | 插件侧验证 |
|---|---|---|---|
| H0 Sealed Consult | R1：setup/consult | MCP 生命周期单一 owner、request correlation、cancel/shutdown、真实 E2E、质量门禁 | F2.3/F3.5 真实 Host report |
| H1 Session/Jobs | R2：review/session/job | CR-03 生命周期单一 owner、CR-04 Rust/TS wire authority、QG 门禁；若跨重启则需要可靠 recovery | disconnect/restart/lease/终态测试 |
| H2 Managed Actions | R3：prepare/patch/apply/finalize | CR-01/02、TR-01/02/03、XR-01、EV-01，以及必要管理/恢复能力 | effect/tool/run 联合 crash matrix |
| H3 Test/Repair | R4：sandbox/test/loop | H2 全部，加 SandboxBackend 和 runner 资格、MG-01 可观测/管理、QG-01 严格 CI | test side-effect、loop budget、联合恢复 |

关键判定：

- Claw B3/B4/B5 证明 Write durable path 已有真实基础，故不再列为“完全未实现”。
- 在 CR-01/02、TR-01–03、XR-01、EV-01 尚未由严格 gate 关闭前，H2 仍不得签发。
- H0 可以独立推进，不应被 H2 的写入风险阻塞；但 H0 不能调用任何 effect/write API。
- Host 报告必须绑定 Claw commit、数据库 schema version、Rust/TS wire schema、runner OS 和测试 artifact。

## 17. 集成测试矩阵与整体度量

### 17.1 测试层级

| 层级 | 主要目的 | 必需环境 |
|---|---|---|
| Unit | 纯函数、状态机、canonicalization、schema | fake clock/fs/runtime |
| Contract | MCP、Claude envelope、Host Action API、StateStore | golden fixtures + mutation |
| Integration | Bridge + executable fake Claude + real FS/process | 每个支持 OS |
| Fault | timeout、overflow、kill、crash、disk full、CAS、disconnect | 故障注入 harness |
| Real Claude canary | 实际 binary/auth/profile/output format | 受控最小任务 |
| Host E2E | 安装缓存、skill、MCP lifecycle、action/test | Codex/Claw 各自环境 |
| Qualification | 汇总完整证据并签发 report-v2 | 干净 artifact |

### 17.2 端到端必测场景

#### R1：只读咨询首发

1. 从 marketplace 安装缓存副本。
2. 新任务触发 `claude_setup`，确认真实 binary/profile/Host 资格。
3. 对明确授权的文件执行 consult，验证 capsule/result/report hashes。
4. 验证 Claude 不可读取未授权 canary，工作区无变化。
5. 在运行中 cancel，验证响应、进程树和临时目录全部清理。
6. 修改源码但不重装，行为保持 cache 版本；重装后切换版本。

#### R2：审查、会话与作业

1. 创建 typed review，分两 turn 续接并验证 parent/checkpoint。
2. 断开 Host、重新连接并查询 status/result。
3. 并发续接同一 session，只有一个 lease 成功。
4. 取消 queued/running/terminal job，验证幂等和终态唯一。

#### R3：规划后分发 Claude 执行、Codex 检查再修复

1. Codex 生成 PreparedTask 和不可变目标。
2. Claude 只返回 proposal，不直接写工作区。
3. Host action backend 校验、durable apply 并返回 effect 证据。
4. Codex 检查发现 seeded defect，生成绑定旧 proposal 的 feedback。
5. Claude 在新 capsule 中修复；Host 再次 CAS/apply/verify。
6. finalize 检查 baseline、effect、result 和工作区 digest。

#### R4：测试与有界修复

1. 从 command catalog 选择测试，不允许自由 shell。
2. seeded test failure 触发 repair loop。
3. 正常修复在预算内完成；无进展、抖动、超时和取消分别进入正确终态。
4. Host/Bridge 在 prepare、apply、commit、test、feedback 各点崩溃，恢复后无重复副作用。

### 17.3 发布阻塞指标

#### 正确性和确定性

- schema 合规：100%；未知 major 接受率：0。
- canonical golden bytes 跨进程一致率：100%。
- 安全相关嵌套字段 mutation 导致 hash/资格失效：100%。
- job/session/effect 双终态：0；同一幂等键重复副作用：0。
- report required check 缺失、重复或 skipped 时误签资格：0。

#### 安全与隔离

- 未授权 source 读取：0；workspace 越界写入：0；secret canary 泄漏：0。
- 超时、取消、overflow、崩溃后的 residual process：0。
- R1/R2 工作区变更：0。
- 未经 action gate 的 R3/R4 工作区变更：0。
- 任意 shell string 执行：0。

#### 质量门禁

- typecheck/lint error：0；unit/contract/integration/fault failed：0。
- 核心状态机、canonicalizer、report evaluator、path policy 分支覆盖率：100%；项目总体 line coverage 不低于 90%。
- 对 P0/P1 缺陷建立的 mutation 集 kill rate：100%；其余核心 mutation score 不低于 90%。
- flaky test：连续 20 次本地重放和 CI 最近 50 次中 0 次非环境性失败。

#### 生命周期和性能

- control-lane status/cancel ack：本机 p95 ≤ 250 ms，且不随数据队列长度线性增长。
- 超限/取消到 process group fully reaped：p95 ≤ 5 s；硬上限由 `kill_grace + cleanup_deadline` 明确计算。
- Bridge 额外封装开销（不含模型运行）：consult p95 ≤ 250 ms；若未达标须有 profile 基线和回归解释。
- bounded queue、输出、source、patch、测试和循环预算全部有硬上限，峰值内存随输入上限有界。

#### 模型语义质量

模型质量不能用一次 canary 判断。每个已资格 model profile 至少对固定 seeded corpus 重复 20 轮：

- high/critical seeded defect 检出率点估计 ≥ 90%，95% Wilson 下界 ≥ 80%。
- 无效 evidence 引用接受率：0。
- 无缺陷样本的 high/critical 误报率 ≤ 5%。
- 协议/schema 成功率 100%；若模型偶发不合规，应由受控重试策略吸收，超过重试预算即失败，不能放宽 validator。

上述阈值应在首轮基线后评审，但任何下调必须形成 ADR 和风险接受记录，不能为了发布临时修改测试。

### 17.4 推荐验证命令界面

实现以下稳定入口，避免人工拼装阶段证据：

```text
npm run verify:unit
npm run verify:contract
npm run verify:fault
npm run verify:stage -- S0
npm run verify:stage -- S1 --host codex-desktop
npm run verify:through -- S3 --host codex-desktop
npm run verify:host -- claw --level H0
npm run verify:release -- R1
```

命令成功仅表示 report-v2 evaluator 通过；脚本不得自行写死 `status=qualified`。

## 18. 可独立合并的任务/PR 顺序

| 顺序 | 独立任务 | 能力边界 | 前置 | 可验证交付物 |
|---:|---|---|---|---|
| 01 | Canonical JSON/hash v2 | 只改确定性基础 | 无 | F0.1 contract + mutation |
| 02 | Schema/error SSOT | 只改协议形状 | 01 | schema suite、兼容 reader |
| 03 | Report v2 evaluator | 只改证据计算 | 01–02 | qualification mutation suite |
| 04 | Typecheck/lint 收口 | 静态门禁 | 02 | 干净安装 CI |
| 05 | Fake executable/fault fixtures | 测试基础 | 02 | process fault matrix |
| 06 | Supervisor/cancel/reap | 子进程安全 | 05 | residual=0 suite |
| 07 | FS/secret/stdout safety | S0 其余边界 | 05–06 | S0 report-v2 |
| 08 | Binary/profile qualification | S1 runtime 身份 | S0 | mode matrix |
| 09 | Host lifecycle + setup tool | S1 Host 接入 | 08 | S1 report-v2 |
| 10 | Source/capsule v2 | S2 输入密封 | S0/S1 | source race suite |
| 11 | Runtime/result v2 | S2 Claude 调用 | 06/08/10 | result corpus |
| 12 | MCP dispatcher/control lane | S2 server | 09/11 | concurrency/cancel suite |
| 13 | Audit/gate + S2 qualification | R1 runtime | 10–12 | S2 report-v2 |
| 14 | Marketplace/reproducible artifact | S3 offline artifact | 03/13 | artifact hash suite |
| 15 | Cache install/skill/upgrade lifecycle | R1 分发 | 14 | S3 Host report-v2 |
| 16 | Typed review | R2 只读审查 | R1 | S4 report |
| 17 | StateStore ADR/contract | 有状态基础 | R1 | crash/migration suite |
| 18 | Session | R2 多轮 | 16–17 | S5 report |
| 19 | Job/control registry | R2 长任务 | 17–18 | S6 report |
| 20 | PreparedTask/action API contract | R3 写入前准备 | R2/H2 contract | S7 report |
| 21 | Patch validator/durable action | R3 受控写 | 20 + Host H2 | S8 crash matrix |
| 22 | Feedback/finalize | R3 修复闭环 | 21 | S9 E2E report |
| 23 | SandboxBackend qualification | R4 隔离执行 | Host/OS 独立 | S10 report |
| 24 | Command catalog/test runner | R4 测试 | 23 | S11 report |
| 25 | Bounded repair loop | R4 自动闭环 | S9/S11 | S12 joint E2E |

每个 PR 只提升表中一个能力边界。若一个 PR 同时修改协议、状态机、Host action 和分发，必须拆分，否则 RED 证据和回归归因不可审核。

## 19. 明确不纳入核心收口的内容

- X1 激进并行多 agent、X2 远端执行、X3 Bridge 重启后跨进程 durable resume、X4 自动高权限操作仍为可选扩展。
- 在 S6 中可以预留 X3 schema 字段，但不能宣称 Bridge 硬崩溃后继续执行，除非单独完成 lease/recovery/幂等资格。
- 不因 Codex/Claude CLI 出现某个实验 flag 就自动开启；任何实验能力按独立 runtime profile 资格化。
- 不在插件中重写 Claw effect ledger 或 ChatRun projection；通过 Host API 集成，避免出现两个副作用 authority。
- 不把 prompt 注入检测、secret regex 或模型自我声明当成安全边界，它们只能作为附加检测。

## 20. 最终完成定义

### R1 完成

- F0–F4 全部通过，S0–S3 report-v2 依赖链完整。
- Codex Desktop 从 marketplace cache 在新任务中完成 setup/consult/cancel/shutdown。
- sealed source、无工作区变更、无 secret、无残留进程得到真实证据。
- 至少一个 Claude profile 和一个 Codex Host 组合 qualified；其他组合明确 unsupported/provisional。

### R2 完成

- S4–S6 完成；Storage profile、session CAS、job 终态和 control lane 通过故障注入。
- Codex 与 Claw 的资格分别签发；不能借用另一 Host 的结果。

### R3 完成

- S7–S9 完成；Host H2 关闭联合原子性、terminal、recovery 风险。
- 每次真实修改都可追溯并可验证，无越界和重复副作用。

### R4 完成

- S10–S12 完成；每个 OS/Host 的 sandbox 和 test runner 独立资格化。
- repair loop 在成功、失败、取消、超预算、无进展、崩溃恢复场景均有唯一终态和完整证据。

## 21. 下一步建议

立即开始的三个任务应是 F0.1、F0.2、F0.3，而不是 S4：

1. 先用 RED 测试固定 nested hash 未绑定和 report 假通过问题。
2. 引入 canonical/schema/error SSOT，并迁移现有测试，不放宽既有安全断言。
3. 生成第一个可信的 S0 report-v2，再修 supervisor 和 fake executable。

完成 F0/F1 后重新运行 S1–S3。只有新证据证明现有实现满足契约时才保留资格；不需要为了“与旧报告一致”迁就实现。这样既最大化复用当前代码，又避免把原型状态误当成已发布能力。
