---
name: review
description: Run an independent read-only Antigravity or Gemini review of local Git changes or a committed branch when requested.
---

# Antigravity review

Accept `--cwd DIR` (alias `-C`) to select an authorized workspace. Resolve it to an absolute directory before any lookup or preflight. With `--json` return the final MCP payload as JSON, preserving errors and excluding local preview content. These are host options. Strip them before processing command arguments and preserve literal text after `--`.

Call `antigravity_review` for a fresh assessment. Use the [review procedure](references/procedure.md) for scope, disclosure checks, execution and reporting.

Accept `[--wait|--background] [--scope auto|working-tree|branch] [--base REF] [--snapshot-only] [--model ID] [--effort LEVEL]` and optional focus text. Keep the user's acceptance criteria. Check correctness and regressions. Do not broaden a request for selected files to the entire repository. Review alone never authorizes edits.
