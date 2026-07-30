# Host Compatibility Matrix

- Date: 2026-07-27
- Source of truth: `mcp/host-compat-matrix.mjs` (machine-readable), this file (human-readable)
- Rule (V-S3-05): **a capability qualified on one Host must NOT be inferred on
  another Host.** Each row below carries its own independently-observed status.

## Legend

| Status | Meaning |
|---|---|
| `qualified` | observed working on this Host via stage report |
| `provisional` | low-budget canary passed; hostile/defense cases pending |
| `unsupported` | Host adapter not present or protocol mismatch |
| `blocked` | probe failed or a hard gate (e.g. HG-CLAW) not satisfied |
| `untested` | no probe run yet |

## Matrix (as of 2026-07-27, Codex Host = local macOS dev box)

| Host | discovery | result_encoding | startup | cancel | shutdown |
|---|---|---|---|---|---|
| codex_cli | qualified (0.146.0) | qualified (0.146.0) | qualified (0.146.0) | untested | untested |
| codex_desktop | untested | untested | untested | untested | untested |
| claw | blocked_on_HG-CLAW | blocked_on_HG-CLAW | blocked_on_HG-CLAW | blocked_on_HG-CLAW | blocked_on_HG-CLAW |

The Codex CLI qualifications above were observed through a new-task
install → `claude_setup` → `claude_consult` lifecycle using Claude Code
2.1.216. Cancellation and shutdown remain unqualified because this run did not
exercise an in-flight cancellation or Host termination.

## Capability definitions

- **discovery** — plugin discoverable + MCP server starts (`initialize` → `tools/list`).
- **result_encoding** — structured result + canonical-JSON-text fallback both preserved (ADR-016).
- **startup** — full stdio MCP lifecycle produces a `completed` consult result.
- **cancel** — request handle maps to a cancellation notification; control lane not blocked by active call.
- **shutdown** — host disconnect / timeout / cancel reaps the whole process group (no detached worker).

## How to update

1. Run the relevant stage verification (`scripts/verify-s2.mjs`, S1 probe, etc.) on the target Host.
2. Set the row cell to the report status in `mcp/host-compat-matrix.mjs` via `setStatus`.
3. Never copy a `qualified` cell from one Host row to another — re-probe.
