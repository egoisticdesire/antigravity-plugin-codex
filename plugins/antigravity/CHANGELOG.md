# Changelog

## 1.3.0

- Let Antigravity read repository text and large Git changes on demand from a private copy. Keep snapshot-only reviews and approved Stop checks limited to the selected diff.
- Add a terminal companion that shares jobs, conversation IDs, progress and cancellation with the MCP server.
- Remove the four-job cap and the 15-minute deadline for manual reviews and tasks.
- Support read-only workspace consultations and patch proposals. Keep excerpts and handoffs separate from workspace access.
- Report CLI version and sign-in state during setup. Retain the CLI defaults unless a profile is requested.
- Distinguish rejected model selections from exhausted quota before the first turn.
- Protect active jobs and scoped continuations across concurrent launches and checkout changes.

## 1.2.0

- Discover model profiles with `agy models` and keep CLI defaults unless explicitly overridden.
- Validate structured adversarial reviews against the expected verdict format.
- Match local Antigravity projects and request CLI conversation titles on macOS and Linux.
- Save finished jobs for named sessions in the Codex profile and coordinate concurrent follow-ups.
- Check workspace and CLI identity during job lookup and before submitting approved Stop reviews.
- Distinguish exhausted quota from the plugin timeout and report CLI reset intervals.

## 1.1.1

- Set the Interrupt hook timeout to three seconds to prevent a Codex loading warning.

## 1.1.0

- Replaced the single audit skill with eight namespaced chat skills.
- Added optional slash routing and a stop review bound to one approved snapshot.
- Added an installation offer, review size estimates, job phases, summaries and follow-up commands.
- Added task consultation, proposed patches, context handoff and a resume candidate lookup.
- Added scoped job lists, bounded waits, latest-result lookup and cancellation of a sole active job.
- Added reconnect support for named sessions on macOS and Linux.

## 1.0.0

- Renamed the marketplace to `antigravity-plugin-codex` and added the plugin icon.
- Added the Codex marketplace package, audit skill and seven local MCP tools.
- Added working-tree and branch reviews, adversarial reviews and text-only consultations.
- Added concurrent jobs, cancellation and explicit conversation follow-ups within one connection.
- Preserved Antigravity defaults unless a caller supplies model or effort overrides.
- Added snapshot size checks and CLI permission restrictions for review requests.
