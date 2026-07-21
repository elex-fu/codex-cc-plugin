# 问题 01 第一轮技术设计：artifact 运行时闭包与解包后 Consult 门禁

## 1. 问题边界

本轮只关闭修复顺序中的第一个问题：

> 修复打包清单，并增加“从归档解包后真实启动和完成一次 `claude_consult`”的自动门禁。

它不签发 S3 资格，不实现 marketplace/cache 生命周期，也不提前解决 report evaluator、capability gate、Claude 身份资格、MCP 并发控制等后续问题。通过本轮只能证明离线 artifact 是完整、可校验、可运行的 R1 原型载体。

## 2. 当前失效机理

`scripts/package-plugin.mjs` 维护手工 `RUNTIME_FILES`。`mcp/server.mjs` 已新增以下相对依赖，但清单没有同步：

- `mcp/schema/canonical.mjs`
- `mcp/schema/consult-schema.mjs`
- `mcp/schema/error-envelope.mjs`

现有 `self_contained` 只重读清单内文件，因此无法发现“清单本身不完整”。现有 `V-S3-01` 只尝试 `initialize`，没有完成一次工具调用；manifest 还位于 tar 外，解包目录不能独立携带自身完整性描述。

## 3. 目标能力与不变量

### 3.1 能力目标

一次构建必须产生：

1. staging 目录；
2. 内嵌 `artifact-manifest.json` 的确定性 tar.gz；
3. 外置的同字节 manifest 副本，供发布流水线索引；
4. 从 tar.gz 解包到全新目录后的逐字节验证结果；
5. 从该解包目录启动的 MCP server；
6. 由独立 hermetic Claude fixture 驱动的一次成功 `claude_consult`。

### 3.2 安全与正确性不变量

- 生产运行时文件来自入口闭包，而不是靠开发者记忆更新清单。
- 仅跟随相对 JavaScript 模块依赖；`node:`/包依赖不复制。
- 任一相对依赖缺失、越出项目根、不是普通文件或是 symlink，构建失败。
- plugin descriptor、MCP descriptor 和 skill 文件是显式发行入口。
- manifest 描述 payload；manifest 自身作为元数据被打包但不递归哈希自身。
- 解包验证只信任归档内容，不复用 staging 内容作为证明。
- 解包路径必须拒绝绝对路径、`..`、重复 entry 和非普通文件类型。
- 启动/consult 门禁的 `cwd` 必须是解包目录，源目录不能参与 Node 相对模块解析。
- consult fixture 位于解包目录之外，模拟外部 Claude CLI；artifact 不依赖测试 fixture 才能加载。
- 门禁使用 inline source，避免把 source 安全后续任务混入本问题。

## 4. 设计方案

### 4.1 运行时闭包收集器

将发行输入拆成两组：

- 显式入口：`.codex-plugin/plugin.json`、`.mcp.json`、`skills/delegate-to-claude/SKILL.md`；
- 模块入口：`mcp/server.mjs`。

从模块入口递归解析静态相对依赖：

- `import ... from './x.mjs'`
- `export ... from './x.mjs'`
- `import './x.mjs'`
- `import('./x.mjs')`

解析后的路径必须仍在 project root 内；每个候选使用 `lstat` 拒绝 symlink，再使用 `stat` 确认普通文件。最终路径按 POSIX 字节序排序，确保重复构建一致。

本项目当前没有运行时第三方 package import；若以后出现非 `node:` 的 bare specifier，收集器应 fail closed，要求打包策略显式支持依赖，而不是生成运行时才报错的包。

### 4.2 manifest 与归档顺序

构建顺序调整为：

1. 收集并复制 payload；
2. 基于 payload 构建 manifest；
3. 将 manifest 写入 staging 根目录的 `artifact-manifest.json`；
4. 归档 `payload + artifact-manifest.json`；
5. 将同字节 manifest 写到发布目录外置路径；
6. 解包至新临时目录；
7. 读取解包后的内嵌 manifest，逐文件复核 path/hash/size 和 extra-file 集合；
8. 只有全部通过才输出成功 summary。

