# codex-cc-plugin 全项目实现与方案达成度评估

> 日期：2026-07-19  
> 范围：仅 `/Users/wuzhou/play/codex-cc-plugin`  
> 不包含：Claw Desktop 代码、分支、测试和完成度

## 1. 最终结论

当前项目已经具备一个工程化程度较高的 **R1 sealed consult 候选实现**：artifact、marketplace、Codex CLI 0.132 安装缓存、MCP lifecycle、进程监管、source sealing、结构化输出、资格 gate 和原子 state 均有实现与自动化测试。它能够支撑“Codex 把明确选定的少量 source 交给 Claude 获取一次只读第二意见”这一窄场景。

但它 **不能实现项目总体方案的全部预期**，也尚不能按深化设计的严格定义宣布 R1 release-ready：

- S4～S12 全部未实现；
- “Claude 运行测试”和“Codex 规划→Claude 修改→Codex 检查→Claude 返工”两个核心使用场景尚未闭环；
- S0→S2 的资格报告可通过 evaluator，但若干 evidence 未执行其名称所代表的真实故障矩阵；
- S3 没有真实新 Host 任务证据；
- Host trace 缺来源证明；
- 完整 ESLint 和最低 Node 版本矩阵未闭环。

因此当前应标记为：

```text
R1 code/runtime candidate:        yes
R1 automated CLI-cache verified: yes
R1 original qualification bar:   no
R1 public release-ready:         no
R2/R3/R4 workflow complete:      no
overall V4 plan complete:        no
```

如果把目标限定为“本机、用户显式授权 source、一次性 Claude 只读咨询”，当前实现方向正确且接近可试用；如果目标是用户描述的完整委派执行系统，当前仍处于第一发布切片。

## 2. 审计方法和基线

本轮采用五层对账：

1. 对照深化设计 V4 的 S0～S12 单一能力声明和准出标准；
2. 检查 34 个 `mcp/*.mjs` 模块、scripts、skill、descriptor、qualification manifests 和 reports；
3. 检查 47 个测试文件、4 个 integration suites 和 2 个审计 suites；
4. 执行全部自动门禁和真实隔离 Codex CLI 安装缓存生命周期；
5. 从使用场景反向验证安装后工作区、setup→consult、测试执行、修改、返工和 finalize 是否真实存在。

代码/测试相关目录合计约 17,828 行。本目录不是 Git repository，无法用 commit、branch 或 diff 证明“相对某基线的全部改动”；本评估以 2026-07-19 当前文件快照为准。

本轮验证环境：macOS arm64、Node v23.11.0、Codex CLI 0.132.0。

## 3. 自动验证结果

| 检查 | 结果 | 能证明什么 | 不能证明什么 |
|---|---:|---|---|
| `npm test` | 308/308 pass | 当前实现和 fixture 契约一致；含真实隔离 Codex CLI lifecycle | 真实 Claude 语义质量、Desktop/new-task skill 行为 |
| `npm run test:audit` | 26/26 pass | 两轮历史 P0/P1 缺陷均有回归 | 新发现的 qualification evidence 语义真实性 |
| `npm run verify:artifact` | 3/3 pass | 打包闭包、解包 server、fixture consult | Codex Host 真启动 MCP |
| `npm run typecheck` | pass | `mcp` production JS 在 strict checkJs 下无错误 | tests/scripts 的完整 typecheck；它们不都在 include 中 |
| `npm run lint` | fallback pass | banned replacer、marker 等少量本地规则 | ESLint 规则集；ESLint 未安装且未声明依赖 |
| plugin validator | pass | descriptor 可被当前 plugin-creator 接受 | Desktop 新任务实际加载 |
| Codex CLI lifecycle | pass | 真实 add/cache/reinstall/bad update/remove，个人 home 未改 | Desktop、skill trigger、Host tool-list refresh |

测试结果可信，但必须按证据层级解释，不能从“单元/fixture/CLI cache 全绿”推导“完整 V4 发布”。

## 4. 阶段达成度

### 4.1 总览

