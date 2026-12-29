---
name: adversarial-review
description: Ask Antigravity to challenge a Git change, its design assumptions, failure paths and trade-offs in a read-only adversarial review.
---

# Antigravity adversarial review

Accept `--cwd DIR` (alias `-C`) to select an authorized workspace. Resolve it to an absolute directory before any lookup or preflight. With `--json` return the final MCP payload as JSON, preserving errors and excluding local preview content. These are host options. Strip them before processing command arguments and preserve literal text after `--`.

Call `antigravity_adversarial_review` for a fresh assessment. Use the [review procedure](../review/references/procedure.md) for scope, disclosure checks, execution and reporting.

Accept `[--wait|--background] [--scope auto|working-tree|branch] [--base REF] [--snapshot-only] [--model ID] [--effort LEVEL] [focus ...]`. Pass the trailing challenge as `focus` without steering toward an expected answer. Ask for counterexamples, realistic failure sequences and the smallest safe fix. Separate concrete failures from alternative designs. Do not edit files during a review.
