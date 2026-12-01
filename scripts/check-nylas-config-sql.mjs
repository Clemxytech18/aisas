// Local PostgreSQL validation with synthetic Vault data; no network or credentials.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { PGlite } = await import(
  process.env.PGLITE_MODULE
    ? pathToFileURL(resolve(process.env.PGLITE_MODULE)).href
    : "@electric-sql/pglite"
);
const migration = await readFile(
  new URL(
    "../supabase/migrations/20261201130151_production_nylas_connections.sql",
    import.meta.url,
  ),
  "utf8",
);
const db = new PGlite();
try {
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth; create schema vault;
    grant usage on schema public,auth to anon,authenticated,service_role;
    create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
    create table vault.secrets(name text primary key,decrypted_secret text,description text);
    create view vault.decrypted_secrets as select * from vault.secrets;
    create function vault.create_secret(secret text,name text,description text) returns void language sql as $$insert into vault.secrets values(name,secret,description)$$;
    insert into vault.secrets values('aisas_NYLAS_API_KEY','legacy-key',null),('aisas_NYLAS_CLIENT_ID','legacy-client',null),('private_other_secret','must-not-leak',null);
  `);
  await db.exec(migration);
  assert.equal(
    (
      await db.query(
        "select count(*)::int as n from vault.secrets where name='aisas_NYLAS_PRODUCTION_CLIENT_ID'",
      )
    ).rows[0].n,
    0,
  );
  await db.exec(
    "insert into vault.secrets values('aisas_NYLAS_PRODUCTION_API_KEY','production-key',null),('aisas_NYLAS_PRODUCTION_WEBHOOK_SECRET','production-signature',null)",
  );
  await db.exec(migration);
  await db.exec(migration); // Re-running preserves both application credentials.
  await db.exec(
    `set request.jwt.claims='{"role":"service_role"}'; set role service_role;`,
  );
  const data = (
    await db.query("select public.aisas_runtime_config() as config")
  ).rows[0].config;
  assert.equal(data.NYLAS_API_KEY, "legacy-key");
  assert.equal(data.NYLAS_CLIENT_ID, "legacy-client");
  assert.equal(
    data.NYLAS_PRODUCTION_CLIENT_ID,
    "dbb35b99-401e-4afd-ac3d-7a61b5856012",
  );
  assert.equal(data.NYLAS_PRODUCTION_API_KEY, "production-key");
  assert.equal(data.NYLAS_PRODUCTION_WEBHOOK_SECRET, "production-signature");
  assert.equal(JSON.stringify(data).includes("must-not-leak"), false);
  await db.exec("reset role;");
  for (const role of ["anon", "authenticated"]) {
    assert.equal(
      (
        await db.query(
          `select has_function_privilege('${role}','public.aisas_runtime_config()','execute') as allowed`,
        )
      ).rows[0].allowed,
      false,
    );
    await db.exec(`set role ${role};`);
    await assert.rejects(
      () => db.query("select public.aisas_runtime_config()"),
      /permission denied/,
    );
    await db.exec("reset role;");
  }
  await db.exec(`set request.jwt.claims='{"role":"authenticated"}';`);
  await assert.rejects(
    () => db.query("select public.aisas_runtime_config()"),
    /Server-only configuration/,
  );
  await db.exec(
    "update vault.secrets set decrypted_secret='unexpected-client' where name='aisas_NYLAS_PRODUCTION_CLIENT_ID'",
  );
  await assert.rejects(
    () => db.exec(migration),
    /Unexpected production Nylas application/,
  );
  console.log(
    "Nylas configuration SQL checks passed: additive credentials, service-only access, allowlist and application binding.",
  );
} finally {
  await db.close();
}
