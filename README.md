# claude-delegator (codex-cc-plugin)

Use a locally installed Claude Code CLI from Codex for bounded analysis, restricted managed development, or direct full-access development by default.

**Status:** R1 sealed consultation is release-qualified. R2 managed development tasks (isolated clone, patch candidates, registered tests, resumable control points, repair and accept/abandon decisions) and R3 control hardening (seeded task deltas, read-only dependency/command probes, recovery and natural-host diagnostics) are implemented and capability-gated. A separate `claude_execute` path provides default full-access execution without those managed gates, with workspace-bound session continuation and an optional per-invocation cost ceiling. The Codex-side development Skill is the supported constraint-matching entry point.

## What it does

A stdio MCP server (JSON-RPC 2.0 / MCP 2025-06-18) that gives Codex three routes to a locally
installed Claude Code CLI, selected by the constraints stated in the user's request:

| User request | Route |
|---|---|
| "Use Claude to implement / fix / test this" with no stated restriction | Direct full access through `claude_execute` or `claude_execute_start` |
| Read-only analysis, review, design, or a second opinion | sealed `claude_consult` over an explicit, user-approved source set |
| Explicit isolation, candidate-only patches, bounded paths, no network / no arbitrary commands, managed turn/action budgets, checkpoints, or approval gates | managed `claude_task_*` workflow in an isolated clone |

For implementation requests, Codex uses the `develop-with-claude` Skill. With no stated permission
restriction, it uses `claude_execute` for short work and `claude_execute_start` for long work or
reconnection. Claude runs directly in the requested workspace as the current operating-system user,
with default tools and permission checks bypassed. This path may modify the
workspace and reach external systems; it is intentionally not an isolation boundary, and selecting it
by default does not broaden the user's task objective.
Its maximum authority is the effective authority of the current operating-system user.

When the user asks for isolation, candidate-only output, bounded paths, network/command restrictions,
turn/action budgets, checkpoints, or approval gates, the Skill instead uses the managed task tools. An
explicit full-access request may still add a per-invocation dollar ceiling. In managed mode Claude
works in a task-specific isolated clone and returns a reviewable candidate patch. Read-only analysis
or review is routed to sealed `claude_consult` with the approved source set, where Claude runs as a
**zero-tool subordinate reviewer**: no editing, no command execution, no web access, no session
persistence.

Sealed consult path:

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
| `claude_execute` | Run or resume direct Claude development synchronously with default tools, inherited settings, and permission checks bypassed. | no qualification gate |
| `claude_execute_start` | Admit a durable background run with an idempotency key and return its run ID. | workspace authorization required |
| `claude_execute_list` / `claude_execute_status` / `claude_execute_cancel` / `claude_execute_result` | Discover, monitor, cancel, or retrieve a direct run in its bound workspace. | workspace authorization required |
| `claude_execute_session_list` | Recover resumable full-access session metadata for one authorized canonical workspace. | no qualification gate; workspace authorization required |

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

### Full-access execution (default Claude development path)

`claude_execute` is the simple direct-execution choice. It does not call `claude_setup` and does not
use an isolated clone, sealed sources, TaskSpec path limits, registered-command policy, sandbox/network
denial, action budgets, or a default dollar-budget cap. It starts Claude in `workspace_root`, loads
user/project/local settings (including hooks and configured MCP servers), inherits the Bridge host
environment, enables all default tools, and passes both `bypassPermissions` and Claude's dangerous
permission-skip flag.

The simplest call omits `execution_mode`; supplying `"full_access"` remains supported for compatibility.
`model` defaults to `sonnet` (any alias or full model identifier ≤128 characters) and `effort` to
`high`; `effort` also accepts `low`, `medium`, `xhigh`, and `max`. `max_budget_usd` optionally sets a
Claude CLI ceiling for that invocation (`0.01–1000` USD); omitting it preserves uncapped behavior.

```json
{
  "task": "Implement the feature directly, run the relevant tests, and summarize the changes",
  "workspace_root": "/Users/example/play/project",
  "model": "opus",
  "effort": "max"
}
```

