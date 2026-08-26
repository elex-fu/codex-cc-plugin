# Full-access Claude execution

Use this workflow by default when the user explicitly requests Claude to perform development work and
does not state a permission restriction. Phrases such as maximum/full/unrestricted permissions are
accepted but are not required. If the user asks for read-only analysis, isolation, bounded paths,
network or command restrictions, budgets, checkpoints, or approvals, use the matching sealed or
managed workflow instead.

## Call

Call `claude_execute` with:

- the complete development `task`;
- the canonical absolute `workspace_root`;
- optionally `execution_mode: "full_access"` for compatibility; omit it for the default;
- an optional model and effort level when the user requested them.

Do not call `claude_setup` first and do not create a managed task. This mode deliberately bypasses
Bridge qualification reports, isolated clones, source sealing, TaskSpec path limits, command
allowlists, network denial, action/turn budgets, and dollar-budget caps. Claude runs directly in the
workspace with all default built-in tools, inherited host environment, user/project/local settings,
hooks, configured MCP servers, and Claude permission checks bypassed. It may modify the current
workspace and may affect external systems reachable through the current environment or configuration.

Maximum permission means the effective authority of the current operating-system user. It does not
grant root, administrator, or any credential the current process does not already possess. The
requested `workspace_root` selects the starting directory and is not a containment boundary.

The Bridge still applies operational lifecycle controls: fixed argv without a shell wrapper, MCP
cancellation, a configured wall-time/output limit, and POSIX process-group cleanup. These controls do
not turn full access into a sandbox. A task that needs production deployment, publishing, destructive
operations, or another material external side effect still needs the user's explicit authorization for
that action; full-access selection alone does not broaden the task objective.

## Postflight

After `claude_execute` returns, inspect the actual workspace diff/status, review the files Claude
changed, and independently run proportionate verification. Claude's response is a report, not proof
that the requested behavior is correct. Do not claim candidate-only or clone-only semantics: changes,
if any, were made directly in the user's workspace.
