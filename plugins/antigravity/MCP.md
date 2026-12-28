# MCP tool reference

The examples below are JSON arguments for individual tools. Replace the sample
paths and IDs with values from the current session. Use an absolute directory in the same Git checkout for job operations. Outside Git use the same directory. Always keep the original session ID.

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
`antigravity_resume_candidate` selects the discussion of the latest eligible
non-review task without contacting the model. It returns `available` and,
when available, that discussion's latest successful job ID, conversation ID,
profile and busy flag. A subsequent review in the same discussion can update the profile.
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

When the CLI reports exhausted quota, the job error includes the reset interval
if the CLI provides one. The interval is relative to the failure time, even in
saved results. An HTTP 429 without a quota message is reported as a rate limit.
The plugin's 15-minute CLI timeout is separate. Failed jobs are never retried
automatically.

## Catalog and retention

Setup returns `profiles` and `catalogSource` (`cli` or `bundled`). The model
field accepts an exact ID. New profiles require a matching entry from
`agy models`. The CLI must confirm the selected ID before receiving the prompt.

The plugin saves finished jobs for named sessions under `antigravity-history`
in your Codex profile. To retrieve them after a restart, use the same checkout,
session ID, local account and CLI path. No separate prompt file is saved.
Titles can include prompt excerpts and results can quote code. Saved jobs
are not automatically deleted. Anonymous jobs stay in memory on the original
connection. Antigravity has its own conversation history. Stop approval
remains specific to the exact directory.

A `historyWarning` on a job indicates a local storage or cleanup issue.
Adversarial requests pass `--json-schema`. When present, the CLI's final
`structured_output` supplies the response for local validation.

## Project and title

Completed results include `projectId` when a local project was selected,
`titleApplied` to indicate CLI confirmation, and `conversationTitle` when
confirmed. The local `taskTitle` remains available if naming fails. A resumed task keeps the original title and project. Setup probes and
snapshot previews do not start a naming session. Use `conversationId` to
resume a task even when the Desktop sidebar omits CLI conversations.

## Track a background job

Job lookups accept a full ID or a unique prefix in the same workspace and session.
Use the full ID to bypass unrelated damaged entries. A prefix must be unique
across all matching entries. For a deleted subfolder use the exact ID and original
path while the checkout still exists. If the entire checkout is gone, only the
original worker can recover a job it still holds in memory.

Each job reports its launch directory in `cwd` and the directory to use for
subsequent calls in `followUpCwd`. Pass that value as `cwd` even when a
command omits the path because it contains spaces or other special characters.
If the workspace changes during a foreground task or cancellation, the result
uses a verified directory in the original scope. If none is available,
`followUpCwd` is `null` and `followUps` is empty. The outcome is still returned.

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

Only one continuation can run on the same conversation at a time.
Omit both profile fields to inherit the latest successful selection. Pass
`model` to replace it, optionally with a matching `effort`. An effort alone
changes the suffix of an explicitly selected model when supported. A `jobId` identifies one execution. A `conversationId` identifies
the discussion across executions.
