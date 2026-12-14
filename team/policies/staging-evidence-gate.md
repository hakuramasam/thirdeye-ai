# Staging evidence gate: what must be proven before autonomy widens

Owner directive, 2026-12-05. Status: **ACTIVE**.

The repository's PR governance and wallet architecture are maturing, but the development-agent
runtime is still blocked on one thing it has never produced: durable evidence of a complete
task-execution chain in staging. Until that evidence exists, autonomous dispatch and production
authority stay restricted. This file states the restriction, the exact evidence that lifts it, and
who lifts it.

## The gate

One real, isolated staging execution must complete this entire chain, in order, with every stage
persisted and independently verifiable:

```
HERMES -> specialist -> durable task -> artifact -> QA -> SENTINEL -> HERMES acceptance
```

Planning documents, dry runs, partial chains, or a chain reconstructed after the fact do not count.
The evidence must come from a single continuous execution.

## What stays restricted while the gate is active

- **Autonomous dispatch is suspended.** HERMES may plan, decompose, and propose, but may not
  autonomously dispatch specialists to execution infrastructure. Every dispatch requires explicit
  owner approval, recorded on the delegation.
- **Production authority is restricted.** No production deploy, no merge to `main`, no production
  secret or configuration change, and no money, wallet, signing, key, or schema change without
  owner approval. This restates and tightens `authority.md`; it does not replace it.
- **PR lifecycle automation is not production authority.** The gated readiness/auto-merge workflow
  (see `docs/engineering/pr-lifecycle-automation.md`) routes reviews and enforces merge hygiene
  only. It never deploys, never authorizes a production operation, and its merge approvals do not
  count as staging evidence.

## The evidence that opens the gate

The staging execution is accepted only when all of the following are persisted in the staging
database and independently verifiable by reading the records, not the reports:

1. A **durable task record** created at dispatch time (the task row, not a chat transcript).
2. The **specialist run record** bound to that task id, with its delegation grant decision.
3. An **artifact** written by the specialist and readable via the artifact tool, not pasted into
   the report.
4. A **QA review record** with each acceptance criterion marked met or unmet and the evidence that
   decided it.
5. A **SENTINEL verdict record** stating either no finding or every finding with severity and
   status.
6. A **HERMES acceptance record** that cites the evidence rows above, not the specialist's prose.
7. **Audit entries** covering the dispatch, the artifact write, both reviews, and the acceptance.

A negative control is required alongside it: at least one dispatch or write attempt that violates
this gate is refused by the runtime, and the refusal itself is persisted.

## How the gate closes

The owner inspects the evidence chain. When the owner accepts it, an owner-approved pull request
updates this file with the run identifier and record links, changes the status line to **LIFTED**,
and names the date. No agent may edit the status of this gate, and no green CI run, no review
approval, and no lifecycle automation run constitutes gate evidence.
