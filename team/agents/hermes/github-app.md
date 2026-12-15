# thirdeye-hermes GitHub App — registration record and review gates

Source procedure: TDA-HERMES-GITHUB-APP-SETUP (owner-provided registration guide, 2026-12).
This file is the non-secret agent-registry record required by section 11 of that guide.
It contains names, identifiers, and checklists only. It must never contain a private key,
webhook secret, JWT, or installation token.

## Handoff record

| Field | Value |
| --- | --- |
| role_key | `tdt_hermes` |
| app_name | `thirdeye-hermes` |
| app_owner | `hakuramasam` |
| app_id | `PENDING — recorded only after the owner registers the App and reads the real value from the App settings page. Never guessed or copied from another App.` |
| installation_id | `PENDING — recorded only after the owner installs the App on the repository and reads the real value. Never confused with the App ID, slug, account ID, or the QA/SENTINEL installation IDs.` |
| repository | `hakuramasam/thirdeye-ai` |
| installation_scope | `selected_repository_only` |
| visibility | `private` (installable only on this account) |
| permission_profile | See "Permission baseline" below; superseded by the QA/SENTINEL-reviewed matrix once reviews complete |
| webhook_enabled | `false` until an approved, deployed HTTPS receiver with signature validation exists |
| webhook_endpoint | not configured |
| secret_reference_app_id | `THIRDEYE_HERMES_APP_ID` |
| secret_reference_private_key | `THIRDEYE_HERMES_PRIVATE_KEY` |
| secret_reference_installation_id | `THIRDEYE_HERMES_INSTALLATION_ID` |
| secret_reference_webhook | `THIRDEYE_HERMES_WEBHOOK_SECRET` (only if webhooks are ever enabled) |
| secret_values_in_this_record | NEVER |
| runtime_environment | staging |
| authority_status | `pending_independent_review` |
| qa_review | pending |
| sentinel_review | pending |
| owner_approval | pending |
| verified_commit_sha | pending (filled only after a staging authentication test at an exact SHA) |

Architecture rule (non-negotiable): one canonical agent role = one dedicated GitHub App
identity = one independently managed credential set. HERMES must not use, borrow, copy, or
share the credentials of `thirdeye-qa`, `thirdeye-sentinel`, or any other agent.

## Registration checklist (owner actions, GitHub UI)

Registration is an account-owner action performed at https://github.com/settings/apps;
it cannot be delegated to an agent and must not use the App-manifest automation flow.

1. Sign in as `@hakuramasam`; confirm the account before creating anything.
2. "New GitHub App": name exactly `thirdeye-hermes`; homepage `https://github.com/hakuramasam/thirdeye-ai`.
3. Callback URL blank; OAuth during installation OFF; Device Flow OFF; Setup URL blank.
4. Webhooks: "Active" unchecked; no placeholder or untested URL.
5. Installable where: "Only on this account".
6. Create the App; record the real App ID from the settings page (identifier, not a secret).
7. Install on `hakuramasam/thirdeye-ai` via "Only select repositories"; nothing else selected;
   record the real Installation ID.
8. Generate exactly one private key; store the PEM only in the approved secret manager
   (`THIRDEYE_HERMES_PRIVATE_KEY`); never commit, paste, or log it.
9. Stop after registration. Creating the App does not authorize it to act autonomously.

## Permission baseline (proposed; subject to QA/SENTINEL review and owner approval)

Read-only starting baseline. Every granted permission must map to an actual HERMES runtime
code path; any permission the deployed runtime does not use must be removed. If an API call
fails for a missing permission, identify the exact endpoint first, then request only the
narrow permission with documented reason and owner approval.

Repository permissions:

| Permission | Proposed | Runtime use that justifies it |
| --- | --- | --- |
| Metadata | Read-only | Required by GitHub for every installed App |
| Contents | Read-only | HERMES inspects repository files and commit metadata to plan and verify tasks |
| Pull requests | Read-only | HERMES reads PR state, changed files, and review status to sequence reviews; it never writes reviews or merges |
| Checks | Read-only | HERMES reads check-run results; CI green advances only the exact-SHA technical gate, never authority |
| Commit statuses | Read-only | HERMES reads commit status contexts when verifying a head SHA |
| Actions | Read-only | HERMES reads workflow run/job status; write is never granted |
| Issues | Read-only | HERMES reads issue state for task intake; it does not post through the App |
| Deployments | No access | HERMES must not gain deployment authority through this App |
| Administration | No access | Never |
| Secrets | No access | Never |
| Variables | No access | — |
| Environments | No access | — |
| Webhooks (repo permission) | No access | Webhooks disabled |
| All other repository permissions | No access | Until a specific, documented, tested, owner-approved operation exists |
| Organization permissions | All: No access | — |
| Account permissions | All: No access | — |
| Write permissions | None in the baseline | Any future write permission requires: named feature + exact API operation, threat/risk analysis, task-scoped authorization design, tests proving unauthorized operations fail, independent QA review, independent SENTINEL review, owner approval of the exact permission change and target SHA |

Never grant: Contents write, Pull requests write, Checks write, Actions write, Administration
(any), Secrets (any), or Workflows write without a separately reviewed, owner-approved milestone.

## Authentication and token lifecycle (runtime contract)

