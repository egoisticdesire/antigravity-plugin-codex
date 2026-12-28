# Antigravity plugin for Codex (`antigravity-plugin-codex`)

Ask Google Antigravity for an independent review from a Codex session. Codex
collects a Git snapshot or a specific excerpt, sends it through the local
`agy` CLI, and brings the findings back to the same conversation.

> Unofficial community fork of [codex-plugin-antigravity](https://github.com/egoisticdesire/codex-plugin-antigravity),
> based on [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc).
> Licensed under [Apache-2.0](./LICENSE).

## What you get

- **Independent reviews** of staged, unstaged and untracked changes or a branch relative to its merge base.
- **Adversarial reviews** that focus on failure paths, races, rollback and stale state.
- **Text-only consultations** for selected code, a design question or a follow-up on a previous finding.
- **Background jobs** with status, result retrieval and cancellation.
- **[Eight chat skills](#commands-in-chat)**, [eight MCP tools](./plugins/antigravity/MCP.md) and optional hooks for slash aliases and review on stop.
- **Session handoff** and named background sessions with reconnect support on macOS and Linux. The Node.js runtime needs no npm dependencies.

## Requirements

- Codex with support for `codex plugin marketplace` and `codex plugin add`.
- Antigravity CLI (`agy`), authenticated with your Antigravity account. The integration was tested with CLI 1.6.4.
- Node.js 20 or later and Git with support for `git config --show-scope` and `GIT_NO_LAZY_FETCH`. Codex must be able to find `node`, `git` and `agy` on its PATH.
- On Windows, put the native `agy.exe` on PATH. Batch wrappers are unsupported.

```sh
codex --version
node --version
git --version
agy --version
agy models
```

Use `agy login` if you need to sign in. Model access and usage limits depend on your account.

## Install in Codex

If you installed the preview from `antigravity-local`, remove that plugin and
marketplace before installing from the new source. Skip this step for fresh installs.

```sh
codex plugin remove antigravity@antigravity-local
codex plugin marketplace remove antigravity-local
```

### From GitHub

Run this command from any directory to install directly from GitHub.

```sh
codex plugin marketplace add https://github.com/egoisticdesire/antigravity-plugin-codex.git && codex plugin add antigravity@antigravity-plugin-codex
```

The first command registers the Git repository as a marketplace. The second
installs the plugin by its declared ID. The marketplace name `antigravity-plugin-codex`
is the same for GitHub and local installs. Choose one source per profile.

### From a local checkout

Run both commands from the repository root, where the [marketplace manifest](./.agents/plugins/marketplace.json) lives.

```sh
codex plugin marketplace add .
codex plugin add antigravity@antigravity-plugin-codex
```

### Verify the installation

Open a new Codex chat and enter

```text
$antigravity:setup
```

If the CLI is missing, setup offers the official installer and checks again
after an approved installation. Authentication stays interactive.

A successful check returns `ready`. Setup starts the CLI with empty input.
It checks initialization without submitting a review prompt. The returned
`profiles` list describes the plugin's supported combinations. Run `agy models`
to see which are available to your account.

### Update or uninstall

For a Git marketplace, refresh the checkout and reinstall the plugin.

```sh
codex plugin marketplace upgrade antigravity-plugin-codex
codex plugin add antigravity@antigravity-plugin-codex
```

For a local checkout, update the source files and repeat only the second command.
Codex copies the package into its cache. Open a fresh session after updating.

To uninstall the plugin and remove this marketplace registration, run

```sh
codex plugin remove antigravity@antigravity-plugin-codex
codex plugin marketplace remove antigravity-plugin-codex
```

Remove the old registration before switching between a Git and a local source.

## Commands in chat

Start a new chat after installing or updating. Type `$` in a Codex client with a
skill picker and choose the skill. The plugin supplies the `antigravity:` prefix.
In clients with a different picker, select the named skill or ask for it in plain
language. These examples are chat messages, not shell commands.

| Skill | Example | What it does |
| --- | --- | --- |
| Setup | `$antigravity:setup` | Check CLI startup without sending a prompt. |
| Review | `$antigravity:review --scope working-tree --wait` | Review the working tree in a fresh conversation. |
| Adversarial review | `$antigravity:adversarial-review --base main --background Check cancellation during retries` | Challenge the branch design and look for failure paths. |
| Rescue | `$antigravity:rescue --fresh --model gemini-4-neon-low --effort low Explain this trace` | Consult Antigravity on the supplied evidence. |
| Transfer | `$antigravity:transfer --wait` | Hand off an approved summary to a new Antigravity conversation. |
| Status | `$antigravity:status --all` | List retained jobs in the current workspace and session. |
| Result | `$antigravity:result` | Show the most recently finished job, including failures. |
| Cancel | `$antigravity:cancel` | Stop the only active job, or request an ID if several are active. |

Use `--cwd DIR` or `-C DIR` to select a workspace and `--json` for the final
MCP payload. Both review commands and Rescue accept `-m` for `--model`.
Rescue can read the task from an explicitly selected UTF-8 file, for example
`$antigravity:rescue --fresh --prompt-file question.txt`. Check the entire file
for sensitive material before sharing. File input takes precedence over inline text.

### Slash aliases and hook trust

The optional UserPromptSubmit hook recognizes `/antigravity:setup`,
`/antigravity:review`, `/antigravity:adversarial-review`, `/antigravity:rescue`,
`/antigravity:transfer`, `/antigravity:status`, `/antigravity:result` and
`/antigravity:cancel` at the beginning of a submitted message. It adds a routing
hint without copying arguments into privileged instructions. It does not
register entries in the client's slash menu. If the client intercepts a slash
command, use the corresponding `$antigravity:…` skill.

Review bundled hooks in **Settings > Hooks** or `/hooks` before trusting them.
Direct skill mentions work without either hook. Recheck trust after updates.

### Review scope and execution

- `--scope working-tree` includes staged and unstaged changes and nonignored untracked text. Chat reviews default to `auto` without a base. Direct MCP callers default to working-tree.
- `--base REF` selects committed changes from the merge base to HEAD. It conflicts with `--scope working-tree`. With `--scope branch`, Git can also infer the base. Use `--scope auto` to select a branch comparison only when the working tree is clean.
- Trailing focus text guides the reviewer. It never narrows the material sent. For one file, selected hunks or staged-only changes, ask Codex to send just the sanitized excerpt.
- Without an explicit mode, interactive reviews estimate the Git scope and ask whether to wait or run in the background. Waiting is recommended for tiny changes across one or two files.
- `--wait` polls a single job. `--background` returns its ID. Supply `--session-id ID` consistently across launches and lookups to select a named session. Within a Git checkout you can use any subdirectory for job lookups.
- Supply `--model ID` and `--effort LEVEL` only when needed. Without overrides the CLI selects its profile. Put a standalone `--` before literal text that looks like options.
- `$antigravity:status JOB_ID --wait --timeout-ms 30000` waits once. Without an ID it waits on jobs active at the start of that poll. Status, result and cancel accept a unique job ID prefix within the original workspace and session. Status includes the phase, summary and next commands. It lists all running jobs and the ten most recent terminal jobs. Use `--all` for retained history.
- `$antigravity:result JOB_ID --wait` polls that job until terminal. The per-poll timeout accepts 0 to 120000 ms. The default is 20000 ms. Zero requests an immediate check.
- `$antigravity:cancel JOB_ID` cancels only the selected job. Cancelling a poll leaves the job running.

### Consultation and handoff

Use `$antigravity:rescue --resume` (alias `--resume-last`) for the latest successful task or
`$antigravity:rescue --thread-id ID` for a particular conversation, including a
review. Use `--fresh` to start over. These three choices are mutually exclusive.
When a candidate exists and no mode was specified, interactive Rescue asks once
whether to continue or start fresh. Excerpt reviews never replace the candidate.
An active task blocks implicit continuation. Use an explicit ID for another idle conversation.
A continuation keeps the previous profile by default. To change it explicitly,
supply the new model ID and optional matching effort. An effort alone selects
the matching suffix in the previous model family when available. Prior results
keep their own profile. Pass new evidence explicitly.

The default and `--read-only` request advice. With an explicit `--write` request,
Antigravity proposes a patch. Codex remains responsible for verifying, applying
and testing authorized changes. A background proposal never edits files on its own.

Use `$antigravity:transfer --source FILE` with an explicitly selected export, or
omit the file to summarize the visible discussion. Codex checks the material
for secrets and sends only the authorized handoff. This consumes a real model
turn. It does not import private Codex state or reproduce the full transcript.
Continue with the returned conversation ID. Opening it manually in
`agy --conversation ID` uses the external CLI's own permissions.

### Find an Antigravity conversation

Run `agy agentview "Antigravity Companion Task"` to search the CLI history.
To reopen one conversation, use `agy --conversation ID` with its returned ID.
The Antigravity Desktop sidebar and search can omit CLI conversations even
when the Desktop index contains the project, title and messages.

The plugin selects the closest matching local folder in
`~/.gemini/config/projects`. If two projects match equally well or no folder
matches, the CLI chooses its default. Register the repository folder in
Antigravity to associate future tasks with that project. Resuming a task
preserves its original project and title.

On macOS and Linux with `/usr/bin/script`, the plugin tries to name a new
conversation in a private terminal before sending the first prompt. It runs
`/rename` from the workspace. The title includes up to 56 characters of
the focus, task prompt or review summary. Keep sensitive details out of
those opening words. The plugin never accepts a workspace trust prompt.
If the CLI cannot confirm a name, the audit can still run without one.
Windows supports project selection without automatic naming.

### Optional stop review

Use `$antigravity:setup --enable-review-gate` to opt in for the current directory.
Check with `--gate-status` and turn it off with `--disable-review-gate`. These
switches manage a local setting without starting Antigravity. The setting is
stored as an empty marker under the Codex profile's `antigravity-review-gates`
directory. It survives a plugin upgrade. Hook trust is a separate requirement.

On macOS and Linux, Stop can display a running-job notice for the current
workspace and host session even when automatic review is off. A named worker
opens a temporary notification socket with an opaque session key and job ID.

Trust both UserPromptSubmit and Stop in Codex for automatic review. The first
hook asks Codex to inspect a local preview for scope, secrets and authorization.
Activation begins with the next prompt. Only approve an entire working-tree snapshot of new, unreviewed work from this
turn. Skip unrelated, sensitive or already reviewed work. The plugin stores
an empty pending marker, a one-use digest, the worker ID and its local socket name
(or a skip marker), never the preview text.
Trust the optional Interrupt hook to discard pending decisions on interruption.
Disabling the gate clears its pending decisions.

Stop checks the digest and runs one read-only review using the CLI defaults.
This consumes Antigravity quota. On macOS and Linux the worker that accepted
approval keeps the full Stop result under the host session ID. Retrieve it with
`$antigravity:result` in that session. Stop jobs cannot resume. If the worker
has expired, the hook requests a follow-up without starting another review.
On Windows the hook runs locally without a shared worker. The result command becomes available when the hook saves the job to the Codex profile. A verdict with no material blocking issue allows completion after a
second snapshot check. Material findings, stale snapshots and errors request a Codex
follow-up. Stop never forwards chat messages and does not authorize edits.
Without a decision on an armed turn, a dirty checkout requests manual preflight instead
of automatic submission. Codex limits Stop continuations. This is not a Git
push restriction.

## Typical workflows

### Review before shipping

```text
$antigravity:review --scope working-tree --wait Check for secrets before sending
anything. Verify each reported issue locally and leave the files unchanged.
```

This covers the whole repository, including nonignored untracked files.
For a staged-only review, ask `$antigravity:review` to send only a sanitized staged diff.

### Challenge a branch design

```text
$antigravity:adversarial-review --base main
Focus on cancellation during a retry and on what happens after rollback.
```

A branch review includes committed changes only. Keep the candidate unchanged
while the review is running so the findings can be checked against the same code.

### Discuss a narrow question

```text
$antigravity:rescue --fresh --model gemini-4-neon-low --effort low
Send only the pasted retry function and its contract to Antigravity.
Ask whether callers can receive the same event twice.
```

Provide any relevant declarations, callers or test cases. Antigravity receives
the supplied text and cannot fetch additional repository context through this workflow.

### Follow up or request a fresh opinion

```text
$antigravity:rescue --thread-id CONVERSATION_ID Give a concrete input
that reproduces the second finding. Include the new test case below.
```

Use a fresh review for an independent second opinion. A continuation reuses
the earlier conversation and requires its `conversationId`.

## Models and reasoning effort

**By default, the plugin leaves both settings to Antigravity.** A `null` value
in the result means the plugin supplied no override. The CLI may omit the
effective model or effort from its startup event.

Use an exact ID from `agy models`. For example, to test a specific combination
without sending code, enter this in chat.

```text
$antigravity:setup --model gemini-4-neon-low --effort low
```

Setup queries `agy models`. New model IDs can be used without updating the
plugin when the CLI lists them. The table shows the bundled fallback for
an unavailable catalog. A future `-max` or `-none` profile requires a matching
catalog entry. The CLI must confirm the requested model at startup.

| Family | Model ID or prefix | Bundled suffixes |
| --- | --- | --- |
| Gemini Neon | `gemini-4-neon-` | `low`, `medium`, `high`, `xhigh` |
| Gemini Carbon | `gemini-4-carbon-` | `low`, `medium`, `high` |
| Gemini Helium | `gemini-helium-` | `low`, `medium`, `high`, `xhigh` |
| Gemini Hydrogen | `gemini-4-hydrogen-` | `low`, `medium`, `high`, `xhigh` |
| Claude Opus 5.5 | `claude-opus-5-5-` | `low`, `medium`, `high` |
| Claude Sonnet 5.5 | `claude-sonnet-5-5-` | `low`, `medium`, `high` |
| Orchestrator (Neon) | `gemini-pro-orchestrator-neon` | Use the exact ID and omit effort |
| Orchestrator (Carbon) | `gemini-pro-orchestrator` | Use the exact ID and omit effort |

For a fresh conversation the plugin forwards only the overrides you supply. If you supply both, the
effort must match the model ID. An effort alone may be rejected by the current
model. The plugin never downgrades a requested effort.

## Data handling and limits

The chat skills inspect a local Git preview and pin its digest for submission. If it changes, repeat the preflight. Check the material for secrets and confirm that it may be shared with Antigravity.
A Git review can include file names, deleted lines, commit subjects, branch names
and untracked files. Git ignore rules do not hide changes to tracked files.
The collector uses `--no-renames`, so a rename can include both complete file
versions. Check the staged and unstaged diffs or the branch comparison with
`--no-renames` and inspect untracked text before sending.
The collector disables repository-local filter commands. If an unstaged or
untracked file uses a disabled filter, or a review involves a custom external
diff command or text conversion, automatic review stops because the raw
content may differ from what Git normally displays. Use a sanitized excerpt
for filtered, sensitive or narrowly scoped reviews.

The audit process starts `agy` in a temporary directory with slash expansion
disabled and session deny rules for commands, file operations, MCP and URL access.
It checks the working directory, permission mode and requested model before
sending the prompt. It rejects reported tool and subagent steps. These checks
depend on the CLI's enforcement and do not provide operating-system isolation.
A selected project can add its folders and instructions to the CLI context.
The temporary working directory does not exclude project resources.
Adversarial reviews request the bundled JSON Schema from the CLI and verify
the final structured verdict locally, including consistency with the findings.

| Limit | Behavior |
| --- | --- |
| Review material | Up to 512 KiB, including Git context and focus text |
| Untracked text | Up to 24 KiB per file, 20 files and 128 KiB total |
| Parallelism | Four concurrent operations per worker, including Git collection. Connection-local setup probes share the anonymous limit. |
| Runtime | Up to 60 seconds for Git collection and 15 minutes per CLI run |
| CLI output | Up to 16 MiB of streamed output per run |
| Job history | Up to 64 jobs in memory per worker. Named sessions also retain finished jobs on disk. |

The plugin rejects unmerged working trees, non-UTF-8 Git output, detected binary patches, skipped untracked content, dirty
submodules and changed Git links. Split large reviews into labeled excerpts
and record what each excerpt covers.

## FAQ

### Do I need another API key?

The plugin runs the installed `agy` CLI with its existing authentication.
Check access with `agy models`. Reviews use your Antigravity account and quota.

### Can the reviewer edit files or run tests?

The reviewer works from supplied material. Codex keeps responsibility for
running tests, confirming findings and making authorized changes. The transfer skill sends an authorized summary only.

### How long can I reconnect?

Use a unique `--session-id` per chat and keep it for follow-ups. Inside Git,
jobs belong to one checkout, including its subdirectories. A linked worktree
or a nested repository has separate history. Outside Git, use the original
directory. Session IDs partition jobs for one local account and do not
authenticate users.

The plugin saves finished jobs for named sessions under `antigravity-history`
in your Codex profile. To retrieve them after a restart, use the same checkout,
session ID, local account and CLI path. No separate prompt file is saved.
Titles can include prompt excerpts and results can quote code. Saved jobs
are not automatically deleted. Anonymous jobs stay in memory on the original
connection. Antigravity has its own conversation history. Stop approval
remains specific to the exact directory.

On macOS and Linux, a named session can reconnect to running jobs through a
private worker with the same launch environment. The worker exits after
15 idle minutes by default. Windows requires the original connection for
running jobs. A restart cannot recover a killed process or its unfinished work.
Check `historyWarning` if a result could not be saved. Keep the Codex profile
outside Git checkouts.

Use `jobId` for one execution and `conversationId` for a follow-up to a
successful manual review or task. Automatic Stop reviews cannot be resumed.

### How does this differ from the source plugins?

The Claude Code commands and Antigravity skills map to eight namespaced Codex
skills. The plugin uses the installed `agy` CLI instead of a Codex app-server
broker. The CLI supports a conversation ID but has no equivalent for Codex
thread read state, archive, guaranteed ephemeral runs or transcript import.
The plugin never simulates those modes or auto-selects a different model.
Review materials are explicit snapshots, and Codex retains workspace write
access. Check [the comparison](./PARITY.md) for the source mapping.

### Why is a tool missing?

Check the installed plugin and MCP server, then open a fresh chat.
If an alias is unavailable, use the named skill directly. For an unknown job
check the original directory and session ID before starting another request.

## Development

```sh
npm ci
npm run check-version
npm run build
npm test
```

For a release, `npm run bump-version -- X.Y.Z` updates the package, lockfile and plugin manifest.
The build type-checks the JavaScript sources without generating runtime files.
Tests use temporary Git repositories and a fake CLI. The executable MCP fixture
requires POSIX. See the [package guide](./plugins/antigravity/README.md) and
[changelog](./plugins/antigravity/CHANGELOG.md).

## License and attribution

This fork adapts the MCP server from [codex-plugin-antigravity](https://github.com/egoisticdesire/codex-plugin-antigravity)
and Git and process handling from [codex-plugin-claude](https://github.com/egoisticdesire/codex-plugin-claude).
Both descend from [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc).
See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

The [Antigravity icon](https://antigravity.google/press/) belongs to Google. This unofficial plugin is independent of Google.
