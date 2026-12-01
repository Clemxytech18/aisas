import { nylasAuthConfig } from "../../../src/nylas-server.ts";
/** Server-only Hosted Auth callback. Never expose codes or provider responses. */
type CallbackDatabase = {
  rpc: (
    name: string,
    args: Record<string, unknown>,
  ) => PromiseLike<{ data: unknown; error: unknown }>;
};

export async function handleMailboxCallback(
  url: URL,
  db: CallbackDatabase,
  config: (key: string) => string,
  fetcher: typeof fetch = fetch,
  report: (detail: { stage: string; status?: number }) => void = (detail) =>
    console.warn("Mailbox connection failed", detail),
): Promise<Response | null> {
  const denied =
    url.searchParams.has("error") || url.searchParams.has("error_type");
  if (!denied && !url.searchParams.has("code")) return null;
  const redirect = (error?: string) => {
    const target = new URL(config("APP_ORIGIN"));
    target.searchParams.set("view", "workspace");
    target.searchParams.set(
      error ? "mailbox_error" : "mailbox_connected",
      error || "1",
    );
    return Response.redirect(target.href, 303);
  };
  let stage = "state";
  try {
    const state = url.searchParams.get("state");
    if (!state) return redirect("connection_expired");
    const { data: owner, error } = await db.rpc("aisas_consume_oauth", {
      p_state: state,
    });
    if (error) throw new Error("State lookup failed");
    if (typeof owner !== "string" || !owner)
      return redirect("connection_expired");
    if (denied) return redirect("connection_failed");

    stage = "token_exchange";
    const auth = nylasAuthConfig(config, state.startsWith("production:"));
    if (state.startsWith("production:") && !auth.production)
      throw new Error("Production configuration missing");
    const response = await fetcher(
      "https://api.us.nylas.com/v3/connect/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: auth.clientId,
          // Nylas v3 uses the application API key as client_secret.
          client_secret: auth.key,
          redirect_uri: config("NYLAS_REDIRECT_URI"),
          grant_type: "authorization_code",
          code: url.searchParams.get("code"),
        }),
        signal: AbortSignal.timeout(25000),
      },
    );
    if (!response.ok) {
      report({ stage, status: response.status });
      return redirect(
        response.status === 403 ? "provider_forbidden" : "connection_failed",
      );
    }
    const token = await response.json();
    if (
      typeof token.grant_id !== "string" ||
      !token.grant_id ||
      typeof token.email !== "string" ||
      !token.email
    )
      throw new Error("Mailbox missing");
    stage = "save_mailbox";
    const saved = await db.rpc("aisas_connect_mailbox", {
      p_owner: owner,
      p_email: token.email,
      p_provider: token.provider || "imap",
      p_grant: token.grant_id,
    });
    if (saved.error) throw new Error("Mailbox save failed");
    return redirect();
  } catch {
    report({ stage });
    return redirect("connection_failed");
  }
}
