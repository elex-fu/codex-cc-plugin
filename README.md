# claude-delegator (codex-cc-plugin)

Delegate bounded, read-only analysis from Codex CLI/Desktop to a locally installed Claude Code CLI — sealed source context, structured results, fail-closed security.

**Status:** R1 release-qualified. R2 managed development tasks (isolated clone, patch candidates, registered tests, resumable control points, repair and accept/abandon decisions) are implemented and internally verified through the M5 Codex trace; production rollout of the R2 task surface remains capability-gated.

## What it does

A stdio MCP server (JSON-RPC 2.0 / MCP 2025-06-18) that lets Codex ask Claude for a bounded second opinion over an explicit, user-approved set of sources. Claude runs as a **zero-tool subordinate reviewer**: no editing, no command execution, no web access, no session persistence.

```
Codex Host ──stdio/JSONL──▶ MCP server (mcp/server.mjs)
                              │ ① input schema validation
                              │ ② workspace authorization
                              │ ③ source sealing (path/symlink/TOCTOU checks)
                              │ ④ secret canary scan
                              │ ⑤ capsule build (domain-separated SHA-256)
                              ▼
                          claude -p one-shot process
                          (--tools '' · isolated temp cwd · minimal env
                           · empty MCP config · budget cap · TERM→KILL
                           process-group supervision)
                              │
                              ▼
                    schema-validated structured result
                    (evidence must cite real source ids + line ranges)
                    projected with result_hash → Codex
```

## Tools

| Tool | Purpose | Gate |
|---|---|---|
| `claude_setup` | Plan qualification without model use (`dry_run=true`), or run and atomically publish S0–S2 qualification (≤2 model calls). | — |
| `claude_bridge_status` | Non-sensitive queue/lifecycle snapshot (running, queued, counters). | — |
| `claude_consult` | One-shot sealed-context analysis. Profiles: `review` / `analyze` / `plan`. Models: `sonnet` / `opus` / `haiku`. Effort: `low` / `medium` / `high`. | qualification required, otherwise hidden from `tools/list` |

### Example `claude_consult` call

```json
{
  "task": "Check this cancellation state machine for race conditions",
  "workspace_root": "/Users/example/play/project",
  "profile": "review",
  "sources": [
    { "id": "process-supervisor", "kind": "file", "path": "mcp/process-supervisor.mjs" },
    { "id": "notes", "kind": "inline", "content": "cancel must not block the control lane" }
  ]
}
```

Returns `{status, request_id, session{policy:"ephemeral"}, result{summary, findings, uncertainties, recommended_actions}, usage, limits, source_policy}` — critical/high findings must carry evidence citing a supplied `source_id` and line range, or the whole call fails as `INVALID_STRUCTURED_OUTPUT`.

### Managed development tasks (R2)

When the corresponding capability is qualified, Codex can delegate bounded implementation
work in a task-specific isolated clone. Claude emits structured `TurnOutputV1` batches;
Bridge enforces paths, patch transactions, registered-command policy, budgets, checkpoints,
and evidence. The Bridge never writes the main workspace. Codex explicitly reviews the
candidate artifact and records `accept` or `abandon`.

| Tool | Purpose |
|---|---|
| `claude_task_create` / `claude_task_status` | Create and inspect a managed task |
| `claude_task_run` / `claude_task_continue` | Run turns and perform structured rework/approval |
| `claude_task_result` | Retrieve candidate patch and bound evidence |
| `claude_task_decide` / `claude_task_cancel` | Record final verdict or cancel/reap |

The first R2 release surface is `plan_only + patch_only`; `patch_test` requires an
independently qualified SandboxBackend and registered command policy.

## Security model (fail-closed, layered)

1. **Skill trigger discipline** — delegates only when the user explicitly asks for a Claude second opinion and approves the source set.
2. **Workspace policy** — request-scoped mode (default) or admin-configured roots (`ALLOWED_WORKSPACE_ROOTS`); every call is narrowed to its own canonical root.
3. **Source sealing** (`source-policy-v2`) — relative paths only; no absolute paths, `..`, symlinks, hard links, or cross-device reads; deny list (`.env*`, `*.pem`, `id_rsa`, `id_ed25519`, `*.key`, `*.p12`, `*.pfx`, `credentials.json`, `credentials.*`, `.git/objects`, `.git/config`, `.claude`, `.codex`, `.aws`, …); TOCTOU-verified bounded reads; UTF-8 text only; budgets ≤20 sources / ≤1 MB each / ≤3.5 MB total.
4. **Secret canary** — content-level scan; one secret-like source denies the entire request.
5. **Capability gate** — S0–S2 qualification reports verified through a hash chain (freshness, host/profile match) **plus live re-derived bindings** (source tree, lockfile, Claude executable identity, CLI surface, capsule schema, source policy). Re-evaluated immediately before every use; results are never cached as authorization tickets.
6. **Sub-agent confinement** — Claude spawned with `--tools ''`, empty MCP config, hooks/memory/git instructions disabled, ephemeral `mkdtemp` cwd, env whitelist (`PATH/HOME/USER/TMPDIR/LANG/TERM`), `--max-budget-usd 0.5`, 180 s timeout, POSIX process-group supervision (SIGTERM → grace → SIGKILL, group-absence proof).
7. **Stable error model** — every error code maps to exactly one `recommended_handler_action`; unknown codes fail closed to `do_not_retry`; only `QUEUE_FULL`/`QUEUE_TIMEOUT` are retryable.

Session model: `stateless-r1` — ephemeral, one supervised process per consult, bounded FIFO queue (default concurrency 1, queue 8, 30 s queue timeout), cancellation via `notifications/cancelled`.