manifest 的 `files` 不包含 `artifact-manifest.json`，避免自引用哈希。验证器允许且只允许这一个额外元数据文件。

### 4.3 tar 读写边界

保留 Node 内置 gzip/ustar 实现，但补齐可验证约束：

- 写入前拒绝无法无损表示的 UTF-8 path；
- 使用 ustar `name + prefix`，不允许静默 `slice(0, 100)`；
- 固定 mode、uid、gid、mtime、gzip header；
- 解包器验证 checksum、size、typeflag、路径安全和 entry 唯一性；
- 解包器以 `wx`/受控目录写入，禁止覆盖；
- 归档末尾必须存在终止块，尾部不得有非零未解析数据。

本问题的路径主要较短，但删除静默截断是“解包后可验证”的必要条件，不把损坏 archive 视为可接受中间态。

### 4.4 自动门禁

新增集成测试/验证脚本，执行以下协议：

1. 调用 packager；
2. 解包到随机临时目录；
3. 校验内嵌与外置 manifest 字节一致；
4. 在解包目录启动 `node mcp/server.mjs`；
5. 发送 `initialize`；
6. 发送 `tools/list` 并确认 `claude_consult` 存在；
7. 用临时可执行 fixture 作为 `CLAUDE_EXECUTABLE`；
8. 发送只有 inline source 的 `tools/call claude_consult`；
9. 断言 MCP 调用非 error、业务 envelope 为 `completed`，summary 来自 fixture；
10. 关闭 stdin，等待 server 在截止时间内退出，强制清理兜底。

fixture 输出 Claude CLI one-shot envelope，但 `structured_output` 必须是当前 `CONSULT_OUTPUT_SCHEMA` 的原始对象，而不是插件最终 result envelope。这样门禁验证真实 adapter/parser 边界。

## 5. TDD 测试顺序

### RED-1：依赖闭包

- 构建后内嵌 manifest 必须包含三个 `mcp/schema/*.mjs`。
- 删除/伪造一个相对依赖时，闭包检查必须失败。

### RED-2：真实解包启动

- 从 tar.gz 解包后，`initialize` 必须成功。
- 测试不得从 `.tmp/plugin-dist/<stage>` 启动。

### RED-3：真实 Consult

- 从解包目录执行 `claude_consult`，必须返回 `completed`。
- fixture 收到的 stdin 必须是 capsule JSON，且 task 可被观察到。

### RED-4：归档反例

- traversal、重复 entry、坏 checksum、长路径静默截断至少各有一个反例。
- 内嵌 manifest 被改动或 payload 少一个文件时，解包后验证失败。

### GREEN / REFACTOR

- 先实现闭包收集和 manifest 内嵌；
- 再实现安全解包与 post-extract verify；
- 最后实现 MCP artifact E2E harness；
- 将 `verify-s3` 复用同一 artifact gate，避免两套“能启动”定义。

## 6. 验收命令与证据

至少运行：

```text
node --test test/integration/artifact-runtime.test.mjs
npm test
npm run typecheck -- --pretty false
npm run lint
```

验收结果必须证明：

- artifact 依赖闭包完整；
- archive 两次以上 byte hash 一致；
- 解包后 manifest 验证通过；
- 解包目录 `initialize/list/consult` 成功；
- 源码目录不是运行时加载来源；
- 所有进程和临时目录清理；
- 全量回归无新增失败。

## 7. 非目标与后续依赖

- 本轮不把 S3 report 标记 qualified。
- 本轮不证明 Codex Desktop marketplace/cache 安装生命周期。
- 本轮不把 fake executable 打进发布包。
- 本轮不允许绕过后续 capability gate。
- report evaluator 修复完成后，才把本门禁结果作为强制 evidence 写入可信 S3 报告。
