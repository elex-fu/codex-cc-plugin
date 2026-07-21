# 问题 02 第二轮技术检查：固定 Stage Manifest 与可信 Report Evaluator

## 1. 检查结论

第一轮方向正确，但若直接实现仍有“看似 fail closed、实则可替换信任根”的风险。完成以下收紧后，方案状态为：**已确认，可进入 TDD 开发**。

## 2. 攻击面复核与修正

### 2.1 调用方替换 manifest

风险：如果 writer 接受任意 `manifestPath`，攻击者可提供只含一个 check 的 manifest，再让内部 evaluator 合法算出 qualified。

修正：production writer/verifier 只按 `stageId` 从安装 artifact 内固定相对路径加载；public API 不接受 manifest/path/root 覆盖。pure evaluator 接受 manifest 只用于单元测试，并且 capability gate 只调用 authoritative loader。

### 2.2 `status_at_creation` 仍可能被覆盖

风险：即使删除 `extra`，若 report 通过 object spread 合并 caller metadata，核心字段仍可能被后写覆盖。

修正：writer 不接受自由 metadata。report core 逐字段构造，bindings/checks/dependencies 经过 allowlist normalizer；任何 unknown key 拒绝。核心字段永远不参与 caller object spread。

### 2.3 evidence 只哈希、不保存时无法审计

风险：只保存 evidence hash 可证明一致性但无法判断证据是否支持结论；保存任意 raw evidence 又可能泄密或过大。

修正：保存经过预算限制和 secret scan 的结构化 evidence 摘要，同时保存 evidence hash。禁止 prompt/source 正文、原始 stdout/stderr、token/config；大证据只保存 artifact hash、范围、计数和 runner 结论。

### 2.4 空 object 冒充 evidence

风险：`{}` 或只有 `note: "passed"` 的对象在结构上存在，却不构成证据。

修正：manifest 的每个 check 定义 `evidence_keys`，required passed check 至少包含这些 key；通用规则还要求 evidence 非空。fixture hash 和 runner identity 不能替代 evidence。

### 2.5 runner/fixture hash 由调用者随便填写

风险：hash 格式正确不代表 runner/fixture 真存在。

修正：本轮至少记录并绑定 runner entrypoint hash、fixture hash；manifest 可声明 `runner_ids` 与 `evidence_keys`。后续资格 runner 应由独立脚本计算自身/fixture 文件 hash。对于当前无法证明的检查，宁可 provisional。capability gate 还要把 report bindings 与安装 artifact 的当前 hash 比对。

### 2.6 report hash 可被攻击者一起重算

风险：无密钥 hash 不能抵抗能修改报告且能执行代码的攻击者。

修正：明确个人本地版的信任根是只读安装 artifact/cache、固定 qualification manifest 和依赖 report hash chain；hash 防意外漂移和不一致，不宣称签名。组织分发的签名/provenance 保持后续扩展点。测试不得把“hash 可重算”描述成密码学防篡改。

### 2.7 expiry 与系统时间回拨

风险：把系统时间调回过去可能延长报告寿命。

修正：verifier 拒绝 `now < created_at - clock_skew`；依赖 created/expires 必须位于子报告 created_at 之前且在允许 skew 内。真正抵抗恶意时钟需要可信时间源，不在本地插件范围；当前至少 fail closed 对明显回拨。

### 2.8 dependency 自报 qualified

风险：父报告只查看 dependency ref 的 `status` 就会信任伪造字符串。

修正：writer/finalize 需要完整 dependency report 并调用 verifier；父报告只保存 ref。`verifyThrough` 必须重新加载并验证依赖 full report，检查 ref hash 一致和 DAG 无环。dependency full report 缺失时只能 provisional/invalid，不能 qualified。

### 2.9 过期状态与 hash 冲突

风险：读取时把 report 内 `status` 改成 stale 会改变 hash或需要重写历史。

修正：report 保持不可变 `status_at_creation`；verifier 单独返回当前 `computed_status: stale`，不修改报告文件。创建时状态必须由 created_at 复算一致。

### 2.10 历史 v2 被误当新 evaluator report

风险：只检查 `schema_version: 2` 会接受现有 pre-evaluator v2。

