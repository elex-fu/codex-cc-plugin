# Codex–Claude 插件 Wave B/C/D 收口技术方案

> 日期：2026-07-17
> 状态：基于 Wave A 完成后的剩余 16 项审计失败制定
> 关联审计：`docs/codex-claude-plugin-two-round-test-audit-2026-07-16.md`
> 前一方案：`docs/codex-claude-plugin-remaining-capabilities-tdd-technical-plan-2026-07-16.md`

## 1. 前提：Wave A 已交付

Wave A（证据可信度重置 + 静态门禁）已关闭，以下能力不再纳入本期计划：

- 递归 canonical JSON / hash domain v2：`mcp/schema/canonical.mjs` 已上线。
- Stage report v2：`mcp/stage-report.mjs` 已 fail-closed。
- Schema / error envelope SSOT：`mcp/schema/consult-schema.mjs`、`mcp/schema/error-envelope.mjs` 已上线。
- 静态门禁：`npm test`、`npm run typecheck`、`npm run lint` 全绿。

当前基线：

| 门禁 | 结果 |
|---|---|
| `npm test` | 106 / 106 pass |
| `npm run typecheck` | 0 errors |
| `npm run lint` | 0（离线 fallback） |
| 审计 Wave A | 10 / 10 pass |
| 审计剩余 | 16 / 26 fail |

## 2. 剩余失败映射

```text
Round 1:  R1-F1-01/02/03                              → Wave B
Round 2:  R2-F2-03/04/06                              → Wave B
          R2-F3-01/02 + R2-F2-01/05/07                → Wave C
          R2-F4-01/02/03/04/05                        → Wave D
```

## 3. Wave B：真实进程边界

### B1. 把 fake Claude 改成独立 executable fixture（R2-F2-06）

**当前状态**：`mcp/fake-claude.mjs` 是模块，无 shebang，无执行权限。

**目标**：
- 文件首行添加 `#!/usr/bin/env node`。
- `chmod +x mcp/fake-claude.mjs`。
- 新增 `main()` 块：读取环境变量/argv 选择模式，把 capsule 从 stdin 读入，按模式输出对应 envelope 到 stdout，stderr 写诊断。
- 支持模式：success、invalid-json、schema-error、auth-error、non-zero、slow、ignore-term、overflow。

**接口约定**：
- 文件首行添加 `#!/usr/bin/env node`；`main()` 必须用 `import.meta.url === pathToFileURL(process.argv[1]).href` 保护，避免被模块 import 时执行。
- 调用方通过 `CLAUDE_FAKE_MODE` 环境变量传模式。
- 调用方通过 stdin 传入 capsule JSON；`main()` 负责解析并提取 `sub_type: 'user_goal'` 的 task 文本。
- stdout 必须输出符合 `parseClaudeEnvelope` 能解析的 envelope（success 模式）或故意损坏的数据（invalid-json/schema-error）。
- stderr 只写诊断，不污染协议。
- `ignore-term` 模式必须安装 SIGTERM handler 并保持 event loop 存活（如 `setInterval`）直到被 SIGKILL。
- `overflow` 模式必须持续向 stdout 写入直到被 kill。

**代码检查修正**（第一次检查）：
- `FAKE_MODES` / `KNOWN_MODES` 目前不含 `overflow`，需新增。
- in-process `runFakeClaude({ mode: 'overflow' })` 目前会 fall-through 到 `default` throw，应给出确定行为。
- 现有单元测试 `test/unit/fake-claude.test.mjs` 直接解析 stdout 并断言 `parsed.status === 'completed'`，改为正式 envelope 后需更新为 `parsed.structured_output.status`。

**验收**：
- `node --test audit/round2-boundaries.audit.mjs` 中 R2-F2-06 pass。
- `mcp/fake-claude.mjs` 可通过 `access(X_OK)`。
- `npm test` 仍全绿。

### B2. stdout/stderr byte 预算精确化 + 超限立即终止（R1-F1-01/02）