Successful calls register the returned Claude UUID against a domain-separated hash of the canonical
workspace. Continue the same project with the same workspace and `resume_session_id`:

```json
{
  "task": "Continue from the previous implementation, address the remaining test failure, and re-run the checks",
  "workspace_root": "/Users/example/play/project",
  "resume_session_id": "11111111-1111-4111-8111-111111111111",
  "max_budget_usd": 2
}
```

If Codex loses the ID after restart or context compaction, it calls
`claude_execute_session_list` with that exact `workspace_root`. The recovery index contains only the
session ID, model, timestamps, invocation count, and aggregate usage. It stores neither task/response
text nor the raw workspace path. An unregistered ID or a session bound to another workspace is
rejected before Claude starts. This binding protects continuation selection; it does not make the
full-access child a filesystem sandbox. If multiple listed sessions are plausible, Codex asks the user
to choose instead of selecting solely by recency.

If the ceiling stops Claude, the call returns `BUDGET_EXCEEDED` and records the error-result session
metadata when available. Codex must inspect the possibly modified workspace and use the session-list
tool before proposing a continuation; it never raises the ceiling automatically.

“Full access” means the credentials and effective permissions already available to the current
operating-system user; it does not elevate to root or administrator. `workspace_root` is the starting
directory, not a filesystem containment boundary. The Bridge retains queueing, MCP cancellation, the
configured wall-time/output ceilings (`CODEX_CC_EXECUTE_TIMEOUT_MS`, default 1 hour / maximum
2 hours; 8 MiB stdout, 1 MiB stderr), fixed argv without a shell wrapper, and POSIX process-group
cleanup. These are lifecycle controls, not a sandbox: a task that needs production deployment,
publishing, destructive operations, or another material external side effect still requires the
user's explicit authorization for that action. Afterward, Codex must inspect the actual workspace
diff and independently verify the result.

The response carries an explicit `session` record (`operation`, `resumable`, `metadata_status`) and
an `authority` record (`effective_identity: "current_os_user"`, `bridge_privilege_escalation: false`,
no Bridge sandbox, path, command-allowlist, network, or dollar-budget gate, plus the optional
Claude-side ceiling). `operational_limits` reports the timeout, selected cost ceiling, output byte
caps, cancellation, and process-group supervision, so callers never have to infer what was or was
not enforced.

### Background execution and recovery

Use `claude_execute_start` with the usual full-access inputs and an `idempotency_key` when work
must survive a client disconnect. Keep the returned `run.run_id` with the canonical workspace.
Replaying identical arguments and the key returns the original run. A new continuation uses a
new key. Synchronous calls can opt into the same replay behavior.

The Bridge persists a run, its reserved Claude session, and the Git HEAD when available before
starting work. Bridges sharing the plugin data directory admit one active direct run per canonical
workspace. After reconnecting, use `claude_execute_list` or `claude_execute_status` to recover
state, `claude_execute_cancel` to request cancellation, and `claude_execute_result` to retrieve
the outcome. Wait for `run.terminal` and inspect Git status and diff before continuing a failed,
cancelled, or interrupted run. When `session_may_exist` is true, the reserved ID can be passed as
`resume_session_id` in this workspace. Claude may require a fresh session if it exited before
saving history.

Run records in `full-access-runs/` include bounded final responses for background and keyed
synchronous calls. The session registry continues to contain metadata only. Prompts travel over
stdin and the detached worker uses the configured Claude Code CLI and its existing settings.

### Managed development tasks (R2)

When the corresponding capability is qualified, Codex can delegate bounded implementation
work in a task-specific isolated clone. Claude emits structured `TurnOutputV1` batches;
Bridge enforces paths, patch transactions, registered-command policy, budgets, checkpoints,
and evidence. The Bridge never writes the main workspace. Codex explicitly reviews the
candidate artifact and records `accept` or `abandon`.

