# ThirdeyeAI Full Agent Wallet System

**Status:** Proposed architecture / staging-first  
**Decision:** Hybrid custody (option C)  
**Branch:** `feature/agent-wallet-system-hybrid`

## Decision

ThirdeyeAI will use three distinct wallet layers:

1. **Agent identity wallets:** one logical wallet identity per canonical team agent. Each identity has its own address, owner binding, chain allowlist, spending policy, and audit history. Wallet identity does not imply permission to spend.
2. **Agent execution wallets:** isolated, low-balance wallets for explicitly authorized operational transactions. Signing is performed by a dedicated signer boundary; private key material is never returned to an agent, prompt, Worker request, or ordinary application database.
3. **Policy-controlled treasury:** a separate high-value treasury wallet. High-value or treasury-impacting operations require policy evaluation and threshold/MPC or equivalent quorum authorization. No agent receives treasury key shares or direct signing credentials.

A shared signer interface may route to provider-managed threshold signing or an HSM/KMS-backed signer. The exact custody provider and quorum configuration remain an explicit design gate; existing Privy integration is a candidate to evaluate, not an assumed approval or proof that the current single-wallet setup already meets this architecture.

## Existing implementation to reuse

The current repository already contains:
- `src/payments/signer.ts`: EVM signer abstraction with local-key and Privy server-wallet implementations.
- `src/payments/privyAuth.ts`: Privy authorization-signature support for wallet RPC calls.
- `src/agents/payments-policy.ts`: fail-closed seller allowlisting and per-call caps for x402 agent payments.
- `src/lib/env.ts`: current platform receiver and single agent-wallet configuration.
- `src/db/schema.sql` and generated `src/db/schemaText.ts`: PostgreSQL/PGlite schema bootstrapping.
- `web/src/wallet.tsx`: existing end-user wallet connection UI; this is not an agent key vault or signer.

The current `AGENT_WALLET_PRIVATE_KEY` / `PLATFORM_AGENT_RECEIVER` model is a single platform signer identity, not a per-agent wallet registry. Do not extend it by placing 12 private keys in environment variables. Reuse the signer contract and policy patterns, but introduce isolated custody and explicit wallet-to-agent ownership.

## Canonical agent identities

Use the canonical roster in `team/organization.json`; do not create a second roster. The wallet registry must bind to stable agent IDs, not display names.

Initial authorization defaults (deny by default):

| Agent | Wallet identity | Default transaction authority |
|---|---|---|
| HERMES (`tdt_hermes`) | Dedicated identity | Orchestration only; no direct signing |
| ARCHITECT (`tdt_architect`) | Dedicated identity | No spending |
| PRODUCT (`tdt_product`) | Dedicated identity | No spending |
| FRONTEND (`tdt_frontend`) | Dedicated identity | No spending |
| BACKEND (`tdt_backend`) | Dedicated identity | No spending |
| INTELLIGENCE (`tdt_intelligence`) | Dedicated identity | No spending |
| AGENT-ENGINEER (`tdt_agent-engineer`) | Dedicated identity | No spending |
| BLOCKCHAIN (`tdt_blockchain`) | Dedicated identity | Request-only; scoped operational spend after approval |
| SENTINEL (`tdt_sentinel`) | Dedicated identity | Approve/refuse only; never self-approve a transaction |
| QA (`tdt_qa`) | Dedicated identity | Read/verify only; no spending |
| DEVOPS (`tdt_devops`) | Dedicated identity | Request-only; narrowly scoped infrastructure spend after approval |
| DOCS (`tdt_docs`) | Dedicated identity | No spending |

The identity-wallet allocation is not a requirement to create or fund twelve hot EOAs immediately. Start with registry records and test-only custody. Create keys only after provider and recovery controls are accepted.

## Transaction lifecycle

1. An authenticated agent submits a typed transaction intent with task ID, agent ID, wallet ID, chain ID, destination, calldata/value, purpose, expiry, and idempotency key.
2. The API resolves the agent identity from trusted server-side task/session context. Caller-supplied agent IDs are not authoritative.
3. Policy evaluation checks wallet ownership, chain/contract/method allowlists, destination, amount, per-transaction and rolling budgets, nonce, expiry, simulation result, and environment.
4. SENTINEL independently reviews risk. The requester cannot approve its own request. High-risk operations require owner approval and treasury quorum policy.
5. A durable authorization record is created and bound to a canonical transaction digest, task, chain, wallet, policy version, approver identities, and expiry.
6. The isolated signer revalidates the authorization at signing time, then signs exactly the approved digest. It rejects changed calldata, chain, destination, value, wallet, stale approvals, duplicate intents, and revoked permissions.
7. The chain adapter broadcasts and tracks the transaction. Retries reuse the same idempotency identity and must not create a second spend.
8. QA independently verifies receipt, finality, token/native balance deltas, and ledger reconciliation.
9. The audit record stores intent, policy decision, approvals, signer/provider reference, transaction hash, receipt, reconciliation, and refusal/failure reason. It never stores private keys, seed phrases, quorum shares, or raw signing credentials.

## Required data model (design target)

Implement as additive, idempotent PostgreSQL migrations and regenerate `src/db/schemaText.ts` from `src/db/schema.sql` using the repository's schema-generation workflow.

