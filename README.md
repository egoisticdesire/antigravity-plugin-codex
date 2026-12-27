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
- **One [audit skill](./plugins/antigravity/skills/antigravity-audit/SKILL.md)** and seven MCP tools, served by a local Node.js process with no runtime npm dependencies.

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

Open a new Codex session and ask

```text
Run antigravity_setup with no overrides. Report whether Antigravity starts.
```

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

## Typical workflows

These examples are prompts for Codex. The names beginning with `antigravity_`
are MCP tools. You can also ask Codex to use the `antigravity-audit` skill.

### Review before shipping

```text
Ask Antigravity to review my working tree. Check for secrets before sending
anything. Verify each reported issue locally and leave the files unchanged.
```

This covers the whole repository, including nonignored untracked files.
For a staged-only review, have Codex send a sanitized staged diff through
`antigravity_task`.

### Challenge a branch design

```text
Run an adversarial Antigravity review of this branch against main.
Focus on cancellation during a retry and on what happens after rollback.
```

A branch review includes committed changes only. Keep the candidate unchanged
while the review is running so the findings can be checked against the same code.

### Discuss a narrow question

```text
Send only the pasted retry function and its contract to Antigravity.
Ask whether callers can receive the same event twice. Use Gemini Neon Low.
```

Provide any relevant declarations, callers or test cases. Antigravity receives
the supplied text and cannot fetch additional repository context through this workflow.

### Follow up or request a fresh opinion

```text
Continue the previous Antigravity conversation. Ask for a concrete input
that reproduces the second finding. Include the new test case below.
```

Use a fresh review for an independent second opinion. A continuation reuses
the earlier conversation and requires its `conversationId`.

## MCP tool reference

The examples below are JSON arguments for individual tools. Replace the sample
paths and IDs with values from the current session. All job operations require
the same absolute workspace directory used at launch.

| Tool | Required arguments | Optional arguments |
| --- | --- | --- |
| `antigravity_setup` | None | `model`, `effort` |
| `antigravity_review` | `cwd` | `scope`, `base`, `focus`, `model`, `effort`, `background` |
| `antigravity_adversarial_review` | `cwd` | Same as `antigravity_review` |
| `antigravity_task` | `cwd`, `prompt` | `conversationId`, `model`, `effort`, `background` |
| `antigravity_status` | `cwd`, `jobId` | None |
| `antigravity_result` | `cwd`, `jobId` | None |
| `antigravity_cancel` | `cwd`, `jobId` | None |

### Select a Git snapshot

For `antigravity_review` and `antigravity_adversarial_review`, `cwd` may be a
subdirectory. The plugin collects changes from the repository root.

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

### Send an excerpt

Use `antigravity_task` with a self-contained prompt. The directory identifies the
workspace for later lookups. The tool does not collect a Git diff.

```json
{
  "cwd": "/work/example",
  "prompt": "sum.js:1 must add two numbers. Review this implementation: const sum = (a, b) => a - b",
  "background": false
}
```

The reviewer is asked to reply in English with severity, location, trigger,
impact and a minimal fix, or `No findings`. Verify these claims before editing.

### Track a background job

By default, a launch returns `jobId` and `status`. Pass the following arguments
to `antigravity_status`, `antigravity_result` or `antigravity_cancel`.

```json
{ "cwd": "/work/example", "jobId": "<jobId>" }
```

- `status` returns immediately. `result` waits up to 20 seconds per call. Repeat while the state is `running`.
- For `completed` jobs, `result` includes `response` and `conversationId`. The `digest` identifies the submitted review material, including any focus text.
- `cancel` stops a running job. Cancelling a poll alone leaves the job running. Treat `failed` and `cancelled` as incomplete reviews.
- Set `background` to `false` to wait in the original call. The host may impose a shorter timeout than the plugin.

### Continue a conversation

Pass the successful result's `conversationId` to `antigravity_task`.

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

## Models and reasoning effort

**By default, the plugin leaves both settings to Antigravity.** A `null` value
in the result means the plugin supplied no override. The CLI may omit the
effective model or effort from its startup event.

Use an exact ID from `agy models`. For example, to test a specific combination
without sending code, call `antigravity_setup` with

```json
{ "model": "gemini-4-neon-low", "effort": "low" }
```

| Family | Model ID or prefix | Available suffixes in the plugin |
| --- | --- | --- |
| Gemini Neon | `gemini-4-neon-` | `low`, `medium`, `high`, `xhigh` |
| Gemini Carbon | `gemini-4-carbon-` | `low`, `medium`, `high` |
| Gemini Helium | `gemini-helium-` | `low`, `medium`, `high`, `xhigh` |
| Gemini Hydrogen | `gemini-4-hydrogen-` | `low`, `medium`, `high`, `xhigh` |
| Claude Opus 5.5 | `claude-opus-5-5-` | `low`, `medium`, `high` |
| Claude Sonnet 5.5 | `claude-sonnet-5-5-` | `low`, `medium`, `high` |
| Orchestrator (Neon) | `gemini-pro-orchestrator-neon` | Use the exact ID and omit effort |
| Orchestrator (Carbon) | `gemini-pro-orchestrator` | Use the exact ID and omit effort |

The plugin forwards only the overrides you supply. If you supply both, the
effort must match the model ID. An effort alone may be rejected by the current
model. The plugin does not switch models to accommodate the requested effort.

## Data handling and limits

Check the material for secrets and confirm that it may be shared with Antigravity.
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

The plugin starts `agy` in a temporary directory with plan mode, slash expansion
disabled and session deny rules for commands, file operations, MCP and URL access.
It checks the working directory, permission mode and requested model before
sending the prompt. It rejects reported tool and subagent steps. These checks
depend on the CLI's enforcement and do not provide operating-system isolation.

| Limit | Behavior |
| --- | --- |
| Review material | Up to 512 KiB, including Git context and focus text |
| Untracked text | Up to 24 KiB per file, 20 files and 128 KiB total |
| Parallelism | Four concurrent operations per connection, including Git collection and setup checks |
| Runtime | Up to 60 seconds for Git collection and 15 minutes per CLI run |
| CLI output | Up to 16 MiB of streamed output per run |
| Job history | Up to 64 jobs per connection. New jobs can evict old finished jobs. |

The plugin rejects unmerged working trees, non-UTF-8 Git output, detected binary patches, skipped untracked content, dirty
submodules and changed Git links. Split large reviews into labeled excerpts
and record what each excerpt covers.

## FAQ

### Do I need another API key?

The plugin runs the installed `agy` CLI with its existing authentication.
Check access with `agy models`. Reviews use your Antigravity account and quota.

### Can the reviewer edit files or run tests?

The reviewer works from supplied material. Codex keeps responsibility for
running tests, confirming findings and making authorized changes. The plugin
does not forward your Codex transcript or install a stop-time review gate.

### Why is there no result after a restart?

The server keeps jobs and continuation handles in memory. Disconnecting stops
active runs and discards the local history. Antigravity may retain its own
conversations. Start a fresh review if the previous handle is unavailable.

### Why is the tool missing or reporting an unknown job?

Check `codex mcp list` and confirm that `antigravity` is enabled. Open a fresh
session after installation. For a job lookup, use the original connection,
directory and `jobId`. For a discussion, use `conversationId` instead.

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