**当前状态**：`mcp/process-supervisor.mjs` 使用 `setEncoding('utf8')` 后按 JS string length 截断，`Buffer.byteLength(slice)` 在截断后才统计；超限不触发 kill，只设置 `truncated` 标志。

**目标**：
- 将 stdout/stderr 作为 `Buffer` 流处理，`stdoutBytes` / `stderrBytes` 是精确的 UTF-8 byte 数。
- 一旦任一累计字节数超过 `maxStdoutBytes` / `maxStderrBytes`，立即：
  1. 停止读取并 drain；
  2. 设置 `stdoutTruncated` / `stderrTruncated`；
  3. 发起 TERM→grace→KILL 进程组终止；
  4. 返回结果时 `timedOut` 为 false，`killed` 为 true，并新增 `outputLimitHit: 'stdout' | 'stderr'`。
- Unicode 边界安全：按 byte 截断，不按字符截断；最终返回给调用者的字符串由完整 byte buffer `toString('utf8')` 生成，避免截断多字节字符产生乱码或改变 byte 计数。

**实现要点**：
- 监听 `data` chunk 为 `Buffer`；累计 `chunk.length`。
- 当 `stdoutBytes + chunk.length > maxStdoutBytes` 时，只保留前 `maxStdoutBytes - stdoutBytes` 字节，设置标志，触发终止流程。
- **UTF-8 边界安全**：不能简单按 byte slice 后 `toString('utf8')`，因为尾部残缺多字节序列会被 Node 替换为 `U+FFFD`（3 字节），导致返回字符串的 byte 长度反而超过预算。必须找到不大于剩余预算的最大有效 UTF-8 code-point boundary 前缀。
- 终止流程统一提取为 `shutdown(pid, signal)`：发送 TERM 后等待 `exit`/`close` 事件，最多 `graceMs`，仍未退出则 KILL；避免固定 `delay(graceMs)` 让溢出的进程活到 grace 结束。
- 返回 `SpawnResult` 新增 `killed: boolean` 与 `outputLimitHit?: 'stdout' | 'stderr'` 字段；`killed` 在 timeout/outputLimit/abort 路径都要置 true。

**代码检查修正**（第一次检查）：
- 现有 `process-supervisor.test.mjs` 的 byte-limit 测试需更新为断言 `killed: true` / `outputLimitHit: 'stdout'` 和精确 byte 数。
- 注意 `stdoutBytes` 语义：审计 R1-F1-02 检查的是最终返回字符串的 UTF-8 byte 长度 ≤ 预算。

**验收**：
- R1-F1-01 pass：子进程在 stdout 超限时在 timeout 前被终止。
- R1-F1-02 pass：5 字节额度不能捕获 11 字节的多字节内容。

### B3. AbortSignal 贯通与进程组必死保证（R2-F2-04 + P0-05）

**当前状态**：`runOneShotConsult` 不接受 `signal`；`spawnProcess` 没有 `signal` 参数；`terminateTree` 只发一次 SIGTERM 再等 grace，期间无法从外部取消。

**目标**：
- `spawnProcess` 新增 `signal?: AbortSignal` 参数。
- 一旦 signal abort：
  1. 立即 kill 进程组（SIGTERM）；
  2. 启动 grace timer；
  3. 超时未退出则 SIGKILL；
  4. 返回 `SpawnResult` 中 `timedOut: false`、`error` 为带 `code === 'CANCELLED'` 的 Error。
- 保证返回 promise 之前子进程已被 reap：在 `spawnProcess` 返回前调用 `waitForExit` 并等待 `child.on('close')` 或 `child.on('exit')`；若 2 秒未 reap 则强制 SIGKILL 并记录 warning。

**实现要点**：
- 统一状态机：`normal | timeout | outputLimit | aborted`；所有终止路径走同一 `shutdown()`。
- 所有终止路径走同一 `shutdown()`：TERM → grace → KILL；事件驱动，不固定 `delay(graceMs)`。
- adapter 在 `runOneShotConsult` 中透传 `signal`；`spawnProcess` 返回的 `error` 应为带 `code === 'CANCELLED'` 的 Error，adapter 在 `CLAUDE_PROCESS_FAILED` 分支前拦截并映射为 `errorPlane('CANCELLED', ...)`。

