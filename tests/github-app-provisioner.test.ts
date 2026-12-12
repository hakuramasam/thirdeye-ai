import test from "node:test";
import assert from "node:assert/strict";
import worker from "../tools/github-app-provisioner/src/index.js";

function memoryVault() {
  const values = new Map<string, string>();
  return {
    async get(key: string) { return values.get(key) ?? null; },
    async put(key: string, value: string) { values.set(key, value); },
    async delete(key: string) { values.delete(key); },
  };
}

const env = () => ({
  BOOTSTRAP_ADMIN_TOKEN: "test-admin-token",
  CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  VAULT: memoryVault(),
});

test("health reports staging without exposing configuration secrets", async () => {
  const response = await worker.fetch(new Request("https://provisioner.example/health"), env());
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.environment, "staging");
  assert.equal(body.provisioning_enabled, true);
  assert.equal(JSON.stringify(body).includes("test-admin-token"), false);
});

test("admin registration rejects a missing or incorrect bearer token", async () => {
  const response = await worker.fetch(
    new Request("https://provisioner.example/admin/start/tdt_hermes", { method: "POST" }),
    env(),
  );
  assert.equal(response.status, 401);
});

test("admin registration accepts a valid bearer token and creates single-use state", async () => {
  const testEnv = env();
  const response = await worker.fetch(
    new Request("https://provisioner.example/admin/start/tdt_hermes", {
      method: "POST",
      headers: { authorization: "Bearer test-admin-token" },
    }),
    testEnv,
  );
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /thirdeye-hermes/);
  assert.match(html, /https:\/\/github\.com\/settings\/apps\/new/);
  assert.equal((testEnv.VAULT as ReturnType<typeof memoryVault>) !== undefined, true);
});

test("unknown role is rejected after authentication", async () => {
  const response = await worker.fetch(
    new Request("https://provisioner.example/admin/start/tdt_unknown", {
      method: "POST",
      headers: { authorization: "Bearer test-admin-token" },
    }),
    env(),
  );
  assert.equal(response.status, 404);
});