| Tool | Purpose |
|---|---|
| `claude_task_create` / `claude_task_status` | Create and inspect a managed task |
| `claude_task_list` | Find resumable task metadata for one canonical workspace |
| `claude_task_run` / `claude_task_continue` | Run turns and perform structured rework/approval |
| `claude_task_result` | Retrieve candidate patch and bound evidence |
| `claude_task_decide` / `claude_task_cancel` | Record final verdict or cancel/reap |

The `claude_task_*` tools appear in `tools/list` only when the `node:sqlite` task ledger is
supported (Node ≥ 22.5); task model turns additionally require current S0–S2 qualification.

The first R2 release surface is `plan_only + patch_only`; `patch_test` requires an
independently qualified SandboxBackend and registered command policy.

Use the restricted managed path when the user's Claude development request asks for isolation,
candidate-only changes, bounded paths, command/network controls, budgets, checkpoints, or approvals.
The Skill constructs a bounded TaskSpec, runs Claude through the task state machine, handles control
points and feedback, reviews the actual candidate patch, and requires Codex-side verification before
accepting the candidate. It does not modify the main workspace through the Bridge.

### Managed development example

An explicit request such as:

> Use Claude in an isolated clone to fix the login-cache race and return a candidate patch; do not
> write the current workspace or use the network, and let Codex verify the result.

causes the `develop-with-claude` Skill to:

1. Inspect the canonical workspace, 40-character `HEAD`, branch, dirty files, readiness gates, and
   `.codex/claude-tasks.json` command policy.
2. Check `claude_task_list` for an existing task, then construct a bounded TaskSpec with minimal
   `read_paths`, `allowed_paths`, acceptance criteria, command IDs, and a task-sized budget.
3. Create and run the task until it is ready for review or reaches a control point. Claude reads and
   writes only its isolated clone; the Bridge never writes the main checkout.
4. Fetch `claude_task_result`, verify the actual patch, changed-file manifest, checkpoint, hashes,
   and evidence, and use structured `request_changes` feedback when a criterion is incomplete.
5. Apply the candidate in a fresh verification clone with `git apply --check`, run the required
   checks, re-check the user's `HEAD` and touched files, then apply and re-test in the current
   workspace. Only after that does Codex call `claude_task_decide(accept)`.

The packaged Codex-side `mcp/candidate-verifier.mjs` helper can perform the independent clone/apply
probe and read-only `TARGET_DIVERGED` preflight; it never writes the main workspace.

The packaged artifact runtime is also exercised end-to-end: a hermetic fixture drives
`claude_task_create → claude_task_run → claude_task_result`, Codex independently applies and retests the
candidate in a fresh clone, then records `claude_task_decide(accept)` while the source workspace remains
unchanged.

`mcp/seeded-baseline.mjs` adds the conservative dirty-baseline boundary: hash-bound seed patches
are applied only in an external `--no-local` clone, with seeded tree/snapshot hashes and a final
HEAD/dirty-state recheck. `mcp/turn-runner.mjs` now emits a hash-bound seeded-to-final task-delta
artifact, and `claude_task_result`/`claude_task_decide` verify and bind it; arbitrary current dirty
diffs still remain conservative and are not implicitly converted into seeds.

The core path starts from a clean committed base and normally uses `patch_only`; a seed is allowed
only when the user has explicitly approved the exact patch bytes and matching `sha256:` artifact
hash. An inline seed is a task-scoped, hash-bound artifact—not permission to absorb whatever is
currently in `git diff`. If the exact approved patch/hash is unavailable, the task stops for
clarification.

`task_delta` is not a shortcut for an arbitrary dirty workspace. Codex may use it only after every
approved seed artifact hash, ordered seed set, seeded tree, and seeded snapshot match the target
workspace. Matching filenames or overlapping paths are insufficient; on any mismatch, use the
cumulative candidate patch against a clean base or stop with `TARGET_DIVERGED`.

### Baseline and test provenance

