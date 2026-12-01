/** Mailbox authorization is separate from AISAS account signup/sign-in. */
export function mailboxConnectionError(code: string | null): string {
  if (code === "provider_forbidden")
    return "The email connection service rejected this connection. Ask your AISAS administrator to check Nylas account limits and integration permissions, then start a new connection.";
  if (code === "connection_expired")
    return "This connection link expired or was already used. Start a new connection from Email accounts.";
  return "Mailbox setup was not completed. Check your email provider settings and start a new connection. If this keeps happening, contact your AISAS administrator.";
}

export function mailboxConnectUrl(config: {
  baseUrl: string;
  clientId: string;
  redirectUri: string;
  state: string;
  provider: string;
}): string {
  const providers: Record<string, string> = {
    google: "google",
    microsoft: "microsoft",
    yahoo: "yahoo",
    // Hosted auth selects the enabled connector; `generic` is not a connector.
    imap: "imap",
  };
  if (!Object.hasOwn(providers, config.provider))
    throw new Error("Choose a supported email provider.");
  const url = new URL("/v3/connect/auth", config.baseUrl);
  const params: Record<string, string> = {
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    access_type: "online",
    state: config.state,
    provider: providers[config.provider],
  };
  // IMAP/Yahoo hosted credentials are user-owned; require a sending configuration.
  if (["imap", "yahoo"].includes(config.provider))
    params.options = "smtp_required";
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  return url.href;
}
