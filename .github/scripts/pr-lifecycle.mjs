#!/usr/bin/env node
/**
 * ThirdeyeAI PR lifecycle policy.
 *
 * Runs only from the trusted default-branch checkout under pull_request_target.
 * It never checks out or executes code from a pull-request head.
 *
 * Promotion: current-head CI is green and reviewer identities are configured.
 * Auto-merge: current-head CI is green, required role reviewers approved that exact
 * SHA, all inline review threads are resolved, no change request remains, and
 * high-risk/dependency labels are present where applicable.
 */
const API = process.env.GITHUB_API_URL || "https://api.github.com";
const TOKEN = process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY;
const PR_NUMBER = process.env.PR_NUMBER ? Number(process.env.PR_NUMBER) : null;
const QA = process.env.PR_QA_REVIEWER || "";
const SENTINEL = process.env.PR_SENTINEL_REVIEWER || "";
const ARCHITECT = process.env.PR_ARCHITECT_REVIEWER || "";
const BLOCKCHAIN = process.env.PR_BLOCKCHAIN_REVIEWER || "";
const REQUIRED_CHECKS = (process.env.PR_REQUIRED_CHECKS || "verify")
  .split(",").map(s => s.trim()).filter(Boolean);
const DRY_RUN = process.env.PR_AUTOMERGE_DRY_RUN === "true";

if (!TOKEN || !REPO) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY are required.");
const [owner, repo] = REPO.split("/");
if (!owner || !repo) throw new Error("GITHUB_REPOSITORY must be owner/repo.");

async function api(path, options = {}) {
  const response = await fetch(`${API}/repos/${owner}/${repo}${path}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers
    }
  });
  const body = await response.text();
  let data;
  try { data = body ? JSON.parse(body) : {}; } catch { data = { raw: body }; }
  if (!response.ok) throw new Error(`GitHub API ${response.status} ${path}: ${JSON.stringify(data).slice(0, 1200)}`);
  return data;
}

async function graphql(query, variables) {
  const response = await fetch(`${API}/graphql`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/vnd.github+json"
    },
    body: JSON.stringify({ query, variables })
  });
  const data = await response.json();
  if (!response.ok || data.errors?.length) {
    throw new Error(`GitHub GraphQL failed: ${JSON.stringify(data.errors || data).slice(0, 1400)}`);
  }
  return data.data;
}

async function allPages(path) {
  const rows = [];
  for (let page = 1; page <= 10; page++) {
    const separator = path.includes("?") ? "&" : "?";
    const batch = await api(`${path}${separator}per_page=100&page=${page}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    rows.push(...batch);
    if (batch.length < 100) break;
    if (page === 10) throw new Error("Pagination safety limit reached; refusing an incomplete policy evaluation.");
  }
  return rows;
}

function log(pr, message) {
  console.log(`PR #${pr.number} [${pr.head?.sha || "no-sha"}]: ${message}`);
}

function requiredReviewers(files) {
  const roles = new Map([["qa", QA], ["sentinel", SENTINEL]]);
  const paths = files.map(f => f.filename);
  const architecture = paths.some(p =>
    /^(src\/lib\/types\.ts|src\/routes\/|src\/db\/|src\/agents\/|team\/|docs\/architecture\/|\.github\/workflows\/)/.test(p)
  );
  const blockchain = paths.some(p =>
    /^(src\/payments\/|src\/lib\/(billing|settle|reconcile)\.ts|.*wallet.*|docs\/architecture\/agent-wallet-system\.md)/i.test(p)
  );
  if (architecture) roles.set("architect", ARCHITECT);
  if (blockchain) roles.set("blockchain", BLOCKCHAIN);
  return [...roles.entries()].map(([role, login]) => ({ role, login: login.trim() })).filter(x => x.login);
}

function isHighRisk(files) {
  return files.some(f => /^(src\/payments\/|src\/lib\/(billing|settle|reconcile|keys|env|security)\.ts|src\/db\/schema|\.github\/workflows\/|\.github\/dependabot\.yml|team\/policies\/|wrangler\.|\.env)/i.test(f.filename));
}

