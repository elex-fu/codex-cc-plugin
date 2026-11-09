# Full-access Claude execution

Use this workflow by default when the user explicitly requests Claude to perform development work and
does not state a permission restriction. Phrases such as maximum/full/unrestricted permissions are
accepted but are not required. If the user asks for read-only analysis, isolation, bounded paths,
network or command restrictions, turn/action budgets, checkpoints, or approvals, use the matching
sealed or managed workflow instead. A caller may still pair explicitly requested full access with a
per-invocation dollar ceiling.

## Call

Use `claude_execute` for short work and `claude_execute_start` for long work, monitoring, or
disconnect recovery. Both accept the following inputs.

- the complete development `task`;
- the canonical absolute `workspace_root`;
- optionally `execution_mode: "full_access"` for compatibility; omit it for the default;
- an optional model and effort level when the user requested them;
- `resume_session_id` when continuing a session bound by the Bridge to this exact workspace;
- `max_budget_usd` only when an explicit per-invocation dollar ceiling should apply.

Generate and pass a unique `idempotency_key` for each new logical invocation and retain it with
the tool arguments. The background tool requires it and the synchronous tool accepts it.
If the reply is lost, repeat the exact request and key to recover the original run. A different
task or continuation uses a new key. Treat `IDEMPOTENCY_CONFLICT` as an input mismatch and
`TASK_BUSY` or `SESSION_BUSY` as a prompt to inspect the workspace's existing runs.

Do not call `claude_setup` first and do not create a managed task. This mode deliberately bypasses
Bridge qualification reports, isolated clones, source sealing, TaskSpec path limits, command
allowlists, network denial, action/turn budgets, and any default dollar-budget cap. Claude runs directly in the
workspace with all default built-in tools, inherited host environment, user/project/local settings,
hooks, configured MCP servers, and Claude permission checks bypassed. It may modify the current
workspace and may affect external systems reachable through the current environment or configuration.

Maximum permission means the effective authority of the current operating-system user. It does not
grant root, administrator, or any credential the current process does not already possess. The
requested `workspace_root` selects the starting directory and is not a containment boundary.

## Background monitoring

1. Keep the returned `run.run_id` and canonical workspace. When the ID is lost after a restart or
   compaction, call `claude_execute_list` for the workspace. Choose only a run that the existing
   context identifies. Ask the user to choose if several runs match.
2. Poll `claude_execute_status` with `workspace_root` and `run_id`. Report the run ID and changes
   in `run.state`. Treat `run.terminal` as the completion signal. While `cleanup_pending` is true,
   keep inspecting the run before editing or launching another task in that workspace.
3. If the user asks to stop the run, call `claude_execute_cancel` and poll through terminal
   cleanup. Cancellation preserves writes already made. Review the workspace afterward.
4. Call `claude_execute_result` after the run reaches a terminal state. Read `result` for the
   outcome, usage and any error. Review the actual diff and run independent verification. The
   worker survives an MCP disconnect, so reconnection starts with lookup or polling.

## Continuation and recovery

Inspect Git HEAD, status and the actual diff before continuing, especially after interruption,
timeout or cancellation. For a completed invocation, recover its resumable `session_id` from
the result or `claude_execute_session_list`. For an interrupted first invocation, consult
`claude_execute_list`. A terminal run with `session_may_exist` can attempt to resume the
reserved session in the same canonical workspace if Claude saved it. Use the chosen
`resume_session_id` with a new invocation key. If the CLI cannot load that session, use the
reviewed workspace state to determine the next task. Resolve any ambiguity about session
ownership before launching.

The session registry stores the workspace hash, session metadata, and aggregate usage. The run
registry separately stores admission, progress and outcomes, including a bounded final response
for background and keyed synchronous calls. The task prompt travels over stdin. Bridges sharing
the same runtime state directory admit one active direct run per canonical workspace.

`max_budget_usd` is a Claude CLI ceiling for the current invocation, not a cumulative project budget
and not a sandbox. When omitted, full access retains its existing uncapped default. If the user asks
for managed turn/action budgets, approval checkpoints, or isolation, use the managed workflow instead.
When Claude returns `BUDGET_EXCEEDED`, inspect the possibly modified workspace and call
`claude_execute_session_list` before proposing a continuation. Never raise or remove the user's ceiling
automatically; a further invocation needs to stay within the user's authorized bound.

The Bridge still applies operational lifecycle controls: fixed argv without a shell wrapper, MCP
cancellation, a configured wall-time/output limit, and POSIX process-group cleanup. These controls do
not turn full access into a sandbox. A task that needs production deployment, publishing, destructive
operations, or another material external side effect still needs the user's explicit authorization for
that action; full-access selection alone does not broaden the task objective.

## Postflight

After `claude_execute` returns, inspect the actual workspace diff/status, review the files Claude
changed, and independently run proportionate verification. Claude's response is a report, not proof
that the requested behavior is correct. Do not claim candidate-only or clone-only semantics: changes,
if any, were made directly in the user's workspace. Report `session.metadata_status` when it is not
`recorded`; a completed execution with degraded recovery metadata must not be described as safely
resumable without qualification.
