# Preparing a consultation

Send one bounded question with its constraints, observed behavior, relevant code and evidence. Separate quoted material from instructions. Include file paths relative to the project and the exact inputs needed to reproduce the problem. With workspace access, Antigravity can search the private project copy for supporting code.

- For diagnosis, ask for ranked hypotheses and checks that distinguish them.
- For a design choice, give the alternatives equal context and ask for trade-offs against the same requirements.
- For a fix, provide the current code and invariants and ask for a minimal patch and verification steps.
- For an independent assessment, withhold your preferred answer and other reviewers' findings.

Never send credentials, unrelated logs, internal host instructions or a whole conversation by default. Do not spend extra effort to compensate for missing evidence.

## Build the request

1. State the user's goal, observable acceptance criteria and the exact scope. Name the questions that need an independent answer.
2. Separate facts, constraints and open questions. Include minimal relevant excerpts with path and line numbers, expected and actual results and any checks already run. Label unverified reports.
3. Pick one deliverable. For diagnosis request the smallest distinguishing test for each plausible cause. For a design choice request consequences and failure modes against the same criteria. For an explicit fix request ask for a minimal diff with affected invariants and a regression check.
4. For a continuation identify what changed and what remains unresolved. Use the same conversation only for the same topic. Ask for missing evidence when the supplied material cannot resolve a question.

## Avoid common mistakes

Do not ask the reviewer to access files outside the authorized material,
run tests, apply a fix or access another chat. In text-only mode include the
necessary code. Avoid leading questions, predetermined finding
counts and requests for agreement. A review of an excerpt covers only that
excerpt. Keep instructions and quoted evidence separate.
