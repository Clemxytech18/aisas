// Server only. The caller supplies the owner ID from a validated session.
import { grantApiKey, type NylasKeySource } from "./nylas-server.ts";
export type MailboxDisconnectDb = {
  rpc: (
    name: string,
    args: Record<string, unknown>,
  ) => PromiseLike<{ data: any; error: any }>;
};
export function disconnectRequest(body: unknown): string {
  const value = body as Record<string, unknown> | null;
  if (
    !value ||
    value.confirmation !== "DISCONNECT" ||
    typeof value.mailbox_id !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
      value.mailbox_id,
    )
  )
    throw new Error("Confirm the email account you want to disconnect.");
  return value.mailbox_id;
}
export async function disconnectOwnMailbox(
  db: MailboxDisconnectDb,
  owner: string,
  body: unknown,
  key: NylasKeySource,
  fetcher: typeof fetch = fetch,
) {
  const mailbox = disconnectRequest(body);
  const begin = await db.rpc("aisas_begin_mailbox_disconnect", {
    p_owner: owner,
    p_mailbox: mailbox,
  });
  if (begin.error || !begin.data)
    throw new Error(
      "This email account is unavailable. Refresh Email accounts and try again.",
    );
  const job = begin.data;
  if (job.disconnected)
    return { disconnected: true, mailbox_id: mailbox, paused_campaigns: 0 };
  try {
    if (job.revoke_provider && job.grant_id) {
      const apiKey = await grantApiKey(key, job.grant_id, true);
      const response = await fetcher(
        `https://api.us.nylas.com/v3/grants/${encodeURIComponent(job.grant_id)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(20000),
        },
      );
      await response.body?.cancel();
      if (!response.ok && response.status !== 404)
        throw new Error("Provider revocation failed");
    }
    const finish = await db.rpc("aisas_finish_mailbox_disconnect", {
      p_owner: owner,
      p_job: job.id,
    });
    if (finish.error) throw new Error("Disconnect could not be saved");
  } catch {
    throw new Error(
      "Sending has been stopped and affected campaigns are paused. Disconnection could not finish. Use Retry disconnect to complete it.",
    );
  }
  return {
    disconnected: true,
    mailbox_id: mailbox,
    paused_campaigns: job.paused_campaigns || 0,
  };
}