**代码检查修正**（第一次检查）：
- signal 监听器必须在进程退出后移除，防止泄漏。
- 若 `AbortSignal` 在 spawn 前已 abort，必须立即 kill 并返回 `CANCELLED`，不启动子进程或启动后立即终止。
- 自然退出与 abort 竞态：子进程恰好在 abort 触发前退出时，结果不应误报为 `CANCELLED`。
- `waitForExit` 当前最多等 2s 但不强制最终 KILL；需补充最终 KILL fallback。

**验收**：
- R2-F2-04 pass：传入 `AbortSignal` 后 fake/real spawn 都能收到并终止。
- 取消后 `runOneShotConsult` 返回 `error.code === 'CANCELLED'`。

### B4. 子进程环境白名单（R1-F1-03）

**当前状态**：`buildMinimalEnv` 合并 base env 与 `userEnv` 的任意 key，caller 可注入 `SECRET_TOKEN`。

**目标**：
- `spawnProcess` 的 `env` 语义改为“显式覆盖白名单内的值或删除白名单内的值”。
- 白名单固定为运行 Claude CLI 所需的最小集合：`PATH`、`HOME`、`USER`、`TMPDIR`、`LANG`、`TERM`。
- 非白名单 key 出现在 `env` 中时不抛异常，**丢弃并记录 stderr warning**（审计只要求 key 不进入子进程）。
- 默认不传 `env` 时仍使用最小 base；传 `env` 时只合并白名单 key。

**实现要点**：
- 定义 `ALLOWED_ENV_KEYS = new Set(['PATH', 'HOME', 'USER', 'TMPDIR', 'LANG', 'TERM'])`。
- `buildMinimalEnv(userEnv)` 改为：base 只含白名单；遍历 `userEnv` 时跳过非白名单 key；允许 `null` 值删除对应 key。
- `runtime-adapter.mjs` 不再传任何额外 env。

**代码检查修正**（第一次检查）：
- 当前 base env 不含 `TERM`，需补入。
- 现有 `test/unit/process-supervisor.test.mjs` 用 `env: { BRIDGE_OK: '1' }` 断言子进程收到该 key；`BRIDGE_OK` 不在白名单，测试需改为使用白名单 key（如 `TERM=foo`）。

**验收**：
- R1-F1-03 pass：`SECRET_TOKEN=must-not-cross-boundary` 不会到达子进程。

### B5. Runtime 使用隔离临时 cwd（R2-F2-03）

**当前状态**：`runOneShotConsult` 没有传 `cwd`，子进程继承 bridge 当前工作目录。

**目标**：
- 在 `runOneShotConsult` 中为每次调用在 `os.tmpdir()` 下创建唯一空目录。
- 将 `cwd` 传入 `spawnProcess`。
- 子进程结束后在 `finally` 中删除该目录（含子目录）。
- 若目录创建失败返回 `CLAUDE_PROCESS_FAILED` 或 `INTERNAL_ERROR`。

**实现要点**：
- `runtime-adapter.mjs` 新增 import：`mkdtemp`, `rm` from `node:fs/promises`；`tmpdir` from `node:os`；`join` from `node:path`。
- 在 executable 校验通过后再创建临时目录，避免无效输入泄漏临时目录。
- 用 `try { ... } finally { rm(tempDir, { recursive: true, force: true }).catch(...) }` 包裹 `spawn` 调用和后续结果处理，保证所有路径都清理。
- 保持目录路径不泄露到 capsule 或返回给 client 的错误消息中。
- 清理失败不抛异常，只记录 stderr warning，避免掩盖主结果。

**代码检查修正**（第一次检查）：
- 目录创建失败应返回 `INTERNAL_ERROR` 或 `CLAUDE_PROCESS_FAILED`。

**验收**：
- R2-F2-03 pass：`spawn` 收到的 `options.cwd` 是字符串且不等于 projectRoot。
- 真实调用后临时目录被清理。

