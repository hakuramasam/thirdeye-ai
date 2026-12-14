# Proof of Reserves & Liabilities — Sentinel Module Design

Status: design/acceptance specification; not production financial certification.

## Objective

Add a read-only, evidence-first Proof of Reserves (PoR) module to Thirdeye AI. It records independently verifiable reserve evidence and liability commitments, produces snapshot-bound Merkle proofs, and exposes a Sentinel review result. It must never move funds, sign transactions, change balances, or claim solvency from a Merkle inclusion proof alone.

## Scope and non-goals

- Support independently controlled EVM and Solana reserve-address evidence through chain-specific adapters.
- Support platform ledger liabilities from an immutable, timestamped database snapshot.
- Produce per-account inclusion proofs without publishing account identifiers or raw balances.
- Publish a signed snapshot manifest and an auditable verification report.
- Keep exchange-specific user PoR (for example, Bitget) as an imported *external evidence item*, not as Thirdeye-owned reserves or liabilities.
- No exchange API-key integration, custody, trading, withdrawals, deposits, automated claims, or on-chain writes in this milestone.
- No assertion of legal audit, full solvency, or absence of undisclosed liabilities.

## Trust model and terminology

A valid Merkle proof establishes only that a leaf is included in a particular committed dataset. It does not prove that:
1. the reserve wallet belongs to or is controlled by Thirdeye;
2. the observed assets are unencumbered, liquid, or available;
3. the liability dataset contains every obligation;
4. off-chain debts, contingent liabilities, rehypothecation, or related-party claims are absent.

Reports must distinguish:
- `inclusion_verified`: account leaf reconstructs the published root;
- `reserve_control_verified`: ownership/control evidence independently checked;
- `liability_completeness_attested`: scope and completeness attestation exists;
- `coverage_calculated`: comparable reserve and liability totals exist;
- `solvency_assessed`: reserved for an explicitly scoped independent assurance process.

Never render a green “solvent” status from `inclusion_verified` alone.

## Cryptographic format (v1)

- Use full 32-byte SHA-256 digests; no truncation.
- Use domain separation and canonical, versioned serialization.
- Leaf: `SHA256(0x00 || UTF8("thirdeye-por:v1") || canonical_leaf_bytes)`.
- Parent: `SHA256(0x01 || left_32_bytes || right_32_bytes)`.
- Canonical leaf fields: schema version, snapshot ID, opaque subject commitment, asset identifier, integer amount in smallest units, and an explicit inclusion/exclusion status.
- Amounts must be integer base units; prohibit floating-point arithmetic.
- Define deterministic sorting, odd-node handling, duplicate handling, and empty-tree behavior in code and tests.
- Proof verification must reject malformed hex, wrong digest lengths, wrong snapshot IDs, unknown schema versions, duplicate/ambiguous asset rows, and non-canonical encodings.
- Do not invent a “zero-knowledge” claim: this v1 is a Merkle inclusion proof, not a ZK proof.

## Snapshot and evidence model

Each snapshot is immutable and has:
- UUID snapshot ID, creation time, effective timestamp, chain/network identifiers;
- code/schema/algorithm versions and canonicalization version;
- liability source watermark and reconciliation status;
- reserve observation source, block number/hash, token contract/mint, decimals, raw integer amount;
- wallet-control evidence type, verifier, checked-at time, and evidence reference;
- Merkle root, leaf count, asset totals, and signed manifest;
- explicit limitations, exclusions, and review status.

Evidence must be append-only. Corrections create a superseding snapshot and preserve the old record. Never silently rewrite an attested snapshot.

## Reserve adapters

- EVM adapter: read-only RPC calls for native/token balances at a pinned block; validate chain ID, token contract, decimals, block hash, and finality policy.
- Solana adapter: read-only RPC for native/token-account balances at a pinned finalized slot; validate cluster/genesis identity, mint, token program, decimals, and account ownership.
- Reserve address ownership requires a separate challenge-signature or custodian attestation workflow; a balance query alone is not ownership proof.
- Exclude unsupported assets and mark them explicitly; never convert unlike assets using an unstated price source.
- Any price conversion must record oracle/source, quote currency, timestamp, staleness threshold, and exact rate.