| 阶段 | 方案能力 | 当前实现 | 客观状态 |
|---|---|---|---|
| S0 | 离线验证基座 | schema、fake CLI、supervisor、transport、canary、report、审计均存在 | 代码强；生产资格 evidence 不完整，`provisional` |
| S1 | `claude_setup` 环境资格 | identity/auth/surface/minimal canary、原子发布存在 | 只覆盖 one-shot 最小面；完整 profile/event/load matrix 缺失，`provisional` |
| S2 | ephemeral sealed consult | 主路径和大量负向边界已实现 | R1 runtime candidate；资格矩阵不足，`provisional` |
| S3 | Plugin 分发 | artifact、marketplace、真实 CLI cache lifecycle 已实现 | CLI 自动化通过；真实新任务/Host 未通过，`provisional` |
| S4 | typed normal/adversarial review | 无独立 tool、target fingerprint、review schema | 未实现 |
| S5 | resumable session | 只有 capsule checkpoint 占位；无 registry/continue | 未实现 |
| S6 | background session job | 当前只有单进程 request scheduler，不是持久 job registry | 未实现 |
| S7 | managed read-only task | 当前 consult 不是 task/snapshot/action loop | 未实现 |
| S8 | managed patch candidate | 无 patch/action/write-path/candidate artifact | 未实现 |
| S9 | feedback/finalize | 无 request_changes、lineage、finalize/import gate | 未实现 |
| S10 | sandbox executor qualification | 只探测 surface，并明确 `qualification:not_run` | 未实现 |
| S11 | test-only task | 无 command catalog、sandbox test runner、source immutability proof | 未实现 |
| S12 | implement-test-repair | 无预算循环、repair state machine、terminal proof | 未实现 |

按“有实质生产代码”计，项目覆盖 S0～S3 共 4/13 个核心阶段；按原方案 `qualified` 准出标准计，目前没有足够证据把任何阶段正式标记为 released。

### 4.2 R1 已实现内容

R1 的工程底座比较完整：

- controlled JSON canonicalization 和 domain hash；
- schema/input/error/result 单一生产实现；
- process group TERM→KILL→reap、取消、输出预算、隔离 cwd 和 env allowlist；
- file handle、symlink/special/hard-link/cross-device、UTF-8、line range、聚合预算；
- capsule 和 evidence source/range 验证；
- MCP initialize、JSONL framing、scheduler、queue、typed ID、cancel race、shutdown drain；
- artifact descriptor、deterministic tar.gz、marketplace containment；
- report evaluator、verifier、dependency、binding 和 transactional generations；
- real Codex 0.132 installation cache lifecycle；
- S3 在缺 Host trace 时保持 provisional。

这些实现不是占位代码，能形成真实 R1 主路径。

### 4.3 R1 仍不完整的原因

#### A-01 Qualification runner 可自报 evidence

最高风险不是 report hash，而是 evidence 语义。`stage-report` 能阻止缺字段、重复 ID、caller status 和 hash mutation；但 `qualification-runner` 自己仍可直接提供：

```text
residual_processes = 0
leak_count = 0
protocol_violation_detected = true
one_shot_preserved = true
residual_resources = 0
```

若没有对应 probe receipt，evaluator 无法分辨“真实运行后为零”和“代码写了零”。当前 runner 恰有多项属于后者。由此生成的 `qualified` S0→S2 chain 低于深化设计的资格标准。

严重度：P0 release evidence。

#### A-02 S1 覆盖不足

当前 S1 实际证明：binary identity、auth status、help surface 和一个 OAuth user-profile minimal canary。尚未证明：

- empty/user/bare 和不同 setting-source 的完整矩阵；
- hooks/plugins/memory/MCP/tools 的真实加载事件；
- stream-json event/EOF/usage/interrupt epoch；
- Codex Host MCP lifecycle；
- binary mutation fixture在真实 runner 中被执行；
- unknown/late event fail-closed。

`setup-probe.buildSetupReport` 自己仍把阶段标为 provisional，这与 `qualification-runner` 可签发 S1 qualified 存在语义不一致。

严重度：P0 qualification mismatch。

#### A-03 S2 资格与 S2 代码覆盖不一致

项目 tests 对 source/runtime/server 的负向覆盖很强，但生产资格 runner 只执行一个固定 inline-shaped sealed consult。它没有在每次资格中执行 symlink/FIFO/deny/path race、取消、queue、workspace manifest 和未密封 canary。因此“代码曾通过测试”与“当前 artifact/runtime 资格运行已证明这些边界”没有建立 receipt 绑定。

