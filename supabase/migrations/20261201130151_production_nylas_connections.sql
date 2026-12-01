-- Keep Sandbox credentials in place for existing grants. Production is additive.
-- The production API key is entered directly by the administrator in Vault.
do $$
begin
  if exists(select 1 from vault.secrets where name='aisas_NYLAS_PRODUCTION_API_KEY') then
    if not exists(select 1 from vault.secrets where name='aisas_NYLAS_PRODUCTION_CLIENT_ID') then
      perform vault.create_secret('dbb35b99-401e-4afd-ac3d-7a61b5856012', 'aisas_NYLAS_PRODUCTION_CLIENT_ID', 'AISAS production Nylas application; Sandbox remains available for legacy grants');
    elsif (select decrypted_secret from vault.decrypted_secrets where name='aisas_NYLAS_PRODUCTION_CLIENT_ID') <> 'dbb35b99-401e-4afd-ac3d-7a61b5856012' then
      raise exception 'Unexpected production Nylas application; review configuration before rollout';
    end if;
  end if;
end;
$$;

create or replace function public.aisas_runtime_config()
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare config jsonb;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role' then
    raise exception 'Server-only configuration' using errcode = '42501';
  end if;
  select coalesce(jsonb_object_agg(substring(name from 7), decrypted_secret), '{}'::jsonb)
    into config from vault.decrypted_secrets
   where name in (
     'aisas_ZEROBOUNCE_API_KEY', 'aisas_OPENAI_API_KEY', 'aisas_OPENAI_MODEL', 'aisas_SERPAPI_KEY',
     'aisas_NYLAS_API_KEY', 'aisas_NYLAS_CLIENT_ID', 'aisas_NYLAS_CLIENT_SECRET',
     'aisas_NYLAS_PRODUCTION_API_KEY', 'aisas_NYLAS_PRODUCTION_CLIENT_ID', 'aisas_NYLAS_PRODUCTION_WEBHOOK_SECRET',
     'aisas_CRON_SECRET', 'aisas_APP_ORIGIN', 'aisas_NYLAS_REDIRECT_URI'
   );
  return config;
end;
$$;
revoke all on function public.aisas_runtime_config() from public, anon, authenticated;
grant execute on function public.aisas_runtime_config() to service_role;
comment on function public.aisas_runtime_config() is 'Server-only allowlisted Vault settings; both Nylas applications are retained during mailbox migration.';
