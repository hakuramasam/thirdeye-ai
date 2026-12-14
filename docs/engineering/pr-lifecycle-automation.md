# Automated pull-request lifecycle

The `PR lifecycle automation` workflow reconciles open PRs every ten minutes and on PR, review and check events. It uses only trusted policy code from the default branch; it never checks out or executes a PR head.

## Lifecycle

1. Read the current PR head SHA and its check runs/status contexts.
2. Require the configured CI checks (default: `verify`) to pass on that exact SHA. Any pending or failed check blocks promotion.
3. Route independent reviews. QA and SENTINEL are required for every PR. ARCHITECT is additionally required for architecture, agent-runtime, database, route, team-policy and workflow changes. BLOCKCHAIN is additionally required for wallet/payment/treasury changes.
4. A qualifying Draft is automatically marked Ready for Review after CI passes and reviewer routing succeeds.
5. Auto-merge is enabled only after every required role reviewer has an APPROVED review on the exact current head SHA, all inline review threads are resolved, no current change request remains, and the high-risk/dependency safeguards below pass.
6. GitHub's own branch protection and required checks remain the final server-side enforcement layer. Auto-merge is queued with squash; this workflow does not force-merge.

## Required repository variables

Set these in **Settings → Secrets and variables → Actions → Variables**. Values must be GitHub login names, not display names.

| Variable | Purpose |
|---|---|
| `PR_QA_REVIEWER` | QA GitHub App/bot login |
| `PR_SENTINEL_REVIEWER` | SENTINEL GitHub App/bot login |
| `PR_ARCHITECT_REVIEWER` | ARCHITECT reviewer login, required for applicable diffs |
| `PR_BLOCKCHAIN_REVIEWER` | BLOCKCHAIN reviewer login, required for applicable diffs |
| `PR_REQUIRED_CHECKS` | Comma-separated required check-run names; defaults to `verify` |

If a required reviewer identity is missing, automation fails closed and does not promote or merge. Reviewer logins are intentionally not guessed.

## Owner gates

Diffs touching payment/signing/billing/settlement/key/security/database-schema/production environment/CI workflow/policy paths require the `owner-approved:merge` label before auto-merge. Dependabot PRs require `dependencies-approved`. `hold` and `do-not-merge` always block. These labels are explicit human decisions; agents cannot add them as a substitute for owner approval.

## Safety properties

- Checks, approvals and review threads are evaluated against the current head SHA.
- Stale approvals do not count after a new commit.
- Unresolved inline review threads, changes-requested reviews, failed checks and missing reviewer configuration block auto-merge.
- The script never prints or reads repository secrets beyond the GitHub Actions token.
- The workflow does not deploy, change secrets, provision resources, or authorize production releases.
- High-risk paths require a human owner label even if automated checks and reviews pass.
- Dependabot is not exempt from QA/SENTINEL review.

## Rollout

Configure the repository variables first. Then run the workflow manually with no PR number to reconcile all open PRs. Review its run log; any missing reviewer configuration or blocked PR is reported without merging. The scheduled sweep keeps the lifecycle current for PRs that were already open when the workflow was installed.
