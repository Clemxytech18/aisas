import { nylasCredentials } from "../../../src/nylas-server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { RuntimeConfig } from "../aisas-api/runtime-config.ts";
import {
  disconnectOwnMailbox,
  disconnectRequest,
} from "../../../src/mailbox-disconnect.ts";
const config = new RuntimeConfig((k) => Deno.env.get(k));
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization,apikey,content-type,x-client-info",
  "Access-Control-Allow-Methods": "POST,OPTIONS",
};
const json = (v: unknown, status = 200) =>
  Response.json(v, {
    status,
    headers: { ...cors, "Cache-Control": "no-store" },
  });
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const token = req.headers.get("authorization")?.replace(/^Bearer /i, "");
  if (!token) return json({ error: "Sign in to manage email accounts." }, 401);
  const db = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
  const {
    data: { user },
    error,
  } = await db.auth.getUser(token);
  if (error || !user)
    return json({ error: "Your session expired. Sign in again." }, 401);
  try {
    const raw = await req.text();
    if (raw.length > 5000) return json({ error: "Request too large" }, 413);
    let body: any;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ error: "Invalid request" }, 400);
    }
    if (body?.action !== "disconnect-mailbox")
      return json({ error: "Unknown mailbox action" }, 400);
    disconnectRequest(body);
    await config.load(async () => {
      const r = await db.rpc("aisas_runtime_config");
      if (r.error)
        throw new Error("Email connection service unavailable. Try again.");
      return r.data || {};
    });
    return json(
      await disconnectOwnMailbox(
        db,
        user.id,
        body,
        nylasCredentials((key) => config.optional(key)),
      ),
    );
  } catch (e) {
    return json(
      {
        error:
          e instanceof Error
            ? e.message
            : "Disconnection could not finish. Please retry.",
      },
      400,
    );
  }
});
