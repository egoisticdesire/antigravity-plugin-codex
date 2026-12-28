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

## First review

Enter `$antigravity:setup` in a new chat. If needed, approve or skip the offered CLI installation. Check the changes for secrets before
requesting a review. The reviewer receives the submitted material through
Antigravity. A working-tree review includes untracked text across the repository.

For direct integrations, see the [MCP tool reference](./MCP.md).

Keep the original absolute `cwd` and the same optional `sessionId`. Use
`--session-id ID` for a named session. Without a job ID, result selects the
latest finished job and cancel requires exactly one active job. Keep the MCP
connection open for anonymous or Windows jobs. Named sessions on macOS and
Linux can reconnect until the worker exits after inactivity. Job history is
in memory. Use fresh conversations for independent reviews.

## Uninstall

```sh
codex plugin remove antigravity@antigravity-plugin-codex
codex plugin marketplace remove antigravity-plugin-codex
```

See the [changelog](./CHANGELOG.md), [license](./LICENSE) and [attribution](./NOTICE).

The [Antigravity icon](https://antigravity.google/press/) belongs to Google. This unofficial plugin is independent of Google.
