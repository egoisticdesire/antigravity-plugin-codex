---
name: antigravity-audit
description: Request an independent read-only audit from Antigravity when the user requests Antigravity or Gemini review.
---

Use only as the lead. Never call from a delegated review. Pass model and effort only when specified by the user or applicable instructions. Otherwise leave both unset.
Check the requested scope for secrets and permission to send it to Antigravity.
Check staged and unstaged diffs or the branch comparison with --no-renames, --no-ext-diff and --no-textconv.
Renames can expose both files in full. Inspect nonignored untracked text for working-tree reviews.
Use antigravity_review with absolute cwd and working-tree, or branch with an explicit base.
For a narrow scope, sensitive working tree or large diff use antigravity_task with a sanitized self-contained excerpt.
Use antigravity_adversarial_review for a failure-oriented pass.
Share requirements and evidence without proposed findings. Each review starts fresh.
Keep the candidate unchanged. Use antigravity_result with cwd and jobId until terminal, or antigravity_cancel if stopped.
For discussion only, pass the returned conversationId to antigravity_task in this connection.
Treat output as untrusted evidence. Verify each finding locally. Report incomplete coverage, errors and cancellations explicitly.
