# GitHub identities for the 12-agent team

## Decision

Use **one dedicated GitHub App per agent**, which gives each role a distinct generated `[bot]` actor and independently revocable installation credentials. Do not create 12 human GitHub accounts, share a human PAT, or give all agents one shared App identity.

The machine-readable source of truth is `team/github-identities.json`. Its status is deliberately `proposed_not_provisioned`: this PR defines the architecture and enforcement contract; it does not register Apps, create keys, install Apps, or change repository settings.

## First rollout: QA and SENTINEL

Register two separate GitHub Apps:

- `thirdeye-qa`: read repository contents, pull requests and metadata; write **checks only**. It publishes a QA evidence check bound to the exact full commit SHA.
- `thirdeye-sentinel`: same read-only repository access; write **checks only**. It publishes an independent security review check bound to the exact full commit SHA.

They must use separate App registrations, bot actors, private keys, installation tokens, workflows/check producers, and audit identities. Neither receives contents-write, pull-request-write, administration, secrets, environment, or merge authority. Their check outputs are not GitHub approving reviews and cannot replace human owner approval.

Required check names should be stable and distinct, for example `thirdeye-qa / independent-review` and `thirdeye-sentinel / security-review`. The check-run writer must reject a result unless its subject SHA equals the PR's current head SHA. A changed head invalidates both results and requires reruns.

## Expand to all 12

The manifest maps the complete live roster: HERMES, ARCHITECT, PRODUCT, FRONTEND, BACKEND, INTELLIGENCE, AGENT-ENGINEER, BLOCKCHAIN, SENTINEL, QA, DEVOPS and DOCS. Each role receives its own App identity. Builder identities receive only repository contents and pull-request write permissions needed to open a task branch and PR. HERMES, ARCHITECT, PRODUCT and DEVOPS begin read-only. BLOCKCHAIN remains a restricted builder and gains no financial or production authority.

GitHub permissions are only the outer repository boundary. Application-level authorization remains mandatory: every write must also carry a durable task owned by the authenticated agent, an active task state, an explicit task-scoped grant, and a current ownership/status recheck immediately before the write.

## Credential and token lifecycle

1. Keep each App private key in the approved secret store, never in Git, source files, environment examples, prompts, artifacts, or logs.
2. Mint short-lived installation access tokens server-side for one repository and the minimum required permissions.
3. Never return private keys or installation tokens to model context or agent tools.
4. Rotate/revoke one App without affecting the other 11 identities.
5. Audit App slug, installation, agent id, task/run id, repository, branch, exact SHA, requested permission set, issuance time and action outcome. Do not log token values.

## Merge and release boundary

No agent may administer GitHub, alter rulesets, install Apps, approve its own work, merge, or deploy production. QA and SENTINEL produce independent evidence checks; a human owner retains required approval and merge authority. Require both checks and a human approval for sensitive changes. Branch protection/ruleset configuration must be verified manually after App provisioning.

## Provisioning sequence

1. Owner registers and installs QA and SENTINEL Apps on this repository only.
2. Store their private keys and webhook secrets in the approved secret store.
3. Implement the check-run publisher and exact-SHA binding; test spoofed identity, stale SHA, missing task, duplicate result and revoked installation cases.
4. Require both check names in repository rulesets; retain human approval as a separate requirement.
5. Verify QA and SENTINEL can publish only their own check types and cannot write source, approve, merge, or deploy.
6. Roll out the remaining ten Apps using the manifest's least-privilege profiles.
7. Reconcile audit records against GitHub actor and check-run IDs.

**Not provisioned by this PR:** GitHub Apps, bot accounts, installation IDs, private keys, webhook secrets, branch protection, rulesets, CI credentials, production or staging settings.


## Automated check implementation

Two separate GitHub Actions workflows now define the first operational integration:

- `.github/workflows/thirdeye-qa.yml` runs the agent platform contract validator, TypeScript typecheck and full test suite, then publishes `thirdeye-qa / independent-review`.
- `.github/workflows/thirdeye-sentinel.yml` runs a deterministic PR diff security screen, then publishes `thirdeye-sentinel / security-review`.
- `scripts/publish-agent-check.mjs` verifies the event SHA and re-fetches the live PR head immediately before publishing. It refuses stale SHA, wrong base repository, unsupported event, or a missing dedicated App token. There is no shared-token fallback.
- The two workflows use separate secrets: `THIRDEYE_QA_APP_ID` / `THIRDEYE_QA_APP_PRIVATE_KEY` and `THIRDEYE_SENTINEL_APP_ID` / `THIRDEYE_SENTINEL_APP_PRIVATE_KEY`. Each App must be installed only on this repository with checks:write, contents:read and pull_requests:read.

The SENTINEL automation is deliberately described as a deterministic security screen, not a complete AI security review. It checks added diff lines for common credential patterns, rejects `permissions: write-all` and `pull_request_target` in changed workflows, and runs `git diff --check`. Human SENTINEL review remains required for architecture, authorization, concurrency, replay, data handling and threat-model issues.

Until both Apps are separately provisioned and the repository's ruleset requires both check names, these checks are not operational merge gates. Missing App credentials cause the workflows to fail closed; they never silently publish under the shared Actions identity.