严重度：P1 release evidence。

#### A-04 真实 Host 工具刷新和 skill trigger 未验证

server 在未资格时从 `tools/list` 隐藏 consult，setup 后依赖 client 再次 list；没有 `tools.listChanged` capability/notification。单元测试显式再次 list，真实 Codex Host 是否自动刷新未知。

Skill 仅有静态规则测试，没有在安装后的新任务覆盖 explicit trigger、natural trigger 和 non-trigger corpus。

严重度：P1 Host integration。

#### A-05 Host trace 完整性不等于来源真实性

trace domain hash 防止导入后被修改，但没有 Host-owned key、runner challenge、签名或不可伪造事件来源。当前 `attachHostQualificationTraceHash()` 是普通项目函数，测试也能构造一个得到 qualified S3 的 trace。

严重度：P0 release governance。

#### A-06 Release readiness 不是 release orchestrator

`evaluateReleaseReadiness()` 只检查调用方提供的 `passed/failed` 枚举和 S3 状态。它不执行命令、不读取 artifact/report hash、不验证 lint engine，也不绑定此次运行。因此调用方可以把所有 gate 填成 passed。

严重度：P1 release governance。

#### A-07 Static gate 和 runtime matrix 仍有空洞

- ESLint 缺失，fallback 被当成成功退出；
- `tsconfig` 只 include `mcp` 和 schemas，不覆盖 scripts/tests；
- Node engines 是 `>=20`，只在 23.11 实测；
- macOS 资格有测试，其他平台明确未资格，但 descriptor 没提供受支持平台提示字段。

严重度：P2 quality/compatibility。

#### A-08 Source protection 是 trusted-workspace best effort

final handle 有 `O_NOFOLLOW` 和稳定 metadata 检查，但 intermediate path 不是 native openat walk；在不支持 `O_NOFOLLOW` 时 file sources 禁用。新默认 request-scoped workspace 解决安装可用性，但 server 无法独立证明工具参数确实由用户批准。

因此能力声明必须保持：显式、受信工作区、有限 source、best effort；不能宣传为 hostile workspace 强隔离。

严重度：P2，若宣传越界则升为 P0。

## 5. 用户场景评估

### 5.1 场景一：某个任务测试时使用 Claude

“测试时使用 Claude”有两种含义：

| 子场景 | 当前是否支持 | 说明 |
|---|---|---|
| 把测试代码、失败摘要交给 Claude 分析 | 部分支持 | Codex 明确选择 source/inline context 后可做一次 sealed consult |
| 让 Claude 实际运行项目测试 | 不支持 | Skill 明确禁止 command execution；S10/S11 未实现 |
| Claude 根据测试失败修改代码 | 不支持 | S8 patch 和 S9 feedback 未实现 |
| Codex 检查后让 Claude继续修复 | 不支持 | S5 session、S6 job、S9 repair 未实现 |

当前可用流程只能是：Codex 自己运行测试→用户授权选定错误摘要和源码→Claude 给第二意见→Codex自行验证/修改。不能称为“Claude 测试执行”。

### 5.2 场景二：Codex 总规划，Claude 执行，Codex 检查后继续返工

该场景需要至少 S5～S9，若执行测试还需要 S10～S12。当前只有 S2 一次性咨询：

```text
Codex plan
  -> sealed one-shot Claude suggestion       supported
  -> managed snapshot/task                   missing
  -> Claude patch candidate                  missing
  -> Codex review bundle/request_changes     missing
  -> same-task repair lineage                missing
  -> controlled tests                        missing
  -> finalize/import gate                    missing
```

可以人工发起多次独立 consult，但没有 session/task identity、checkpoint、lease、patch lineage 或 finalize 证明；这不等价于方案中的委派执行闭环。

结论：总体核心场景尚未实现。

## 6. 本轮真实场景发现和修复

安装场景测试发现旧 workspace 逻辑把默认允许根绑定到 MCP 的 `process.cwd()`。安装后 cwd 是 plugin cache，用户项目必然被拒绝。此前测试以 cache root 为 workspace，形成假绿灯。

本轮已按 TDD 修复：

