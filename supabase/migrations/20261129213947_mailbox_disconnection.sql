-- Keep historical mailbox references; remove live credentials before provider revocation.
create table aisas_private.mailbox_disconnects (
 id uuid primary key default gen_random_uuid(),mailbox_id uuid not null,owner_id uuid not null,
 grant_id text,revoke_provider boolean not null,status text not null default 'pending' check(status in ('pending','completed')),
 created_at timestamptz not null default now(),completed_at timestamptz,
 foreign key(mailbox_id,owner_id) references public.mailboxes(id,owner_id) on delete cascade
);
create unique index mailbox_disconnects_pending on aisas_private.mailbox_disconnects(mailbox_id) where status='pending';
create index mailbox_disconnects_parent on aisas_private.mailbox_disconnects(mailbox_id,owner_id);
create index mailbox_disconnects_revocation on aisas_private.mailbox_disconnects(grant_id) where revoke_provider;
alter table aisas_private.mailbox_disconnects enable row level security;
revoke all on aisas_private.mailbox_disconnects from public,anon,authenticated;
grant all on aisas_private.mailbox_disconnects to service_role;

create function public.aisas_begin_mailbox_disconnect(p_owner uuid,p_mailbox uuid) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare m public.mailboxes;job aisas_private.mailbox_disconnects;grant_ref text;paused integer;begin
 if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'Server only' using errcode='42501';end if;
 select * into m from public.mailboxes where id=p_mailbox and owner_id=p_owner for update;
 if not found then raise exception 'Mailbox unavailable' using errcode='42501';end if;
 select * into job from aisas_private.mailbox_disconnects where mailbox_id=m.id and status='pending';
 if found then return to_jsonb(job);end if;
 if m.status='disconnected' then return jsonb_build_object('disconnected',true,'mailbox_id',m.id,'paused_campaigns',0);end if;
 select grant_id into grant_ref from aisas_private.mailbox_credentials where mailbox_id=m.id;
 if grant_ref is not null then perform pg_advisory_xact_lock(hashtextextended(grant_ref,9231));end if;
 update public.mailboxes set status='disconnecting' where id=m.id;
 update public.campaigns set status='paused' where owner_id=p_owner and mailbox_id=m.id and status in ('running','scheduled');
 get diagnostics paused=row_count;
 delete from aisas_private.mailbox_credentials where mailbox_id=m.id;
 insert into aisas_private.mailbox_disconnects(mailbox_id,owner_id,grant_id,revoke_provider)
 values(m.id,p_owner,grant_ref,grant_ref is not null and not exists(select 1 from aisas_private.mailbox_credentials where grant_id=grant_ref)) returning * into job;
 return to_jsonb(job)||jsonb_build_object('paused_campaigns',paused);
end $$;

create function public.aisas_finish_mailbox_disconnect(p_owner uuid,p_job uuid) returns void
language plpgsql security invoker set search_path='' as $$
declare job aisas_private.mailbox_disconnects;begin
 if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'Server only' using errcode='42501';end if;
 select * into job from aisas_private.mailbox_disconnects where id=p_job and owner_id=p_owner for update;
 if not found then raise exception 'Disconnect unavailable' using errcode='42501';end if;
 if job.status='completed' then return;end if;
 update public.mailboxes set status='disconnected' where id=job.mailbox_id and owner_id=p_owner;
 update aisas_private.mailbox_disconnects set status='completed',completed_at=now() where id=p_job;
end $$;

-- A disconnected mailbox cannot supply a grant to a sender or sync operation.
create or replace function public.aisas_get_grant(p_mailbox uuid) returns text language sql security definer set search_path='' as $$
 select g.grant_id from aisas_private.mailbox_credentials g join public.mailboxes m on m.id=g.mailbox_id where g.mailbox_id=p_mailbox and m.status='connected';
$$;
create or replace function public.aisas_set_grant(p_mailbox uuid,p_grant text) returns void language plpgsql security definer set search_path='' as $$
begin
 perform 1 from public.mailboxes where id=p_mailbox and status='connected' for update;
 if not found then raise exception 'Connect this mailbox again before sending.';end if;
 perform pg_advisory_xact_lock(hashtextextended(p_grant,9231));
 if exists(select 1 from aisas_private.mailbox_disconnects where (mailbox_id=p_mailbox and status='pending') or (grant_id=p_grant and revoke_provider)) then raise exception 'This connection was disconnected. Start a new connection.';end if;
 insert into aisas_private.mailbox_credentials values(p_mailbox,p_grant) on conflict(mailbox_id) do update set grant_id=excluded.grant_id;
end $$;

