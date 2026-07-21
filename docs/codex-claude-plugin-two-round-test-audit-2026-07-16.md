# Codex–Claude 插件两轮测试审计与剩余任务复核

> 日期：2026-07-16  
> 状态：当前实现审计结论 / TDD RED 基线  
> 范围：仅 `/Users/wuzhou/play/codex-cc-plugin` 当前工作树  
> 关联方案：`codex-claude-plugin-remaining-capabilities-tdd-technical-plan-2026-07-16.md`

## 1. 结论

两轮新增审计测试共 26 项，当前实现结果为 **0 passed / 26 failed**：

- 第一轮基础可信度：0 passed / 9 failed。
- 第二轮边界与交付：0 passed / 17 failed。
- 默认回归：106 passed / 0 failed。
- TypeScript：198 errors。
- ESLint：无法启动，项目未安装 `eslint`。

这组结果说明：现有 106 个测试能够证明“原型按现有语义运行”，但不能证明设计要求中的安全边界、资格证据和可发布性。新增 26 个测试不是偶发失败，也不是测试环境错误，而是稳定复现了当前实现与目标契约之间的差距。

当前版本继续维持以下判断：

```text
development prototype / release no-go
```

S1–S3 可以保留作为原型资产，但不能签发 R1 qualified；F5–F7 尚无可验证实现，不应提前进入开发主路径。

## 2. 审计方法

### 2.1 测试隔离

审计测试位于：

```text
audit/round1-foundation.audit.mjs
audit/round2-boundaries.audit.mjs
```

执行方式：

```bash
npm run test:audit:round1
npm run test:audit:round2
npm run test:audit
```

这些测试暂时不进入默认 `npm test`。原因是它们表达的是尚未实现的目标契约，当前应作为 TDD RED 证据，而不是把已知失败混入日常回归。每项能力修复后，应把对应测试迁入 `test/contract`、`test/fault` 或 `test/integration`，并纳入默认门禁。

### 2.2 证据等级

本次结论分为三类：

1. **动态复现**：测试通过真实函数、子进程、MCP stdio 或打包脚本复现。
2. **结构确认**：读取当前实现或报告确认缺少能力。
3. **设计风险**：架构上仍有风险，但本轮尚未构造确定性故障注入，不把它描述成已经动态复现。

## 3. 第一轮：基础可信度

第一轮集中验证 hash、stage report 和 process supervisor。9 项全部稳定失败。

| 测试 ID | 目标契约 | 当前观测 | 判断 |
|---|---|---|---|
| R1-F0-01 | 嵌套资格和 evidence 改变时 report hash 必须改变 | 两份嵌套数据不同的报告得到相同 hash | 动态确认 P0 哈希碰撞 |
| R1-F0-02 | qualified 不允许重复 check ID | 两个 `V-S0-01` 被接受 | 动态确认假通过入口 |
| R1-F0-03 | qualified 不允许 skipped | skipped 检查仍可 qualified | 动态确认假通过入口 |
| R1-F0-04 | qualified 不允许空检查集合 | 0 个检查可 qualified | 动态确认假通过入口 |
| R1-F0-05 | 敏感 evidence 必须拒绝或清洗 | `Bearer sk-canary-*` 原样进入报告 | 动态确认报告泄漏风险 |
| R1-F1-01 | stdout 超限必须立即终止 | 子进程继续运行到 timeout | 动态确认资源边界不成立 |
| R1-F1-02 | byte budget 对 Unicode 精确 | 5 字节额度捕获了 11 字节 | 动态确认预算可突破 |
| R1-F1-03 | caller env 只能按白名单进入子进程 | 任意 `SECRET_TOKEN` 可进入 | 动态确认 env 并非白名单 |
| R1-F0-06 | 禁止根 key replacer 充当 canonical JSON | capsule/report 均仍使用旧写法 | 结构确认共享缺陷 |

### 3.1 对 hash 结论的精确修正

本轮直接证明了 **stage report 的嵌套字段 hash 碰撞**。对 Capsule 应更精确地描述：

- source block 的 `content` 当前是 block 顶层字段，单个 `block_hash` 不应被直接描述为“已证明不绑定 content”。
- Capsule 总 hash 对嵌套 blocks 使用同一错误 helper，且混入随机 `capsule_id`，当前 API 又没有独立 `content_hash`/verifier，因此无法用公开行为可靠证明内容确定性。
- 结论仍是必须替换 helper、拆分 identity hash 与 content hash，但不应夸大为“已动态证明 block hash 碰撞”。

这是对前一版分析的证据精度改进，不改变 F0.1 的优先级。

## 4. 第二轮：来源、运行时、MCP 与交付

第二轮依据第一轮结果继续向下游检查。初次运行中 workspace 用例被 `path.join()` 提前规范化，出现一个无效通过；修正为保留原始 `allowed/../outside` 后，17 项全部失败。该过程说明 RED 测试本身也需要审核，不能只看计数。

### 4.1 Source 与 MCP 边界

