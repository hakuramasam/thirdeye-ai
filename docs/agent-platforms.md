# ThirdEye AI agent platform integrations

This repository supports multiple coding-agent hosts while keeping one canonical team definition.

## Supported project surfaces

| Platform | Project instructions | Agent/skill surface | What it loads |
|---|---|---|---|
| OpenAI Codex | `AGENTS.md` | `.codex/agents/*.toml` + `.agents/skills/*/SKILL.md` | Twelve role-specific subagents and twelve discoverable role skills; HERMES and independent security reviewers are read-only |
| Claude Code | `CLAUDE.md` | `.claude/agents/*.md` + `.claude/skills/*/SKILL.md` | Twelve role-specific subagents and twelve role skills with least-privilege tool lists |
| Cursor | `AGENTS.md` + `.cursor/rules/thirdeye-team.mdc` | Project rules | Team and engineering guardrails |
| GitHub Copilot | `.github/copilot-instructions.md` | `.github/agents/*.agent.md` | Role-specific custom agents |
| Gemini CLI | `GEMINI.md` | `.agents/skills/*/SKILL.md` | Team charter and twelve discoverable role skills |

The files in `team/agents/<role>/SKILL.md` remain the source of role-specific knowledge. Platform adapters must point back to these files rather than fork their contents. `team/platforms.json` records the mapping and `scripts/validate-agent-platforms.mjs` checks it.

## Agent roles

Codex custom subagents are defined in `.codex/agents/`. They inherit the parent session's provider, MCP and approval configuration; reviewer roles are configured read-only, and HERMES has shell execution disabled. Do not interpret these profiles as application-level grants.

There are twelve canonical units: HERMES, PRODUCT, ARCHITECT, BACKEND, FRONTEND, BLOCKCHAIN, INTELLIGENCE, AGENT-ENGINEER, QA, SENTINEL, DEVOPS and DOCS. Their IDs, mandates, ownership paths, handoffs and required deliverables come from `team/organization.json`. GitHub Copilot custom profiles are provided under `.github/agents/`; Claude Code subagents are provided under `.claude/agents/`. Both reference the same canonical role skill packs.

## Tools, resources and knowledge

- **Knowledge:** role packs, architecture docs, policies and workflow playbooks.
- **Resources:** task, agent-message and agent-report JSON Schemas; pipeline definitions; addressable run artifacts.
- **Tools:** in-product `repo_read`, task-scoped `repo_write`, `delegate_to_agent`, `read_artifact`, `http_fetch`, configured MCP tools and policy-guarded x402 fetches. Confirm exact current behavior in `src/agents/`.
- **Workflows:** feature, bugfix and incident pipelines plus the website-build playbook.
- **Evidence:** QA reports, SENTINEL findings, audit events, run telemetry, CI check runs and deployment SHA/health checks.

## Tool authority is not portable

IDE and cloud coding-agent tool lists only filter the tools provided by that host. They do not create or inherit ThirdEye application permissions. In particular, a local editor's `edit` tool is not the in-product `repo_write` grant. The latter is server-enforced and branch/PR-only, with sensitive-path, file-count, byte-count and credential checks. It explicitly refuses writes to agent profiles, project instructions, CI/CD workflows, team authority/pipeline contracts and the runtime's own permission/SSRF/audit enforcement code. These control-plane changes remain owner-managed. The runner currently enables it through run-level `allowWrite` or agent-record `repo_access=write`; policy requires task-scoped grants, so persisted write entitlements need explicit owner approval. External platform profiles must never claim to reproduce those controls.

No repository MCP endpoint is configured by default. This is intentional: MCP server URLs, host allowlists, authentication headers and secrets must be configured and approved in the consuming platform/environment. Do not commit credentials or placeholder endpoints that appear usable.

## Human approval boundaries

No profile grants autonomous production deployment. Money, signer, wallet, treasury, billing, settlement, key, schema, production-secret, customer-data deletion and standing-permission changes remain owner-gated under `team/policies/authority.md`. The separate PR lifecycle workflow may queue eligible PR merges only after its exact-SHA QA/SENTINEL and path-specific reviewer gates pass; high-risk diffs additionally require the explicit owner-approved label.

## Setup

1. Open the repository in the target platform; its project instructions load from the documented path.
2. Choose the relevant role profile or invoke the `thirdeye-team` skill.
3. Ensure the host's MCP integrations are configured separately and minimally.
4. Run `node scripts/validate-agent-platforms.mjs` after changing the roster or any adapter.
5. Validate the exact task with typecheck/tests and independent QA/SENTINEL review as applicable.

## Known limitations

- A role prompt cannot prove the agent actually performed its task. The runtime needs execution evidence and independent checks.
- The repository's current agent runtime still documents gaps in durable task rows and artifact-only delegation in `team/organization.json`.
- This configuration does not automatically provision third-party accounts, install MCP servers, distribute secrets, enable provider-side agent teams, or alter GitHub/Cloudflare settings.

## GitHub Actions audit — 2026-11-23

The repository's workflow set was inspected alongside recent Actions runs.

- CI runs typecheck, the PGlite suite, credential-diff scanning and agent-platform contract validation.
- GitHub-managed CodeQL and Advanced Security dynamic workflows are platform-managed; no duplicate CodeQL workflow is added here.
- Dependency update PRs still require the same current-SHA checks and independent reviews as other PRs.

## GitHub task intake and PR handoff

- `.github/ISSUE_TEMPLATE/agent-task.yml` captures pipeline, accountable owner, objective, testable acceptance criteria, out-of-scope items, dependencies, risk and approvals.
- `.github/PULL_REQUEST_TEMPLATE.md` asks for evidence, exact SHA, CI/test results, independent QA/SENTINEL review, rollback and production approval.
- `.github/dependabot.yml` schedules weekly npm and GitHub Actions updates.

## Automated PR lifecycle

See [PR lifecycle automation](engineering/pr-lifecycle-automation.md). The trusted `.github/workflows/pr-lifecycle.yml` workflow automatically promotes eligible Draft PRs after current-head checks pass, requests role-specific reviewers, and enables squash auto-merge only after exact-SHA approvals, resolved review threads and owner/dependency gates. It never checks out PR code. Configure reviewer login names as repository Actions variables; missing values block automation rather than being guessed.
