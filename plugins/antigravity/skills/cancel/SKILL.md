---
name: cancel
description: Stop an active Antigravity job only when the user explicitly asks to cancel it.
---

# Antigravity cancel

Accept `--cwd DIR` (alias `-C`) to select an authorized workspace. Resolve it to an absolute directory before any lookup or preflight. With `--json` return the final MCP payload as JSON, preserving errors and excluding local preview content. These are host options. Strip them before processing command arguments and preserve literal text after `--`.

Use `antigravity_cancel` with an absolute `cwd` in the same checkout (the original directory outside Git), the original `sessionId` if used (accept `--session-id ID`), and the requested `jobId`. Only omit the ID for an unqualified cancellation of the sole active job. If several are active, use `antigravity_status` and ask which ID to stop. Never guess, cancel all, or kill a process by PID.

Return the cancellation report verbatim, including the job ID and actual terminal state. An already finished job stays finished. Do not retry by starting a new task.

Accept a unique ID prefix in the original workspace and session. On ambiguity request a longer ID. Use the returned full job ID for further calls.
