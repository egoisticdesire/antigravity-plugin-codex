# Antigravity for Codex

Use the [audit skill](./skills/antigravity-audit/SKILL.md) to request a review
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

## First review

Ask Codex to run `antigravity_setup`. Check the changes for secrets before
requesting a review. The reviewer receives the submitted material through
Antigravity. A working-tree review includes untracked text across the repository.

| Tool | Purpose |
| --- | --- |
| `antigravity_setup` | Check startup without submitting a prompt. |
| `antigravity_review` | Review local changes or committed changes against a base ref. |
| `antigravity_adversarial_review` | Look for failure paths in a Git snapshot. |
| `antigravity_task` | Send a selected excerpt or continue with a returned `conversationId`. |
| `antigravity_status` | Read job state immediately. |
| `antigravity_result` | Wait up to 20 seconds and retrieve findings on completion. |
| `antigravity_cancel` | Stop the specified job. |

Pass the original absolute `cwd` and `jobId` for job operations. New jobs run
in the background by default. Keep the connection open until the result arrives.
Use fresh conversations for independent reviews.

## Uninstall

```sh
codex plugin remove antigravity@antigravity-plugin-codex
codex plugin marketplace remove antigravity-plugin-codex
```

See the [changelog](./CHANGELOG.md), [license](./LICENSE) and [attribution](./NOTICE).

The [Antigravity icon](https://antigravity.google/press/) belongs to Google. This unofficial plugin is independent of Google.
