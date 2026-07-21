# 问题 02 第一轮技术设计：固定 Stage Manifest 与可信 Report Evaluator

## 1. 问题边界

本轮关闭修复顺序中的第二个问题：

> 重做 report evaluator：固定 stage manifest、禁止 `extra` 覆盖、状态内部计算、强制 evidence，并提供独立 report/dependency/expiry 验证。

本轮只建立“证据如何记录、计算和验证”的可信基础，不据此开放 `claude_consult`。能力注册/拒绝逻辑属于下一个 report/capability gate 问题。

## 2. 当前可伪造路径

当前 `mcp/stage-report.mjs` 存在以下结构性问题：

1. `requiredChecks = []` 是默认值；任意一个自定义 passed check 可以获得 `qualified`。
2. `finalize({ status })` 由调用方选择最终状态。
3. `report_core` 最后展开 `...extra`；调用方可覆盖 `schema_version`、`stage_id`、`status`、`environment`、`required_checks` 和 `checks`。
4. passed check 可以没有 evidence、runner identity、fixture hash 或执行时间。
5. 没有静态 stage 定义，unknown check 与真实 required check 无法区分。
6. 没有独立 reader/verifier；修改 report 后无法统一重算状态和依赖链。
7. 没有 dependency hash、expiry 和 current binding 校验。
8. `report_hash` 与 `report_content_hash` 当前输入相同，语义没有分离。
9. 报告直接写最终文件，进程中断可能留下半文件。

## 3. 目标不变量

- required/optional check 集合只来自仓库内固定 `qualification-manifest.json`。
- writer 调用者不能传入 required check 集合、stage status 或可覆盖核心字段的 `extra`。
- report 中的 `status` 只是 evaluator 在创建时的计算结果；任何消费者必须重新验证，不能信任字符串。
- required passed check 必须有非空、无 secret 的 evidence，并记录 evidence hash。
- required check 必须记录开始/结束时间、runner identity 和 fixture hash。
- missing/skipped/no-evidence 不能 qualified；required failed 为 failed；有效但过期/依赖过期/当前绑定漂移为 stale。
- qualification manifest、checks、environment、bindings、dependency refs 和 expiry 全部进入 report identity hash。
- report content hash 与 report identity hash 使用不同 domain 和不同输入语义。
- v1 或 pre-evaluator report 永远只能作为 historical 读取，不能自动升级为 qualified。
- report 写入采用同目录临时文件、fsync/close、原子 rename；失败删除临时文件。
- secret/canary 在任何 evidence/runner/binding metadata 中出现时，报告不落盘。
- verifier 必须可独立运行，并支持验证到某阶段的完整依赖链。

## 4. 静态 Qualification Manifest

路径固定为：

```text
qualification/stages/S0/qualification-manifest.json
qualification/stages/S1/qualification-manifest.json
qualification/stages/S2/qualification-manifest.json
qualification/stages/S3/qualification-manifest.json
```

manifest 最小结构：

```json
{
  "schema_version": 1,
  "stage_id": "S2",
  "stage_version": 1,
  "required_checks": [
    {"id": "V-S2-01", "evidence_required": true, "fixture_required": true}
  ],
  "optional_checks": [],
  "dependencies": [{"stage_id": "S1", "required_status": "qualified"}],
  "required_bindings": ["server_artifact_hash", "capsule_schema_hash", "source_policy_hash"],
  "optional_bindings": [],
  "policy": {
    "max_age_ms": 86400000,
    "clock_skew_ms": 300000,
    "allowed_os": ["darwin"],
    "allowed_arch": ["arm64", "x64"],
    "allowed_runtime_profiles": ["stateless-r1"]
  }
}
```

约束：

- stage ID 必须与目录和调用方 stage ID 一致；
- required/optional ID 全局唯一；
- dependency 只允许指向更早 stage，加载时检测 cycle；
- max age 和 clock skew 有上限；
- manifest 自身不含自引用 hash，加载后以 `qualification_manifest_hash` 绑定；
- writer 不接受 manifest path 覆盖；测试纯函数可以传 manifest object，但最终 verifier 总是使用仓库/安装 artifact 中的 authoritative manifest。

S0–S3 required check 使用深化设计中的完整集合：S0 `01..06`、S1 `01..07`、S2 `01..07`、S3 `01..06`。当前实现不完整时报告应自然得到 provisional/failed，而不是降低 manifest 来保持绿灯。

## 5. Report v2.1 数据模型

保留 schema major 2，增加 evaluator revision，避免把历史 v2 静默解释为新资格：

```text
schema_version: 2
evaluator_version: 1
stage_id / stage_version
qualification_manifest_hash
status_at_creation
status_reasons[]
environment { os, arch, node_version, host_id, runtime_profile, fingerprint }
bindings { name: sha256 }
dependencies[] { stage_id, report_hash, report_content_hash,
                 qualification_manifest_hash, status_at_creation, expires_at }
checks[] { id, status, reason?, started_at, finished_at, duration_ms,
           runner, fixture_hash, evidence, evidence_hash }
created_at / expires_at / duration_ms
report_content_hash
report_hash
```

`status` 旧字段不再作为唯一事实源；为兼容读取可同时输出 `status = status_at_creation`，但 verifier 始终重算并返回 `computed_status`。

### 5.1 Check 约束

- `passed`：evidence 必须是非空 object；`fixture_hash` 和 runner identity/hash 必须存在。
- `failed`：必须有 reason；evidence 可选但有则哈希。
- `skipped`：必须有 reason；required skipped 导致 provisional。
- 时间必须是有效 ISO-8601，`finished_at >= started_at`，duration 与时间差一致或在固定容差内。
- runner 至少包含 `id`、`version`、`entrypoint_hash`；均进入 hash。
- evidence 通过 canonicalizer，拒绝 undefined、NaN、循环对象、secret-like 值和超预算对象。

