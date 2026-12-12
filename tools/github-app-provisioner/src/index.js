const OWNER = "hakuramasam";
const HOMEPAGE = "https://thirdeyeai.fs.kg";
const REQUIRED_PERMISSIONS = Object.freeze({
  metadata: "read",
  contents: "read",
  issues: "read",
  pull_requests: "read",
  checks: "read",
});

const ROLES = Object.freeze({
  "tdt_hermes": "thirdeye-hermes",
  "tdt_architect": "thirdeye-architect",
  "tdt_product": "thirdeye-product",
  "tdt_frontend": "thirdeye-frontend",
  "tdt_backend": "thirdeye-backend",
  "tdt_intelligence": "thirdeye-intelligence",
  "tdt_agent-engineer": "thirdeye-agent-engineer",
  "tdt_blockchain": "thirdeye-blockchain",
  "tdt_devops": "thirdeye-devops",
  "tdt_docs": "thirdeye-docs",
});

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});

function htmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function base64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function constantTimeEqual(left, right) {
  const encoder = new TextEncoder();
  const message = encoder.encode("thirdeye-github-app-provisioner-auth-check");
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(left), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const verifier = await crypto.subtle.importKey(
    "raw", encoder.encode(right), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, message);
  return crypto.subtle.verify("HMAC", verifier, signature, message);
}

async function requireAdmin(request, env) {
  const expected = env.BOOTSTRAP_ADMIN_TOKEN;
  const supplied = request.headers.get("authorization") || "";
  if (!expected || !supplied.startsWith("Bearer ")) return false;
  return constantTimeEqual(supplied.slice(7), expected);
}

