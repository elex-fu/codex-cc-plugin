# 问题 01 第二轮技术检查：artifact 运行时闭包与解包后 Consult 门禁

## 1. 检查结论

第一轮方向成立，可以进入 TDD 开发，但需做以下收紧后才视为方案确认：

1. 不在 packager 中运行模型/fixture；packager 负责构建、解包和完整性验证，integration gate 负责 MCP 行为验证。
2. 运行时闭包扫描不是通用 JavaScript parser，必须明确支持语法并对可疑未识别的相对加载 fail closed。
3. `artifact-manifest.json` 是归档元数据，不计入自身 payload hash；必须用测试固定该语义。
4. 门禁必须启动“归档解包目录”，不能以 staging 目录代替。
5. hermetic Claude fixture 不能依赖 artifact 内的 `fake-claude.mjs`，否则测试会把测试夹具误当生产依赖。
6. 进程退出和超时清理必须是断言的一部分，不能只拿到首行响应就判通过。

完成这些修正后，本方案状态为：**已确认，可开发**。

## 2. 对第一轮方案的反向检查

### 2.1 是否误把“复制整个 mcp 目录”当作闭包

否。复制整个目录能暂时修复启动，但会把 `fake-claude`、fixture 或未来仅测试使用的代码带入发布物，也不能发现隐式依赖策略变化。保留入口驱动的最小闭包更符合供应链边界。

### 2.2 正则扫描是否可能给出虚假安全感

会，因此实现必须满足：

- 只接受本项目约定的显式 `.mjs` 相对 specifier；
- 扫描 `import/export/dynamic import`；
- 若源码出现 `require(`、`createRequire`、模板化相对 import 或非 `node:` bare import，构建直接失败并要求人工扩展打包策略；
- 闭包结果必须由“解包后真实启动 + consult”再验证，扫描结果不能单独作为可运行证明。

这样闭包扫描负责前置定位，E2E 负责结果证明，两者不会互相替代。

### 2.3 是否需要在本轮修改业务 consult schema

不需要。集成 fixture 应输出当前 raw consult schema：

```json
{
  "status": "completed",
  "summary": "artifact consult ok",
  "findings": [],
  "uncertainties": [],
  "recommended_actions": []
}
```

当前仓库 `mcp/fake-claude.mjs` 输出最终插件 envelope 的问题属于后续“fake/真实输出 schema”任务。本轮用独立 fixture 隔离它，避免跨问题修改和跳过规定顺序。

### 2.4 是否需要真实 Claude 认证

不需要。该门禁验证的是 artifact、MCP、adapter 和 parser 的确定性集成，不是 Claude 二进制/认证资格。真实 Claude canary 必须由 F2 资格报告单独证明。

### 2.5 manifest 内嵌是否产生循环定义

不会，前提是明确两层对象：

- payload：manifest `files` 中列出的、决定 `artifact_hash` 的文件；
- archive metadata：固定路径 `artifact-manifest.json`，内容描述 payload。

archive byte hash可以另外计算并输出，但不能塞回同一归档内 manifest 后再期待自洽，否则形成自引用。当前阶段以 payload `artifact_hash` + 可复现 archive sha256 分别度量。

### 2.6 “真实 consult”是否可能仍偷用源码

有三条防线：

1. server 进程 `cwd` 为随机解包目录；
2. 入口使用解包目录内绝对路径；
3. 测试可在打包后临时改动/遮蔽源码中的非 payload sentinel，解包行为不应变化。

Node 对相对 ESM import 以 importing file URL 为基准，因此只要入口确实位于解包目录且闭包完整，不会回退到源码目录。

## 3. 确认后的实现分解

### T01-1 运行时依赖闭包

**测试先行**：新增纯函数测试，断言 closure 包含所有 server 相对依赖、排序稳定、symlink/越界/未知 bare dependency fail closed。

**实现**：新增可复用 artifact builder 模块，packager CLI 只负责参数和输出。

### T01-2 确定性 archive 与安全解包

**测试先行**：归档往返、重复构建、traversal、duplicate、checksum、长路径。

**实现**：受限 ustar encoder/decoder；不支持的路径直接失败。

### T01-3 内嵌 manifest 与 post-extract verify

**测试先行**：内外 manifest 相同；缺文件、改内容、额外文件失败。

**实现**：pack 后解包到独立临时目录，读取解包 manifest 和 payload 后调用 verifier，并检查文件集合。

### T01-4 artifact MCP E2E

**测试先行**：先让当前 artifact 测试失败，预期原因为模块缺失；随后实现后转绿。

**实现**：独立 fixture + JSONL MCP client，验证 initialize/list/call/clean exit。

### T01-5 S3 离线脚本复用

**测试先行**：S3 的 V-S3-01 不得再只调用 staging startup；必须引用 artifact gate 结果。

**实现**：抽出共享 helper 或让 `verify-s3` 调用稳定 CLI gate。S3 仍保持 provisional，不能因本问题通过而 qualified。

## 4. 决策记录

| 决策 | 选择 | 原因 |
|---|---|---|
| payload 枚举 | 入口闭包 | 防遗漏且不打入测试代码 |
| manifest 位置 | 归档内 + 外置副本 | artifact 可自描述，流水线可索引 |
| manifest 自身哈希 | 不进入 payload hash | 避免自引用 |
| 行为验证位置 | integration gate | packager 保持确定性、无模型副作用 |
| Claude 依赖 | 外部 hermetic fixture | 分离 artifact 完整性与真实认证 |
| S3 状态 | 保持 provisional | marketplace/cache/Host 证据尚缺 |

## 5. 开发准入检查

- [x] 问题范围单一且可独立验证。
- [x] 第一轮设计已覆盖目标、边界、不变量和 TDD 顺序。
- [x] 第二轮已检查循环 hash、扫描局限、源码偷用、fixture 边界和资格夸大。
- [x] 未依赖 Claw Desktop。
- [x] 未提前实现修复顺序中的后续问题。
- [x] 已明确失败证据与验收命令。

**准入结论：方案确认，下一步从 RED 测试开始。**