async function checkStatus(sha) {
  const [checks, statuses] = await Promise.all([
    api(`/commits/${sha}/check-runs`),
    api(`/commits/${sha}/status`)
  ]);
  const runs = [...(checks.check_runs || [])];
  for (let page = 2; page <= 10 && runs.length < (checks.total_count || 0); page++) {
    const more = await api(`/commits/${sha}/check-runs?per_page=100&page=${page}`);
    runs.push(...(more.check_runs || []));
    if (!(more.check_runs || []).length) break;
  }
  if (runs.length < (checks.total_count || 0)) throw new Error("Incomplete check-run pagination; refusing auto-merge.");
  const latestByName = new Map();
  for (const run of runs) {
    const old = latestByName.get(run.name);
    if (!old || String(run.started_at || run.completed_at || "").localeCompare(String(old.started_at || old.completed_at || "")) > 0) {
      latestByName.set(run.name, run);
    }
  }
  const requiredMissing = REQUIRED_CHECKS.filter(name => !latestByName.has(name));
  const pending = [];
  const failed = [];
  for (const [name, run] of latestByName) {
    if (run.status !== "completed") pending.push(name);
    else if (!["success", "neutral"].includes(run.conclusion)) failed.push(`${name}=${run.conclusion}`);
  }
  for (const name of requiredMissing) failed.push(`missing-required-check:${name}`);
  const contexts = statuses.statuses || [];
  for (const status of contexts) {
    if (status.state === "pending") pending.push(status.context);
    else if (status.state !== "success") failed.push(`${status.context}=${status.state}`);
  }
  return { ok: pending.length === 0 && failed.length === 0, pending, failed, names: [...latestByName.keys()] };
}

async function reviewThreads(prNumber) {
  const query = `query($owner:String!,$name:String!,$number:Int!,$after:String) {
    repository(owner:$owner,name:$name) {
      pullRequest(number:$number) {
        reviewThreads(first:100,after:$after) {
          nodes { isResolved }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }`;
  const threads = [];
  let after = null;
  for (let i = 0; i < 20; i++) {
    const data = await graphql(query, { owner, name: repo, number: prNumber, after });
    const connection = data.repository?.pullRequest?.reviewThreads;
    if (!connection) throw new Error("Unable to read PR review threads; refusing auto-merge.");
    threads.push(...connection.nodes);
    if (!connection.pageInfo.hasNextPage) break;
    after = connection.pageInfo.endCursor;
  }
    if (i === 19 && connection.pageInfo.hasNextPage) {
      throw new Error("Review-thread pagination safety limit reached; refusing auto-merge.");
    }
  }
  return threads;
}

async function assertBranchProtection(baseBranch) {
  // Auto-merge is not enabled unless the base branch itself has enforceable
  // server-side review and status-check rules as a race-condition backstop.
  const protection = await api(`/branches/${encodeURIComponent(baseBranch)}/protection`);
  const reviewsRequired = protection.required_pull_request_reviews?.required_approving_review_count || 0;
  const staleDismissal = protection.required_pull_request_reviews?.dismiss_stale_reviews === true;
  const adminEnforced = protection.enforce_admins?.enabled === true;
  const contexts = protection.required_status_checks?.contexts || [];
  const missingChecks = REQUIRED_CHECKS.filter(name => !contexts.includes(name));
  if (reviewsRequired < 1 || !staleDismissal || !adminEnforced || missingChecks.length) {
    throw new Error(`Base branch protection is insufficient (approvals=${reviewsRequired}, dismiss_stale=${staleDismissal}, enforce_admins=${adminEnforced}, missing_required_checks=[${missingChecks.join(", ")}]).`);
  }
}

