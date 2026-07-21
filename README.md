# claude-delegator (codex-cc-plugin)

Delegate bounded, read-only analysis tasks from Codex CLI/Desktop to a locally installed Claude Code CLI, using sealed source context and structured results.

## What it does

A stdio MCP server (JSON-RPC 2.0 / MCP 2025-06-18) that lets Codex ask Claude for a bounded second opinion on an explicit, user-approved set of sources — no editing, no command execution, no web browsing on the Claude side.

```
Codex Host ──stdio/JSONL──▶ MCP server (mcp/server.mjs)
                              │ capability gate + workspace policy
                              │ source sealing + secret scan
                              ▼
                          claude -p one-shot process
                          (zero tools, isolated temp cwd,
                           bounded env, budget-capped)
                              │
                              ▼
                    schema-validated structured result
                    (evidence must cite real source ids)
```

## Tools

| Tool | Purpose |
|---|---|
| `claude_setup` | Plan (`dry_run=true`) or run and atomically publish S0–S2 qualification (≤2 model calls). |
| `claude_bridge_status` | Non-sensitive bridge queue/lifecycle snapshot. |
| `claude_consult` | One-shot sealed-context analysis. Gated on qualification. Profiles: `review` / `analyze` / `plan`. Models: `sonnet` / `opus` / `haiku`. |

## Security model (fail-closed layers)

1. **Skill trigger** — only on explicit user request for a Claude second opinion.
2. **Workspace policy** — request-scoped (default) or admin-configured roots; least privilege per call.
3. **Source sealing** — relative paths only; no symlinks/hard-links/cross-device; deny list (`.env*`, `*.pem`, `.git/*`, `.claude`, `.codex`, …); TOCTOU-verified reads; strict size/line budgets.
4. **Secret canary** — content-level scan; any secret-like source denies the whole request.
5. **Capability gate** — S0–S2 qualification reports with hash-chain verification, freshness, host/profile match, and live re-derived bindings.
6. **Sub-agent confinement** — Claude runs with `--tools ''`, empty MCP config, hooks/memory/git disabled, ephemeral temp cwd, minimal env whitelist, `--max-budget-usd` cap, process-group supervision (TERM → grace → KILL).
7. **Stable error model** — every error code maps to exactly one recommended handler action; unknown codes fail closed to `do_not_retry`.

Session model: `stateless-r1` — ephemeral, one process per consult, no session persistence.

## Development

Requires Node >= 20.

```sh
npm test              # unit + integration suites
npm run test:audit    # historical P0/P1 regression audits
npm run verify:artifact
npm run typecheck
npm run lint
```

## License

MIT
