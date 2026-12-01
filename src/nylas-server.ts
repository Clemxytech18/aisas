// Server only. Keep each grant paired with the application that owns it.
export type NylasKeySource =
  | string
  | ((grant: string, allowMissing?: boolean) => Promise<string>);
type ReadConfig = (key: string) => string | undefined;
const base = "https://api.us.nylas.com";
const unavailable = () =>
  new Error(
    "Email connection authorization is unavailable. Ask your AISAS administrator to check the Nylas configuration.",
  );

export function nylasAuthConfig(read: ReadConfig, production = true) {
  const key = read("NYLAS_PRODUCTION_API_KEY");
  const clientId = read("NYLAS_PRODUCTION_CLIENT_ID");
  if (production && (key || clientId)) {
    if (!key || !clientId) throw unavailable();
    return { key, clientId, production: true };
  }
  const legacyKey = read("NYLAS_API_KEY");
  const legacyClient = read("NYLAS_CLIENT_ID");
  if (!legacyKey || !legacyClient) throw unavailable();
  return { key: legacyKey, clientId: legacyClient, production: false };
}

/** Resolve with read-only grant lookups; never retry a send/delete with another key. */
export function nylasCredentials(
  read: ReadConfig,
  fetcher: typeof fetch = fetch,
): NylasKeySource {
  const legacy = read("NYLAS_API_KEY");
  const production = read("NYLAS_PRODUCTION_API_KEY");
  if (!legacy) throw unavailable();
  if (!production || production === legacy) return legacy;
  const pending = new Map<string, Promise<string>>();
  return (grant, allowMissing = false) => {
    if (!grant) return Promise.reject(unavailable());
    const cacheKey = `${grant}:${allowMissing}`;
    let result = pending.get(cacheKey);
    if (!result) {
      result = (async () => {
        let missing = 0;
        for (const key of [production, legacy]) {
          let response: Response;
          try {
            response = await fetcher(
              `${base}/v3/grants/${encodeURIComponent(grant)}`,
              {
                headers: { Authorization: `Bearer ${key}` },
                signal: AbortSignal.timeout(15000),
                redirect: "error",
              },
            );
          } catch {
            throw unavailable();
          }
          if (response.ok) {
            const body = await response.json().catch(() => null);
            if (body?.data?.id !== grant) throw unavailable();
            return key;
          }
          await response.body?.cancel();
          if (response.status === 404) missing++;
          else if (![401, 403].includes(response.status)) throw unavailable();
        }
        // Only deletion can treat a grant absent from BOTH applications as revoked.
        if (allowMissing && missing === 2) return production;
        throw unavailable();
      })();
      pending.set(cacheKey, result);
    }
    return result;
  };
}

export async function grantApiKey(
  source: NylasKeySource,
  grant: string,
  allowMissing = false,
): Promise<string> {
  return typeof source === "string" ? source : source(grant, allowMissing);
}