| Situation | Safe behavior |
|---|---|
| Clean base | Prefer `patch_only`; Codex owns final checks. Use `patch_test` only when all independent gates are current. |
| Dirty overlap with `read_paths` or `allowed_paths` | Stop and ask for a stable baseline. Never stash, reset, overwrite, or auto-convert the dirty diff into a seed. |
| Explicit inline seed | Require user approval of the exact patch bytes and `sha256:` hash before creating the task. |
| Seeded candidate | Use `task_delta` only after the complete seed chain matches; otherwise use the cumulative patch on a clean base or stop. |

Report test provenance separately:

- **Claude-tested** means the latest candidate checkpoint contains bound `patch_test` command evidence,
  including the registered command, exit code, and executable/sandbox identity. A command policy entry
  or Claude's prose is not test evidence.
- **Codex-tested** means Codex ran the required checks in an independent verification clone and again
  in the actual workspace after integration. Candidate acceptance is not integration or final testing.
- A `patch_only` candidate is never Claude-tested; tell the user that Codex still owes independent
  verification.

For Host acceptance, `scripts/trace-codex-natural-trigger.mjs` sends only a natural-language request
and never injects MCP tool steps or a TaskSpec. Without direct Skill-selection events from a separate
Codex Host it emits `manual_required`; it never treats source/cache presence as proof of natural triggering.
The optional `--codex` argument overrides `CODEX_EXECUTABLE`; when neither is set, the harness resolves
`codex` from the effective PATH and still records the resolved host binary in the evidence.
On Codex CLI `0.146.0-alpha.9.2`, `--probe-only` additionally queries the app-server
`skills/list` surface and records the enabled `claude-delegator:develop-with-claude` path as
host-visible evidence. For a stronger live trace, `--app-server-live` sends the same plain text through
`thread/start` + `turn/start` and records `item/started`/`item/completed` events, including any nested
Host-selected Skill item and managed MCP calls. Host visibility is still not Skill selection, so both
live modes remain `manual_required` until direct Skill-selection evidence and the complete managed flow
are observed.

For an isolated app-server run, add `--prepare-qualification`; optionally pass `--model <id>` to pin the
Codex model and `--service-tier default|priority` to distinguish normal versus priority service while diagnosing
model-discovery failures. The harness then performs an explicit, disposable
S0–S2 plus sandbox preflight against the installed plugin cache before starting the natural turn; it records
the generation/report hashes and still requires the Host to emit direct Skill evidence.
This avoids conflating an empty or stale temporary qualification root with a Host-trigger failure. The
Codex Desktop app may use its user plugin-data root instead of the caller's environment overrides, so
the installed cache and user-data qualification bindings must be refreshed together after a plugin update.

When app-server stderr shows a remote model/plugin refresh failure, the harness records
`HOST_REMOTE_DEPENDENCY_UNAVAILABLE` instead of treating the missing Skill event as a negative trigger result.
The app-server trace harness also answers only the plugin's own empty-form MCP approval elicitation;
it records each scoped response and leaves any other elicitation unanswered. This is test-harness plumbing,
not a production approval bypass, and it does not count as direct Skill-selection evidence.

Acceptance records a reviewed artifact; it is not a commit, push, or proof that the main workspace
was changed. Codex does not commit or push unless the user separately requests it.

### Profiles, command policy, and recovery

`claude_setup` reports a `managed_development` readiness object before model work. The profiles
are deliberately independent:

| Profile | Use | Minimum gates |
|---|---|---|
| `plan_only` | Produce a bounded plan without a source patch | task ledger + current S0–S2 model qualification |
| `patch_only` | Produce a candidate patch; Codex runs final checks | same as `plan_only` |
| `patch_test` | Produce a candidate and run registered checks in the clone | `patch_only` + qualified SandboxBackend + command policy/executable |

If `patch_test` is unavailable, the Skill may narrow the task to `patch_only` and must say that
Claude did not run the final test command. It must never bypass a missing qualification, sandbox,
command-policy, or executable-identity gate. Managed tasks require Node `22.5.0+` for
`node:sqlite`; the R1 consult path retains the package's Node `>=20` floor.

