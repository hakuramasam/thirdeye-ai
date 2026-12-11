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

## Security model

- GitHub's official Manifest flow is used: an owner submits a POST form to `https://github.com/settings/apps/new`, GitHub redirects to `/callback`, and the Worker exchanges the one-time code at `POST /app-manifests/{code}/conversions`.
- The callback validates the single-use state, then checks the returned App owner and exact App name.
- Credentials are encrypted with AES-256-GCM before being written to KV. The encryption key is a Worker secret and is never stored in source or KV.
- The API returns only non-secret App metadata. It never returns the private key, webhook secret, or OAuth client secret.
- Any owner/name mismatch is stored encrypted with status `quarantined`; do not install or use it.
- The App is private, requests read-only repository permissions, subscribes to no events, and has no webhook configured yet.
- No repository installation is performed by this service. Install each App manually on `thirdeye-ai` only after verifying its owner and permissions.
- No installation token is minted in this initial milestone. That is a separate, audited capability after the Apps are installed.

## Required staging setup (not performed by this PR)

1. Create a dedicated staging Worker named `thirdeye-github-app-provisioner-staging`.
2. Create a dedicated KV namespace and bind it as `VAULT`.
3. Add secrets:
   - `BOOTSTRAP_ADMIN_TOKEN`: a long random administrator token.
   - `CREDENTIAL_ENCRYPTION_KEY`: base64 encoding of exactly 32 random bytes (generate locally with `openssl rand -base64 32`; never send it in chat or commit it).
4. Keep the Worker on its `workers.dev` hostname initially. Do not add a production route or custom domain.
5. Set the Worker compatibility date to the current date when deployment is approved. Generate binding types from the final config before building.
6. Verify `GET /health` reports `environment: staging` and `provisioning_enabled: true`.

The Worker config intentionally does not include a fabricated KV namespace ID. Add the real staging namespace binding only after it has been created in the intended Cloudflare account.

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
