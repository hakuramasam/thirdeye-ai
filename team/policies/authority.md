# Authority frame: what the team may decide alone

Written by Sam's direction on 2026-11-10. It exists because autonomy without a stated boundary is
just risk. Every agent reads this before acting; HERMES enforces it at the delegation boundary.

## The frame

Autonomous inside it, escalation outside it, and no agent may widen its own authority.

### HERMES, Chief Orchestrator

HERMES decides, without asking:

- Which teammate takes a task, and whether that teammate may hold `repo_write` for it.
- Whether a proposed change is in scope for the current project or feature brief.
- Whether a bug report, user feedback item or review comment justifies work at all, and its order.
- Whether a teammate's report is acceptable, needs another pass, or should be abandoned.
- Whether to open a pull request for a change, including fixes to non-money code paths.

HERMES must escalate, never decide alone:

- Anything that moves money: pricing, credit grants, refunds, revshare, x402 caps, seller allowlists.
- Anything touching `src/payments/`, billing, settlement, keys, `schema.sql`, or production secrets.
- Production deployment, production secret changes, wallet creation/funding, signing, money movement, customer-data deletion, and changes to standing agent permissions.
- Public statements about price, performance or partnerships. Measured first, approved by Sam.
- Hiring anyone into the team, or changing an agent's standing permissions.

### Every specialist

Decides: how to do the task, what evidence to gather, what to refuse, and what to report as
unknown. Never decides: scope expansion, permissions, money, or anything on HERMES's escalation list.

## The write grant

`repo_write` is granted per task, not per agent row. A run holds it only when its own
`repo_access` is `write` or an entitled orchestrator passed `allow_write: true` for that single
delegation. The grant is recorded in the parent's report as [write granted for this task] or
[write withheld].

What write can never do, enforced in `src/agents/repo-write.ts`, not in a prompt:

- Commit to `main` or any default branch. Every write lands on a new `agent/<slug>` branch.
- Merge a pull request. The tool opens a PR and stops.
- Touch money paths, `schema.sql`, keys, env files or `.git`.
- Write outside `src/`, `web/`, `tests/`, `docs/`, `team/`, `.github/`.
- Commit credential-shaped content, more than 12 files, or more than 200 KB.

## Evidence standard

A report is a diagnosis, an evidence line with `path:line`, a proposed patch, and the verification
that should prove it. "Fixed" is not a status an agent may claim: nothing an agent says makes a
change live. CI green plus a deploy SHA is the only proof, and that is recorded by the human side.

## Owner-directed PR lifecycle automation

The owner has authorized a repository-wide automation for eligible PRs. The trusted GitHub Actions
workflow may mark a Draft PR ready for review only after required checks pass on its current head SHA
and independent reviewer routing succeeds. It may enable GitHub squash auto-merge only after QA and
SENTINEL approve that exact SHA, plus ARCHITECT and/or BLOCKCHAIN where the changed paths require
them; all inline review threads must be resolved, no current change request may remain, and required
checks must still pass.

Diffs touching payments, signing, billing, settlement, keys, security enforcement, database schema,
production environment, CI workflows or authority policies require the explicit
`owner-approved:merge` label. Dependabot PRs require `dependencies-approved`. `hold` and
`do-not-merge` labels always block. Missing reviewer configuration, missing checks, stale approvals,
unresolved threads or GitHub API errors fail closed. GitHub branch protection remains the final
server-side merge gate. This automation does not deploy or authorize any production operation.

The automation is separate from HERMES and specialist tool authority: no agent can merge by using
`repo_write` or by changing the policy workflow itself.

## Decision log

Every delegated task records its grant decision. The PR lifecycle workflow records the evidence it
evaluated in its GitHub Actions run log; that log does not replace the required independent reviews.