The core release path prefers a clean committed base with `patch_only`; `patch_test` is an optional
qualified enhancement, not a reason to proceed on a dirty overlap or to treat diagnostics as
authorization.

The command policy is a committed `.codex/claude-tasks.json` file. TaskSpecs may reference only
its registered command IDs; argv, working directory, environment, network (`deny`), timeouts, and
writable paths come from the frozen definition, not from Claude. A minimal shape is:

At task creation the fixed-PATH executable is also bound by realpath, content hash, and size,
plus a deterministic `qualification_id` (`sha256:`) derived from the command name and those
fixed-PATH observations. The ID is a read-only identity record, not a claim that the command was executed;
missing or drifted binaries fail closed before a command turn. The runner rechecks that identity
at the final spawn boundary, and rechecks SandboxBackend qualification for every registered command;
non-macOS or live Seatbelt-unavailable hosts always narrow to `patch_only`. Managed tasks never install
dependencies or use network access to make a command available.

Task creation also writes read-only setup diagnostics: `artifacts/dependency-snapshot.json` from
the isolated clone and `artifacts/project-command-probe.json` from the canonical project policy.
The dependency snapshot considers only explicitly allowlisted
manifest/lockfile basenames (and caller-selected relative paths), bounds file
count, bytes, and path depth, and rejects symlinks, hardlinks, and special
files. It records relative paths, sizes, a stable content `snapshot_hash`, and
`qualification_id`; no dependency tree is installed, copied, or executed. A
missing or rejected input is recorded as unavailable/rejected rather than
reported as dependency readiness.

The project command probe is equally read-only: it validates the bounded
`.codex/claude-tasks.json` path, resolves registered executables through the
fixed PATH, and records only policy/qualification hashes, command IDs, and
sanitized availability. It never runs policy argv, installs packages, opens
the network, or changes task/profile gates. `claude_setup` accepts an optional
`workspace_root` and returns the same bounded result under
`managed_development.project_command_policy` with `diagnostic_only: true`.
The root is checked by the existing workspace authorization policy first; an
unauthorized, missing, or malformed policy is reported as a sanitized
`rejected`/`unavailable` diagnostic and does not fail setup or make a create/run
profile appear ready. No argv is executed and no permission is expanded. Full
dependency projection and cross-platform sandbox backends remain follow-up
work.

```json
{
  "schema_version": 1,
  "commands": {
    "unit": {
      "argv": ["npm", "test"],
      "cwd": ".",
      "network": "deny",
      "writable_paths": []
    }
  }
}
```

If a task ID is lost after a restart or context compaction, call `claude_task_list` with the
canonical `workspace_root`, select a resumable state, then call `claude_task_status` before
resuming. Listing returns metadata only; candidate content is fetched from `claude_task_result`
at an `awaiting_review` checkpoint.

Do not start a task when a file Claude may touch has uncommitted changes. Unrelated dirty files
are allowed only when there is no path overlap. Never auto-stash, reset, commit, or turn the
current dirty diff into an implicit seed patch. A changed `HEAD` or touched file before integration
is `TARGET_DIVERGED` and requires a new decision rather than an automatic merge.

## Security model

The fail-closed layers below apply to sealed consultation and, where stated, managed development.
They deliberately do **not** describe `claude_execute`. Full access is the default Claude-development
trust mode when the user states no restriction: no Bridge filesystem sandbox, path scope, command allowlist, network restriction, secret filter,
qualification report, or default cost budget is asserted. A caller may opt into a Claude CLI
per-invocation ceiling, but it is not a cumulative project budget or isolation boundary. The workspace authorization policy still validates
the requested starting directory, but the Claude child has the same effective reach as the current OS
user. Use it only for trusted workspaces and explicitly authorized tasks.

### Sealed and managed modes (fail-closed, layered)

