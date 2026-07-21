# 问题 01 实施与验证报告：artifact 运行时闭包与解包后 Consult 门禁

## 1. 结论

问题 01 已按“两轮设计 → RED → GREEN → 负向检查 → 全量回归”完成。

本轮现在能证明：发布归档包含 `mcp/server.mjs` 的完整本地 ESM 依赖闭包；manifest 内嵌于归档；构建器会从全新目录解包并逐文件验证；自动门禁能从解包目录完成 MCP `initialize`、`tools/list` 和一次 hermetic `claude_consult`。

本结论不等于 S3 qualified。marketplace/cache/新任务/真实 Host 生命周期、真实 Claude 身份和完整 report chain 仍由后续任务证明。

## 2. TDD 证据

### 2.1 RED

首次运行 `node --test test/integration/artifact-runtime.test.mjs`：

- 0 passed / 2 failed；
- 失败 1：package summary 没有 `post_extract_verified`，归档没有内嵌 manifest；
- 失败 2：从 tar 解包后的 server 抛出 `ERR_MODULE_NOT_FOUND`，缺少 `mcp/schema/consult-schema.mjs`。

manifest 元数据负向测试首次运行：

- 9 passed / 3 failed；
- `mode` 未记录；
- 伪造 size 后 verifier 仍接受；
- schema validator 未拒绝缺失 mode/非法 size。

### 2.2 GREEN

实现后专项结果：

- `test/unit/plugin-artifact.test.mjs`：5 passed / 0 failed；
- `test/unit/plugin-manifest.test.mjs`：12 passed / 0 failed；
- `test/integration/artifact-runtime.test.mjs`：2 passed / 0 failed。

### 2.3 全量回归

2026-07-18 当前工作树：

- `npm test`：122 passed / 0 failed；
- `npm run test:audit`：26 passed / 0 failed；
- `npm run typecheck -- --pretty false`：0 errors；
- `npm run lint`：exit 0，但仍是 fallback lint；ESLint 未安装/未声明的问题属于后续 F0 修复，不能把本结果解释为完整 lint gate；
- `node scripts/verify-s3.mjs`：exit 0，S3 仍为 `provisional`。

## 3. 实现内容

### 3.1 入口驱动的运行时闭包

新增 `scripts/lib/plugin-artifact.mjs`：

- 显式发行入口与 `mcp/server.mjs` 模块入口分开；
- 递归解析相对 ESM import/export/string-literal dynamic import；
- 非 `node:` bare dependency、非字面量 dynamic import、`require/createRequire` fail closed；
- 相对依赖缺失、越界、symlink、特殊文件 fail closed；
- 输出按路径字节序稳定排序。

构建出的 payload 当前为 16 个文件，包含：

- `mcp/schema/canonical.mjs`
- `mcp/schema/consult-schema.mjs`
- `mcp/schema/error-envelope.mjs`

发布 payload 不再包含 `mcp/fake-claude.mjs` 和测试 fixture。

### 3.2 自描述 artifact

- `artifact-manifest.json` 同时写入 staging 和 tar.gz；
- 外置 manifest 与内嵌 manifest 必须逐 byte 相同；
- manifest 记录每个 payload 文件的 path、sha256、size、mode；
- verifier 同时复核 hash、size、mode、missing/extra files；
- manifest 不把自身列入 payload hash，避免自引用。

### 3.3 确定性、安全 ustar

- 固定文件顺序、mode、uid/gid、mtime、gzip header；
- 支持 POSIX ustar `prefix + name`，长路径不能静默截断；
- writer 拒绝 traversal、重复路径和不可表示路径；
- extractor 验证 checksum、entry type、size/padding、双终止块、重复路径和目录逃逸；
- 解包以 `wx` 写入空目录，不覆盖现有文件。

### 3.4 解包后行为门禁

新增 `npm run verify:artifact`：

- 构建归档；
- 用系统 tar 独立解包，覆盖真实发布消费者路径；
- 从随机解包目录启动 server；
- 外部 hermetic Claude fixture 返回 raw consult schema；
- 完成 `initialize/list/consult`；
- 关闭 stdin 后等待 server 正常退出。

`scripts/verify-s3.mjs` 也改为从 fresh archive extraction 执行同一组行为，不再使用 staging 目录。空间/非 ASCII 路径场景同样完成 consult，而非只测 initialize。

## 4. 当前 artifact 证据

一次已验证构建输出：

- payload files：16；
- archive entries：17（16 payload + 1 embedded manifest）；
- `artifact_hash`：`sha256:11fde76554c5a40dc0e9d78daee8af019a527d48b0e9cad8b343914e677d7c00`；
- `archive_sha256`：`sha256:b2f102128b3e001df90a59238137d88cf1f5c2f1eefdc222691b73549f8ecb86`；
- `post_extract_verified`：true。

这些 hash 只绑定当前工作树构建；后续代码变化应产生新 hash，不能继续引用本文 hash 作为最新发布证据。

## 5. 已知边界

- S3 report writer 仍允许调用者影响 status/required checks；本轮生成的 S3 报告只可作为 provisional 运行记录。
- server 仍未实现 capability gate；artifact 能运行不等于 consult 应被发布给 Host。
- ESLint 正式门禁未闭合。
- 真实 Codex Desktop marketplace/cache 生命周期未执行。
- 真实 Claude binary/auth/profile 未由本门禁证明。

因此下一问题严格进入：**report evaluator 可信化**。