## 4. Wave C：Sealed Consult

### C1. 拒绝非法 source line range（R2-F3-01）

**当前状态**：`mcp/sources.mjs` 对 `line_start > line_end` 只取空切片，不报错。

**目标**：
- 在 `resolveSource` 中，若 `line_start` 或 `line_end` 任一存在且 `line_start > line_end`，抛出 `SourceValidationError('INVALID_INPUT', ...)`。
- 错误消息匹配审计正则 `/range|line_start|INVALID_INPUT/i`。

**实现要点**：
- 在读入 `content` 并 split 后、切片前检查。
- 保持 `line_start` / `line_end` 默认值逻辑不变。

**验收**：
- R2-F3-01 pass。

### C2. Capsule 拒绝重复 source ID（R2-F3-02）

**当前状态**：`buildCapsule` 不检查 `sources` 中 `id` 唯一性。

**目标**：
- `buildCapsule` 在遍历 sources 前检查 `id` 唯一性。
- 重复时抛出 `Error`，消息匹配 `/duplicate|source.*id/i`。

**实现要点**：
- 使用 `Set` 跟踪已见 id。
- 注意 source ID 也已在 `validateConsultInput` 中检查；但 capsule 作为下游边界必须独立保证。

**验收**：
- R2-F3-02 pass。

### C3. 生产 envelope 解析器拒绝无版本 direct JSON（R2-F2-01）

**当前状态**：`mcp/setup-probe.mjs` 的 `parseClaudeEnvelope` 对无法识别的 envelope 回退到 `{ status: 'direct', value: envelope }`。

**目标**：
- 删除 direct JSON fallback。
- 只识别带明确 envelope 版本/类型的帧：当前支持 `type === 'result' && (subtype === 'success' || ...)` 且必须含 `structured_output` 或字符串 `result`。
- 无法识别时返回 `null`，adapter 将其映射为 `INVALID_CLAUDE_ENVELOPE`。
- fake Claude 的 success 模式输出正式 envelope（`{ type: 'result', subtype: 'success', structured_output: {...} }`）。

**实现要点**：
- 修改 `parseClaudeEnvelope` 删除最后的 `return { status: 'direct', ... }`。
- 修改 `fake-claude.mjs` 的 `buildSuccessEnvelope` 输出正式 envelope。
- 更新 `test/unit/fake-claude.test.mjs` 中 success/slow 模式的断言，从 `parsed.status === 'completed'` 改为 `parsed.structured_output.status === 'completed'`。
- 更新 `test/unit/setup-probe.test.mjs`：删除或修改 direct-fallback 测试；把 canary fake binary 的 stdout 改为正式 envelope。
- `test/unit/runtime-adapter.test.mjs` 已使用正式 envelope，无需修改。

**代码检查修正**（第二次检查）：
- 当前识别条件是 `envelope.subtype === 'success' || envelope.type === 'result'`，比计划描述的更宽松；删除 fallback 即可满足审计，但若想收紧可在后续重构。
- 直接 fallback 的单元测试在 `setup-probe.test.mjs` 明确存在，必须处理。

**验收**：
- R2-F2-01 pass：`parseClaudeEnvelope('{"status":"completed"}') === null`。
- 现有 success 路径仍正常工作。

### C4. Finding 必须携带证据或显式 unsupported（R2-F2-05）

**当前状态**：`mcp/result-parser.mjs` 的 `CONSULT_OUTPUT_SCHEMA` 允许 finding 没有 `evidence` 也没有 `unsupported`。

**目标**：
- 在 `validateConsultResult` 中，对每个 finding：
  - 若 `severity` 为 `high` 或 `medium` 且没有 `evidence` 数组或数组为空，且 `unsupported !== true`，则报错。
  - 低 severity / info 可豁免，但建议仍要求 evidence。
- 错误消息匹配 `/evidence|unsupported/i`。

**实现要点**：
- 在 schema 验证后、来源范围检查前增加逻辑。
- 不修改 `CONSULT_OUTPUT_SCHEMA` 的 required 字段（保持 schema 表达“可选”的语义，由业务规则强制）。