| 测试 ID | 目标契约 | 当前观测 |
|---|---|---|
| R2-F3-01 | `line_start > line_end` 必须拒绝 | 返回空切片，不报错 |
| R2-F3-02 | source ID 必须唯一 | Capsule 接受重复 ID |
| R2-F3-03 | advertised schema 必须声明任务、来源和模型边界 | 缺 `task.maxLength`、`sources.maxItems`、`model.enum` |
| R2-F3-04 | advertised schema 必须在运行时执行 | 非法 profile 和未知字段进入 Claude 路径 |
| R2-F3-05 | workspace 必须 canonicalize 后再授权 | `allowed/../outside` 通过词法前缀检查 |
| R2-F2-07 | MCP 必须提供可解释诊断工具 | `tools/list` 没有 `claude_setup` |

workspace 绕过的影响比普通输入校验更高：inline source 分支不会触发文件 realpath 校验，因此非法 workspace 能继续进入 Capsule 和运行时。修复不能只依赖 `resolveSource(file)`，必须在请求入口统一 canonicalize 并验证 workspace identity。

### 4.2 Runtime 与结果协议

| 测试 ID | 目标契约 | 当前观测 |
|---|---|---|
| R2-F2-01 | 生产解析只接受已资格化 Claude envelope | 任意直接 JSON 被接受为 `direct` |
| R2-F2-02 | failure envelope 只有一层 error | TIMEOUT 形成 `error.error.code` |
| R2-F2-03 | Claude 子进程使用隔离 cwd | spawn 参数没有 cwd，继承 bridge cwd |
| R2-F2-04 | AbortSignal 贯穿 adapter/supervisor | signal 被 adapter 丢弃 |
| R2-F2-05 | 有结论的 finding 必须有证据或显式 unsupported | 高严重度 finding 无 evidence 仍有效 |
| R2-F2-06 | fake Claude 是独立 executable fixture | 文件无 shebang、无执行权限，仅进程内函数 |

这意味着当前一次性 consult 虽然能走通 happy path，但还不具备可取消、可隔离、可版本化解释和可严格验收的运行时契约。

### 4.3 Artifact 与 Stage Report

| 测试 ID | 目标契约 | 当前观测 |
|---|---|---|
| R2-F4-01 | artifact hash 绑定 descriptor | 版本从 0.1.0 改为 9.9.9，hash 不变 |
| R2-F4-02 | verify 必须检查 manifest 全部文件 | 只提供一半文件仍返回 valid |
| R2-F4-03 | 拒绝重复路径和 `../` | 两类非法 manifest 都通过结构验证 |
| R2-F4-04 | 相同输入打包字节完全一致 | 间隔约 1.1 秒两次 tar.gz hash 不同 |
| R2-F4-05 | 报告无重复、未执行项不能 passed | S2/S3 有重复 ID；S3 两项未执行却 passed |

打包不可复现不是推测：测试连续调用真实 `package-plugin.mjs --pack`，读取最终 tar.gz 并比较 SHA-256，结果稳定不同。直接原因包括 tar header 使用当前时间；manifest 的 `artifact_hash` 也只绑定文件列表，没有绑定 name/version/requirements。

## 5. 当前实现质量重新分级

### 5.1 已实现但质量不足

1. **Stage report**：API 和落盘能力存在，但资格状态由调用方决定，缺少 required manifest、唯一性、evidence 和 secret gate。
2. **Process supervisor**：具备 timeout 和进程组信号骨架，但 output limit 不触发 kill，Unicode 预算错误，caller env 可任意注入。
3. **Runtime adapter**：能构造一次性 argv 并解析成功结果，但 cwd、cancel、profile identity、envelope version 和错误形状没有闭环。
4. **MCP server**：能 initialize/list/call，但 schema 只展示不执行，workspace 授权是词法检查，没有队列、inflight registry 和控制通道。
5. **Source/Capsule**：能读取、切片和组装上下文，但重复 ID、非法 range、聚合预算、内容/身份 hash 分域未完成。
6. **Result parser**：能检查基本字段和来源范围，但证据强度不足，且使用不完整的自研 schema validator。
7. **Plugin artifact**：能 staging 和打包，但不可复现，manifest 完整性验证不成立，S3 报告不能证明安装生命周期。

### 5.2 明确缺失

- canonical JSON/hash domain v2。
- schema 单一事实源和运行时 validator。
- report schema v2 / required stage manifest。
- `claude_setup` MCP tool。
- 独立 fake Claude executable 和进程故障矩阵。
- cancel/status/shutdown、bounded queue、inflight registry。
- 真实、可复现的 plugin artifact 与完整 manifest verifier。
- typed review。
- StateStore、session、checkpoint、job/control lane。
- PreparedTask、Action Gate、Managed Patch。
- command catalog、test runner、bounded repair loop。

### 5.3 尚未动态证明、但仍需保留的风险

以下问题本轮没有构造确定性故障注入，因此保持为待验证风险：

- source 的 `realpath/stat/read/stat` TOCTOU 是否可在目标平台稳定触发。
- `waitForExit` 两秒返回后是否遗留特定类型的真实进程树。
- stdin 异步 data handler 在高并发帧下的乱序程度。
- secret workspace walk 的符号链接循环、特殊文件和竞态组合。
- 真实 Claude CLI 版本升级后的 envelope 漂移。
- 安装缓存、新任务、重启、升级、回滚、卸载的真实生命周期。

