-- 005: self-serve claiming, owner sharing statuses, and "Ask owner" requests.
-- Run once in the SQL Editor of each project (board first; demo when it's back).
--
-- Who sees a contact's email (contact_access SELECT policy, used by the server for every request):
--   admins, approvers, chen, podmates    always
--   the owner                            always (except Chen "Do Not Contact", as before)
--   anyone else                          if the owner set "free" (Free to Connect),
--                                        or the owner approved their request ("ask")
--   unclaimed contacts                   nobody but staff: claim it to see the email
--   Chen said No / Do Not Contact        staff only, and it can't be claimed (bridge until the
--                                        Chen do-not-contact list replaces the approval column)
--
-- All changes go through the functions below (security definer), which check the rules and the
-- 30-claim cap inside the database. No table gets a direct UPDATE grant for members.

begin;

alter table public.contact_access
  add column sharing text not null default 'ask' check (sharing in ('free', 'ask', 'dnc')),
  add column claimed_at timestamptz;

create table public.access_requests (
  id           bigint generated always as identity primary key,
  contact_id   text not null,
  requester_id uuid not null references auth.users (id) on delete cascade,
  requester_name text not null,
  owner_name   text not null,
  status       text not null default 'pending' check (status in ('pending', 'approved', 'denied')),
  created_at   timestamptz not null default now(),
  decided_at   timestamptz,
  decided_by   text
);
create unique index access_requests_one_open on public.access_requests (contact_id, requester_id) where status = 'pending';
alter table public.access_requests enable row level security;

create or replace function public.is_staff() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select role in ('admin', 'approver', 'chen', 'podmate') from public.members where user_id = auth.uid()), false)
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select role = 'admin' from public.members where user_id = auth.uid()), false)
$$;