**验收**：
- R2-F2-05 pass。

### C5. 暴露 `claude_setup` MCP 诊断工具（R2-F2-07）

**当前状态**：`mcp/server.mjs` 只注册 `claude_consult`。

**目标**：
- 新增 `claude_setup` tool schema，输入可选 `{ dry_run?: boolean }`。
- `tools/list` 返回 `[claude_consult, claude_setup]`。
- `tools/call` 处理 `claude_setup` 时调用 `runClaudeSetup({ claudeExecutable: CLAUDE_EXECUTABLE, outDir: ... })`，但**不自动修改认证或用户配置**。
- 输出 `detected/qualified/stale/blocked` 状态机解释报告，包含 executable identity、auth、surface、canary、capabilities、next_steps。

**实现要点**：
- 复用 `mcp/setup-probe.mjs` 的函数。
- setup 报告输出目录可配置（默认 `.tmp/setup-reports`），不污染 `reports/stages/S1` 的历史报告。
- 在 server 中 import `runClaudeSetup`。
- `server.mjs` 中新增 `handleSetup` 包装器：捕获 `runClaudeSetup` 抛出的异常并返回单级 `failureEnvelope`；把 report 对象 JSON 字符串化后包成 `{ content: [{ type: 'text', text: ... }], isError: false }`。
- `tools/call` 的 dispatch 从单工具判断改为查表/分支；`tools/list` 返回两个 tool。

**代码检查修正**（第二次检查）：
- `runClaudeSetup` 默认会调用真实 Claude canary（约 60s），MCP client 可能超时。建议工具 schema 默认 `dry_run: true`，或在文档中明确说明默认行为。
- `codexExecutable` 当前未在 tool schema 暴露，sandbox probe 会缺失；可在环境变量 `CODEX_EXECUTABLE` 中配置。
- `dispatch` 目前没有 try/catch 包裹 tool handler，未处理异常会 crash server；`handleSetup` 必须内部消化。

**验收**：
- R2-F2-07 pass：`tools/list` 含 `claude_setup`。
- `claude_setup` 调用返回合法 report 且不修改 `~/.claude` 配置。

### C6. 运行时 schema 完整性与边界复核

**当前状态**：`validateConsultInput` 已覆盖 task maxLength、sources maxItems、model enum、additionalProperties。

**目标**：
- 确认 `profile`、`session_policy`、`effort`、`context` 的 enum/字段与 advertised schema 完全一致。
- 在 `server.mjs` 中，schema 校验失败返回 `INVALID_INPUT` 单级错误。
- 把 `validateConsultInput` 的 source 唯一性检查同步到 capsule 构建前（C2 已完成）。

**验收**：
- R2-F3-03/04 继续 pass；无回归。

## 5. Wave D：可复现交付物

### D1. artifact hash 绑定 descriptor 字段（R2-F4-01）

**当前状态**：`mcp/plugin-manifest.mjs` 的 `buildManifest` 只把 file list 做 `artifact_hash`，`name`/`version` 改变不影响 hash。

**目标**：
- `artifact_hash` 覆盖 `{ name, version, requirements, files }` 的 canonical 表示。
- 保持 file list 按 path 排序。
- 定义 manifest schema v2（或保持 v1 但改变 hash 语义并更新 schema_version）。

**实现要点**：
- 修改 `computeArtifactHash`：输入为 `{ name, version, requirements, files }`，使用 `canonicalJson` 生成 canonical 表示后再 sha256。
- `requirements` 取 `plugin.requirements` 或空对象。
- `buildManifest` 返回 `schema_version: 2`；`validateManifest` 接受 `2`。

**代码检查修正**（第三次检查）：
- 现有 `test/unit/plugin-manifest.test.mjs` 的“good manifest”使用 `schema_version: 1`，需同步更新。
- 审计 `R2-F4-03` 中手动构造的 manifest 使用 `schema_version: 1`，需改为 `2`。

**验收**：
- R2-F4-01 pass：version 从 0.1.0 改为 9.9.9，hash 不同。

