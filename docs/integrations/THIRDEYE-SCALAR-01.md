# THIRDEYE-SCALAR-01 — Scalar integration plan

**Status:** Active implementation — Phase 0 inventory and Phase 1 contracts/CI started  
**Target:** Staging first; hybrid Scalar deployment  
**Repository:** `hakuramasam/thirdeye-ai`  
**Base:** `main`  
**Production changes:** None authorized  
**Paid Scalar subscription:** Not authorized  
**Deployment:** Not authorized

## 1. Objective

Introduce Scalar as the API contract, documentation, governance, SDK-generation, and (in a later gated phase) hosted MCP surface for ThirdeyeAI. Keep ThirdeyeAI's Cloudflare Worker/Hono application, authentication, authorization, billing, quotas, durable agent runtime, audit trail, and deployment controls as the system of record.

Hybrid means:
- Self-host the Scalar API Reference component with the ThirdeyeAI application/docs stack where practical; the API Reference is the open-source component.
- Keep OpenAPI contracts in this repository and validate them in GitHub Actions.
- Treat Scalar-hosted Docs/Registry/MCP capabilities as optional managed services. Evaluate on staging only; no paid plan, account provisioning, hosted publication, or production connection is implied by this plan.
- Do not proxy general application traffic through Scalar. Cloudflare remains the application edge/runtime and API gateway.

## 2. Repository findings (read-only inspection on main)

- Hono app wiring and route registration live in `src/app.ts`.
- API route modules include `src/routes/v1.ts`, `src/routes/agents.ts`, and `src/routes/agentApi.ts`; there are additional auth, keys, credits, stats, discovery, artifacts, and other route modules registered by `src/app.ts`.
- The OpenAI-compatible public API currently includes `GET /api/v1/models` and `POST /api/v1/chat/completions`.
- Agent identity endpoints include `/api/v1/agents/register`, `/api/v1/agents/me`, and related identity lifecycle operations. User-owned agent CRUD/run/history and cron routes are in `src/routes/agents.ts`.
- `@modelcontextprotocol/sdk` is already a dependency; existing agents consume external MCP servers through `src/agents/mcp.ts`. This is an MCP client, not evidence of an inbound ThirdeyeAI MCP server.
- Worker configuration is `wrangler.worker.jsonc` with `src/app.ts` as entry point; Pages configuration is separate in `wrangler.jsonc`.
- Existing CI is `.github/workflows/ci.yml`, which runs agent-platform contract validation, TypeScript typecheck, PGlite tests, and a credential-pattern scan.
- No existing OpenAPI contract directory or Scalar integration was found in the inspected main-branch paths. No Scalar-specific branch, issue, or PR was found during the initial repository search.
- The README still contains legacy Vercel deployment instructions. This work must not revive or add Vercel deployment paths; Cloudflare remains the deployment target.

## 3. Proposed repository structure

```text
openapi/
  public/
    inference.yaml
    models.yaml
    api-keys.yaml
    usage.yaml
  internal/
    agent-runtime.yaml
    task-management.yaml
    orchestration.yaml
    qa-review.yaml
    security-review.yaml
  schemas/
  ruleset.yaml
docs/
  integrations/
    THIRDEYE-SCALAR-01.md
  api/
.github/
  workflows/
    api-governance.yml
```

This is a target layout, not a claim that every endpoint is already implemented. Specs must be derived from and tested against the current Hono route behavior. Do not document speculative routes as live endpoints. Keep public and internal contracts physically separate; internal schemas, endpoints, examples, and agent controls must not leak into public docs or MCP discovery.

## 4. Architecture and security boundaries

### Public API reference
- Publish only supported customer/developer endpoints and sanitized schemas.
- Cover model discovery and inference first; add API-key, usage, credits, and agent-identity surfaces only after route-by-route auth and response review.
- Preserve OpenAI-compatible request/response semantics and existing ThirdeyeAI error conventions.
- Never include real keys, internal hostnames, private schemas, or operational secrets in examples.