async function encryptionKey(env) {
  if (!env.CREDENTIAL_ENCRYPTION_KEY) throw new Error("CREDENTIAL_ENCRYPTION_KEY is not configured");
  const raw = fromBase64(env.CREDENTIAL_ENCRYPTION_KEY);
  if (raw.byteLength !== 32) throw new Error("CREDENTIAL_ENCRYPTION_KEY must decode to exactly 32 bytes");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encryptCredentials(value, env) {
  const key = await encryptionKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return { version: 1, algorithm: "AES-256-GCM", iv: base64(iv), ciphertext: base64(new Uint8Array(ciphertext)) };
}

function noStoreHtml(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "content-security-policy": "default-src 'none'; form-action https://github.com; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function registrationForm(manifest, state) {
  const action = `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`;
  return noStoreHtml(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Register ThirdeyeAI GitHub App</title>
<style>body{font:16px system-ui;max-width:42rem;margin:4rem auto;padding:0 1rem;color:#18212b}button{padding:.8rem 1rem;font:inherit;cursor:pointer}</style>
<h1>Register ${htmlEscape(manifest.name)}</h1>
<p>GitHub will show the requested permissions. Confirm the owner is <strong>@${OWNER}</strong> and the App name is correct before creating it.</p>
<p>This registration requests read-only repository access. No webhook is enabled at this stage.</p>
<form method="post" action="${action}">
<input type="hidden" name="manifest" value="${htmlEscape(JSON.stringify(manifest))}">
<button type="submit">Continue to GitHub</button>
</form></html>`);
}

async function startRegistration(request, env, role) {
  if (!(await requireAdmin(request, env))) return json({ error: "unauthorized" }, 401);
  if (!Object.hasOwn(ROLES, role)) return json({ error: "unknown_role" }, 404);
  if (!env.VAULT) return json({ error: "vault_binding_missing" }, 503);

  const stateBytes = crypto.getRandomValues(new Uint8Array(32));
  const state = base64(stateBytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const callback = new URL("/callback", request.url).toString();
  const manifest = {
    name: ROLES[role],
    url: HOMEPAGE,
    description: `ThirdeyeAI dedicated agent identity for ${role}. Private, repository-restricted, read-only baseline.`,
    redirect_url: callback,
    public: false,
    default_permissions: REQUIRED_PERMISSIONS,
    default_events: [],
  };

  await env.VAULT.put(`manifest-state:${state}`, JSON.stringify({
    role,
    expected_owner: OWNER,
    expected_name: ROLES[role],
    created_at: new Date().toISOString(),
  }), { expirationTtl: 3600 });

  return registrationForm(manifest, state);
}

async function completeManifest(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state || code.length > 512 || state.length > 256) {
    return noStoreHtml("<h1>Registration could not be completed</h1><p>Missing or invalid callback parameters.</p>", 400);
  }

  const stateKey = `manifest-state:${state}`;
  const stateValue = await env.VAULT.get(stateKey);
  if (!stateValue) return noStoreHtml("<h1>Registration expired</h1><p>Start a new registration from the authorized provisioning console.</p>", 400);
  await env.VAULT.delete(stateKey);

  const pending = JSON.parse(stateValue);
  const response = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "ThirdeyeAI-GitHub-App-Provisioner",
    },
  });
  if (!response.ok) {
    console.error(JSON.stringify({ event: "manifest_conversion_failed", role: pending.role, status: response.status }));
    return noStoreHtml("<h1>GitHub registration exchange failed</h1><p>No credential was stored. Check the provisioning logs and restart the flow if necessary.</p>", 502);
  }

  const app = await response.json();
  const ownerLogin = app?.owner?.login;
  const appName = app?.name;
  const role = pending.role;
  const ownerMatches = typeof ownerLogin === "string" && ownerLogin.toLowerCase() === OWNER;
  const nameMatches = appName === pending.expected_name;
  const complete = Number.isInteger(app?.id) && typeof app?.pem === "string" &&
    typeof app?.webhook_secret === "string" && typeof app?.client_id === "string" &&
    typeof app?.client_secret === "string";

  if (!complete) {
    console.error(JSON.stringify({ event: "manifest_response_incomplete", role }));
    return noStoreHtml("<h1>GitHub returned an incomplete App credential response</h1><p>Do not retry with the same callback. Contact the account owner to inspect the App registration.</p>", 502);
  }

  const status = ownerMatches && nameMatches ? "created_uninstalled" : "quarantined";
  const encrypted = await encryptCredentials({
    app_id: app.id,
    client_id: app.client_id,
    client_secret: app.client_secret,
    private_key_pem: app.pem,
    webhook_secret: app.webhook_secret,
  }, env);

  await env.VAULT.put(`app-credential:${role}`, JSON.stringify({
    schema_version: 1,
    role,
    app_id: app.id,
    slug: app.slug || null,
    name: appName || null,
    owner_login: ownerLogin || null,
    status,
    created_at: new Date().toISOString(),
    credential_ciphertext: encrypted,
  }));

  console.log(JSON.stringify({ event: "manifest_app_registered", role, app_id: app.id, owner_matches: ownerMatches, name_matches: nameMatches, status }));

  if (status === "quarantined") {
    return noStoreHtml(`<h1>App created but quarantined</h1><p>Expected owner @${OWNER} and App name ${htmlEscape(pending.expected_name)}. Actual owner/name did not match. Do not install or use this App. The encrypted credential has been quarantined for owner-led cleanup.</p>`, 409);
  }

  return noStoreHtml(`<!doctype html><html lang="en"><meta charset="utf-8"><title>App registered</title><h1>App registered</h1><p><strong>${htmlEscape(appName)}</strong> was registered under @${OWNER}.</p><p>App ID: <code>${app.id}</code></p><p>Status: created, not installed. Install it on <strong>thirdeye-ai only</strong> before enabling it.</p><p>The private key and other credentials were encrypted before storage and were not returned to this page.</p></html>`);
}

async function status(request, env, role) {
  if (!(await requireAdmin(request, env))) return json({ error: "unauthorized" }, 401);
  if (!Object.hasOwn(ROLES, role)) return json({ error: "unknown_role" }, 404);
  const stored = await env.VAULT.get(`app-credential:${role}`);
  if (!stored) return json({ role, app_name: ROLES[role], status: "not_registered" });
  const record = JSON.parse(stored);
  return json({
    role: record.role,
    app_id: record.app_id,
    slug: record.slug,
    name: record.name,
    owner_login: record.owner_login,
    status: record.status,
    created_at: record.created_at,
    credential_storage: "encrypted",
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, environment: "staging", provisioning_enabled: Boolean(env.BOOTSTRAP_ADMIN_TOKEN && env.CREDENTIAL_ENCRYPTION_KEY && env.VAULT) });
    }
    if (request.method === "POST" && url.pathname.startsWith("/admin/start/")) {
      return startRegistration(request, env, decodeURIComponent(url.pathname.slice("/admin/start/".length)));
    }
    if (request.method === "GET" && url.pathname === "/callback") {
      try {
        if (!env.VAULT) return noStoreHtml("<h1>Provisioner is not configured</h1>", 503);
        return await completeManifest(request, env);
      } catch (error) {
        console.error(JSON.stringify({ event: "manifest_callback_error", message: error instanceof Error ? error.message : "unknown" }));
        return noStoreHtml("<h1>Registration could not be completed</h1><p>No credentials were displayed. Ask the owner to inspect the staging service.</p>", 500);
      }
    }
    if (request.method === "GET" && url.pathname.startsWith("/admin/status/")) {
      return status(request, env, decodeURIComponent(url.pathname.slice("/admin/status/".length)));
    }
    return json({ error: "not_found" }, 404);
  },
};