1. **Skill trigger discipline** — delegates only when the user explicitly asks for Claude analysis or development and approves the bounded source/task context.
2. **Workspace policy** — request-scoped mode (default) or admin-configured roots (`ALLOWED_WORKSPACE_ROOTS`); every call is narrowed to its own canonical root.
3. **Source sealing** (`source-policy-v2`) — relative paths only; no absolute paths, `..`, symlinks, hard links, or cross-device reads; deny list (`.env*`, `*.pem`, `id_rsa`, `id_ed25519`, `*.key`, `*.p12`, `*.pfx`, `credentials.json`, `credentials.*`, `.git/objects`, `.git/config`, `.claude`, `.codex`, `.aws`, …); TOCTOU-verified bounded reads; UTF-8 text only; budgets ≤20 sources / ≤1 MB each / ≤3.5 MB total.
4. **Secret canary** — content-level scan; one secret-like source denies the entire request.
5. **Capability gate** — S0–S2 qualification reports verified through a hash chain (freshness, host/profile match) **plus live re-derived bindings** (source tree, lockfile, Claude executable identity, CLI surface, capsule schema, source policy). Re-evaluated immediately before every use; results are never cached as authorization tickets.
6. **Sub-agent confinement** — Claude spawned with `--tools ''`, `--permission-mode dontAsk`, empty MCP config (`--strict-mcp-config`), hooks/memory/git instructions disabled, user-only setting sources, ephemeral `mkdtemp` cwd, env whitelist (`PATH/HOME/USER/TMPDIR/LANG/TERM`), `--max-budget-usd 0.5`, `--no-session-persistence`, the configured consult deadline (`CODEX_CC_CONSULT_TIMEOUT_MS`, default and maximum 1 hour), POSIX process-group supervision (SIGTERM → grace → SIGKILL, group-absence proof).
7. **Stable error model** — every error code maps to exactly one `recommended_handler_action`; unknown codes fail closed to `do_not_retry`; only `QUEUE_FULL`/`QUEUE_TIMEOUT` are retryable.

Sealed consultation remains `stateless-r1`. Full-access execution keeps session metadata and
durable run state and launches one supervised Claude process per invocation.
Requests use a bounded FIFO queue (default concurrency 1, queue 8, 30 s queue timeout) with
cancellation via `notifications/cancelled`. A separate control-lane scheduler keeps
`claude_execute_session_list`, background run controls, `claude_task_status` / `claude_task_list` / `claude_task_result` /
`claude_task_cancel` / `claude_task_continue` (and `claude_bridge_status`) responsive while a long
turn occupies the execution lane.

## Trust model

This plugin implements **best-effort trusted workspace isolation** (`source-policy-v2` mode `best_effort_trusted-v1`). It is designed for workspaces the user already trusts: it seals the explicit, user-approved source set and prevents accidental over-read, but it does **not** claim strong sandboxing against a hostile workspace. Do not point `claude_consult` at untrusted directories and assume process-level confinement.

## Requirements

- Node.js ≥ 20
- Node.js ≥ 22.5.0 is required for managed development tasks (`node:sqlite`); Node 20 remains sufficient for R1 consult.
- POSIX platform with process-group support (macOS/darwin and Linux are qualified for S0–S3;
  registered command execution through `patch_test` remains macOS Seatbelt-only)
