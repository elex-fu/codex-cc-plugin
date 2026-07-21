# 外部分析评估的采纳决策记录

- 日期：2026-07-15
- 评估对象：`docs/codex-claude-plugin-deep-design-2026-07-13.md`
- 参考输入：`/Users/wuzhou/.codex/attachments/621b4827-7be7-4367-bf4b-0650d69fcc4c/pasted-text.txt`
- 原则：参考意见不是事实来源；只有改善当前权威设计且不降低安全边界的意见才进入主方案

## 1. 总体结论

参考评估对方案优点的判断基本准确，指出的结构冗余和若干实施细节也有实际价值。但其中部分问题已被 2026-07-14 第二轮审计解决，部分建议若直接采用会扩大权限或引入没有通用依据的合规结论。

本轮保留四层架构、sealed context、Managed Task、S0～S12 / X1～X4 和按 Host 独立资格的主方向；没有重写核心架构。主要修改集中在“减少双轨叙述、封板可机验策略、补足失败路径”。

## 2. 采纳并修改

| 参考意见 | 判断 | 主方案修改 |
|---|---|---|
| 清理旧 Phase/初版范围冗余 | 完全采纳 | 第 21/24/25 节收缩为兼容入口，S0～S12 成为唯一实施与发布权威 |
| 四层架构缺少组件归属 | 完全采纳 | 第 31.1 节新增组件、写入所有权和不得承担职责的映射表 |
| canary 缺少定量边界 | 完全采纳 | 第 20.3 节拆为 surface/minimal/deep；固定 turn、字节、wall-time、并发与升级规则 |
| unknown stream event 不应盲目丢弃 | 完全采纳 | unknown event 进入有界 quarantine；语义事件触发 protocol drift；late event 只拒绝更新状态并保留脱敏 hash |
| capsule 需要版本化 | 完全采纳 | 增加 capsule schema、ID、parent、checkpoint、block hash 与 unknown major fail-closed 规则 |
| 单进程并发假设需显式 | 完全采纳 | 内存并发只限 Bridge process；核心 CAS 进入 SQLite；X3 要求 lease/fencing/epoch |
| 四标识符关系分散 | 完全采纳 | 第 31.5 节增加 host/task/job/session/turn/checkpoint 生命周期图和恢复规则 |
| Seatbelt 需要替代预研 | 采纳但不降级 | S10 抽象为 `SandboxBackend`；rootless OCI/临时 VM 必须通过与 Seatbelt 相同的 hostile suite |
| 错误码缺少调度动作 | 完全采纳 | 增加 `recommended_handler_action` 枚举、分类映射与一致性测试 |
| 模型质量不能只验 JSON | 完全采纳 | 增加 seeded semantic fixtures、category/evidence 弱断言和 detection-rate 报告 |
| 目标环境复测失败缺少验收 case | 完全采纳 | 新增 V-S12-07，要求创建带父 task/artifact/目标 revision 的独立 repair task |
| TOCTOU 首版默认不明确 | 完全采纳 | 封板 `native_handle_verified / best_effort_trusted / unsupported` 三档及 Host 报告字段 |

## 3. 采纳但重新落位

| 参考意见 | 未原样采用的原因 | 最终处理 |
|---|---|---|
| S7 增加依赖预热 | S7 明确不执行项目代码，提前准备依赖会污染只读能力边界 | 定义 immutable `PreparedEnvironment`；由独立 setup 构建，S10 认证，S11 消费 |
| R0 改名 D0 | R0 已进入大量表格和引用，机械改名收益低且增加迁移噪声 | 保留 ID，明确标为“内部诊断里程碑、不是对外产品 Release” |
| 环境变量从空 env 逐项试加 | 自动试加会根据失败静默扩大认证/代理/凭据暴露面 | 使用维护者批准的版本化 env allowlist fixture；新增变量使资格报告失效 |
| 组织审计日志建议至少 90 天 | 不同法域和数据分类没有统一 90 天要求，固定值可能反而不合规 | 明确 personal 7 天默认和 organization-managed 策略；由管理员定义 retention/legal hold/delete |
| Codex 升级响应 SLO | 安全上不应在版本漂移后继续宽限运行 | identity mismatch 立即失效并禁用能力；重新认证时间是运维 SLO，不是安全宽限期 |

## 4. 不修改或判定已解决

| 参考意见 | 判断 |
|---|---|
| `0.144.0-alpha.4` 带来的 alpha 风险 | 参考信息已过时；当前本机是 Desktop `0.144.2`，主方案已按 binary identity/Host/report hash 失效资格 |
| session 落盘隐私需要说明 | 第 15 节已明确 ephemeral/resumable 差异、Claude 本地持久化与清理边界，无需重复 |
| patch 重放等价性需要验证 | V-S8-05 已要求 verifier clone 得到相同 tree hash |
| repair task 谱系只有一句话 | 第 27.12 已定义 `parent_task_id`、父 artifact、目标失败证据和新 checkpoint；本轮只补充 V-S12-07 使其可验收 |
| S10 失败要 fail closed | 已有规则正确；本轮只增加等强度 alternative backend，而非改变准出原则 |
| 全面合并威胁模型与 ADR 重复 | 不采纳大规模合并；威胁模型回答“防什么”，ADR 回答“为何这样选”，适度重复有审计价值 |

## 5. 官方约束校准

本轮 Codex 手册 helper 在受限环境因 DNS 失败，随后按官方文档接口做窄范围核对。当前 app-server 文档明确区分 thread/turn、`turn/interrupt`、sandboxed `command/exec` 与 sandbox 外的显式 process/shell surface，这支持方案继续把 Host correlation、取消和执行后端分成独立能力门禁，而不是由一个“Host 可调用工具”结论整体外推。

参考：

- Codex Plugin build：https://developers.openai.com/codex/plugins/build
- Codex app-server：https://developers.openai.com/codex/app-server
- Codex advanced configuration：https://developers.openai.com/codex/config-advanced

## 6. 修改后的客观判断

方案值得继续实施，但“具备进入实施条件”只能解释为：可以开始 S0，并继续解决 S1 的 OAuth-compatible canary；不能解释为 S2 或 Managed Task 已具备运行资格。

本轮修改没有解除既有阻塞：

- S1 仍等待成功且可解释的 OAuth hardened canary。
- Claw Host 仍等待 `HG-CLAW-01～06`。
- S10 在当前受管环境仍无法认证嵌套 Seatbelt；替代 backend 也必须从零认证。

因此参考评估提高了方案的可实施性和可读性，但没有被用来乐观提升任何阶段状态。

