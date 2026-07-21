# 问题 02 实施与验证报告：固定 Stage Manifest 与可信 Report Evaluator

## 1. 结论

问题 02 已按“两轮设计 → 分组 RED → GREEN → mutation/expiry/dependency 反例 → 全量回归”完成。

当前 writer 调用者不能再选择 `status`、required check 集合或用 `extra` 覆盖核心字段；S0–S3 的资格契约来自 artifact 内固定 manifest；独立 verifier 会重算报告完整性、创建时状态、当前过期状态、binding 漂移和 dependency chain。

本轮不开放任何 MCP 能力。当前 S3 报告被可信 evaluator 计算为 `provisional`，这是预期的 fail-closed 结果。

## 2. TDD 过程

### 2.1 RED 分组

1. Qualification manifest / evaluator 初始测试：模块不存在，2 个 suite 失败。
2. Writer v2.1 初始测试：8/8 失败，暴露旧 `addCheck`、caller status、`extra`、空 required set 和环境指纹缺口。
3. Verifier 初始测试：模块不存在，suite 失败。
4. CLI 初始测试：`verify-report.mjs`、`verify-through.mjs` 不存在，2/2 失败。

### 2.2 GREEN 专项

- qualification manifest + evaluator：9 passed / 0 failed；
- writer：9 passed / 0 failed；
- verifier：6 passed / 0 failed；
- report CLI：2 passed / 0 failed。

专项覆盖了：

- arbitrary/missing/duplicate/unknown/skipped/failed/no-evidence；
- manifest nested mutation；
- caller status/extra/requiredChecks；
- secret、budget、timestamp、runner、fixture、evidence hash；
- content/identity 双 domain；
- atomic rename 失败后的 temp cleanup；
- report 字段 mutation；
- 即使重算 hash，caller-selected status/manifest substitution 仍被语义验证拒绝；
- expiry、clock/binding freshness；
- historical classification；
- dependency ref/hash/full report/through-chain。

## 3. 实现内容

### 3.1 固定 Qualification Manifest

新增：

```text
qualification/stages/S0/qualification-manifest.json
qualification/stages/S1/qualification-manifest.json
qualification/stages/S2/qualification-manifest.json
qualification/stages/S3/qualification-manifest.json
```

完整 required 集合：

- S0：V-S0-01..06；
- S1：V-S1-01..07，依赖 S0；
- S2：V-S2-01..07，依赖 S1；
- S3：V-S3-01..06，依赖 S2。

每个 check 固定 evidence keys/fixture requirement；每个 stage 固定 bindings、OS/arch/Host/runtime profile、max age 和 clock skew。loader 只接受严格 stage ID，不允许 production caller 传 path/root。

这些 manifest 已加入 plugin artifact 显式 payload，避免 `stage-report.mjs` 的运行时文件依赖在安装包中缺失。

### 3.2 Pure Evaluator

`mcp/report-evaluator.mjs` 采用固定优先级：

```text
invalid -> failed -> stale -> provisional -> qualified
```

- required failed/dependency failed：failed；
- expiry/dependency stale/current binding drift：stale；
- missing/skipped/no evidence/missing binding/unsupported environment：provisional；
- 全部 required contract 满足：qualified；
- optional failure 只记录 optional status，不资格化 optional feature，也不阻塞核心 stage。

### 3.3 Check 与双 Hash

`mcp/report-record.mjs`：

- normalize raw check；
- 检查 unknown fields、reason、timestamps、duration、runner、fixture；
- evidence 最大 16 KiB，canonicalize + secret scan；
- 自动生成 evidence hash；
- `report_content_hash` 与 `report_hash` 使用独立 domain 和不同 core；
- semantic content hash 排除 wall-clock timing，identity hash 绑定完整 unsigned report。

### 3.4 Writer v2.1

`createReportWriter` public options 只有 stage/out/env/runner/bindings/dependency reports/time；任何 `extra`、`requiredChecks` 等 unknown option 拒绝。

- `finalize()` 不接受参数；
- status/reasons/optional status 只来自 evaluator；
- dependency full report 先验证，再写 ref；
- 报告写入执行 temp → file fsync → rename → directory fsync；
- 异常清除 temp；
- 返回 `{report, file_path}`，report 深冻结，调用方不能在 finalize 后修改为与落盘内容不同的对象。

### 3.5 Independent Verifier

`mcp/report-verifier.mjs`：

- authoritative manifest/stage/version/hash；
- report schema/evaluator revision；
- content/identity hash；
- environment fingerprint；
- evidence hash/runner identity；
- created/expires policy；
- 创建时 evaluator 结果与存储 status/reasons 一致；
- 当前 expiry/current binding；
- dependency full report、ref identity、递归 chain 和 cycle 防护；
- pre-evaluator v1/v2 分类为 `historical`，永不 qualification-capable。

### 3.6 CLI

- `scripts/verify-report.mjs`
- `scripts/verify-through.mjs`
- `npm run verify:report -- <report>`
- `npm run verify:through -- <stage>`

退出码：0 = valid + qualified；1 = valid 但 provisional/failed/stale；2 = invalid/usage error。

## 4. 报告迁移

- 旧 S1 v1 移至 `reports/stages/historical/S1-report-pre-evaluator-v1-2026-07-15.json`；
- 旧 S2 已有 historical 副本，当前资格路径删除；
- 旧 S3 保留 historical；
- 新 S3 由新 writer 生成，`evaluator_version: 1`，status 为 provisional。

当前执行 `verify-through S3`：

- `valid: true`；
- `computed_status: provisional`；
- exit 1；
- 明确列出缺少 installed/setup/cache/restart/marketplace/Host/lifecycle bindings 和 S2 dependency。

这证明“证据不足”现在不会被脚本手填 status 掩盖。

## 5. 回归证据

问题 02 主体完成后的验证：

- `npm test`：142 passed / 0 failed（含 atomic write failure test）；
- `npm run test:audit`：26 passed / 0 failed；
- `npm run typecheck -- --pretty false`：0 errors；
- `npm run lint`：exit 0，但仍为 fallback lint，不能视为 F0 正式 lint gate；
- `node scripts/verify-s3.mjs`：exit 0，生成可信 provisional report；
- `node scripts/verify-through.mjs S3`：exit 1，valid provisional，符合预期。

## 6. 已知边界

- 本地裸 hash 防漂移/不一致，不是签名；能替换 artifact 和所有报告的攻击者仍超出此信任模型。
- current binding 必须由下一个 capability gate 从实际 artifact/runtime 计算并传入 verifier。
- S0/S1/S2 真实 required evidence 尚未补齐；不能发布 R1。
- 正式 ESLint/静态门禁仍未关闭。
- report evaluator 的核心分支已建立专项测试，但完整 mutation score/100% branch coverage 尚未在本轮度量；后续统一质量门禁仍需补。

下一问题严格进入：**report/capability gate**。