1. Runtime reads `THIRDEYE_HERMES_APP_ID` and `THIRDEYE_HERMES_PRIVATE_KEY` from the approved secret manager.
2. Runtime signs a short-lived JWT with the App private key.
3. Runtime exchanges the JWT for an installation access token for the exact recorded installation.
4. Runtime uses the installation token for the GitHub API and discards it on expiry.
5. Runtime binds every operation to the expected installation and repository, requests minimum
   permissions per operation, never logs JWTs/tokens/keys, and fails closed when the repository
   or installation identity is wrong. No agent may choose an arbitrary installation ID or
   repository from untrusted task text.

## Authority boundaries while the staging evidence gate is active

- HERMES may inspect authorized repository/PR state within the granted read-only permissions.
- HERMES may dispatch only explicitly authorized tasks and delegate only to approved QA and
  SENTINEL roles under the current staging policy.
- Independent QA and SENTINEL review is preserved; reviews bind to the exact current commit SHA
  and are rejected as stale after the head SHA changes.
- HERMES must not approve its own work, merge PRs, bypass branch protection, enable production
  authority, expand its own permissions or secret access, or treat a passing CI check as an
  approval to graduate authority.
- App identity is not authority policy: task-scoped permissions are enforced independently of
  GitHub App permissions (per `team/policies/authority.md` and the authority control plane).

## Governance classification (authority control plane)

- Registering the App and granting its installation access is a `permission_change` capability:
  `owner_only`, requiring an owner decision with quotable citation and independent review.
- Enabling HERMES runtime access is a separate `permission_change` + `dispatch_approval`
  decision: `owner_only`, gated on QA and SENTINEL independent review of the App's permissions
  and staging authentication, and recorded as an authority record validated against
  `team/policies/authority-tracking.schema.json` per `team/workflows/authority-evaluation.workflow.json`.
- Until every acceptance item below is accepted, `authority_status` stays
  `pending_independent_review` and no runtime code may authenticate as this App.

## QA independent review checklist (before runtime enablement)

- [ ] App name is exactly `thirdeye-hermes`; owner is `@hakuramasam`; App ID recorded accurately.
- [ ] Installation ID recorded accurately; installation restricted to `hakuramasam/thirdeye-ai`; no other repositories selected; not confused with QA/SENTINEL installations.
- [ ] Registered permission matrix matches this record's baseline (or the owner-approved delta); every granted permission has a documented runtime use; no unapproved write permission.
- [ ] Webhooks disabled (or, if later enabled: HTTPS receiver approved/deployed, SSL verification on, HMAC SHA-256 validation, replay/idempotency handling, event allowlist).
- [ ] Staging authentication test passes at an exact commit SHA: JWT → installation token for the recorded installation → read-only API call against the target repository succeeds.
- [ ] Negative scope tests: an API write operation (e.g. comment, check create) fails with insufficient permission; a request against a repository outside the installation fails closed.
- [ ] No secret material (PEM, webhook secret, token, JWT) appears in repository files, CI logs, or this record; only secret names are documented.
- [ ] Runtime (when wired) uses the HERMES App identity, not QA/SENTINEL credentials.

## SENTINEL independent security review checklist (before runtime enablement)

- [ ] App is private ("Only on this account"); installation scope is the single repository.
- [ ] Permission matrix is least-privilege: every non-Metadata read maps to a real code path; zero write/administration/secrets grants; organization and account permissions all No access.
- [ ] Private key exists only in the approved secret manager under `THIRDEYE_HERMES_PRIVATE_KEY`; single active key; rotation and compromise procedure documented (revoke, contain, regenerate, audit).
- [ ] Secret names in CI/runtime (`THIRDEYE_HERMES_APP_ID`, `THIRDEYE_HERMES_PRIVATE_KEY`, `THIRDEYE_HERMES_INSTALLATION_ID`) resolve to the approved staging secret store; no production secrets created.
- [ ] Token lifecycle fails closed: wrong installation, wrong repository, expired token, and over-broad token requests are rejected; tokens are short-lived and never persisted or logged.
- [ ] Authority boundaries hold independently of App permissions: no self-approval, no merge capability, no branch-protection bypass, no production deployment path, no permission self-expansion.
- [ ] Staging evidence gate still in force: this App registration did not lift autonomous dispatch or production authority; HERMES runtime access remains disabled until this review, QA review, and owner approval are complete.
- [ ] Evidence package present: App settings URL (non-credential), App ID, Installation ID, installation scope, permission matrix, webhook status, secret-store key names (no values), staging auth test result, exact tested SHA, reviewer, date.

## Completion / acceptance criteria

Registration is complete only when: the App exists with the exact name and correct owner; the
App is private; installation is restricted to `hakuramasam/thirdeye-ai`; the permission profile
is reviewed and least-privilege; webhooks are disabled or correctly secured and tested; the
private key is stored in an approved secret manager; the HERMES runtime authenticates with its
own App identity; staging authentication and repository-scope tests pass; QA independently
verifies the implementation; SENTINEL independently verifies security and authority boundaries;
the owner approves the completed evidence.

Until then: do not report "HERMES is fully connected", "HERMES is autonomous", or "all 12
GitHub Apps are ready" based on registration alone.