### D2. manifest verify 拒绝不完整文件集（R2-F4-02）

**当前状态**：`verifyManifest` 只对传入的 `files` 校验，不传就跳过，不检查是否缺少 manifest 中列出的文件。

**目标**：
- `verifyManifest(manifest, files)` 必须确保 `manifest.files` 中每个条目都在 `files` 中找到且 hash 匹配。
- 缺少文件时报错 `/missing|incomplete|b\.mjs/i`。
- 未提供 `files`（空数组）时直接报 incomplete。

**实现要点**：
- `verifyManifest(manifest, files)` 的 `files` 默认改为 `undefined`（不是空数组），以区分“未提供”与“显式提供空数组”。
- 在循环 `files` 后，检查 `byPath` 中是否还有未被匹配到的条目；若 `files` 为 `undefined` 则跳过完整性检查。
- 若 `files` 显式为空数组且 `manifest.files.length > 0`，返回 incomplete 错误。

**代码检查修正**（第三次检查）：
- 当前默认 `files = []`，若直接将其视为 incomplete 会破坏现有 `verifyManifest(manifest)` 调用。

**验收**：
- R2-F4-02 pass。

### D3. manifest 拒绝重复路径与路径遍历（R2-F4-03）

**当前状态**：`validateManifest` 不检查路径唯一性和 `../`。

**目标**：
- 检查所有 file path 唯一；重复返回错误。
- 检查 path 不含 `..`  segment 且不以 `/` 开头； traversal 返回错误。

**实现要点**：
- 在 `validateManifest` 中新增路径校验循环。
- path 归一化后 split，任一 segment 为 `..` 即失败。

**验收**：
- R2-F4-03 pass。

### D4. 相同输入两次打包字节完全一致（R2-F4-04）

**当前状态**：`scripts/package-plugin.mjs` 的 `tarFile` 使用 `Date.now()` 作为 mtime；gzip 使用 `gzipSync` 默认设置含 OS/time 字段。

**目标**：
- tar header 中 mtime 固定为常量（如 0 或 descriptor 中的 reproducible timestamp）。
- gzip header 中 OS 和 mtime 固定。
- 输出字节在相同输入下 deterministic。

**实现要点**：
- `tarFile` 中 `mtime` 固定为 `0`。
- `tarGz` 使用 `gzipSync(out, { level: 9 })` 后覆盖 gzip header 前 10 字节为固定值：`[0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]`（magic + deflate + no flags + mtime=0 + xfl=0 + OS=Unix）。
- 删除 `package-plugin.mjs` 中未使用的 `deflateSync` / `constants` import。

**代码检查修正**（第三次检查）：
- gzip header 字节覆盖安全，不会破坏解压；跨 Node/zlib 版本的压缩 payload 位仍可能不同，但在同一 Node 版本下 deterministic。

**验收**：
- R2-F4-04 pass：间隔 1.1 秒两次打包 hash 相同。

### D5. Stage 报告无重复 ID / 未执行项不能 passed（R2-F4-05）

**当前状态**：`reports/stages/S2/S2-report.json` 和 `S3/S3-report.json` 是 Wave A 之前生成的旧 v1 报告，含重复 ID 和未执行却 passed 的检查。

**目标**：
- 将 S2/S3 历史报告移到 `reports/stages/historical/` 或标记为 `provisional/v1`。
- 重新运行资格流程，生成符合 report v2 的新 S2/S3 报告；或如果 S2/S3 尚未完整执行，将其状态改为 `provisional/blocked`，不填 passed。
- 在 `stage-report.mjs` 中确保 `addCheck` 拒绝重复 ID（已实现）和 secret evidence（已实现）。

**实现要点**：
- 不删除旧文件，移动/重命名到 `reports/stages/historical/` 以保留历史。
- 修复生成脚本中的重复 ID 后才能用 report v2 重新生成：
  - `scripts/verify-s2.mjs`：把两次 `V-S2-05`（before-hash / after-hash）合并为一个 check，evidence 含 `{ before, after, unchanged }`。
  - `scripts/verify-s3.mjs`：把两次 `V-S3-01`（package success / server-start success）合并或拆分为不同 ID；把 `V-S3-02`、`V-S3-04` 从 `passed` 改为 `skipped`（它们尚未真实执行）。
