# Codex → Claude Plugin 设计复核报告

- 审计日期：2026-07-14
- 被审计方案：`docs/codex-claude-plugin-deep-design-2026-07-13.md`
- 结论：**方向成立，设计已按证据修正；当前不得越过 S1，Claw Host 与 S10 另有独立阻塞项。**
- 性质：设计与本机能力审计，不是已实现产品的发布资格报告

## 1. 最终判断

保留以下主设计：

1. Codex 拥有目标规划、任务拆分、候选审查与最终导入权。
2. Claude 只通过受控 Bridge 获得密封上下文或 action gate，不直接继承 Codex/Claw 宿主权限。
3. 实施发生在隔离 snapshot；测试只通过注册 command catalog；主工作区由 Codex/用户显式导入。
4. 能力按 S0～S12 逐级增加，每一级有独立报告、开关、负向验证和回滚边界。

但当前实际状态是：

- S0 尚待实现，状态为 `proposed`。
- S1 的 OAuth-compatible hardened canary 尚未成功，状态为 `blocked`。
- S2～S9 等待 S1，不得提前宣称可用。
- Claw Desktop 作为 Host 时，`HG-CLAW-01～06` 尚未通过。
- S10 在当前受管环境无法完成嵌套 Seatbelt 认证，必须换到目标正常宿主重验。

## 2. 关键证据

### 2.1 Claude CLI 与认证

| 检查 | 结果 | 判定 |
|---|---|---|
| `claude --version` | Claude Code `2.1.161` | 旧 fixture 失效 |
| CLI surface | 没有 `--safe-mode`；有 `--bare`、`--setting-sources`、`--settings`、empty tools、strict MCP、JSON/stream-json/schema/session 参数 | 删除虚构开关，按真实参数建 adapter |
| `claude auth status --json` | 已登录；OAuth；first-party（仅记录脱敏字段） | 插件不得读取或搬运 token |
| empty sources canary | `--setting-sources ""` 返回 `Not logged in`，exit 1，零费用 | 不能作为当前 OAuth 默认隔离方式 |
| user sources hardened canary | 本轮限定时间内没有形成成功且可解释的结果 | S1 保持 blocked |

修正后的默认候选是“OAuth trusted user config profile”，不是“clean isolation”：显式使用 user setting source，关闭可关闭的 hooks、memory、Git instructions、background、slash commands、tools 和 MCP，同时把用户级/受管配置及无法关闭的 managed hooks 记录为信任边界或 residual。只有 init/event 真实证据符合策略后才能通过。

### 2.2 Codex CLI 与 Sandbox

| Binary | Version | 实际 sandbox surface |
|---|---:|---|
| `/opt/homebrew/bin/codex` | `0.132.0` | `codex sandbox macos --permissions-profile ...` |
| Codex Desktop 内置 binary | `0.144.2` | `codex sandbox -P/--permission-profile ...`；没有 `macos` 子命令 |

当前受管执行环境对 Desktop binary 的嵌套 sandbox no-op 返回 `sandbox_apply: Operation not permitted`。这只证明当前探针环境不能认证 S10，不证明目标正常宿主一定失败。正确降级是关闭 S11/S12/X4，不是裸跑项目命令。

### 2.3 Claw Desktop Host

代码证据：

- `/Users/wuzhou/play/claw-desktop/crates/claw-mcp/src/types.rs`：协议版本为 `2024-11-05`；`ToolCallResult` 只有 `content` 与 `is_error`。
- `/Users/wuzhou/play/claw-desktop/crates/claw-tool-router/src/mcp_provider.rs`：tool content 被拼成文本，图片退化为占位；`execute` 不使用 `ToolUseContext`。
- `/Users/wuzhou/play/claw-desktop/crates/claw-mcp/src/client.rs`：公共 `call_tool` 不暴露内部 request ID，外部无法把取消令牌可靠映射到 pending request。
- `/Users/wuzhou/play/claw-desktop/crates/claw-mcp/src/transport.rs`：stdio command 未清空继承环境；stderr 被 pipe 后未持续消费；disconnect 只 kill 直接 child；reader 主要按 response 解析。

测试证据：

```text
cargo test -p claw-mcp --lib
=> 36 passed

cargo test -p claw-mcp
=> lib tests passed, 9 doctests failed, overall exit 101
```

因此 Claw Host 不能继承 Codex Host 的资格。先完成：

1. canonical JSON result fallback 与 hash 校验；
2. request handle、cancel token 与独立控制 lane；
3. response/error/notification/progress 正确分流；
4. env allowlist、bounded stderr drain、process-group cleanup；
5. init/consult/cancel/disconnect/恶意环境 E2E；
6. 完整 `claw-mcp` test baseline 全绿。

## 3. 设计修订清单

| 编号 | 修订 | 状态 |
|---|---|---|
| D-01 | 用 ADR-014 替代不存在的 safe-mode 假设，明确 OAuth 信任边界 | 已写入主方案 |
| D-02 | stage state 主键加入 Host、runtime fingerprint 与 report hash | 已写入主方案 |
| D-03 | 增加 `HG-CLAW-01～06` 独立 Host Gate | 已写入主方案 |
| D-04 | MCP result 使用 structuredContent/canonical text 同源双编码 | 已写入主方案 |
| D-05 | Sandbox adapter 按 0.132/0.144.2 版本分流 | 已写入主方案 |
| D-06 | S3 从安装 cache 验证，并覆盖 Desktop restart/new task | 已写入主方案 |
| D-07 | S1/S10 当前状态显式标 blocked，禁止宽权限 fallback | 已写入主方案 |
| D-08 | 对“测试”“实施返工”“实施测试修复”分别定义最小阶段 | 已写入主方案 |

## 4. 阶段执行建议

| 顺序 | 范围 | 可验证终点 |
|---:|---|---|
| 1 | S0 | fake runtime 能稳定复现成功、损坏 JSON、超时、子进程和 secret 泄漏反例 |
| 2 | S1 / Codex Host | OAuth hardened one-shot 成功；init surface、empty tools/MCP、清理均有报告 |
| 3 | S2 | sealed consult 在 structured Host 与 text-only fake Host 得到相同 result hash |
| 4 | S3 | 从 cache 安装、restart/new task、升级、回滚、卸载闭环 |
| 5 | S5～S9 | Codex 规划 → Claude 候选实施 → Codex finding → Claude 子 checkpoint 返工 |
| 6 | S10 / 正常宿主 | hostile sandbox probe 对文件、网络、socket、symlink、子进程均有硬证据 |
| 7 | S11～S12 | 注册测试不改 source；实施—测试—修复证据绑定 checkpoint/policy hash |
| 独立门禁 | HG-CLAW | 完成后才把 Claw 加入支持 Host 列表 |

## 5. 发布判定

当前允许：继续设计、实施 S0、编写 S1/Host fake probes、修复 Claw Host 基线。

当前禁止：

- 把 S1/S2 标为 qualified；
- 让 Claude 读取未密封工作区或获得 Bash；
- 以 Claw lib tests 通过代表 Host lifecycle 通过；
- 用 Codex Host 报告替代 Claw Host 报告；
- 在 Seatbelt 无法认证时裸跑测试；
- 直接修改 Plugin 源码后把结果当成 cache 安装包验证。

主方案已经吸收本报告的结论。后续每次 CLI、Host、权限 profile 或 Plugin artifact identity 变化，都应从受影响的最早阶段重新验证。

