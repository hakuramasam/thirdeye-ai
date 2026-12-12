# ThirdeyeAI GitHub App Manifest Provisioner (staging)

This is a **staging-only preparation** for registering the ten new GitHub Apps under the personal account `@hakuramasam`. It does not create Apps until the owner explicitly starts each registration and confirms GitHub's creation screen. It does not install Apps, change existing QA/SENTINEL Apps, or deploy itself.

## Scope and role roster

New registrations:

| Canonical role | GitHub App name |
|---|---|
| `tdt_hermes` | `thirdeye-hermes` |
| `tdt_architect` | `thirdeye-architect` |
| `tdt_product` | `thirdeye-product` |
| `tdt_frontend` | `thirdeye-frontend` |
| `tdt_backend` | `thirdeye-backend` |
| `tdt_intelligence` | `thirdeye-intelligence` |
| `tdt_agent-engineer` | `thirdeye-agent-engineer` |
| `tdt_blockchain` | `thirdeye-blockchain` |
| `tdt_devops` | `thirdeye-devops` |
| `tdt_docs` | `thirdeye-docs` |

The existing `thirdeye-qa` and `thirdeye-sentinel` Apps are intentionally excluded from creation. They need a separate owner-led settings/credential audit.

## Staging Cloudflare resources

The dedicated KV namespace has been created in the `ThirdeyeAI.FS.KG` Cloudflare account:

- Namespace title: `thirdeye-github-app-provisioner-staging-vault`
- Namespace ID: `f83c1aea08fc40a78999a24e9c0c0e3a`
- Worker name: `thirdeye-github-app-provisioner-staging`
- Binding: `VAULT`

`wrangler.jsonc` now binds this exact namespace. The Worker has **not** been deployed and no Worker secrets have been configured.

## Security model

- GitHub's official Manifest flow is used: an owner submits a POST form to `https://github.com/settings/apps/new`, GitHub redirects to `/callback`, and the Worker exchanges the one-time code at `POST /app-manifests/{code}/conversions`.
- The callback validates the single-use state, then checks the returned App owner and exact App name.
- Credentials are encrypted with AES-256-GCM before being written to KV. The encryption key is a Worker secret and is never stored in source or KV.
- The API returns only non-secret App metadata. It never returns the private key, webhook secret, or OAuth client secret.
- Any owner/name mismatch is stored encrypted with status `quarantined`; do not install or use it.
- The App is private, requests read-only repository permissions, subscribes to no events, and has no webhook configured yet.
- No repository installation is performed by this service. Install each App manually on `thirdeye-ai` only after verifying its owner and permissions.
- No installation token is minted in this initial milestone. That is a separate, audited capability after the Apps are installed.

## Required staging secrets (not configured)

Configure these as **Worker secrets**, never as `vars`, source files, GitHub commits, or chat messages:

- `BOOTSTRAP_ADMIN_TOKEN`: a long random administrator bearer token.
- `CREDENTIAL_ENCRYPTION_KEY`: base64 encoding of exactly 32 cryptographically random bytes.

Generate values locally on a trusted machine and retain them in an approved secrets manager. For example, from a shell with OpenSSL and Wrangler available:

```sh
openssl rand -hex 32 | npx wrangler secret put BOOTSTRAP_ADMIN_TOKEN --config tools/github-app-provisioner/wrangler.jsonc
openssl rand -base64 32 | npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY --config tools/github-app-provisioner/wrangler.jsonc
```

Run these commands only after the Worker script has been created in the intended staging account and deployment/setup is explicitly approved. Keep the generated values private; do not paste them into this repository or this chat. If the secret command cannot target a not-yet-created script, first create the staging Worker through the approved deployment workflow, then set the secrets immediately and verify configuration without exposing values.

## Staging validation and deployment gates

1. Confirm the Cloudflare account is `ThirdeyeAI.FS.KG` and the `VAULT` namespace ID matches the value above.
2. Validate the config and Worker locally; add automated Worker tests before any live registration flow.
3. Create/configure the staging Worker only after explicit deployment approval.
4. Configure both Worker secrets through Wrangler's secret interface; never put secret values in `wrangler.jsonc`.
5. Keep the Worker on its `workers.dev` hostname initially. Do not add a production route or custom domain.
6. Verify `GET /health` reports `environment: staging` and `provisioning_enabled: true`.
7. Exercise a non-production registration test and confirm encrypted storage plus non-secret status output before owner-authorized real App registrations.

The Worker compatibility date is pinned to `2026-12-12`. Revisit it only as part of a tested compatibility update.

## Start a registration

Send an authenticated POST request to:

```http
POST /admin/start/tdt_hermes
Authorization: Bearer <BOOTSTRAP_ADMIN_TOKEN>
```

The response is a no-store HTML page containing a real top-level form POST to GitHub. Save/open that HTML page in a browser, review the GitHub confirmation screen, confirm the owner is `@hakuramasam`, and click Create GitHub App. Repeat for each of the ten roles.

The registration state expires after one hour and is single-use. A failed or expired flow must be restarted with a fresh state.

## Status

Use `GET /admin/status/{role}` with the same bearer token. The response contains only non-secret metadata.

## Explicitly out of scope

- Creating or rotating keys for existing QA/SENTINEL Apps.
- Installing Apps or granting repository access.
- Webhook receiver activation.
- GitHub App JWT or installation-token minting.
- Connecting credentials to the runtime role-binding database.
- Production deployment, production routes, merges, or production database changes.