这些风险不能因为本轮没有动态复现而关闭；应在对应任务中增加可控 fixture 和故障注入。

## 6. 修复顺序与 TDD 关闭任务

### Wave A：先恢复可信证据基础

1. **Canonical JSON v2**
   - RED：保留 R1-F0-01、R1-F0-06，补 Capsule content hash mutation。
   - GREEN：递归 canonicalization、domain separator、content/identity hash 分离。
   - 完成：所有安全对象只使用一个 helper；嵌套 mutation 全部改变对应 hash。
2. **Report v2**
   - RED：重复、缺失、skipped、空集合、无 evidence、secret evidence。
   - GREEN：stage manifest 驱动，状态由 writer 计算，调用方不能传 qualified。
   - 完成：旧报告永久 provisional/historical；新报告 26 项审计对应规则可重放。
3. **Schema 与 error envelope**
   - RED：R2-F2-02、R2-F3-03、R2-F3-04。
   - GREEN：JSON Schema SSOT；descriptor 与 runtime 共用；错误只有 `error.code` 一层。
4. **静态质量门禁**
   - 安装并配置 ESLint；修复 198 个 TypeScript 错误。
   - `npm test`、typecheck、lint 必须同时为 0 failure。

### Wave B：关闭真实进程边界

1. 把 fake Claude 改成 executable，支持 success、invalid frame、overflow、slow、ignore TERM、child tree、partial frame。
2. stdout/stderr 以 Buffer 精确计数；超限立即进入 TERM→grace→KILL。
3. `spawnProcess` 接受 AbortSignal，返回前必须证明子进程和进程组已终止。
4. env 改为显式 allowlist，不接受任意调用方 key。
5. runtime 创建空临时 cwd，并在 finally 删除；调用前重新校验 executable/profile identity。

### Wave C：关闭 sealed consult

1. MCP 请求入口先 canonicalize workspace，再做 allowlist 判定。
2. runtime validator 拒绝未知字段、非法 enum、超长 task、过多来源和任意 model。
3. source ID 唯一；line range 合法；任务/来源/Capsule 有聚合字节预算。
4. 文件读取改成已打开句柄上的 stat/read/stat，并补竞态注入。
5. production parser 删除 direct JSON fallback；fake fixture也输出正式 envelope。
6. finding 要求 evidence，或使用明确的 `unsupported: true` 语义。
7. 增加 `claude_setup`，输出 detected/qualified/stale/blocked，不自动修改认证和用户配置。

### Wave D：重新关闭 S3

1. artifact manifest v2 绑定 descriptor、全部文件和路径规范。
2. verifier 要求 manifest 与验证集双向完全一致，拒绝重复、缺失、额外和 traversal。
3. tar 使用固定 mtime、uid/gid、mode、顺序和 gzip header；同输入多次构建 byte-identical。
4. 未执行检查只能 `skipped/not-run`，不能 passed。
5. 只有完成插件安装副本启动、skill 正负触发、重启、新任务、升级、回滚和卸载后，S3 才能 qualified。

### Wave E：后续能力

F5–F7 继续保留在方案中，但在 Wave A–D 完成前不建议并行扩展主实现。原因不是这些能力不重要，而是它们会依赖当前尚不可信的 hash、report、runtime 和 artifact 边界，提前开发会扩大返工面。

## 7. 阶段状态与发布门禁

| 阶段 | 当前状态 | 下一验证出口 |
|---|---|---|
| F0 | 未完成 | round1 F0 + error/schema 测试全部 GREEN |
| F1 | 部分原型 | executable fault matrix、超限/取消/进程树全部 GREEN |
| F2 | 部分原型 | `claude_setup`、profile identity、严格 envelope |
| F3 | 部分原型 | workspace/source/schema/queue 集成资格 |
| F4 | 离线打包原型 | reproducible artifact + 完整生命周期证据 |
| F5 | 未实现 | typed review contract |
| F6 | 未实现 | StateStore/session/job contract |
| F7 | 未实现 | action/test/repair contract |

R1 的最低发布门禁应同时满足：

```text
npm test                  0 failed
npm run test:audit        26 passed / 0 failed
npm run typecheck         0 errors
npm run lint              0 errors
S0-S3 report-v2           qualified，required checks 唯一且完整
reproducible package      相同输入重复构建 hash 完全一致
artifact verification    descriptor + 全文件 + 路径双向闭合
```

## 8. 最终判断

原剩余能力方案的方向正确，尤其是“先 F0/F1、后 S4+”的顺序。两轮测试没有发现应当降低其收口要求的证据，反而证明基础问题比单纯代码阅读显示得更具体：当前报告可以假通过、进程边界可以突破、MCP 输入契约没有执行、workspace 存在词法绕过、交付 artifact 无法被完整验证。

建议下一开发任务直接从 Wave A 开始，并把本报告的 26 个 RED 测试作为不可放宽的验收基线。不要通过删除测试、改为 `skip/todo` 或只修改预期值来获得绿色；每个测试应在实现修复后迁入正式门禁。