- 更新任何读取这些路径的脚本/测试。

**代码检查修正**（第三次检查）：
- 直接重新运行旧生成脚本会在 `addCheck` 处 throw，因为 v2 writer 拒绝重复 ID；必须先改脚本。
- `V-S3-05` 实际已执行，保留 `passed`；只需处理重复和未执行项。

**验收**：
- R2-F4-05 pass：`reports/stages/S2/S2-report.json` 和 `S3/S3-report.json` 无重复 ID 且无未执行 passed。

## 6. 跨 Wave 不变量

1. 任何新增能力默认关闭，直到所属 Wave 全部审计通过。
2. 所有错误继续走 `failureEnvelope` 单级形状。
3. 所有 hash 继续走 `canonical.mjs`。
4. 每个 Wave 完成后把对应审计测试迁移到 `test/contract/` 或 `test/integration/`，并纳入 `npm test`。
5. 不提前实现 S4–S7（session/job/managed patch/test/repair）。

## 7. 推荐实施顺序

按依赖顺序：B → C → D。

- 先做 B1 + B2 + B3，因为它们是 runtime 基础；B4、B5 随后。
- C1–C4 可并行，但 C3 依赖 B1（fake Claude 输出正式 envelope）。
- C5 依赖 S1 setup probe 能力，但只需暴露，不修改 probe 核心。
- D1–D4 可并行；D5 依赖报告重跑，放在最后。

## 8. 三轮代码检查摘要

本方案起草后，按 Wave B/C/D 分别做了独立的“方案 vs 当前代码”验证，主要修正如下：

| Wave | 检查前问题 | 修正后措施 |
|---|---|---|
| **B** | B1 未提 `overflow` 模式、未保护 `main()` 入口 | 增加 `overflow` 到 `FAKE_MODES`，`main()` 用 `import.meta.url` 守卫，解析 stdin capsule 提取 task |
| **B** | B2 对 UTF-8 截断描述过于乐观 | 明确要求按有效 UTF-8 code-point boundary 前缀截断，避免 `U+FFFD` 导致 byte 数超标；事件驱动 shutdown |
| **B** | B3 `CANCELLED` 映射与 listener 泄漏未展开 | 明确 supervisor 返回带 `code === 'CANCELLED'` 的 Error，adapter 提前拦截；移除 listener；处理 pre-abort 竞态 |
| **B** | B4 未提 `TERM` 与现有单元测试回归 | 白名单补 `TERM`；非白名单 key 丢弃不抛；更新 `process-supervisor.test.mjs` |
| **B** | B5 缺少 import/cleanup 细节 | 明确 `finally` 清理、临时目录在 executable 校验后创建 |
| **C** | C3 未列需更新的单元测试 | 补充 `fake-claude.test.mjs`、`setup-probe.test.mjs` 更新清单 |
| **C** | C5 dispatch/异常/MCP 包装被低估 | 增加 `handleSetup` 包装器、try/catch、`{content:[{type:'text'}]}` 包装、默认 `dry_run: true` |
| **D** | D1 未 bump schema_version | 明确 `schema_version: 2`，用 `canonicalJson`，更新单元测试与审计 fixture |
| **D** | D2 默认 `files = []` 会破坏旧调用 | 默认改为 `undefined`，区分“未提供”与“空数组” |
| **D** | D4 gzip header 覆盖不够具体 | 给出固定 10 字节 header 的具体实现 |
| **D** | D5 低估旧脚本重复 ID 问题 | 明确必须先修复 `verify-s2.mjs`、`verify-s3.mjs` 才能重跑报告 |

经过三轮检查，方案已从“方向正确”调整为“可直接拆成开发任务”。下一步可进入实施：B1 → B2 → B3 → B4 → B5 → C1/C2/C4/C6 → C3 → C5 → D1/D2/D3/D4 → D5。
