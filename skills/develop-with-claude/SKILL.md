---
name: develop-with-claude
description: Use Claude for explicitly requested development and manage existing Claude development runs. Default to direct full-access execution, with read-only or managed isolation when the user's constraints require it.
---

# develop-with-claude

Use this skill when the user explicitly asks Codex to use Claude for coding, fixing, testing, or
implementation work, including refactors and continuation. Codex remains the coordinator and final
decision maker. Use direct full-access execution by default, or match a restricted workflow to
constraints stated in the user's request using the rules below.

## When to use

Trigger this skill only when all of these hold:

- The user explicitly asks for Claude development or to manage an existing authorized Claude run.
- The request has an implementation, bug-fix, refactor, test, or continuation goal, or refers to an existing Claude development run to monitor or cancel.
- A trusted canonical workspace can be identified.
- The user has authorized sending the task context to Claude's model provider.

Examples:

- "使用 Claude 修复这个测试失败并补充回归测试。"
- "让 Claude 实现这个接口，Codex 最后检查并集成。"
- "让 Claude 用最大权限直接在这个工作区完成开发并运行测试。"
- "让 Claude 在隔离副本中生成候选补丁，不要直接修改当前工作区。"
- "继续上次 Claude 的实现任务。"

## Execution mode selection

Use `full_access` by default whenever the user explicitly requests Claude development and does not
state a permission restriction. Do not require the user to say maximum, full, unrestricted, direct,
permission bypass, or `execution_mode`; the absence of a requested restriction selects full access.

Match explicit restrictions in the user's description before choosing a tool:

- For read-only analysis, review, design, explanation, or a second opinion with no implementation,
  use `delegate-to-claude` and `claude_consult` with only the approved sources.
- For isolated or sandboxed development, candidate-patch-only work, no direct workspace writes,
  bounded read/write paths, no network, no arbitrary shell commands, turn/action budgets,
  checkpoints, or approval gates, use the managed workflow below and encode the requested limits in
  the TaskSpec. An explicitly requested full-access run may use `max_budget_usd` as a per-invocation
  dollar ceiling without becoming managed or isolated.
- Otherwise use the full-access workflow. If requested restrictions conflict, honor the stricter stated
  restriction; never silently widen it merely because full access is the default.

### Full-access mode (default)

Read [references/full-access.md](references/full-access.md) for synchronous execution, background
monitoring, cancellation, and recovery. Use `claude_execute_start` for long tasks or work that must
survive a disconnect. Maximum permission is the current operating-system user's effective authority, not
privilege escalation, and the default does not expand the user's task objective or authorize
unrelated external actions.

### Managed mode (when restrictions require it)

Use `claude_setup` and the `claude_task_*` state machine described below. Claude works in a
Bridge-owned isolated clone, returns a reviewable candidate, and does not write the host workspace.
Qualification, TaskSpec scope, budgets, command policy, sandbox, checkpoints, and independent Codex
integration remain authoritative.

## When NOT to use

Do not trigger this skill for:

- A normal coding request that does not mention Claude; Codex handles it directly.
- A read-only second opinion or design review; use `delegate-to-claude` and `claude_consult`.
- Deployment, publishing, production data, credentials, or destructive external operations that the
  user did not explicitly authorize as part of the task.
- A vague request whose objective or workspace cannot be identified.
- A request whose stated restriction cannot be represented by sealed consultation or the managed
  workflow; explain the unsupported constraint instead of silently falling back to full access.

Do not silently commit, stash, reset, push, widen paths, or change the user's workspace while
preparing or integrating a candidate.

## Managed-mode readiness and profile selection

Before creating a task, call `claude_setup` with `dry_run=true` (its read-only readiness path)
when the current readiness is unknown or stale. Once the canonical workspace root is known, pass it as
`workspace_root` so setup can return the diagnostic-only `managed_development.project_command_policy`
projection. Inspect the returned `managed_development` gates and report the Node runtime, ledger, model
qualification, sandbox, and command-policy state. A `qualified`, `unavailable`, or `rejected` project-policy
projection is diagnostic evidence only; it never widens or narrows a profile by itself. Managed tasks need
Node `22.5.0+` (for `node:sqlite`); R1 consult can still run on the package's Node `>=20` floor.

Choose the narrowest usable profile:

- `patch_test` only when the sandbox qualification, model qualification, ledger, and every
  registered command are available. Claude's test evidence must be bound to the final checkpoint.
- `patch_only` when Claude can produce a candidate but cannot safely run the registered tests.
  Tell the user that Claude did not run the final test command; Codex must run it independently.
- `plan_only` only for a planning candidate with no source patch.

For the core release path, prefer a clean committed base with `patch_only`: it gives Claude a
stable revision while leaving final test authority with Codex. Use `patch_test` only as an explicit
qualified enhancement, and explain the downgrade when any gate is unavailable. A visible command
policy or a `qualified`-looking diagnostic is not permission to run it.

Never treat a visible task tool as proof that its requested profile is ready. If readiness is
missing, stop with the reported reason or choose a strictly narrower profile; do not bypass a
qualification, sandbox, command-policy, or executable-identity gate.