## Trust model

This plugin implements **best-effort trusted workspace isolation** (`source-policy-v2` mode `best_effort_trusted-v1`). It is designed for workspaces the user already trusts: it seals the explicit, user-approved source set and prevents accidental over-read, but it does **not** claim strong sandboxing against a hostile workspace. Do not point `claude_consult` at untrusted directories and assume process-level confinement.

## Requirements

- Node.js ≥ 20
- POSIX platform with process-group support (macOS / darwin — the only qualified OS per S0/S3 manifests)
- [Claude Code CLI](https://claude.ai/code) installed and authenticated for non-interactive use
- Codex CLI (verified against 0.146.0-alpha.3.1; legacy surface tests cover 0.132.0) or Codex Desktop

## Installation

```sh
# 0. Install dev dependencies (eslint, typescript, @types/node)
npm install

# 1. Pack the plugin artifact and build a local marketplace
node scripts/package-plugin.mjs --pack
node scripts/build-local-marketplace.mjs

# 2. Register the marketplace and install (isolated per CODEX_HOME)
codex plugin marketplace add <marketplace-root>
codex plugin add claude-delegator@codex-cc-local

# 3. Inside Codex, run qualification once (publishes S0–S2 reports)
#    → call claude_setup with dry_run=false
```

Until `claude_setup` qualification succeeds, `claude_consult` reports `CAPABILITY_UNAVAILABLE` and is omitted from `tools/list`.

## Configuration

| Environment variable | Default | Purpose |
|---|---|---|
| `CLAUDE_EXECUTABLE` | `claude` | Path/name of the Claude CLI binary |
| `ALLOWED_WORKSPACE_ROOTS` | *(unset = request-scoped)* | `:`-delimited admin allowlist of workspace roots |
| `CODEX_CC_HOST_ID` | `local` | Host identity bound into qualification (`local` / `codex_cli` / `codex_desktop`) |
| `CODEX_CC_MAX_CONCURRENT` | `1` | Consult concurrency (1–4) |
| `CODEX_CC_MAX_QUEUE` | `8` | Queued requests (0–64) |
| `CODEX_CC_QUEUE_TIMEOUT_MS` | `30000` | Max time a request may wait in queue |
| `CODEX_CC_CONSULT_TIMEOUT_MS` | `3600000` | Claude consult deadline; maximum `3600000` (1 hour) |
| `CODEX_CC_SHUTDOWN_TIMEOUT_MS` | `15000` | Graceful shutdown deadline |
| `CODEX_CC_MAX_FRAME_BYTES` | `33554432` | JSONL transport frame limit |
| `CODEX_CC_REPORTS_ROOT` | *(auto)* | Direct S0/S1/S2 report directory override |
| `CODEX_CC_RUNTIME_PROFILE` | `stateless-r1` | Runtime profile selector |
| `CLAUDE_PLUGIN_DATA` | *(auto)* | Alternate plugin data root (conflicts with `PLUGIN_DATA` if both set) |
| `PLUGIN_DATA` / `CODEX_HOME` | `~/.codex` | Runtime qualification state root (resolved to `$CODEX_HOME/plugins/data/claude-delegator`; never inside installed plugin bytes) |

## Qualification stages

| Stage | Capability | Status |
|---|---|---|
| S0 | Offline verification base (schemas, transport, supervisor, canary) | implemented |
| S1 | `claude_setup` environment qualification (identity/auth/surface probe) | implemented |
| S2 | Ephemeral sealed consult (the runtime path above) | implemented |
| S3 | Plugin distribution (artifact, marketplace, real CLI install lifecycle) | verification automated (not a live capability gate; `claude_setup` publishes S0–S2 only) |
| R2 M0–M5 | Managed task ledger, isolated patch flow, registered tests, repair loop and real Codex trace | implemented internally; capability-gated rollout |

Host compatibility is tracked per-host in `docs/host-compat-matrix.md` — a capability qualified on one host is never inferred on another.

## Development

```sh
npm install              # install eslint, typescript, @types/node
npm test                 # unit + integration suites (node --test)
npm run test:unit        # unit only (Node 20+ compatible)
npm run test:audit       # historical P0/P1 regression audits
npm run typecheck        # tsc --noEmit (strict checkJs)
npm run lint             # local banned-pattern rules (eslint when installed, else built-in rules)
npm run verify:release   # full gate; requires real authenticated Claude + Codex and qualified S0-S2
npm run verify:artifact  # packed-artifact runtime verification
npm run verify:report -- reports/stages/S2/S2-report.json  # single report verification
npm run verify:through -- S2                             # S0→S2 chain verification
npm run test:audit:round1  # P0 regression audit (foundation)
npm run test:audit:round2  # P1 regression audit (boundaries)
```

## Project layout

```
.codex-plugin/plugin.json   plugin descriptor
.mcp.json                   MCP server registration (node mcp/server.mjs)
mcp/                        MCP server implementation (35 modules + schema/)
  server.mjs                entry: lifecycle, dispatch, consult pipeline
  capability-gate.mjs       runtime authorization (fail-closed)
  sources.mjs               sealed source resolution boundary
  runtime-adapter.mjs       one-shot Claude argv/env/cwd construction
  process-supervisor.mjs    POSIX process-group lifecycle
  request-scheduler.mjs     bounded FIFO queue + cancellation
skills/delegate-to-claude/  skill definition (trigger discipline)
qualification/stages/       S0–S3 qualification manifests
scripts/                    packaging, marketplace, verification CLIs
test/ audit/                unit + integration suites, regression audits
docs/                       deep design, audits, implementation reports
```

## License

MIT