### 5.2 Binding 约束

所有 binding 值使用带 domain 的 sha256；key 必须来自 manifest required/optional 集合。writer 可记录 binding，verifier 在消费时用 `currentBindings` 重算/比对：

- 创建时缺 required binding → provisional；
- 当前 binding 与报告不一致 → stale；
- report 内 binding 被篡改但 hash 未同步 → invalid；
- 攻击者同时重算 report hash 的风险不由裸 hash 单独解决，资格根仍依赖受信 artifact/cache 和后续签名策略。

## 6. 状态计算

状态优先级：

```text
invalid structure/tamper      -> verifier invalid（不映射为可用状态）
required check failed         -> failed
dependency invalid/failed     -> failed
report/dependency expired     -> stale
current binding mismatch      -> stale
missing/skipped/no evidence   -> provisional
environment/profile unsupported -> provisional
all required checks/deps/bindings pass -> qualified
```

optional check 不参与核心资格；若被记录，仍须满足自身结构约束。unknown check ID 直接拒绝写入/验证，不能借 optional 名义混入。

创建时 evaluator 使用 `created_at` 作为评估时间，生成 `status_at_creation`；读取时先验证创建时状态是否匹配，再基于当前时间/当前 bindings 计算 `computed_status`。因此一个合法旧报告可以从 qualified 变成 stale，但不能从 provisional 自动变成 qualified。

## 7. Hash 语义

- `evidence_hash`：`codex-cc:check-evidence:v1`，输入为 sanitized evidence。
- `qualification_manifest_hash`：`codex-cc:qualification-manifest:v1`。
- `report_content_hash`：绑定可复现语义内容，排除 wall-clock 时间和 duration，但包含 manifest、checks 的语义结果、runner/fixture/evidence hashes、bindings 和 dependency content hashes。
- `report_hash`：绑定完整 unsigned report，包括 created/expires、check 时间、dependency report hashes 和 `report_content_hash`。

两个 report hash 使用不同 domain；两者相等视为实现错误。hash 字段本身不进入自己的输入。

## 8. API 设计

### 8.1 Writer

```text
createReportWriter({
  stageId,
  outDir,
  env,
  runner,
  bindings,
  dependencyReports,
  now?
})

writer.addCheck({
  id, status, reason?, evidence?, fixtureHash?, startedAt, finishedAt
})

writer.finalize()
```

- 删除 `extra`、`requiredChecks` 和 caller-supplied status。
- 如果调用 `finalize({status:'qualified'})`，API 明确拒绝；不能静默采用。
- 返回值深拷贝/冻结，避免 finalize 后调用方修改内存对象造成“写盘与返回对象不一致”。

### 8.2 Reader/Verifier

```text
loadQualificationManifest(stageId)
evaluateQualification({ manifest, checks, environment, bindings, dependencies, at })
verifyReport(report, { now, currentBindings, dependencyReports })
verifyThrough(stageId, { reportsByStage, now, currentBindingsByStage })
```

新增 CLI：

```text
node scripts/verify-report.mjs <report.json>
node scripts/verify-through.mjs <S0|S1|S2|S3> --reports-root reports/stages
```

CLI stdout 只输出 canonical JSON 结果；invalid/non-qualified 用不同退出码，方便 CI 和能力门复用。

## 9. TDD 顺序

### RED-A：调用方伪造

- `requiredChecks: []`、`extra.status`、`extra.checks`、`finalize({status:'qualified'})` 均不能制造资格。
- 单个 arbitrary passed check 不能 qualified。

### RED-B：check 完整性

- missing required、duplicate、unknown、required skipped、passed 无 evidence、空 evidence、无 fixture、无 runner、反向时间均不能 qualified。
- secret evidence 不产生最终文件或残留 temp。

### RED-C：manifest 与 hash

- manifest required ID、policy、dependency、binding 任一 mutation 都改变 manifest hash并使旧 report 不匹配。
- report 安全字段任一 mutation 在不重算 hash 时被 verifier 拒绝。
- content/identity hash 必须不同且各自稳定。

### RED-D：dependency/expiry/current state

- dependency missing、hash mismatch、status 非 qualified、cycle、expired；report expired；clock rollback；current binding drift。
- 不能从一个 Host/runtime profile 外推到另一个。

### GREEN / REFACTOR

1. manifest loader/schema validator；
2. pure evaluator；
3. check/result normalizer 与 hash；
4. atomic writer；
5. independent verifier；
6. through-chain verifier + CLI；
7. 迁移 setup/S2/S3 调用方；
8. 保存旧报告为 historical，重新生成 provisional 新报告。

## 10. 验收

- report evaluator/path mutation tests：关键分支 100%；
- 旧伪造 probe 全部被拒绝；
- S0–S3 manifest 完整且 dependency DAG 无环；
- `verify-report` 能检测单字段 mutation；
- `verify-through S3` 在当前缺证据状态必须非零退出，不能假绿；
- `npm test`、audit、typecheck、lint 命令无新增失败；
- 新生成 S1/S2/S3 状态由 evaluator 决定，调用脚本不再出现 `finalize({status: ...})`。

## 11. 非目标

- 不在本轮注册/隐藏 MCP tools；下一问题实现 capability gate。
- 不在本轮补齐 S0–S3 的所有真实测试，因此预期当前 report chain 仍不 qualified。
- 不把裸 hash 宣称为组织级签名或不可抵赖 provenance。