## Managed-mode tool sequence

Use these MCP tools as the authoritative task state machine:

1. `claude_setup` with its read-only readiness path and the canonical `workspace_root` when task capability is unknown or stale.
2. `claude_task_list` to find a resumable task for the current workspace before creating a new one.
3. `claude_task_create` with a complete, bounded TaskSpec.
4. `claude_task_run` until `awaiting_review`, `blocked`, `failed`, or `interrupted`.
5. `claude_task_status` while reporting progress and before each control decision.
6. `claude_task_result` to fetch and inspect the actual candidate patch and evidence.
7. `claude_task_continue` for explicit feedback, approval, scope, budget, resume, or retry decisions.
8. `claude_task_decide` only after the candidate has been independently reviewed and integrated successfully,
   or to record an explicit abandon decision.
9. `claude_task_cancel` when the user cancels or the task cannot be safely continued.

The Bridge must remain the authority for checkpoint, action, patch, command, and evidence validation.
Never infer success from Claude prose alone.

## Preflight

Before creating a task:

1. Inspect the canonical workspace root, current HEAD, branch, and `git status --short`.
2. Check the candidate `read_paths` and `allowed_paths` for uncommitted changes. If a path Claude
   may touch is dirty, stop by default and ask the user to establish a clean stable baseline.
   Unrelated dirty files may remain untouched only when there is no path overlap. Do not
   automatically stash, reset, or convert the current diff into a seed patch.
3. Check managed-development readiness: ledger/runtime, Claude qualification, requested profile,
   sandbox qualification, and `.codex/claude-tasks.json`. Use `project_command_policy.commands` as a
   bounded diagnostic, then confirm every requested `command_id` is registered and its executable can be
   resolved by the frozen command policy; the task-creation gate remains authoritative.
4. Select the profile using the readiness rules above and explain any `patch_test` → `patch_only`
   downgrade before model work begins.
5. Choose a full 40-character `base_revision` and do not create a task from an implicit dirty HEAD.

## TaskSpec construction

Codex must construct a complete TaskSpec rather than asking Claude to choose its own scope:

- `task_key`: short stable slug for this objective and baseline.
- `workspace_root`: the canonical workspace root.
- `base_revision`: the inspected 40-character HEAD revision.
- `objective`: one main behavior goal with explicit non-goals.
- `profile`: `patch_test` when qualified, otherwise `patch_only`.
- `read_paths`: the smallest set covering implementation, callers, configuration, and tests.
- `allowed_paths`: the smallest set Claude may modify.
- `acceptance_criteria`: one to five machine-checkable criteria.
- `command_ids`: only commands already frozen by `.codex/claude-tasks.json`.
- `budgets`: choose a bounded task-sized budget; do not use protocol maximums by default.
- `depends_on`: use only for explicit accepted upstream artifacts.
- `seed_patches`: use only when the user has explicitly approved the exact patch bytes and their
  `sha256:` artifact hash. An inline seed is a hash-bound, task-scoped artifact—not a request to
  read the current dirty diff. Never generate a seed automatically from `git diff`, filenames,
  or matching paths; if the exact approved patch/hash is unavailable, stop and ask.

Recommended starting budgets:

| Size | Files | Turns | Actions | Wall time | Cost |
|---|---:|---:|---:|---:|---:|
| small | 1–3 | 16 | 40 | 10 minutes | 1 USD |
| medium | 4–8 | 40 | 120 | 30 minutes | 4 USD |
| large bounded | 9–16 | 100 | 300 | 60 minutes | 10 USD |

Split larger work into multiple tasks instead of immediately selecting the 1000-turn ceiling.

## Run and control decisions

Use this decision table:

| State or outcome | Action |
|---|---|
| `created` | Run the task. |
| `running` | Run another bounded turn window; report usage and phase. |
| `awaiting_review` | Fetch result and inspect the actual patch. |
| `TEST_MODIFICATION_APPROVAL_REQUIRED` | Approve only when the user's request clearly includes the test change; otherwise ask. |
| `SCOPE_APPROVAL_REQUIRED` | Never widen automatically; review the requested paths and ask when needed. |
| `BUDGET_EXHAUSTED` | Revise only when progress is clear and the user-approved budget allows it. |
| `VERSION_DRIFT` | Requalify or explicitly rebind the changed executable/policy; never bypass. |
| `MODEL_STUCK` | Send one concrete correction; repeated failure means abandon or recreate. |
| `interrupted` | Resume only after status and Bridge residual-process evidence allow it. |
| retryable `failed` | Retry at most once, then recreate or stop. |
| `cancelled`, `accepted`, `abandoned` | Terminal; do not run again. |

Keep each `claude_task_run` window bounded so the control lane remains responsive. Before every
control decision, call `claude_task_status` and bind the decision to its current checkpoint. A
`request_changes` or approval action must name the exact reason and never widen paths implicitly.

Every `request_changes` feedback item should identify the failure and bind available evidence:

```json
{
  "id": "FB-1",
  "type": "review_finding",
  "summary": "The concurrent invalidation path is not covered.",
  "artifact_hash": "sha256:..."
}
```

## Candidate review

After `claude_task_result`:

1. Confirm the task is `awaiting_review` and the checkpoint is consistent.
2. Verify task/spec/base revision and the candidate artifact hash (`patch_hash` for patch profiles,
   `journal_hash` for `plan_only`), plus the changed-file manifest when a patch exists.
3. Read the actual patch; do not accept the summary as proof.
4. Confirm every changed path is allowed and the patch has no unrelated or debug changes.
5. Confirm acceptance coverage and evidence refer to the latest candidate checkpoint.
6. For `patch_test`, confirm recorded commands, exit codes, and test evidence are from the latest
   candidate checkpoint; for `patch_only`, record that Codex still owes independent verification.
7. Review test records, known risks, cost, turns, wall time, and the changed-file manifest.
8. If the result includes a seeded-task delta, verify `seed_set_hash`, seeded/final tree and
   snapshot identities, `task_delta_hash`, and `task_delta_binding_hash` in addition to the
   cumulative `patch_hash`. The cumulative patch is the default for a clean base clone. The
   `task_delta` may be used only when the target workspace is independently proven to contain the
   complete exact seed chain: every approved artifact hash, ordered seed set, seeded tree, and
   seeded snapshot must match. A filename or partial dirty-state match is insufficient; on any
   mismatch, use the cumulative patch on a clean base or stop with `TARGET_DIVERGED`.
9. Use `request_changes` with structured feedback when any criterion or review concern is unresolved.

### Test provenance

Keep test provenance explicit in every review and final report:

| Label | Meaning | Do not infer it from |
|---|---|---|
| `Claude-tested` | The latest candidate checkpoint contains accepted `patch_test` command evidence, including the registered command, exit code, and bound executable/sandbox identity. | A `patch_only` run, a command listed in policy, or Claude's prose. |
| `Codex-tested` | Codex independently ran the required checks in a fresh verification clone and again in the actual workspace after integration. | Candidate generation, `claude_task_decide(accept)`, or a stale prior checkpoint. |

`patch_only` candidates are never `Claude-tested`; report that Codex still owes independent
verification. A candidate can be accepted as an artifact before it is integrated, but acceptance
does not make it `Codex-tested` and does not imply that the workspace changed.

## Independent verification and integration

`claude_task_decide(accept)` means that Codex accepted the candidate artifact; it does not mean the
Bridge changed the host checkout. To complete the user's development task, Codex must:

1. Apply the candidate in a fresh verification clone at the candidate's `base_revision`.
2. Run `git apply --check` before applying it.
3. Run the required tests, lint, or typecheck in that verification clone.
4. Re-check the current host HEAD and every touched file immediately before integration. A dirty
   touched file or changed HEAD is a `TARGET_DIVERGED` stop; do not auto-merge, stash, or overwrite
   user work.
5. For an explicitly accepted seed chain, verify the current workspace's seed state against every
   bound artifact hash, seed-set ordering, seeded tree, and seeded snapshot before using `task_delta`;
   otherwise apply the cumulative candidate patch to the clean base. Never infer seed equivalence
   from matching filenames, partial dirty status, or overlapping paths alone.
6. Apply the reviewed candidate using Codex's own controlled workspace editing capability.
7. Run the required checks again in the actual workspace.
8. Only after the actual workspace passes, call `claude_task_decide` with `accept`, the exact
   checkpoint and candidate artifact hash, and (when present) the exact `candidate_delta_hash`.
   Acceptance is not integration and never implies a commit.
9. If integration or final verification fails, send structured feedback to the same task or abandon it.

When the packaged Codex-side helper is available, `mcp/candidate-verifier.mjs` provides the
read-only `captureTargetBaseline`/`inspectTargetForIntegration` checks and an independent
`verifyCandidatePatch` clone/apply probe. It is an integration aid for Codex only; the Bridge
never invokes it against or writes the main workspace.

In managed mode: Never ask the Bridge to write the main workspace. In full-access mode, direct
workspace writes are the default behavior for Claude development. Never commit or push unless the
user separately requests it as part of the task.

For a full-access follow-up, recover the active run and inspect the workspace using
[references/full-access.md](references/full-access.md).

## User-facing progress

For a long task, report:

- task ID and profile;
- current phase and state;
- turns/actions/cost used and remaining budget;
- whether Claude ran tests or Codex will run them later;
- whether the candidate is `Claude-tested`, `Codex-tested`, both, or neither;
- current control point and the next decision;
- whether a candidate patch is ready.

If the task ID is lost after restart or context compaction, call `claude_task_list` with the
canonical `workspace_root`, then use `claude_task_status` to select a resumable task. Listing
returns metadata only; fetch patch contents only through `claude_task_result` at an
`awaiting_review` checkpoint.

Final reporting must distinguish:

- candidate generated;
- candidate accepted;
- workspace integrated;
- final verification passed.