1. 新增 `workspace-policy.mjs`；
2. 无环境配置时使用显式 request-scoped workspace；
3. 有 `ALLOWED_WORKSPACE_ROOTS` 时保持严格 configured roots；
4. 资格 hash 绑定策略，不绑定一次安装 cwd；
5. unit server 从项目 cwd 启动并 consult 外部 tmp workspace；
6. real Codex cache lifecycle 从安装 cache 启动并读取 cache 外 `User Project 空格/README.md`；
7. fixture 验证 source 正文确实进入 capsule。

该修复关闭了一个真实 R1 功能阻塞，但不改变 S4～S12 的缺失结论。

## 7. 剩余工作技术路线（TDD、独立可验证）

### Phase A：资格 evidence 硬化

**单一能力**：只有实际执行过固定 probe 的当前 artifact/runtime 才能产生 S0→S2 qualified chain。

RED：

- 注入不执行 supervisor 的 runner，`V-S0-03` 不能 passed；
- 单纯提供 `{leak_count:0}` 没有 scanner receipt 时拒绝；
- 缺任一 negative-case receipt 的 boundary matrix 不合格；
- descriptor hash 冒充 workspace manifest hash 被拒绝；
- 固定 `protocol_epoch_hash` 而无 event trace receipt 被拒绝。

实现：

- 新增 versioned `QualificationProbeReceipt` schema；
- 每个 check runner 返回 `probe_id`、runner hash、fixture hash、start/end、sanitized outcome、receipt hash；
- S0 真运行 canonical mutation、error matrix、TERM-resistant process tree、canary scan、transport matrix；
- S1 真运行明确允许的 profile matrix，并把 not-run 记录为 not-run，不能 passed；
- S2 真运行 source negative corpus、cancel/reap、workspace before/after manifest 和 result projection；
- stage writer 只接受对应 check runner 的 receipt，不接受裸 evidence object。

准出：mutation 掉任一 probe 调用，qualification-runner suite 必须失败；重新运行 setup(false) 才能生成 current chain。

### Phase B：Codex Host 新任务闭环

**单一能力**：安装后真实新 Codex 任务可发现、setup、刷新并调用 consult，且 non-trigger 不误调用。

RED：

- fresh task 首次 tools/list 无 consult，setup 后 Host 不刷新时场景失败；
- 静态 SKILL 文件或手写 trace 不能满足 Host evidence；
- explicit、natural、non-trigger 少任一 corpus 时 S3 provisional；
- artifact/cache/Host epoch 不匹配时导入失败。

实现选择：

- 优先实现 MCP `tools.listChanged` capability 和通知，并验证 Codex 0.132 实际支持；
- 若 Host 不支持动态刷新，则始终 advertise consult，并由 call gate 返回 `CAPABILITY_UNAVAILABLE`，setup 后同一 schema 无需重新发现；
- 实现 Host-owned trace capture 工具或 challenge-response runner，不让普通 `attach...Hash()` 成为来源证明；
- 新任务 trace 只保留 event/result hash，不保留 prompt/source/transcript。

准出：在真实隔离 Codex task 中跑 explicit trigger、natural trigger、non-trigger、restart、remove；S3 由 evaluator 计算 qualified。

### Phase C：发布和静态门禁闭环

**单一能力**：一条命令采集并验证 release evidence，而不是人工填写 gate 结果。

RED：

- ESLint 缺失时 release gate 必须失败，不允许 fallback 冒充 full lint；
- 旧 test output、不同 artifact 或不同 Node version 的 evidence 不能复用；
- caller 输入 `passed` 不能直接改变结果；
- checked-in historical S3 不能被 release command 当 current。

实现：

- 锁定 ESLint 和 config，或明确删除 ESLint 承诺并把 fallback 升级为正式 linter；
- 扩大 typecheck 到 scripts，tests 可单独 check；
- 新增 `verify-release` orchestrator，自己执行 gate，记录 argv、exit、runner hash、artifact hash 和 report hash；
- 运行 Node 20.11/22/当前矩阵，或把 engines 提高到真实最低版本；
- 把 `reports/stages/S3/S3-report.json` 明确移动到 historical 语义，current 只由新 evaluator chain 产生。

准出：release result 无 caller-selected pass fields，任一 evidence/artifact mutation 都失败。