## Liability adapter

- Read a consistent PostgreSQL transaction snapshot.
- Include user credit balances and all other obligations defined by the approved accounting policy.
- Reconcile ledger totals against account-level totals and pending/settlement states.
- Fail closed on missing tables, stale watermark, unbalanced ledger, unresolved reorgs, duplicate identities, or incomplete pagination.
- Liability policy must be reviewed by Finance and Security before any coverage ratio is displayed as a decision-grade metric.

## Sentinel review states

- `blocked`: missing/invalid evidence, stale snapshot, reconciliation failure, or cryptographic mismatch.
- `needs_human_review`: valid mechanics but incomplete ownership/completeness/encumbrance evidence.
- `evidence_consistent`: cryptographic and arithmetic checks pass within the stated scope; not a solvency certification.
- `independently_attested`: only when an identified independent reviewer has signed an explicit scope statement.

Sentinel is read-only. It may flag, annotate, and request review; it cannot authorize transfers or alter ledger balances.

## API/UI contract (proposed)

- `POST /api/admin/por/snapshots`: create a draft snapshot from approved read-only sources; privileged, audited.
- `GET /api/por/snapshots/:id`: public-safe manifest and evidence status.
- `GET /api/por/snapshots/:id/proofs/:opaqueSubject`: authenticated subject proof; never accept raw UID as a public path.
- `POST /api/por/verify`: verify supplied proof against a pinned manifest; rate-limited.
- Dashboard: per-asset reserve/liability/coverage only when comparable; show snapshot time, chain block, evidence age, exclusions, and limitations.
- All endpoints are read-only with respect to money and wallet state. Snapshot creation writes evidence records only.

## Security and privacy

- Never store exchange passwords, API secrets, seed phrases, private keys, or Bitget credentials.
- Do not log raw account IDs, personal balance rows, or proof payloads.
- Use opaque subject commitments and authenticated proof retrieval.
- Apply authorization, rate limits, audit correlation IDs, request-size limits, and strict schema validation.
- Public manifests expose roots and aggregate evidence only; per-user proofs remain private.
- Threat-model malicious snapshot input, forged ownership evidence, replay across snapshots, RPC inconsistency, reorgs, stale data, liability omission, rounding, and duplicate rows.

## Required tests / graduation gates

1. Unit vectors for leaf/parent hashes, canonical encoding, odd leaf counts, empty tree, and full 32-byte digests.
2. Positive/negative inclusion proofs, tampering, cross-snapshot replay, malformed proof and schema-version rejection.
3. Integer arithmetic, decimals, overflow boundaries, duplicate account/asset rows, deterministic ordering.
4. EVM and Solana pinned-block/slot adapter tests, wrong chain/mint/contract, stale RPC and reorg/finality failures.
5. PostgreSQL consistent-snapshot tests, ledger-to-account reconciliation, pending liabilities, missing schema, pagination truncation and concurrent writes.
6. Sentinel state mapping tests proving that Merkle inclusion alone can never yield `solvency_assessed`.
7. Authorization/privacy tests: no cross-user proof reads, no raw identifiers in logs, no secret persistence.
8. End-to-end staging test from evidence ingestion through immutable snapshot, proof verification, Sentinel review and audit record.
9. Independent QA and SENTINEL approval on the exact same PR head SHA; Finance/security human review before any production use.

## Delivery sequence

A. Schema and pure cryptographic library with deterministic test vectors.
B. PostgreSQL liability snapshot + reconciliation, failing closed.
C. Read-only EVM/Solana reserve adapters with pinned finality evidence.
D. Immutable manifest, proof API, privacy controls and audit events.
E. Sentinel integration and dashboard.
F. Staging E2E, independent QA/SENTINEL review, human financial/security approval.

## Explicit operational constraints

This change is a staging-first, read-only financial evidence feature. No production database writes, production secrets, wallet signing, transactions, automated settlement, auto-merge, or deployment are authorized by this design. Any such expansion requires a separate explicit approval and the normal financial/security graduation gates.