async function processPR(pr) {
  if (pr.state !== "open" || pr.merged || !pr.head?.sha) return;
  const sha = pr.head.sha;
  const number = pr.number;
  log(pr, "evaluating current head");

  const [files, check, reviews, threads, fresh] = await Promise.all([
    allPages(`/pulls/${number}/files`),
    checkStatus(sha),
    allPages(`/pulls/${number}/reviews`),
    reviewThreads(number),
    api(`/pulls/${number}`)
  ]);
  if (fresh.head?.sha !== sha) {
    log(pr, "blocked: head SHA changed during evaluation; retry on next event.");
    return;
  }
  if (!check.ok) {
    log(pr, `blocked: checks not green. pending=[${check.pending.join(", ")}] failed=[${check.failed.join(", ")}]`);
    return;
  }

  const roles = requiredReviewers(files);
  const missingConfig = ["qa", "sentinel"].filter(role => !roles.some(r => r.role === role));
  const reviewerLogins = roles.map(r => r.login.toLowerCase());
  const authorLogin = (fresh.user?.login || "").toLowerCase();
  if (missingConfig.length || roles.some(r => !r.login) ||
      new Set(reviewerLogins).size !== reviewerLogins.length ||
      reviewerLogins.includes(authorLogin)) {
    log(pr, "blocked: configure distinct QA/SENTINEL and applicable ARCHITECT/BLOCKCHAIN reviewer logins; none may be the PR author.");
    return;
  }

  const requested = (fresh.requested_reviewers || []).map(r => r.login.toLowerCase());
  const toRequest = roles.map(r => r.login).filter(login => !requested.includes(login.toLowerCase()));
  if (toRequest.length && !DRY_RUN) {
    await api(`/pulls/${number}/requested_reviewers`, {
      method: "POST", body: JSON.stringify({ reviewers: toRequest })
    });
    log(pr, `requested reviewers: ${toRequest.join(", ")}`);
  }

  if (fresh.draft) {
    if (DRY_RUN) log(pr, "dry-run: would mark ready for review after green checks and reviewer routing.");
    else {
      await graphql(`mutation($id:ID!) {
        markPullRequestReadyForReview(input:{pullRequestId:$id}) {
          pullRequest { isDraft url }
        }
      }`, { id: fresh.node_id });
      log(pr, "marked ready for review; waiting for independent approvals.");
    }
    return;
  }

  const latestByLogin = new Map();
  for (const review of reviews) {
    const login = review.user?.login?.toLowerCase();
    if (!login) continue;
    const previous = latestByLogin.get(login);
    if (!previous || String(review.submitted_at || "").localeCompare(String(previous.submitted_at || "")) > 0) {
      latestByLogin.set(login, review);
    }
  }
  const blockers = [];
  for (const { role, login } of roles) {
    const latest = latestByLogin.get(login.toLowerCase());
    if (!latest || latest.state !== "APPROVED" || latest.commit_id !== sha) {
      blockers.push(`${role} approval missing/stale for exact head SHA`);
    }
  }
  if (reviews.some(r => r.state === "CHANGES_REQUESTED" && r.commit_id === sha &&
    (!latestByLogin.get(r.user?.login?.toLowerCase()) ||
      latestByLogin.get(r.user.login.toLowerCase()).id === r.id))) {
    blockers.push("a current review requests changes");
  }
  const unresolved = threads.filter(t => !t.isResolved).length;
  if (unresolved) blockers.push(`${unresolved} unresolved inline review thread(s)`);

  const labels = (fresh.labels || []).map(l => l.name);
  if (labels.includes("do-not-merge") || labels.includes("hold")) blockers.push("hold/do-not-merge label present");
  if (isHighRisk(files) && !labels.includes("owner-approved:merge")) {
    blockers.push("high-risk diff requires owner-approved:merge label");
  }
  const author = fresh.user?.login || "";
  if (author === "dependabot[bot]" && !labels.includes("dependencies-approved")) {
    blockers.push("Dependabot PR requires dependencies-approved label");
  }
  if (blockers.length) {
    log(pr, `not eligible to auto-merge: ${blockers.join("; ")}`);
    return;
  }

  // Re-fetch immediately before enabling auto-merge; GitHub's branch protection
  // and required checks remain the final server-side enforcement layer.
  const finalPR = await api(`/pulls/${number}`);
  if (finalPR.head?.sha !== sha || finalPR.draft || finalPR.state !== "open") {
    log(pr, "blocked: PR changed state or head SHA before auto-merge.");
    return;
  }
  await assertBranchProtection(finalPR.base?.ref || pr.base?.ref);
  if (DRY_RUN) {
    log(pr, "dry-run: lifecycle gates and base-branch protection passed; would enable squash auto-merge.");
    return;
  }
  await graphql(`mutation($id:ID!) {
    enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:SQUASH}) {
      pullRequest { number url autoMergeRequest { enabledAt } }
    }
  }`, { id: finalPR.node_id });
  log(pr, "all policy gates passed; GitHub auto-merge enabled (server-side branch rules still apply).");
}

async function main() {
  let prs;
  if (PR_NUMBER) prs = [await api(`/pulls/${PR_NUMBER}`)];
  else prs = await allPages("/pulls?state=open&sort=updated&direction=desc");
  for (const pr of prs) {
    try { await processPR(pr); }
    catch (error) { log(pr, `FAIL-CLOSED: ${error.message}`); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