### Phase D：S4 类型化双审查

**单一能力**：同一不可变 target 获得 normal 和 adversarial 两类 schema 稳定审查。

先写 target change、empty/binary/rename、evidence range、no-fallback 失败测试，再实现 `claude_review` 与 `claude_adversarial_review`。不引入 session、patch 或测试权限。

### Phase E：S5 显式会话

**单一能力**：只有 Bridge 返回的 UUID 可在同 workspace/profile/model 下续接。

先写 UUID/expiry/scope/concurrency/ephemeral 不可续接测试，再实现 registry、explicit `--resume` 和 `claude_continue`。关闭该 flag 时 S2 不受影响。

### Phase F：S6 Session job

**单一能力**：Bridge 生命周期内可 status/result/cancel 的后台 session job。

先写 control lane、terminal CAS、cancel race、disconnect/restart orphan 测试，再实现 job registry/runtime manager。不能把当前 request queue 直接宣传成 job system。

### Phase G：S7 Managed read-only task

**单一能力**：Claude 在不可变 snapshot 上通过 allowlisted read/search 动作分析，不能执行或修改。

先写 action schema、snapshot hash、escape/symlink/command/write 拒绝测试，再实现 TaskSpec、checkpoint 和 review bundle。

### Phase H：S8 Managed patch candidate

**单一能力**：补丁只进入隔离 candidate 且受 write_paths/size/binary/policy 限制。

先写 traversal、context mismatch、forbidden path、oversize、base changed 测试，再实现 patch validator、candidate artifact 和 lineage。

### Phase I：S9 Feedback/finalize

**单一能力**：Codex 可对同一 candidate request_changes，Claude 返工后由 Codex 显式 finalize。

先写 stale feedback、cross-task、round budget、finalize-before-review 和主工作区漂移测试，再实现 feedback schema、repair round 和 import gate。

### Phase J：S10 Sandbox qualification

**单一能力**：通过 hostile probes 的 sandbox executor 才能被后续 test task 使用。

当前 surface probe 不能复用为资格。先写 filesystem/network/subprocess/env/timeout hostile probes和 adapter identity mutation，再签发独立 S10 report。

### Phase K：S11 Test-only task

**单一能力**：只运行 catalog 中测试命令，运行前后源码 manifest 不变。

先写任意 shell、网络、write source、output overflow、timeout、unknown command 拒绝测试，再实现 command catalog、sandbox runner 和 test report。

### Phase L：S12 Implement-test-repair

**单一能力**：在总预算内完成 candidate→test→feedback→repair→terminal，并保留全 lineage。

先写 budget exhaustion、oscillation、stale test、duplicate terminal、cancel-at-boundary 和 finalize gate 测试，再连接 S9 与 S11；不得复制一套旁路状态机。

## 8. 建议执行顺序和发布切片

建议顺序：

```text
Phase A qualification evidence
  -> Phase B real Codex Host
  -> Phase C release gate
  -> R1 candidate release decision
  -> Phase D S4
  -> Phase E S5
  -> Phase F S6
  -> R2
  -> Phase G/H/I
  -> R3
  -> Phase J/K/L
  -> R4
```

每一 Phase 都是独立可验证范围；前一阶段失败时不开放后一权限。S4～S12 开发可以在分支上并行准备，但发布资格必须按依赖链签发。

## 9. 最终判断

项目方向无需推倒重来。现有 R1 代码质量、负向测试和安装自动化明显优于普通原型，尤其 artifact、process tree、source handle、MCP race 和 report integrity 已形成可复用基础。

需要大力修正的是“资格证据是否真的测过”与“完整场景是否已经实现”这两个认知边界：

- 代码主路径可运行，不等于每次资格已执行完整安全矩阵；
- CLI cache 自动化通过，不等于真实 Host/new-task/skill 已通过；
- 一次性建议，不等于 Claude 执行、测试和返工闭环；
- hash-only imported trace，不等于 Host 来源证明；
- fallback lint 成功，不等于完整静态门禁。

客观结论：保留并继续演进现有架构；先关闭 Phase A～C 后再决定 R1 发布，随后严格按 S4～S12 的独立能力顺序实施。当前版本适合作为内部 R1 候选测试，不适合作为“总体方案已经实现”的完成版本。
