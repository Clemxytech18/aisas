import { test } from "node:test";
import assert from "node:assert/strict";
import {
  disconnectOwnMailbox,
  disconnectRequest,
} from "../src/mailbox-disconnect";
const mailbox = "99999999-9999-4999-8999-999999999999";
const request = {
  mailbox_id: mailbox,
  confirmation: "DISCONNECT",
  owner_id: "ignored",
  grant_id: "ignored",
};
function fixture(
  options: {
    shared?: boolean;
    done?: boolean;
    forbidden?: boolean;
    finishError?: boolean;
  } = {},
) {
  const calls: { name: string; args: any }[] = [];
  const db = {
    rpc: async (name: string, args: any) => {
      calls.push({ name, args });
      return name === "aisas_begin_mailbox_disconnect"
        ? {
            data: options.forbidden
              ? null
              : options.done
                ? { disconnected: true }
                : {
                    id: "operation",
                    grant_id: "owned/grant",
                    revoke_provider: !options.shared,
                    paused_campaigns: 2,
                  },
            error: options.forbidden ? new Error("denied") : null,
          }
        : {
            data: null,
            error: options.finishError ? new Error("DB error") : null,
          };
    },
  };
  return { db, calls };
}
test("disconnection requires the selected mailbox and explicit confirmation before side effects", async () => {
  for (const body of [
    null,
    {},
    { mailbox_id: mailbox },
    { ...request, confirmation: false },
    { ...request, mailbox_id: "not-an-id" },
  ])
    assert.throws(() => disconnectRequest(body));
  const f = fixture();
  await assert.rejects(() =>
    disconnectOwnMailbox(f.db, "owner", { mailbox_id: mailbox }, "key"),
  );
  assert.equal(f.calls.length, 0);
});
test("owner-validated disconnection stops sending before revoking only its server-owned grant", async () => {
  const f = fixture();
  const events: string[] = [];
  const fetcher = async (url: any, init: any) => {
    events.push("provider");
    assert.equal(f.calls[0].name, "aisas_begin_mailbox_disconnect");
    assert.equal(url, "https://api.us.nylas.com/v3/grants/owned%2Fgrant");
    assert.equal(init.method, "DELETE");
    assert.equal(init.headers.Authorization, "Bearer key");
    return new Response(null, { status: 200 });
  };
  const result = await disconnectOwnMailbox(
    f.db,
    "validated-owner",
    request,
    "key",
    fetcher as typeof fetch,
  );
  assert.deepEqual(f.calls, [
    {
      name: "aisas_begin_mailbox_disconnect",
      args: { p_owner: "validated-owner", p_mailbox: mailbox },
    },
    {
      name: "aisas_finish_mailbox_disconnect",
      args: { p_owner: "validated-owner", p_job: "operation" },
    },
  ]);
  assert.deepEqual(events, ["provider"]);
  assert.equal(result.disconnected, true);
  assert.equal(result.paused_campaigns, 2);
});
test("another owner's mailbox cannot trigger a provider call", async () => {
  const f = fixture({ forbidden: true });
  await assert.rejects(
    () =>
      disconnectOwnMailbox(f.db, "owner", request, "key", async () => {
        throw new Error("Provider should not be called");
      }),
    /unavailable/,
  );
  assert.equal(f.calls.length, 1);
});
test("shared and already-disconnected mailboxes do not revoke another user's grant", async () => {
  for (const options of [{ shared: true }, { done: true }]) {
    const f = fixture(options);
    const r = await disconnectOwnMailbox(
      f.db,
      "owner",
      request,
      "key",
      async () => {
        throw new Error("Provider should not be called");
      },
    );
    assert.equal(r.disconnected, true);
    assert.equal(f.calls.length, options.done ? 1 : 2);
  }
});
test("an already-removed provider grant can finish a retried disconnect", async () => {
  const f = fixture();
  await disconnectOwnMailbox(
    f.db,
    "owner",
    request,
    "key",
    async () => new Response(null, { status: 404 }),
  );
  assert.equal(f.calls[1].name, "aisas_finish_mailbox_disconnect");
});
test("provider failures and timeouts leave disconnection pending, never falsely completed", async () => {
  for (const fetcher of [
    async () => new Response("private provider details", { status: 503 }),
    async () => {
      throw new Error("provider token leaked?");
    },
  ]) {
    const f = fixture();
    await assert.rejects(
      () => disconnectOwnMailbox(f.db, "owner", request, "key", fetcher),
      (e) =>
        e instanceof Error &&
        e.message.includes("Retry disconnect") &&
        !e.message.includes("private") &&
        !e.message.includes("token"),
    );
    assert.equal(f.calls.length, 1);
  }
});
test("a failed final save reports a retry rather than success", async () => {
  const f = fixture({ finishError: true });
  await assert.rejects(
    () =>
      disconnectOwnMailbox(
        f.db,
        "owner",
        request,
        "key",
        async () => new Response(null, { status: 200 }),
      ),
    /Retry disconnect/,
  );
});

test("provider revocation resolves the original grant application after local sending has stopped", async () => {
  const f = fixture();
  let deletes = 0;
  await disconnectOwnMailbox(
    f.db,
    "owner",
    request,
    async (grant, allowMissing) => {
      assert.equal(grant, "owned/grant");
      assert.equal(allowMissing, true);
      assert.equal(f.calls[0].name, "aisas_begin_mailbox_disconnect");
      return "owning-app-key";
    },
    async (_url, init) => {
      deletes++;
      assert.equal(
        new Headers(init?.headers).get("Authorization"),
        "Bearer owning-app-key",
      );
      return new Response(null, { status: 200 });
    },
  );
  assert.equal(deletes, 1);
  assert.equal(f.calls[1].name, "aisas_finish_mailbox_disconnect");
});
