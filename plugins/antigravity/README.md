# Antigravity for Codex

Use `$antigravity:review` to request a review
through your signed-in Antigravity CLI. Codex collects the material and checks
the returned findings. The plugin leaves model and effort selection to `agy`
unless the caller supplies overrides.

## Install and update

If you installed the preview from `antigravity-local`, remove that plugin and
marketplace before installing from the new source. Skip this step for fresh installs.

```sh
codex plugin remove antigravity@antigravity-local
codex plugin marketplace remove antigravity-local
```

Codex needs Node.js 20+, Git and `agy` on its PATH. Run `agy login` if needed.
Install directly from GitHub with

```sh
codex plugin marketplace add https://github.com/egoisticdesire/antigravity-plugin-codex.git && codex plugin add antigravity@antigravity-plugin-codex
```

For a local checkout, run `codex plugin marketplace add .` at the repository
root instead of registering the URL, then run `codex plugin add antigravity@antigravity-plugin-codex`.
For updates from Git, run `codex plugin marketplace upgrade antigravity-plugin-codex`
before repeating the plugin add command. Open a new session after installation.

## Chat commands

Choose an Antigravity skill in the Codex skill picker or mention it directly.

| Skill | Example |
| --- | --- |
| [Setup](./skills/setup/SKILL.md) | `$antigravity:setup` |
| [Review](./skills/review/SKILL.md) | `$antigravity:review --scope working-tree --wait` |
| [Adversarial review](./skills/adversarial-review/SKILL.md) | `$antigravity:adversarial-review --base main --background Check retry safety` |
| [Rescue](./skills/rescue/SKILL.md) | `$antigravity:rescue --thread-id CONVERSATION_ID Explain the first finding` |
| [Transfer](./skills/transfer/SKILL.md) | `$antigravity:transfer --wait` |
| [Status](./skills/status/SKILL.md) | `$antigravity:status --all` |
| [Result](./skills/result/SKILL.md) | `$antigravity:result JOB_ID` |
| [Cancel](./skills/cancel/SKILL.md) | `$antigravity:cancel JOB_ID` |

The optional UserPromptSubmit hook routes a leading `/antigravity:setup` or
another command above if the host delivers it as text. It cannot register
native slash menu items. Review hook trust in Settings > Hooks or `/hooks`.

Trust both UserPromptSubmit and Stop for automatic review. Use `$antigravity:setup --enable-review-gate`
to allow a paid review of changes checked by Codex for scope and secrets.
Stop reviews only a matching, approved snapshot and requests a follow-up on material findings or failure.
Use `--gate-status` to check the setting and `--disable-review-gate` to turn it
off. Trusting the hook and enabling the gate are separate steps.

Rescue can request a patch with `--write`. Antigravity stays read-only and
Codex handles authorized edits. Transfer sends an approved summary to a new
conversation. Use `--thread-id ID` with Rescue for a specific follow-up.
An external `agy --conversation ID` session has its own permissions.

## Find an Antigravity conversation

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

## First review

Enter `$antigravity:setup` in a new chat. If needed, approve or skip the offered CLI installation. Check the changes for secrets before
requesting a review. The reviewer can search and read a private copy of
repository text, including unchanged code. A working-tree review includes
nonignored untracked text. A branch review uses the committed tree. Large
diffs are available as a local file during the review. Use `--snapshot-only`
for a diff alone or `--read-workspace` for a repository consultation.

For direct integrations, see the [MCP tool reference](./MCP.md).
Run `node scripts/antigravity-companion.mjs --help` from the plugin directory
for [terminal commands](./MCP.md#terminal-options). Select a project with
`--cwd` and inspect Git material with `--preview` before sharing it.

Reviews run as tool calls in the current Codex chat without a separate
Codex subagent. Use `$antigravity:status JOB_ID` for elapsed time and the
latest input, file reading or response event. Checking status sends no new prompt.
The plugin sets no deadline for manual reviews or tasks and no fixed limit
on independent jobs. Antigravity account limits still apply. A poll can end
while the job continues. Use `$antigravity:cancel JOB_ID` to stop it.

Use `--session-id ID` for a named session. Keep the same ID for follow-ups.
Jobs are shared within a Git checkout. Outside Git, keep the original
absolute directory. Without a job ID, result selects the latest finished
job and cancel requires exactly one active job. Windows needs the original
connection for running jobs. Named sessions on macOS and Linux can reconnect
to a running worker in the same launch environment.

The plugin saves finished jobs for named sessions under `antigravity-history`
in your Codex profile. To retrieve them after a restart, use the same checkout,
session ID, local account and CLI path. No separate prompt file is saved.
Titles can include prompt excerpts and results can quote code. Saved jobs
are not automatically deleted. Anonymous jobs stay in memory on the original
connection. Antigravity has its own conversation history. Stop approval
remains specific to the exact directory.

Setup reports CLI and Node.js versions, checks sign-in status when a Gemini
API key is absent and identifies whether the model catalog is live or bundled.
It cannot verify quota or the validity of a configured key.
Use an exact model ID and a matching effort. A continuation inherits the last
profile unless you explicitly select a new one. Use fresh conversations for
independent reviews.

## Uninstall

```sh
codex plugin remove antigravity@antigravity-plugin-codex
codex plugin marketplace remove antigravity-plugin-codex
```

See the [changelog](./CHANGELOG.md), [license](./LICENSE) and [attribution](./NOTICE).

The [Antigravity icon](https://antigravity.google/press/) belongs to Google. This unofficial plugin is independent of Google.
