import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  nylasAuthConfig,
  nylasCredentials,
  grantApiKey,
} from "../src/nylas-server";
import { verifyNylasWebhook } from "../src/campaign-delivery";
const values: Record<string, string> = {
  NYLAS_API_KEY: "sandbox-key",
  NYLAS_CLIENT_ID: "sandbox-client",
  NYLAS_PRODUCTION_API_KEY: "production-key",
  NYLAS_PRODUCTION_CLIENT_ID: "production-client",
};
const read = (key: string) => values[key];

test("new authorizations use paired production credentials; older in-flight states retain Sandbox", () => {
  assert.deepEqual(nylasAuthConfig(read), {
    key: "production-key",
    clientId: "production-client",
    production: true,
  });
  assert.deepEqual(nylasAuthConfig(read, false), {
    key: "sandbox-key",
    clientId: "sandbox-client",
    production: false,
  });
  for (const missing of [
    "NYLAS_PRODUCTION_API_KEY",
    "NYLAS_PRODUCTION_CLIENT_ID",
  ])
    assert.throws(
      () => nylasAuthConfig((key) => (key === missing ? undefined : read(key))),
      /authorization is unavailable/,
    );
});

test("single-app installations continue without additional provider reads", async () => {
  const keys = nylasCredentials(
    (key) => (key.startsWith("NYLAS_PRODUCTION_") ? undefined : read(key)),
    async () => {
      assert.fail("no grant lookup needed for a single application");
    },
  );
  assert.equal(await grantApiKey(keys, "legacy-grant"), "sandbox-key");
});

test("grant resolution uses only read requests and deduplicates concurrent lookups", async () => {
  const requests: string[] = [];
  const keys = nylasCredentials(read, async (url, init) => {
    assert.equal(init?.method || "GET", "GET");
    assert.equal(init?.redirect, "error");
    const auth = new Headers(init?.headers).get("Authorization")!;
    requests.push(auth);
    assert.ok(String(url).endsWith("/old%2Fgrant"));
    return auth === "Bearer production-key"
      ? new Response(null, { status: 404 })
      : Response.json({ data: { id: "old/grant" } });
  });
  assert.deepEqual(
    await Promise.all([
      grantApiKey(keys, "old/grant"),
      grantApiKey(keys, "old/grant"),
    ]),
    ["sandbox-key", "sandbox-key"],
  );
  assert.deepEqual(requests, ["Bearer production-key", "Bearer sandbox-key"]);
});

test("a production grant is resolved without consulting the Sandbox key", async () => {
  let calls = 0;
  const keys = nylasCredentials(read, async (_url, init) => {
    calls++;
    assert.equal(
      new Headers(init?.headers).get("Authorization"),
      "Bearer production-key",
    );
    return Response.json({ data: { id: "new-grant" } });
  });
  assert.equal(await grantApiKey(keys, "new-grant"), "production-key");
  assert.equal(calls, 1);
});

test("only a grant missing from both applications can complete a retried deletion", async () => {
  const keys = nylasCredentials(
    read,
    async () => new Response(null, { status: 404 }),
  );
  await assert.rejects(
    () => grantApiKey(keys, "missing"),
    /authorization is unavailable/,
  );
  assert.equal(await grantApiKey(keys, "missing", true), "production-key");
  for (const status of [401, 403, 429, 500]) {
    const denied = nylasCredentials(
      read,
      async () => new Response(null, { status }),
    );
    await assert.rejects(() => grantApiKey(denied, "not-verified", true));
  }
});

test("timeouts, mismatched IDs and unreadable responses never select credentials for a mutation", async () => {
  for (const fetcher of [
    async () => {
      throw new Error("private provider detail");
    },
    async () => Response.json({ data: { id: "other-grant" } }),
    async () => new Response("private invalid body"),
  ]) {
    const keys = nylasCredentials(read, fetcher);
    await assert.rejects(
      () => grantApiKey(keys, "grant"),
      (error) => error instanceof Error && !error.message.includes("private"),
    );
  }
});

test("webhook verification accepts either application's signature and rejects tampering or unknown keys", async () => {
  const raw = new TextEncoder().encode('{"id":"event"}');
  for (const key of ["sandbox-secret", "production-secret"]) {
    const signature = createHmac("sha256", key).update(raw).digest("hex");
    assert.equal(
      await verifyNylasWebhook(raw, signature, [
        "sandbox-secret",
        "production-secret",
      ]),
      true,
    );
    assert.equal(
      await verifyNylasWebhook(new Uint8Array([...raw, 32]), signature, [
        "sandbox-secret",
        "production-secret",
      ]),
      false,
    );
  }
  assert.equal(
    await verifyNylasWebhook(
      raw,
      createHmac("sha256", "unknown").update(raw).digest("hex"),
      ["sandbox-secret", "production-secret"],
    ),
    false,
  );
});