-- Attach metadata and credentials together, and serialize against disconnect/reconnect.
create function public.aisas_connect_mailbox(p_owner uuid,p_email text,p_provider text,p_grant text) returns uuid
language plpgsql security invoker set search_path='' as $$
declare box uuid;begin
 if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'Server only' using errcode='42501';end if;
 if coalesce(btrim(p_email),'')='' or coalesce(btrim(p_grant),'')='' or coalesce(btrim(p_provider),'')='' then raise exception 'Invalid mailbox connection';end if;
 select id into box from public.mailboxes where owner_id=p_owner and lower(email)=lower(btrim(p_email)) order by created_at limit 1 for update;
 if exists(select 1 from aisas_private.mailbox_disconnects where mailbox_id=box and status='pending') then raise exception 'Finish disconnecting this mailbox before reconnecting it.';end if;
 perform pg_advisory_xact_lock(hashtextextended(p_grant,9231));
 if exists(select 1 from aisas_private.mailbox_disconnects where grant_id=p_grant and revoke_provider) then raise exception 'This connection was disconnected. Start a new connection.';end if;
 if box is null then
  insert into public.mailboxes(owner_id,email,provider,status) values(p_owner,lower(btrim(p_email)),p_provider,'connected')
  on conflict(owner_id,email) do update set provider=excluded.provider,status='connected' returning id into box;
 else update public.mailboxes set provider=p_provider,status='connected' where id=box;end if;
 perform public.aisas_set_grant(box,p_grant);
 return box;
end $$;

create function aisas_private.guard_connected_campaign_mailbox() returns trigger language plpgsql security invoker set search_path='' as $$
begin
 if new.status in ('running','scheduled') and new.mailbox_id is not null then
  perform 1 from public.mailboxes where id=new.mailbox_id and owner_id=new.owner_id and status='connected' for share;
  if not found then raise exception 'Reconnect the sending mailbox before launching this campaign.';end if;
 end if;
 return new;
end $$;
revoke all on function aisas_private.guard_connected_campaign_mailbox() from public,anon,authenticated;
create trigger connected_campaign_mailbox before insert or update of status,mailbox_id on public.campaigns for each row execute function aisas_private.guard_connected_campaign_mailbox();

revoke all on function public.aisas_begin_mailbox_disconnect(uuid,uuid),public.aisas_finish_mailbox_disconnect(uuid,uuid),public.aisas_connect_mailbox(uuid,text,text,text),public.aisas_get_grant(uuid),public.aisas_set_grant(uuid,text) from public,anon,authenticated;
grant execute on function public.aisas_begin_mailbox_disconnect(uuid,uuid),public.aisas_finish_mailbox_disconnect(uuid,uuid),public.aisas_connect_mailbox(uuid,text,text,text),public.aisas_get_grant(uuid),public.aisas_set_grant(uuid,text) to service_role;

-- Account removal must also finish an interrupted disconnect whose live credential was removed.
create or replace function public.aisas_prepare_account_deletion(p_owner uuid) returns text[]
language plpgsql security invoker set search_path='' as $$
declare grants text[];begin
 if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'Server only' using errcode='42501';end if;
 update public.campaigns set status='paused' where owner_id=p_owner and status in ('running','scheduled');
 update public.scout_runs set status='paused',lease_token=null,lease_until=null where owner_id=p_owner and status='running';
 select coalesce(array_agg(distinct candidate.grant_id),'{}') into grants from (
  select g.grant_id from aisas_private.mailbox_credentials g join public.mailboxes m on m.id=g.mailbox_id where m.owner_id=p_owner
  union select d.grant_id from aisas_private.mailbox_disconnects d where d.owner_id=p_owner and d.status='pending' and d.revoke_provider
 ) candidate where not exists(select 1 from aisas_private.mailbox_credentials g2 join public.mailboxes m2 on m2.id=g2.mailbox_id where g2.grant_id=candidate.grant_id and m2.owner_id<>p_owner);
 return grants;
end $$;
create or replace function public.aisas_purge_account_events(p_owner uuid) returns void
language plpgsql security invoker set search_path='' as $$
begin
 if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'Server only' using errcode='42501';end if;
 delete from aisas_private.email_events e where exists(
  select 1 from (
   select g.grant_id from aisas_private.mailbox_credentials g join public.mailboxes m on m.id=g.mailbox_id where m.owner_id=p_owner
   union select d.grant_id from aisas_private.mailbox_disconnects d where d.owner_id=p_owner and d.status='pending' and d.revoke_provider
  ) candidate where candidate.grant_id=e.event->>'grant_id'
  and not exists(select 1 from aisas_private.mailbox_credentials g2 join public.mailboxes m2 on m2.id=g2.mailbox_id where g2.grant_id=candidate.grant_id and m2.owner_id<>p_owner));
end $$;
revoke all on function public.aisas_prepare_account_deletion(uuid),public.aisas_purge_account_events(uuid) from public,anon,authenticated;
grant execute on function public.aisas_prepare_account_deletion(uuid),public.aisas_purge_account_events(uuid) to service_role;
