# MCP tool reference

The examples below are JSON arguments for individual tools. Replace the sample
paths and IDs with values from the current session. Use an absolute directory in the same Git checkout for job operations. Outside Git use the same directory. Always keep the original session ID.

| Tool | Required arguments | Optional arguments |
| --- | --- | --- |
| `antigravity_setup` | None | `cwd`, `model`, `effort`, `reviewGate`, `enableReviewGate`, `disableReviewGate`, `gateTurn`, `snapshotDigest` |
| `antigravity_review` | `cwd` | `scope`, `base`, `focus`, `preview`, `snapshotDigest`, `snapshotOnly`, `model`, `effort`, `background`, `sessionId` |
| `antigravity_adversarial_review` | `cwd` | Same as `antigravity_review` |
| `antigravity_task` | `cwd` | `prompt`, `purpose`, `conversationId`, `threadId`, `resume`, `resumeLast`, `fresh`, `resumable`, `write`, `readWorkspace`, `model`, `effort`, `background`, `sessionId` |
| `antigravity_resume_candidate` | `cwd` | `sessionId` |
| `antigravity_status` | `cwd` | `jobId`, `all`, `wait`, `timeoutMs`, `sessionId` |
| `antigravity_result` | `cwd` | `jobId`, `timeoutMs`, `sessionId` |
| `antigravity_cancel` | `cwd` | `jobId`, `sessionId` |

For gate configuration supply `cwd` and `reviewGate` (`enable`, `disable` or
`status`) without model or effort. A normal setup call with `cwd` includes the gate
setting. Hook trust and account quota are outside the setup check.
The source arguments `enableReviewGate: true` and `disableReviewGate: true`
select the same local actions. Specify only one action.

For the trusted Stop workflow, `preview` returns local working-tree input and
its digest. Only after checking all content, use `approve` with the supplied
`gateTurn` and exact `snapshotDigest`, or `skip` with only the turn token.
All three operations require `cwd` and an enabled gate. The Stop hook consumes
the decision once. A skip makes no external request.

A prompt is required except on a read-only continuation. Task purposes are `adversarial` (structured excerpt review), `review` (default for new tasks), `consult` (default on
continuation), `patch` and `transfer`. Transfer always starts fresh. For a
follow-up, specify `conversationId` or `resume: true`, never both.
The source names `threadId` and `resumeLast` select the same conversation ID
and latest task respectively. Use `fresh: true` to rule out continuation.
With no explicit purpose, `fresh: true` or `write: false` selects consultation.
`write: true` requests a proposed patch only. It grants no write access.
Use `resumable: false` only for new tasks. The result remains available,
but plugin continuations exclude that conversation. The CLI can still retain it.
The plugin rejects `threadMode` because the CLI cannot enforce those modes.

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

Both tools allow read-only search and file viewing in a private project copy.
`contextFiles` and `contextBytes` describe the available repository text,
including unchanged files. `excluded` counts skipped context entries such as
links and binary blobs. The digest covers the entire copy and Git material.
Use `snapshotOnly: true` for both preview and submission to share only the
inline diff without file tools.

With `inputMode: "inline-diff"`, the prompt includes the Git changes. Above two
changed files, 256 KiB of Git content or 512 KiB including the focus and
heading, `self-collect` directs the reviewer
to open `changes.txt` and consult `repo/` in the same turn. A preview larger
than 512 KiB returns a summary. Compare `previewBytes` with `materialBytes`.
Check project sharing authorization before proceeding. The result includes
`reads`, the number of completed read or search steps. This count does not
measure coverage. If the operating system prevents cleanup, `cleanupWarning`
identifies the remaining private directory. The original result or failure is preserved.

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
workspace for later lookups. By default the tool only sends the prompt.
For authorized repository investigations, `readWorkspace: true` enables
read-only access to the current files on that call. The copy omits Git patches,
deleted files and index-only versions. This option requires a Git checkout
and a consultation or patch proposal.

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
The plugin never retries failed jobs automatically. Ending a poll while the
job is still running does not indicate quota exhaustion or a failed review.

Manual reviews and tasks have no plugin deadline or fixed concurrency cap.
Concurrent continuations of the same conversation in one session are still
rejected. Each independent submission can consume Antigravity quota.
The empty setup probe has a 15-minute deadline. The optional Stop review has
a separate 14-minute budget within the 900-second hook. Git collection has
its own 60-second deadline.

