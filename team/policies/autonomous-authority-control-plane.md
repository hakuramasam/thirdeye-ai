# Autonomous authority control plane: how an escalation is evaluated, recorded, and decided

Owner directive, 2026-12-11. Status: **OBSERVE-ONLY**.

`team/policies/authority.md` states the frame: autonomous inside it, escalation outside it, and no
agent may widen its own authority. What it does not state is the mechanics of an escalation — who
evaluates it, what evidence it needs, who reviews the evaluation, and where the decision is
recorded. Until the audit log exists, that gap is why autonomous merges stay off the table. This
file closes the mechanics gap on paper. `team/agents/hermes/SKILL.md` (Authority evaluation
protocol) requires every escalation to run through `team/workflows/authority-evaluation.workflow.json`
and to produce records valid against `team/policies/authority-tracking.schema.json`.

## Precedence

1. `authority.md` remains the authority frame. Nothing here widens it.
2. While the staging evidence gate (`team/policies/staging-evidence-gate.md`, proposed in PR #148)
   is **ACTIVE**, its restrictions sit on top of this file: autonomous dispatch is suspended and
   production authority is owner-only, with every dispatch recorded against the delegation.
3. This file governs how anything in either escalation list is evaluated. It does not authorize
   anything by itself.

## Definitions

- **Capability** — a permission to do one escalation-class act: deploy to production, merge to
  `main`, move money, read a production secret, change another agent's permissions, change
  `schema.sql`, delete data.
- **Capability class** — `owner_only` (everything on HERMES's must-escalate list in
  `authority.md`) or `delegated` (decisions the frame already grants, evaluated here only when the
  acting agent wants the decision recorded durably).
- **Evaluation** — one run of the authority-evaluation workflow for one requested capability.
- **Independent reviewer** — an agent unit that is not the requester and is not HERMES
  orchestrating the evaluation. `tdt_qa` and `tdt_sentinel` are the default reviewers.
- **Authority record** — a single JSON document, valid against the tracking schema, that captures
  the request, evidence, review, decision, grant, and revocation for one evaluation.

## The evaluation protocol

The workflow file is the machine-readable sequence; this is its meaning:

1. **Capture.** The requesting agent states the capability, the reason, and the task it serves.
   HERMES classifies the capability against `authority.md`; anything that moves money, touches
   production, or changes permissions is `owner_only`.
2. **Evidence.** The requester assembles exact-SHA evidence: CI runs, test suites, review
   artifacts, staging executions — each with the commit it proves and a citation a human can open.
   The bundle must also state what the evidence does *not* prove. A passing CI run advances only
   the exact-SHA technical evidence gate; it never proves financial acceptance, production
   readiness, or permission correctness.
3. **Independent review.** A reviewer that is not the requester and not HERMES examines the
   evidence bundle and returns a verdict with references.
4. **Owner decision.** For every `owner_only` capability, the owner approves or denies. No agent
   substitutes for this step, and no workflow, automation, or CI check grants it.
5. **Record.** HERMES writes one authority record, validated against the tracking schema, citing
   the evidence and review artifacts — not anyone's prose.
6. **Grant or close.** A grant may be issued only when every required gate is satisfied and its
   evidence is cited in the record. HERMES may not issue a grant whose required gates are missing,
   even if the owner's prose sounds approving; the owner's approval for an `owner_only` capability
   is recorded by the owner, not inferred.
7. **Verify and revoke.** Every grant carries an expiry and a scope. The owner may revoke at any
   time; revocation is recorded in the same record.

## Independence rules

- The requester, the independent reviewer, and the owner decision-maker are three different
  parties. One party may hold at most one of those roles in one evaluation.
- HERMES may orchestrate and record an evaluation. HERMES may never approve its own escalation,
  act as the independent reviewer for an escalation it requested or orchestrated the request for,
  or issue a capability whose required gates are missing.
- No agent may edit an owner decision after it is recorded. Corrections happen in a new evaluation
  that cites the superseded record.

## Observe-only mode (current)

This control plane is initially observe-only, exactly as the HERMES authority evaluation protocol
states:

- Evaluations and records are produced, but they are **advisory evidence**, not runtime
  enforcement. A record does not create, extend, or activate any permission.
- No runtime hook consults these records. A capability that `authority.md` forbids stays forbidden
  whether or not a record exists.
- No new permissions are granted on the strength of an observe-only record.

Observe-only lifts only when an implementation PR adds the evaluator, persistence, enforcement
hooks, negative tests, audit integration, and revocation path, and that PR has passed independent
review and owner approval. That PR updates this status line to **ENFORCED** and names the date.
No agent may edit the status of this file.

## Where records live

Until the persistence PR exists, the authoritative copy of each record is the task or pull request
that carries it, and the parent run's `tool_calls` row is the audit trace — the same arrangement as
the decision log in `authority.md`. The schema exists so that persistence can adopt the records
without redefining them.

## Change control

This file, the workflow, and the schema sit on policy paths. Editing them is an `owner_only`
capability under this policy: changes land through a pull request and take effect only on merge by
the owner, with the merge commit SHA recorded in the superseding record.
