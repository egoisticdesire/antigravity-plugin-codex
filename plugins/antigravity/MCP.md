# MCP tool reference

The examples below are JSON arguments for individual tools. Replace the sample
paths and IDs with values from the current session. All job operations require
the same absolute workspace directory used at launch.

| Tool | Required arguments | Optional arguments |
| --- | --- | --- |
| `antigravity_setup` | None | `cwd`, `model`, `effort`, `reviewGate`, `gateTurn`, `snapshotDigest` |
| `antigravity_review` | `cwd` | `scope`, `base`, `focus`, `preview`, `snapshotDigest`, `model`, `effort`, `background`, `sessionId` |
| `antigravity_adversarial_review` | `cwd` | Same as `antigravity_review` |
| `antigravity_task` | `cwd` | `prompt`, `purpose`, `conversationId`, `resume`, `model`, `effort`, `background`, `sessionId` |
| `antigravity_resume_candidate` | `cwd` | `sessionId` |
| `antigravity_status` | `cwd` | `jobId`, `all`, `wait`, `timeoutMs`, `sessionId` |
| `antigravity_result` | `cwd` | `jobId`, `timeoutMs`, `sessionId` |
| `antigravity_cancel` | `cwd` | `jobId`, `sessionId` |

For gate configuration supply `cwd` and `reviewGate` (`enable`, `disable` or
`status`) without model or effort. A normal setup call with `cwd` includes the gate
setting. Hook trust and account quota are outside the setup check.

For the trusted Stop workflow, `preview` returns local working-tree input and
its digest. Only after checking all content, use `approve` with the supplied
`gateTurn` and exact `snapshotDigest`, or `skip` with only the turn token.
All three operations require `cwd` and an enabled gate. The Stop hook consumes
the decision once. A skip makes no external request.

A prompt is required except on a read-only continuation. Task purposes are `adversarial` (structured excerpt review), `review` (default for new tasks), `consult` (default on
continuation), `patch` and `transfer`. Transfer always starts fresh. For a
follow-up, specify `conversationId` or `resume: true`, never both.
`antigravity_resume_candidate` returns `available` and, when available, the
latest eligible non-review task's IDs, profile and busy flag without contacting the model.
An active task in this scope returns busy with its job ID instead of a candidate.
Implicit continuation waits for the caller to retry when the task finishes.

## Select a Git snapshot

For `antigravity_review` and `antigravity_adversarial_review`, `cwd` may be a
subdirectory. The plugin collects changes from the repository root. Set
`preview: true` first to inspect the local input. On approval pin the returned
scope and base, omit preview and pass the exact `snapshotDigest`. A mismatch
prevents submission. Chat skills always follow this procedure and default to
auto. Direct callers omitting the digest assume responsibility for preflight.

```json
{
  "cwd": "/work/example",
  "scope": "branch",
  "base": "main",
  "focus": "Check for duplicate writes when a request times out."
}
```

| Selection | Material sent |
| --- | --- |
| No scope or base, or `working-tree` | Git status, staged and unstaged diffs, and untracked text |
| `branch` | Commit summaries, diff statistics and the diff from the merge base to HEAD |
| `auto` | Working tree if dirty, otherwise a branch comparison |
| Explicit `base` | Branch comparison against that Git ref |

An explicit `base` conflicts with `working-tree`. Branch mode tries to detect the
default branch when `base` is absent. Pass a ref explicitly for a reproducible
comparison. If a tag and branch share a name, use a qualified ref such as `refs/heads/main`.
The `focus` field guides the reviewer without restricting the files sent.

## Send an excerpt

Use `antigravity_task` with a self-contained prompt. The directory identifies the
workspace for later lookups. The tool does not collect a Git diff.

```json
{
  "cwd": "/work/example",
  "prompt": "sum.js:1 must add two numbers. Review this implementation: const sum = (a, b) => a - b",
  "background": false
}
```

In review mode the reviewer is asked to reply in English with severity, location, trigger,
impact and a minimal fix, or `No findings`. Verify these claims before editing.

Adversarial reviews require a JSON verdict, summary, findings and next steps.
Only a validated reply has a parsed `review` field. Malformed replies fail
with an error and retain the raw response for inspection.

## Track a background job

Job lookups accept a full ID or a unique prefix in the same workspace and session. For a missing workspace use the exact ID and original path.

By default, a launch returns `jobId` and `status`. Pass the following arguments
to `antigravity_status`, `antigravity_result` or `antigravity_cancel`.

```json
{ "cwd": "/work/example", "jobId": "<jobId>" }
```

- By default `status` returns immediately and `result` waits up to 20 seconds with a job ID. Set `wait: true` on status to use a timeout. Do not combine `all` and `jobId`. Repeat while the state is `running`.
- For `completed` jobs, `result` includes `response` and `conversationId`. The `digest` identifies the submitted review material, including any focus text.
- `cancel` stops a running job. Cancelling a poll alone leaves the job running. Treat `failed` and `cancelled` as incomplete reviews.
- Set `background` to `false` to wait in the original call. The host may impose a shorter timeout than the plugin.

## Continue a conversation

Pass a successful manual review or task result's `conversationId` to `antigravity_task`.
A `stop_review` result's conversation ID is informational only. It cannot be resumed.

```json
{
  "cwd": "/work/example",
  "conversationId": "<conversationId>",
  "prompt": "Which input would distinguish the two failure paths?"
}
```

Only one continuation can run on the same conversation at a time. Omitted
overrides carry over from the original request. Start a new conversation to
change them. A `jobId` identifies one execution. A `conversationId` identifies
the discussion across executions.
