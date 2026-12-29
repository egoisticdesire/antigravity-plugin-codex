# Command and runtime comparison

Compared with [OpenAI's Claude Code plugin at db52e28](https://github.com/openai/codex-plugin-cc/tree/db52e28/plugins/codex),
[the Claude fork at f0aae77](https://github.com/egoisticdesire/codex-plugin-claude/tree/f0aae77/plugins/codex)
and [the Antigravity fork at 1c5eec7](https://github.com/egoisticdesire/codex-plugin-antigravity/tree/1c5eec7/plugins/codex).

## User workflows

The first column covers both Claude Code variants. Codex adds the plugin namespace
to each skill.
See [chat examples](./README.md#commands-in-chat) for the optional slash aliases.

| Claude Code | Antigravity host | Codex host | Implementation |
| --- | --- | --- | --- |
| `/codex:setup` | `/codex-setup` | `$antigravity:setup` | CLI initialization, approved installation, profile selection and local gate control |
| `/codex:review` | `/codex-review` | `$antigravity:review` | Fresh Git review with read-only project search, optional focus and large changes available on demand |
| `/codex:adversarial-review` | `/codex-adversarial-review` | `$antigravity:adversarial-review` | Native JSON Schema and local verdict validation for design and failure analysis |
| `/codex:rescue` | `/codex-rescue` | `$antigravity:rescue` | Consultation, diagnosis, proposed patch, fresh or resumed conversation |
| `/codex:status` | `/codex-status` | `$antigravity:status` | Job phases, summaries, follow-up commands, retained history, bounded wait and gate status |
| `/codex:result` | `/codex-result` | `$antigravity:result` | Explicit ID or latest terminal job, including failure and cancellation |
| `/codex:cancel` | `/codex-cancel` | `$antigravity:cancel` | Explicit ID or sole active job |
| `/codex:transfer` | Omitted | `$antigravity:transfer` | Fresh conversation seeded with approved context from chat or an export |

Both review skills estimate the Git scope and ask once about execution mode in interactive use unless the caller already specified it. Autonomous runs wait by default.

## Host boundaries

| Source component | Codex implementation |
| --- | --- |
| Command files, agent and native delegation | The source Rescue flows use a host subagent. Here the lead calls MCP directly. Antigravity activity appears in tool results in the current chat without a separate Codex subagent. |
| Concurrent jobs and waiting | Independent jobs have no fixed plugin cap or manual review deadline. Polls and the optional Stop hook have separate time budgets. A running poll result keeps the same job ID. |
| CLI runtime, prompting and result handling skills | Shared [runtime](./plugins/antigravity/skills/review/references/runtime.md), [prompting guide](./plugins/antigravity/skills/rescue/references/prompting.md) and [result procedure](./plugins/antigravity/skills/result/SKILL.md) |
| Setup and authentication | Report CLI and Node.js versions, sign-in or key configuration, model catalog and an empty startup probe. Offer the official installer once in chat if missing. Sign-in remains interactive. Startup does not verify quota. |
| Companion script | [Terminal commands](./plugins/antigravity/MCP.md#terminal-options) share validation, session scope, profiles, job lookups and cancellation with MCP. Git reviews default to auto in chat and the terminal. Direct MCP callers retain the working-tree default. |
| MCP argument names | Both `threadId` and `conversationId` select a known discussion. The runtime accepts `resumeLast`, `fresh`, `write` for a proposal and both source gate switches. A fresh non-resumable task stays out of plugin continuation. |
| Thread controls in the two forks | Use fresh conversations, explicit conversation IDs or a scoped resume candidate. The plugin tries CLI naming with /rename on macOS and Linux. No automatic archive, mark-read, unread or guaranteed ephemeral mode. |
| Native reviewer and write-capable rescue | Both Git reviews support inline and self-collected changes. Antigravity reads a private copy of repository text with its native file tools. The plugin runs Git. Rescue supports workspace investigations and proposed patches. Codex applies authorized changes and runs tests. |
| Claude transcript transfer | The CLI accepts a new prompt and can resume an ID. Transfer sends a sanitized summary, without importing private transcript storage or replaying tool calls. |
| Session lifecycle, detached jobs and broker state | On-demand Unix worker for named sessions, automatic idle exit and durable named job results per checkout. Anonymous history stays in memory. Windows and anonymous requests retain connection-local job control. |
| Stop gate and prompts | UserPromptSubmit routes slash aliases and requests a scoped preflight. Stop reviews only a matching approved snapshot and blocks on material findings or inconclusive results. Named sessions retain non-resumable Stop jobs. Interrupt retires unused approvals. No transcript is sent. |
| Manifests, hooks, artwork and discovery | Codex plugin manifest, marketplace, stdio MCP configuration, bundled hooks, plugin icon and per-skill UI metadata |
| Build, tests and licensing | Locked TypeScript checks, version checks, fake CLI and isolated Git fixtures. CI covers Linux and Windows, with macOS and additional Node versions on manual runs. Runtime uses Node built-ins. Both Apache notices and the brand attribution remain in the package. |

The plugin does not invoke Codex recursively, install another CLI automatically,
read internal chat logs, grant itself hook trust or change another project's configuration.
