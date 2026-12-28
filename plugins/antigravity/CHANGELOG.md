# Changelog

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