修正：新增必填 `evaluator_version: 1` 和 `qualification_manifest_hash`。缺任一字段的 v2 报告返回 `historical`/invalid-for-qualification。旧文件复制到 historical 目录保留，不在原地补字段。

### 2.11 原子写并不等于 durable write

风险：rename 原子但断电时目录项可能未落盘。

修正：写临时文件 → file fsync → close → rename → directory fsync（平台支持时）。任何异常删除 temp；已存在 report 用受控替换，不能出现半 JSON。该保证是本地文件系统 best effort，报告中记录 writer/runtime identity，不夸大跨所有 FS 的 durability。

### 2.12 `fileName` 和 finalize 后内存突变

风险：当前返回对象追加 `fileName`，调用方继续写 `setupReport`，导致返回值与落盘内容不同。

修正：返回 `{ report: deepFrozenClone, file_path }` 或固定不可变结果；setup 的诊断视图作为独立返回字段，不修改 report。消费者必须读取 `result.report`。

## 3. 状态机复核

确认采用以下优先级：

1. 结构/hash/manifest mismatch：`valid=false`；能力层等价拒绝。
2. required failed 或 dependency failed：`failed`。
3. 自身/依赖过期、current binding 漂移、明显时钟回拨：`stale`。
4. missing/skipped/no evidence/unsupported environment/dependency unavailable：`provisional`。
5. required checks、evidence、runner、fixture、bindings、dependencies 全部有效：`qualified`。

optional check 只要被记录仍必须结构合法；optional failed 不阻止核心 stage qualified，但 capability 只能使用 manifest 声明的核心能力，不能把 optional feature 当作已资格。

## 4. 静态 manifest 的具体 required 集合

| Stage | Required checks | Direct dependency | 关键 binding |
|---|---|---|---|
| S0 | V-S0-01..06 | 无 | source tree、lockfile |
| S1 | V-S1-01..07 | S0 | source/lock、Claude executable、runtime profile |
| S2 | V-S2-01..07 | S1 | server artifact、capsule schema、source policy |
| S3 | V-S3-01..06 | S2 | plugin artifact、marketplace、Host identity、lifecycle trace |

现有 S3 离线 artifact gate 只能支持 V-S3-01/V-S3-03 的一部分和归档补充证据，不能满足 marketplace/cache/new-task 的完整 evidence key，因此 S3 必须保持 provisional。

## 5. 确认后的任务分解

### T02-1 Qualification manifest loader

先测 schema、stage/path 一致、重复 ID、unknown dependency、cycle、policy 上限、manifest hash mutation，再实现固定路径 loader。

### T02-2 Pure evaluator

先测 arbitrary check、missing/skipped/failed/no evidence/unknown ID、binding 和 environment 状态矩阵，再实现无 I/O evaluator。

### T02-3 Check normalizer 与双 hash

先测 runner/fixture/evidence/timestamp/secret/budget 和字段 mutation，再实现 canonical normalized check、content hash、identity hash。

### T02-4 Atomic writer

先测 caller status/extra 拒绝、partial write fault/temp cleanup、返回值不可变，再实现 writer。

### T02-5 Independent verifier

先对报告每个安全字段做 mutation；再实现创建时重算、当前 expiry/binding 重算和 historical classification。

### T02-6 Dependency chain 与 CLI

先测 missing/hash mismatch/expired/cycle/cross-stage substitution；再实现 `verifyReport`、`verifyThrough`、CLI 退出码。

### T02-7 调用方和报告迁移

迁移 setup/S2/S3 到 `finalize()`；移除 `extra/requiredChecks/status` 参数；旧 S1/S2/S3 报告保存为 historical；新报告按真实证据得到 provisional/failed，不手填状态。

## 6. 开发准入检查

- [x] 固定 manifest 不可由 production caller 替换。
- [x] status、required checks、核心字段无 caller override 路径。
- [x] evidence、runner、fixture、时间与预算均有约束。
- [x] dependency 必须验证 full report，不信任 ref status。
- [x] expiry/current binding 在读取时重算，不改写历史。
- [x] 明确裸 hash 的信任边界，未夸大为签名。
- [x] historical v2 与 evaluator v2.1 可区分。
- [x] 方案只分析和修改 `codex-cc-plugin`。

**准入结论：方案确认，下一步从 T02-1/T02-2 的 RED 测试开始。**