- `agent_wallets`: wallet ID, canonical agent ID, custody provider, provider wallet reference, public address, chain namespace, environment, status, created/rotated timestamps. Unique constraints prevent duplicate active identities for an agent/chain/environment.
- `wallet_policies`: wallet ID, allowed chain IDs, contract/method allowlists, per-transaction cap, rolling spend caps, token/native asset constraints, approval tier, version, effective dates.
- `wallet_transaction_intents`: immutable request digest, task/agent/wallet binding, chain, target, value, calldata hash, idempotency key, expiry, status, and unique replay constraints.
- `wallet_authorizations`: intent digest, policy version, independent approver identities, owner approval reference where required, quorum threshold, expiry, revocation state.
- `wallet_signing_attempts`: intent ID, signer/provider, provider request reference, outcome, and timestamps; never key material.
- `wallet_audit_events`: append-only authority and lifecycle events with actor, subject, correlation ID, and content hash.
- `wallet_ledger_entries`: chain-derived debit/credit, asset, amount, transaction hash, receipt status, and reconciliation status. Do not treat a submitted transaction as a settled debit.

All financial writes must be transactional and fail closed. Concurrency, replay, ownership, idempotency, and lock ordering require real PostgreSQL integration tests in an isolated staging database, in addition to PGlite unit tests.

## Custody and key-management requirements

- Agent execution keys must be isolated per wallet and held by a dedicated custody provider or HSM/KMS-backed signer. Do not store raw keys in Neon, PGlite, Cloudflare Worker variables, source control, task artifacts, prompts, or logs.
- Treasury signing must use provider-managed MPC/threshold signing or an equivalent quorum-controlled custody model with independent approvers. A single app secret or one backend process must not be sufficient to move treasury funds.
- Separate application authentication from wallet authorization. Privy app credentials, authorization-signing keys, wallet IDs, and wallet key shares have distinct scopes and rotation/revocation procedures.
- Require documented backup, recovery, rotation, compromise response, provider outage, and signer migration procedures before any wallet is funded.
- Use test-only keys and test networks during initial development. No mainnet signing or funding in this phase.

## Chain support

- First EVM acceptance target: Base Sepolia, using the existing viem ecosystem and a chain-explicit signer interface. Never silently hardcode Base mainnet for a request whose chain ID differs.
- Solana Devnet is a separate adapter and signer implementation, not an EVM compatibility shim. Its key format, message serialization, simulation, fee handling, and transaction confirmation must be reviewed independently.
- Ethereum/Base mainnet and other production networks remain disabled until the owner approves a separate release gate.

## Service boundaries

- Cloudflare Worker/API: authenticate requests, resolve agent identity, validate schemas, enqueue durable intents, expose read-only wallet status.
- Durable transaction worker/queue: claim intents atomically, apply policy, coordinate simulation and confirmation, and persist state transitions.
- SENTINEL policy service: independent risk decision; cannot invoke signer or approve its own request.
- Signer service: private network/service boundary; accepts only digest-bound, unexpired, single-use authorization references and returns signatures or provider transaction references.
- Treasury custody provider: threshold/MPC signing for high-value funds; no direct agent access.
- Chain adapters: chain-specific simulation, broadcast, receipt/finality and balance reconciliation.
- QA/audit: independent receipt and ledger verification, append-only evidence.

Do not put private-key signing in a Cloudflare Worker merely because the Worker is the API host. Cloudflare remains the application/deployment platform; the signer is a separately isolated security boundary.

## Staged rollout and gates

### Stage 0 — architecture and threat model
- Confirm the canonical agent roster and ownership binding.
- Threat-model compromised agent, compromised HERMES, compromised Worker, stolen provider credential, replay, RPC manipulation, provider outage, and treasury quorum collusion.
- Compare existing Privy server-wallet/quorum capabilities against the required custody model. No provider selection by assumption.

### Stage 1 — test-only registry and policy
- Add registry and policy records with no key creation and no signing.
- Prove every agent resolves only its own wallet identity.
- Prove default-deny and policy versioning.

### Stage 2 — isolated test signer
- Implement signer interface and one Base Sepolia test wallet.
- Test exact-digest signing, nonce concurrency, retries, expiry, revocation, replay rejection, and audit redaction.
- No real funds.

### Stage 3 — treasury quorum rehearsal
- Configure test-only threshold/quorum custody.
- Require independent SENTINEL and owner approvals according to risk tier.
- Prove no single agent or application credential can authorize a treasury spend.

### Stage 4 — Solana Devnet adapter
- Implement and review separately; preserve the same authorization and audit contract.

### Stage 5 — production-readiness review
- QA and SENTINEL independently review the exact final SHA.
- Verify real-Postgres concurrency/financial tests, recovery, rotation, monitoring, emergency freeze, and reconciliation.
- Production wallets, funding, mainnet signing, merges, and deployment require separate explicit owner approval.

## Acceptance criteria

- [ ] All twelve canonical agents have unique logical wallet identities per enabled chain/environment.
- [ ] Wallet identity does not confer spending authority.
- [ ] No private key or seed phrase is exposed to agents, Workers, database rows, logs, or Git.
- [ ] Agent requests are bound to trusted identity, task, wallet, chain, digest, policy version, and expiry.
- [ ] SENTINEL cannot self-approve and cannot bypass signer-side authorization revalidation.
- [ ] High-value treasury signing requires an independently verified threshold/quorum authorization.
- [ ] Contract/method allowlists, per-transaction caps, rolling caps, and emergency freeze are enforced server-side.
- [ ] Replay, duplicate, concurrent nonce, retry, stale approval, and changed-payload tests pass.
- [ ] Every broadcast is reconciled against chain receipt and the internal ledger.
- [ ] QA and SENTINEL independently approve the exact final commit SHA.
- [ ] Mainnet, production funding, merge, and deployment remain disabled until separately approved.

## Explicitly out of scope for this architecture PR

- Creating or funding real wallets.
- Adding or rotating production secrets.
- Changing existing signer behaviour or payment flows.
- Applying database migrations to staging or production.
- Deploying Cloudflare Workers or changing production configuration.
- Enabling mainnet or real-money transactions.