## Catalog and retention

Setup returns `profiles` and `catalogSource` (`cli` or `bundled`). The model
field accepts an exact ID. New profiles require a matching entry from
`agy models`. The CLI must confirm the selected ID before receiving the prompt.
Readiness includes `nodeVersion`, `cliVersion` (null when unavailable) and
`authStatus` (`signed-in`, `key-configured` or `unknown`). A signed-out status
requires `agy login`. Setup never returns the login command's raw output.
An empty startup probe cannot establish quota or validate an API key.

The plugin saves finished jobs for named sessions under `antigravity-history`
in your Codex profile. To retrieve them after a restart, use the same checkout,
session ID, local account and CLI path. No separate prompt file is saved.
Titles can include prompt excerpts and results can quote code. Saved jobs
are not automatically deleted. Anonymous jobs stay in memory on the original
connection. Antigravity has its own conversation history. Stop approval
remains specific to the exact directory.

A `historyWarning` on a job indicates a local storage or cleanup issue.
Each worker keeps all active jobs and the last 64 completions in memory.
Adversarial requests pass `--json-schema`. When present, the CLI's final
`structured_output` supplies the response for local validation.

## Project and title

Completed results include `projectId` when a local project was selected,
`titleApplied` to indicate CLI confirmation, and `conversationTitle` when
confirmed. The local `taskTitle` remains available if naming fails. A resumed task keeps the original title and project. Setup probes and
snapshot previews do not start a naming session. Use `conversationId` to
resume a task even when the Desktop sidebar omits CLI conversations.

## Track a background job

While a job is running, `status` and `result` report `phase` and `elapsedMs`.
When the CLI sends updates for the current conversation,
`activity` includes `stage` (`input`, `reading` or `response`), `updates` (event count)
and `lastUpdateAt` (UTC time). These fields describe observed events only.
They exclude partial text and provide no estimate of remaining work.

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
- Set `background` to `false` to wait in the original call. The host can time out or cancel that call. Prefer a background launch and poll by ID for long reviews.

## Continue a conversation

Pass a successful manual review or task result's `conversationId` to `antigravity_task`.
A `stop_review` result's conversation ID is informational only. It cannot be resumed.
Resumable results and candidates also include `threadId` and, for simple IDs,
`resumeCommand` to open a separate interactive CLI session. Never execute
returned commands automatically. Interactive CLI permissions are independent.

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

## Terminal options

Run `node scripts/antigravity-companion.mjs --help` inside the plugin.
Use the chat skill names without a namespace, `task` or `task-resume-candidate`.
The default session is `CODEX_THREAD_ID` or `cli`. Use `--session-id` to
select another session and `-C` or `--cwd` for the project.

- Use `--json` for structured output. Unknown options and conflicting flags fail before submission. Use `--` before literal input.
- Prefer separate arguments. A launcher may also provide one quoted command tail, such as `review "--base main --preview"`. Use separate arguments when combining an inline file or directory option with other flags. Task prose stays literal unless it starts with an option.
- For a launch use `--wait` (default) or `--background` (macOS and Linux). Git reviews default to `auto`. `--preview` inspects scope and size locally. After approval submit the same scope and `--snapshot-digest HEX`. Without a digest, the caller must handle disclosure checks. Use `--snapshot-only` to restrict reviews to an inline diff. Use `--read-workspace` to give a consultation or patch proposal project context.
- `task` and `rescue` use consultation by default. `--write` requests a proposed diff. `--prompt-file` takes precedence over positional text and stdin. For `transfer` use only an approved plain-text summary in `--source FILE`, stdin or positional text. The companion sends the supplied material without summarizing it. Keep raw exports in the chat workflow.
- `status JOB_ID --wait` waits once for up to 120 seconds by default. `--timeout-ms` selects the wait budget. Optional `--poll-interval-ms` divides that wait into shorter checks for the same ID. `result JOB_ID --wait` requires a job ID and repeats until terminal or interrupted. A zero timeout always returns immediately.
- Foreground launches and explicit waits print elapsed time on stderr every 15 seconds. Use `--json` to suppress these messages.