### Internal agent operations
- Keep internal OpenAPI documents private and separate from the public reference.
- Start inbound MCP integration on a dedicated staging-only endpoint/configuration, disabled by default outside staging.
- Expose a narrow allowlist: inspect the caller's assigned task, read task-scoped artifacts, read permitted capability metadata, submit a task result, and request QA/security review.
- Enforce agent identity, task ownership, task-scoped grants, exact-SHA evidence, and existing audit logging in ThirdeyeAI itself.
- Default deny: no unrestricted task dispatch, arbitrary repo writes, wallet/financial operations, secret retrieval or mutation, production deployment, merge, authority graduation, or self-approval.
- HERMES may coordinate and accept evidence but cannot grant itself authority. QA and SENTINEL remain independent reviewers; each review must bind to the exact commit SHA under review.
- Use separate credentials/authorization profiles for HERMES, QA, SENTINEL, and later agents. Do not share one all-powerful MCP credential across the 12-agent team.
- Require explicit environment binding and fail closed if staging identity/configuration is absent or inconsistent.

### Scalar hosted MCP
- Treat hosted MCP as a later optional adapter, not the source of authorization truth.
- Expose only selected operations from the staging internal OpenAPI contract.
- Use OAuth/caller identity where supported; otherwise use narrowly scoped staging credentials with rotation and audit.
- Do not store secrets in plaintext config fields or commit credentials.
- No production OAuth client, production upstream credential, hosted endpoint publication, or paid Scalar feature until separately approved.

## 5. Workstreams and agent ownership

| Role | Responsibility |
| --- | --- |
| HERMES | Own task plan, dependency order, evidence ledger, and acceptance decision; cannot self-approve security or QA. |
| ARCHITECT | Review route inventory, public/internal contract boundary, and hybrid deployment design. |
| BACKEND | Implement accurate OpenAPI documents and Hono contract alignment. |
| AGENT-ENGINEER | Design and implement restricted inbound staging MCP adapter and task-scoped authorization. |
| QA | Independently test contract validity, route conformance, auth denial paths, and exact-SHA behavior. |
| SENTINEL | Independently review MCP exposure, credential handling, privilege boundaries, and public/internal leakage. |
| DOCS | Build API reference content and examples from approved public specs. |
| DEVOPS | Add staging-only CI/config checks and deployment plan; no deployment execution. |
| FRONTEND | Consume generated public API documentation/SDKs only where required. |
| PRODUCT | Confirm developer-facing API scope and docs navigation. |
| INTELLIGENCE | Review model/inference contract descriptions and provider-neutral terminology. |
| BLOCKCHAIN | Review only the relevant wallet/payment contract schemas; no transaction or wallet operations in MCP. |

## 6. Phased implementation

### Phase 0 — contract inventory (P0)
1. Enumerate actual Hono routes, methods, request/response schemas, middleware, and auth requirements.
2. Mark each operation public, user-session, API-key, agent-identity, admin, or internal.
3. Record sensitive response fields and redact them from docs/examples.
4. Reconcile the inventory with tests; flag undocumented or untested behavior rather than guessing.

### Phase 1 — OpenAPI and governance (P0)
1. Author OpenAPI 3.1 contracts from the route inventory.
2. Split public and internal documents and establish shared schemas.
3. Add Scalar CLI validation/linting and breaking-change detection in a dedicated GitHub Actions workflow.
4. Run checks on PRs only; do not publish or deploy from CI.
5. Require a reviewed ruleset and explicit exceptions for intentional breaking changes.

### Phase 2 — self-hosted API reference (P1)
1. Add the open-source Scalar API Reference to a staging docs surface.
2. Generate the reference only from approved public specs.
3. Verify route links, examples, CORS, CSP, and static asset behavior in local/staging validation.
4. Keep docs publishing/deployment disabled pending separate approval.

### Phase 3 — restricted staging MCP (P1, security-gated)
1. Implement a separate inbound MCP server/route; do not confuse it with the existing outbound MCP client.
2. Bind it to staging-only configuration and separate staging credentials.
3. Expose only the allowlisted read/task-result/review-request operations.
4. Add negative tests for cross-user tasks, cross-agent task access, expired/revoked credentials, privilege escalation, arbitrary URLs, secret access, financial writes, repo writes, production actions, and self-approval.
5. QA verifies the exact SHA; SENTINEL independently reviews the same SHA; HERMES accepts only both evidence sets.