- [Claude Code CLI](https://claude.ai/code) installed and authenticated for non-interactive use
- Codex CLI (verified against 0.146.0-alpha.9.2; legacy surface tests cover 0.132.0) or Codex Desktop

## Installation

```sh
# 0. Install dev dependencies (eslint, typescript, @types/node)
npm install

# 1. Pack the plugin artifact and build a local marketplace
node scripts/package-plugin.mjs --pack
node scripts/build-local-marketplace.mjs   # writes .tmp/local-marketplace/marketplace

# 2. Register the marketplace and install (isolated per CODEX_HOME)
codex plugin marketplace add .tmp/local-marketplace/marketplace
codex plugin add claude-delegator@codex-cc-local

# 3. Inside Codex, run qualification once (publishes S0–S2 reports)
#    → call claude_setup with dry_run=false
```

Until `claude_setup` qualification succeeds, `claude_consult` reports `CAPABILITY_UNAVAILABLE` and is omitted from `tools/list`.
If setup itself fails, the single-level error envelope includes a bounded `reason_code` such as
`QUALIFICATION_FAILED`, `BINDING_UNAVAILABLE`, `S1_CANARY_FAILED`, or `REPORT_INVALID`; raw paths,
stderr, and provider details are never returned, and no failed setup is treated as authorization.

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
| `CODEX_CC_EXECUTE_TIMEOUT_MS` | `3600000` | Full-access execution deadline; maximum `7200000` (2 hours) |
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
| R3 | Skill-orchestrated routing, seeded task deltas, read-only dependency/command probes, natural Host-trigger trace harness | implemented; direct Host Skill-selection acceptance evidence remains `manual_required` |
| R4 M0 | Workspace-bound full-access session discovery/continuation and optional invocation budget | implemented; real Desktop continuation acceptance remains pending |
| R4 M2 | Durable direct runs, cross-process admission, idempotent start and background controls | implemented |

Host compatibility is tracked per-host in `docs/host-compat-matrix.md` — a capability qualified on one host is never inferred on another.

## Development

```sh
npm install              # install eslint, typescript, @types/node
npm test                 # unit + integration suites (node --test, bounded concurrency=4)
npm run test:unit        # unit only (Node 20+ compatible, bounded concurrency=4)
npm run test:core        # fast core lane: Skill/readiness, task ledger/tools, artifact flow, candidate boundary
npm run test:audit       # historical P0/P1 regression audits
npm run typecheck        # tsc --noEmit (strict checkJs)
npm run lint             # local banned-pattern rules (eslint when installed, else built-in rules)
npm run verify:release   # full gate; requires real authenticated Claude + Codex and qualified S0-S2
npm run verify:artifact  # packed-artifact runtime verification
npm run verify:report -- reports/stages/S2/S2-report.json  # single report verification
npm run verify:through -- S2                             # S0→S2 chain verification
npm run test:audit:round1  # P0 regression audit (foundation)
npm run test:audit:round2  # P1 regression audit (boundaries)

# Optional real-Claude managed-development canary (bounded, writes only /tmp evidence)
node scripts/canary-managed-task.mjs --scenario medium-project --segment-turns 4 --max-segments 12
```

## Project layout

```
.codex-plugin/plugin.json   plugin descriptor
.mcp.json                   MCP server registration (node mcp/server.mjs)
mcp/                        MCP server implementation and Codex-side helpers
  schema/                   consult/result/error/task-protocol schemas (advertised = enforced SSOT)
  server.mjs                entry: lifecycle, dispatch, consult pipeline
  candidate-verifier.mjs    Codex-side independent candidate/apply and drift checks
  seeded-baseline.mjs       hash-bound seeded snapshot boundary for dirty-base follow-up
  dependency-snapshot.mjs   bounded read-only manifest/lockfile snapshot boundary
  project-command-probe.mjs bounded read-only command-policy/executable probe
  capability-gate.mjs       runtime authorization (fail-closed)
  sources.mjs               sealed source resolution boundary
  runtime-adapter.mjs       one-shot sealed Claude argv/env/cwd construction
  full-access-runtime.mjs   default direct Claude execution with permission bypass
  full-access-session-store.mjs privacy-minimal workspace-bound continuation registry
  process-supervisor.mjs    POSIX process-group lifecycle
  request-scheduler.mjs     bounded FIFO queue + cancellation
skills/delegate-to-claude/   skill definition for sealed read-only consult (trigger discipline)
skills/develop-with-claude/  Codex skill for Claude development orchestration (mode routing + managed flow)
  references/full-access.md  full-access workflow details and postflight duties
qualification/stages/       S0–S3 qualification manifests
scripts/                    packaging, marketplace, verification CLIs
  trace-codex-natural-trigger.mjs  fail-closed natural Host Skill acceptance harness
test/ audit/                unit + integration suites, regression audits
docs/                       deep design, audits, implementation reports
```

## License

MIT