-- Chen said no (sheet values No / Do Not Contact): not claimable, staff-only.
create or replace function public.chen_blocked(approval text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(approval, '') in ('No', 'Do Not Contact')
$$;

drop policy "contacts this person may work" on public.contact_access;
create policy "contacts this person may work" on public.contact_access
  for select to authenticated
  using (
    public.is_staff()
    or (owner_name is not null and owner_name = public.my_name() and coalesce(approval, '') <> 'Do Not Contact')
    or (
      not public.chen_blocked(approval)
      and owner_name is not null
      and (
        sharing = 'free'
        or (sharing = 'ask' and exists (
          select 1 from public.access_requests r
          where r.contact_id = contact_access.contact_id and r.requester_id = auth.uid()
            and r.status = 'approved' and r.owner_name = contact_access.owner_name))
      )
    )
  );

create policy "see my requests and requests to me" on public.access_requests
  for select to authenticated
  using (requester_id = auth.uid() or owner_name = public.my_name() or public.is_admin());

-- Claim an unowned contact for yourself. Returns the new owner name.
create or replace function public.claim_contact(cid text) returns text
language plpgsql security definer set search_path = '' as $$
declare me text := public.my_name(); cur public.contact_access;
begin
  if me is null then raise exception 'You need a board name to claim contacts. Ask an admin.'; end if;
  select * into cur from public.contact_access where contact_id = cid for update;
  if found and cur.owner_name is not null and cur.owner_name <> me then raise exception 'Someone else already owns this contact.'; end if;
  if found and cur.owner_name = me then return me; end if;
  if found and public.chen_blocked(cur.approval) then raise exception 'The Chen Institute asked us not to contact this person.'; end if;
  if (select count(*) from public.contact_access where owner_name = me) >= 30 then
    raise exception 'You already own 30 contacts. Release one or log outreach on them first.';
  end if;
  insert into public.contact_access (contact_id, owner_name, sharing, claimed_at) values (cid, me, 'ask', now())
  on conflict (contact_id) do update set owner_name = me, sharing = 'ask', claimed_at = now()
    where public.contact_access.owner_name is null;
  if not found then raise exception 'Someone else just claimed this contact.'; end if;
  return me;
end $$;

-- Owner gives a contact back, or an admin clears the owner. Open requests on it are closed.
create or replace function public.release_contact(cid text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.contact_access set owner_name = null, sharing = 'ask', claimed_at = null
  where contact_id = cid and (owner_name = public.my_name() or public.is_admin());
  if not found then raise exception 'Only the owner or an admin can release this contact.'; end if;
  update public.access_requests set status = 'denied', decided_at = now(), decided_by = 'released'
  where contact_id = cid and status = 'pending';
end $$;

-- Admin sets any owner (e.g. a personal contact goes to the person who knows them).
create or replace function public.admin_set_owner(cid text, new_owner text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only admins can assign contacts to someone else.'; end if;
  if new_owner is not null and not exists (select 1 from public.members where full_name = new_owner) then
    raise exception 'Pick someone on the board list.';
  end if;
  insert into public.contact_access (contact_id, owner_name, sharing, claimed_at) values (cid, new_owner, 'ask', now())
  on conflict (contact_id) do update set owner_name = new_owner, sharing = 'ask', claimed_at = now();
  update public.access_requests set status = 'denied', decided_at = now(), decided_by = 'reassigned'
  where contact_id = cid and status = 'pending';
end $$;

-- Owner (or admin) sets Free to Connect / Ask Owner First / Do Not Contact.
create or replace function public.set_sharing(cid text, value text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if value not in ('free', 'ask', 'dnc') then raise exception 'Unknown sharing status.'; end if;
  update public.contact_access set sharing = value
  where contact_id = cid and owner_name is not null and (owner_name = public.my_name() or public.is_admin());
  if not found then raise exception 'Only the owner or an admin can change sharing.'; end if;
end $$;

-- Ask the owner for a contact's email. Returns the owner's name.
create or replace function public.request_access(cid text) returns text
language plpgsql security definer set search_path = '' as $$
declare me text := public.my_name(); cur public.contact_access;
begin
  if me is null then raise exception 'You need a board name first. Ask an admin.'; end if;
  select * into cur from public.contact_access where contact_id = cid;
  if not found or cur.owner_name is null then raise exception 'Nobody owns this contact yet: claim it instead.'; end if;
  if cur.owner_name = me then raise exception 'You already own this contact.'; end if;
  if cur.sharing <> 'ask' then raise exception 'The owner isn''t taking requests for this contact.'; end if;
  insert into public.access_requests (contact_id, requester_id, requester_name, owner_name)
  values (cid, auth.uid(), me, cur.owner_name)
  on conflict do nothing;
  return cur.owner_name;
end $$;

-- Owner (or admin) approves or denies one request.
create or replace function public.decide_request(request_id bigint, approve boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.access_requests set status = case when approve then 'approved' else 'denied' end,
    decided_at = now(), decided_by = public.my_name()
  where id = request_id and status = 'pending' and (owner_name = public.my_name() or public.is_admin());
  if not found then raise exception 'That request is already decided, or isn''t yours to decide.'; end if;
end $$;

-- Owner, sharing status and "can be claimed" for every contact, for any signed-in board member.
-- No emails or names of contacts here: just who owns what, so the page can show Claim / Ask owner.
create or replace function public.sharing_overview()
returns table (contact_id text, owner_name text, sharing text, blocked boolean)
language sql stable security definer set search_path = '' as $$
  select a.contact_id, a.owner_name, a.sharing, public.chen_blocked(a.approval)
  from public.contact_access a
  where public.my_name() is not null or public.is_staff()
$$;

grant select on public.access_requests to authenticated;
revoke execute on function public.claim_contact(text), public.release_contact(text), public.admin_set_owner(text, text),
  public.set_sharing(text, text), public.request_access(text), public.decide_request(bigint, boolean),
  public.is_staff(), public.is_admin(), public.sharing_overview() from public, anon;
grant execute on function public.claim_contact(text), public.release_contact(text), public.admin_set_owner(text, text),
  public.set_sharing(text, text), public.request_access(text), public.decide_request(bigint, boolean),
  public.is_staff(), public.is_admin(), public.chen_blocked(text), public.sharing_overview() to authenticated;

commit;
