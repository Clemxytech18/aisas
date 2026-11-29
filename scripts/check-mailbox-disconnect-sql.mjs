// Optional local-only PostgreSQL runner; never connects to Supabase or Nylas.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const { PGlite } = await import(
  process.env.PGLITE_MODULE
    ? pathToFileURL(resolve(process.env.PGLITE_MODULE)).href
    : "@electric-sql/pglite"
);
const root = fileURLToPath(new URL("../", import.meta.url));
const db = new PGlite();
try {
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; grant usage on schema auth to anon,authenticated,service_role;
    create table auth.users(id uuid primary key,email text);
    create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
    create function auth.uid() returns uuid language sql stable as $$select (auth.jwt()->>'sub')::uuid$$;
    grant usage on schema public to anon,authenticated,service_role;`);
  await db.exec(
    await readFile(
      resolve(root, "supabase/migrations/202611100001_aisas.sql"),
      "utf8",
    ),
  );
  // Dependencies from later AISAS migrations which account cleanup touches.
  await db.exec(`create table public.scout_runs(id uuid primary key,owner_id uuid,status text,lease_token uuid,lease_until timestamptz);
    grant usage on schema aisas_private to authenticated;
    grant all on public.scout_runs to service_role;
    create table aisas_private.email_events(id text primary key,event jsonb);
    grant all on aisas_private.email_events to service_role;`);
  await db.exec(
    await readFile(
      resolve(
        root,
        "supabase/migrations/20261129213947_mailbox_disconnection.sql",
      ),
      "utf8",
    ),
  );
  const result = await db.exec(
    await readFile(resolve(root, "tests/mailbox-disconnect-rls.sql"), "utf8"),
  );
  console.log(
    JSON.stringify({
      success: true,
      results: result.flatMap((r) => r.rows || []).filter((r) => r.result),
    }),
  );
} catch (error) {
  console.error({
    message: error.message,
    detail: error.detail,
    where: error.where,
  });
  process.exitCode = 1;
} finally {
  await db.close();
}
