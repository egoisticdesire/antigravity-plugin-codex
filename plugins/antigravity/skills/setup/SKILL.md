---
name: setup
description: Check Antigravity CLI startup, supported profiles or the optional stop review gate when the user requests Antigravity setup.
---

# Antigravity setup

Accept `--cwd DIR` (alias `-C`) to select an authorized workspace. Resolve it to an absolute directory before any lookup or preflight. With `--json` return the final MCP payload as JSON, preserving errors and excluding local preview content. These are host options. Strip them before processing command arguments and preserve literal text after `--`.

Use the installed antigravity MCP server. Run only as the lead. Keep the workspace unchanged.

- For a readiness check call `antigravity_setup` with the current absolute `cwd`. Pass `--model` as `model` and `--effort` as `effort` only when requested or required by applicable instructions. Pass the exact model ID including its effort suffix. Never guess a fallback.
- Report initialization, CLI and Node.js versions, `authStatus`, requested overrides, gate configuration and requested profile information. Distinguish the live catalog from the bundled fallback using `catalogSource`. A configured key or unknown authentication state does not establish sign-in. Startup cannot prove available quota, access to all profiles or a successful model turn.
- For `--enable-review-gate`, `--disable-review-gate` or `--gate-status`, call the same tool with `cwd` and `reviewGate` set to `enable`, `disable` or `status`. Reject conflicting switches. These are local operations. Do not start a probe unless requested separately. Change the setting only on an explicit user request.
- The gate applies to this exact directory. Explain that approved changes can trigger a paid automatic review at Stop. Tell the user that Codex must trust UserPromptSubmit and Stop in Settings > Hooks or `/hooks` for automatic review. Never grant trust for them.
- If the CLI is missing from the MCP PATH, check whether it is already installed outside that PATH. For an existing installation explain how to refresh the MCP environment. For authentication failures suggest `agy login`. Do not collect credentials or reinstall on authentication errors.
- Only when the CLI is genuinely missing and the platform supports the [official installer](https://antigravity.google/docs/getting-started/?tab=cli), offer "Install Antigravity CLI (Recommended)" and "Skip for now" once. Explain that this runs Google's installer. Install only with explicit approval. Without an answer or on a skip, preserve the original setup report.
- On macOS or Linux with curl and Bash use `curl -fsSL https://antigravity.google/cli/install.sh | bash`. On Windows use PowerShell with `Invoke-RestMethod https://antigravity.google/cli/install.ps1 | Invoke-Expression`. Never substitute an unofficial installer. Check the exit status, verify `agy --version`, then rerun the same setup probe with the original selection. Report the final result, including any need to refresh PATH or sign in.
- Report unsupported thread modes explicitly. The CLI has no equivalent of marking a Codex thread read, archiving it, or guaranteeing an ephemeral conversation.