### Phase 4 — optional hosted Scalar services (approval-gated)
Evaluate hosted Registry, Docs, and MCP only after the self-hosted/staging foundation is accepted. Confirm current pricing, data handling, authentication, environment isolation, and export/exit strategy before any account setup or purchase. No paid subscription is part of this work order.

## 7. Acceptance criteria

- [ ] Inventory covers all currently registered routes and their real auth/middleware.
- [ ] Public and internal OpenAPI documents are separate and contain no secrets/private operations in public artifacts.
- [ ] OpenAPI 3.1 documents validate and lint in CI.
- [ ] CI detects breaking API changes and requires an explicit reviewed exception.
- [ ] Specs are tested against actual Hono routes; no invented endpoints.
- [ ] Existing test/typecheck/agent-platform gates remain intact.
- [ ] Scalar API Reference is self-hosted or locally previewed without a paid subscription.
- [ ] Inbound MCP is disabled by default and staging-only when enabled.
- [ ] MCP access is task-scoped, least-privilege, audited, and deny-by-default.
- [ ] QA and SENTINEL independently approve the same exact implementation SHA.
- [ ] No production secrets, production database, production endpoint, paid subscription, merge, or deployment is touched without separate approval.

## 8. Explicit non-goals

- Replacing Cloudflare Workers or ThirdeyeAI's Hono API with Scalar.
- Replacing ThirdeyeAI authentication, authorization, billing, quotas, task persistence, audit logs, or agent orchestration.
- Exposing all 12 agents to a shared unrestricted MCP toolset.
- Routing normal inference traffic through Scalar.
- Enabling production MCP, changing production secrets/configuration, purchasing Scalar Pro/Business/Enterprise, or deploying any component.

## 9. Implementation progress

### Implemented on `feat/thirdeye-scalar-01`
- [x] Initial public OpenAPI 3.1 contract for the verified inference operations: `GET /api/v1/models` and `POST /api/v1/chat/completions`.
- [x] Separate private agent-operations OpenAPI boundary. It intentionally contains no operations until runtime authorization is verified.
- [x] Repository route-registration inventory with initial auth/sensitivity classification.
- [x] Spectral ruleset and dedicated GitHub Actions workflow using Scalar CLI validation and linting.
- [x] Local Scalar API Reference preview instructions. The CLI preview is local and does not publish or deploy.
- [x] No Scalar platform key, paid feature, hosted publishing, application runtime dependency, production secret, database, or deployment used.

### Not yet accepted / blocked on evidence
- [ ] Full operation-by-operation inventory across all registered route modules and tests.
- [ ] Runtime conformance tests for OpenAPI request/response schemas.
- [ ] Breaking-change detection. The current workflow validates and lints; it does not yet claim to enforce semantic compatibility.
- [ ] Bundled self-hosted API Reference assets and a staging-only serving route. The repository's current Worker/static-asset topology must be verified first; no production route will be added as a shortcut.
- [ ] Inbound staging MCP server. The current code is an MCP client; safe inbound tools depend on a verified durable task/ownership/authority interface. Do not implement a parallel task authorization model or expose user-owned agent CRUD/run routes as a substitute.
- [ ] Independent QA and SENTINEL review of the same exact implementation SHA.
- [ ] Hosted Scalar Registry/Docs/MCP evaluation. This remains optional and requires separate approval; no paid plan or hosted publication.

### Next implementation gate

Continue by expanding the route inventory and adding contract conformance tests from actual handlers. In parallel, inspect durable task persistence, ownership predicates, artifact authorization, audit recording, and existing HERMES/QA/SENTINEL interfaces before writing the inbound MCP adapter. Keep all runtime MCP configuration absent/disabled until those controls are implemented and independently reviewed. Any docs publication, hosted Scalar account setup, paid feature, production secret, merge, or deployment requires separate approval.


## 10. Five-gate remediation status (2026-12-10)

