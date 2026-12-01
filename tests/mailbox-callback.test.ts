import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMailboxCallback } from "../supabase/functions/aisas-api/mailbox-callback";
import { mailboxConnectionError } from "../src/mailbox";

const callback = (query = "code=private-code&state=one-use-state") =>
  new URL(`https://backend.example/callback?${query}`);
const config = (key: string) =>
  ({
    APP_ORIGIN: "https://app.example/",
    NYLAS_CLIENT_ID: "client-id",
    NYLAS_API_KEY: "private-api-key",
    NYLAS_REDIRECT_URI: "https://backend.example/callback",
  })[key] || "";
function fixture(options: { expired?: boolean; saveError?: boolean } = {}) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const reports: unknown[] = [];
  const db = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return name === "aisas_consume_oauth"
        ? { data: options.expired ? null : "state-owner", error: null }
        : { data: null, error: options.saveError ? "private DB error" : null };
    },
  };
  return {
    db,
    calls,
    reports,
    report: (detail: unknown) => reports.push(detail),
  };
}
function destination(response: Response | null) {
  assert.equal(response?.status, 303);
  const url = new URL(response!.headers.get("Location")!);
  assert.equal(url.origin, "https://app.example");
  assert.equal(url.searchParams.get("view"), "workspace");
  assert.equal(url.searchParams.has("code"), false);
  assert.equal(url.searchParams.has("state"), false);
  return url;
}

test("a provider 403 returns to the workspace without saving or exposing secrets", async () => {
  const f = fixture();
  const response = await handleMailboxCallback(
    callback(),
    f.db,
    config,
    async () => new Response("private provider body", { status: 403 }),
    f.report,
  );
  assert.equal(
    destination(response).searchParams.get("mailbox_error"),
    "provider_forbidden",
  );
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.reports, [{ stage: "token_exchange", status: 403 }]);
});

test("successful exchange uses the API key and attaches the grant only to the state owner", async () => {
  const f = fixture();
  const response = await handleMailboxCallback(
    callback(),
    f.db,
    config,
    async (url, init) => {
      assert.equal(url, "https://api.us.nylas.com/v3/connect/token");
      assert.equal(f.calls[0].name, "aisas_consume_oauth");
      assert.deepEqual(JSON.parse(init!.body as string), {
        client_id: "client-id",
        client_secret: "private-api-key",
        redirect_uri: "https://backend.example/callback",
        grant_type: "authorization_code",
        code: "private-code",
      });
      return Response.json({
        grant_id: "private-grant",
        email: "user@example.com",
        provider: "imap",
      });
    },
    f.report,
  );
  assert.equal(
    destination(response).searchParams.get("mailbox_connected"),
    "1",
  );
  assert.deepEqual(f.calls[1], {
    name: "aisas_connect_mailbox",
    args: {
      p_owner: "state-owner",
      p_email: "user@example.com",
      p_provider: "imap",
      p_grant: "private-grant",
    },
  });
  assert.deepEqual(f.reports, []);
});

test("missing, expired, and reused states never exchange a code or save a mailbox", async () => {
  for (const query of [
    "code=private-code",
    "code=private-code&state=expired",
  ]) {
    const f = fixture({ expired: true });
    const response = await handleMailboxCallback(
      callback(query),
      f.db,
      config,
      async () => {
        assert.fail("provider must not be called");
      },
      f.report,
    );
    assert.equal(
      destination(response).searchParams.get("mailbox_error"),
      "connection_expired",
    );
    assert.ok(f.calls.length <= 1);
  }
});

test("provider denial consumes state and never exposes provider-controlled redirect or message", async () => {
  const f = fixture();
  const response = await handleMailboxCallback(
    callback(
      "error=private-detail&state=one-use-state&redirect_uri=https://evil.example",
    ),
    f.db,
    config,
    async () => {
      assert.fail("provider must not be called");
    },
    f.report,
  );
  assert.equal(
    destination(response).searchParams.get("mailbox_error"),
    "connection_failed",
  );
  assert.equal(f.calls[0].name, "aisas_consume_oauth");
});

test("provider errors, invalid data and network timeouts never report a successful connection", async () => {
  for (const fetcher of [
    async () => new Response("private detail", { status: 500 }),
    async () => new Response("not JSON"),
    async () => Response.json({ grant_id: "grant" }),
    async () => {
      throw new Error("private timeout data");
    },
  ]) {
    const f = fixture();
    const response = await handleMailboxCallback(
      callback(),
      f.db,
      config,
      fetcher,
      f.report,
    );
    assert.equal(
      destination(response).searchParams.get("mailbox_error"),
      "connection_failed",
    );
    assert.equal(f.calls.length, 1);
    assert.equal(JSON.stringify(f.reports).includes("private"), false);
  }
});

test("failed database attachment redirects with failure instead of claiming success", async () => {
  const f = fixture({ saveError: true });
  const response = await handleMailboxCallback(
    callback(),
    f.db,
    config,
    async () => Response.json({ grant_id: "grant", email: "user@example.com" }),
    f.report,
  );
  assert.equal(
    destination(response).searchParams.get("mailbox_error"),
    "connection_failed",
  );
  assert.deepEqual(f.reports, [{ stage: "save_mailbox" }]);
});

test("requests without callback parameters are left for the API router", async () => {
  const f = fixture();
  assert.equal(await handleMailboxCallback(callback(""), f.db, config), null);
  assert.equal(f.calls.length, 0);
});

test("mailbox error copy distinguishes administrator action from expired links and rejects arbitrary copy", () => {
  assert.match(
    mailboxConnectionError("provider_forbidden"),
    /administrator.*Nylas account limits/,
  );
  assert.match(
    mailboxConnectionError("connection_expired"),
    /expired or was already used/,
  );
  assert.equal(
    mailboxConnectionError("private-provider-message"),
    mailboxConnectionError(null),
  );
});

test("production states exchange with the production app while pre-switch callbacks keep their original app", async () => {
  for (const production of [true, false]) {
    const f = fixture();
    const settings = (key: string) =>
      key === "NYLAS_PRODUCTION_API_KEY"
        ? "new-private-key"
        : key === "NYLAS_PRODUCTION_CLIENT_ID"
          ? "new-client"
          : config(key);
    const response = await handleMailboxCallback(
      callback(
        `code=private-code&state=${production ? "production:" : ""}one-use-state`,
      ),
      f.db,
      settings,
      async (_url, init) => {
        const body = JSON.parse(init!.body as string);
        assert.equal(body.client_id, production ? "new-client" : "client-id");
        assert.equal(
          body.client_secret,
          production ? "new-private-key" : "private-api-key",
        );
        return Response.json({ grant_id: "grant", email: "user@example.com" });
      },
      f.report,
    );
    assert.equal(
      destination(response).searchParams.get("mailbox_connected"),
      "1",
    );
  }
});

test("a production callback cannot fall back to Sandbox when production configuration is missing", async () => {
  const f = fixture();
  const response = await handleMailboxCallback(
    callback("code=private-code&state=production:state"),
    f.db,
    config,
    async () => {
      assert.fail("must not exchange against the wrong application");
    },
    f.report,
  );
  assert.equal(
    destination(response).searchParams.get("mailbox_error"),
    "connection_failed",
  );
  assert.equal(f.calls.length, 1);
});
