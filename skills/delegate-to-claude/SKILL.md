---
name: delegate-to-claude
description: Delegate a bounded read-only analysis to Claude when the user explicitly requests a Claude second opinion and approves the source set.
---

# delegate-to-claude

Delegate a bounded, read-only analysis or review task to the local Claude Code CLI.

## When to use

Trigger this skill only when **both** of these hold:

- The user explicitly asks for a Claude second opinion, review, or independent analysis (e.g. "have Claude review this", "ask Claude for a second opinion", "get Claude's take").
- The task can be expressed with a small, explicit set of sources and a clear question — no editing, no command execution, no web browsing.

## When NOT to use (V-S3-02 non-trigger examples)

Do **not** trigger this skill for:

- General coding questions the user asks Codex directly ("fix this bug", "add a test") — Codex handles these itself.
- Tasks that require editing files, running commands, or browsing the web.
- Requests where no finite source set can express the work.
- Requests where the user has not authorized sending source content to Claude's model provider.
- Vague requests like "use Claude" with no concrete question or sources.

When in doubt, do not trigger — ask the user to clarify the question and sources first.

## Usage

Call `claude_consult` with:

- `task`: the question or analysis goal.
- `workspace_root`: absolute path to the trusted workspace.
- `sources`: array of file/inline sources (id, kind, path/content, optional line range).
- `profile`: `review`, `analyze`, or `plan`.

The result is a structured JSON envelope. Treat Claude's findings as external-model suggestions; do not apply them without verification.

## Example

```json
{
  "task": "Check this cancellation state machine for race conditions",
  "workspace_root": "/Users/example/play/project",
  "profile": "review",
  "sources": [
    { "id": "process-supervisor", "kind": "file", "path": "mcp/process-supervisor.mjs" }
  ]
}
```