This section supersedes earlier progress notes where they conflict.

### Gate 1 — semantic compatibility enforcement

- [x] Added the oasdiff breaking-change action to pull-request API governance.
- [x] The action compares against the base-branch public contract and fails on WARN-or-higher changes when a baseline exists. The first-contract PR detects the absent baseline and records a notice instead of producing a false failure; subsequent PRs compare against the merged contract.
- [x] Disabled remote review upload (`review: false`); comparisons remain in CI.
- [x] Pinned the action to the exact source revision verified in the initial workflow run.
- [x] Fetches the PR base branch before the comparison.
- [x] API governance CI passed on run 48596233645: public/internal OpenAPI validation and lint succeeded; the first-contract baseline was correctly detected; the no-hosted-publishing check passed. Semantic diff was correctly skipped because main has no previous public contract. Future API changes will be compared against the merged baseline. Earlier failures exposed and fixed an unsupported Spectral rule identifier, the initial-baseline case, and a safety grep self-match.
- Breaking changes are blocked rather than silently waived. Any intentional breaking change must be reviewed explicitly and accompanied by the appropriate API version decision.

### Gate 2 — reusable contract schemas and governance

- [x] Public contract remains the source of truth and contains reusable `components/schemas` and `components/responses`.
- [x] Public and internal contracts remain physically separate; the internal contract is deliberately empty.
- [x] Repository Spectral rules enforce operation IDs, tags, success responses, and warn on missing contact metadata.
- [ ] The Scalar-hosted custom ruleset could not be created through the current API; repository CI is the enforceable governance surface for now.
- [ ] Runtime conformance tests against actual Hono handlers remain a separate required follow-up; schema validity is not proof of handler conformance.

### Gate 3 — existing Scalar documentation project

- [x] Reused the existing `thirdeyeai` docs project.
- [x] Added the public API reference to `scalar.config.json` navigation, pointing at `openapi/public/openapi.yaml`.
- [x] The existing project reports `lastPublished: null`; no hosted docs publication was initiated.
- [x] No new project or paid plan was created.

### Gate 4 — SDK generation evaluation

- [x] Created the TypeScript SDK target for contract version `1.0.0`; Scalar reports it as the current target.
- [ ] A completed Scalar SDK build artifact and consumer-install test must still be recorded before calling the hosted TypeScript SDK accepted.
- [x] No-cost CI smoke generation passed for TypeScript (`typescript-fetch`) and Python using pinned OpenAPI Generator CLI v7.28.0; generated files stayed in the runner temp directory and were not published.
- [ ] Inspect generated auth, streaming/SSE handling, model types, and package metadata; smoke generation alone is not a release-quality SDK acceptance test.
- Scalar's free-tier limit still prevents adding Python as a second hosted Scalar target. No upgrade or paid build was attempted.

### Gate 5 — staging MCP and independent authority boundary

- [x] Verified that the repository has durable task persistence (`src/agents/tasks.ts`), ordered job execution (`src/agents/job-resolution.ts`), and an artifact registry with account-scoped reads (`src/agents/artifacts.ts`).
- [x] The job dispatcher passes task, pipeline, stage, and correlation context into `runAgent`; repository writes are withheld and the dispatcher stops before the release stage.
- [ ] Inbound MCP is not implemented. The existing `src/agents/mcp.ts` is an outbound client; the verified job dispatcher is a module, not an authenticated inbound MCP/API surface.
- [ ] Before exposing MCP tools, implement and test a staging-only caller identity binding, task-owner authorization, exact-task artifact reads, auditable result submission, and review-request operations. Do not expose unrestricted agent CRUD/run routes.
- [ ] No Scalar MCP server has been created; the Scalar account currently reports an empty MCP-server list.
- [ ] QA and SENTINEL must independently review the same final implementation SHA. HERMES may accept only after both reviews are recorded; no authority graduation is implied by this documentation/contract work.

### Execution boundary

No production deployment, merge, hosted docs publication, hosted MCP server, paid Scalar upgrade, production secret, or production database mutation was performed by this remediation. PR #152 remains a draft pending its checks and independent reviews.
