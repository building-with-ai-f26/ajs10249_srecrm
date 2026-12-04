-- 006: closing contacts, the 30-day claim release with a 7-day reminder, and owner emails for
-- notifications. Run once in the BOARD project's SQL Editor, BEFORE the matching code deploys.
-- Only adds columns and functions (and recreates three functions with richer return values), so
-- the site keeps working while code and database are briefly out of step.
--
-- Closed contacts: an owner (or admin) marks "No response" or "Not interested". The contact is
-- released (no owner) but stays closed: nobody can claim it and it isn't suggested again, until an
-- admin reopens it. Funnel stages themselves live in the sheet (Stage_Log tab), not here.
--
-- 30-day release: a claim with no outreach logged within 30 days is released. A reminder is due
-- from day 23. Contacts owned before claims existed (claimed_at is null) never expire.

begin;

alter table public.contact_access
  add column closed_reason text check (closed_reason in ('No response', 'Not interested')),
  add column closed_at timestamptz,
  add column last_outreach_at timestamptz,
  add column reminder_sent_at timestamptz;

-- Claiming refuses closed contacts.
create or replace function public.claim_contact(cid text) returns text
language plpgsql security definer set search_path = '' as $$
declare me text := public.my_name(); cur public.contact_access;
begin
  if me is null then raise exception 'You need a board name to claim contacts. Ask an admin.'; end if;
  select * into cur from public.contact_access where contact_id = cid for update;
  if found and cur.owner_name is not null and cur.owner_name <> me then raise exception 'Someone else already owns this contact.'; end if;
  if found and cur.owner_name = me then return me; end if;
  if found and public.chen_blocked(cur.approval) then raise exception 'The Chen Institute asked us not to contact this person.'; end if;
  if found and cur.closed_reason is not null then
    raise exception 'This contact was closed (%). Ask an admin to reopen it.', cur.closed_reason;
  end if;
  if (select count(*) from public.contact_access where owner_name = me) >= 30 then
    raise exception 'You already own 30 contacts. Release or close one first.';
  end if;
  insert into public.contact_access (contact_id, owner_name, sharing, claimed_at) values (cid, me, 'ask', now())
  on conflict (contact_id) do update
    set owner_name = me, sharing = 'ask', claimed_at = now(), last_outreach_at = null, reminder_sent_at = null
    where public.contact_access.owner_name is null and public.contact_access.closed_reason is null;
  if not found then raise exception 'Someone else just claimed this contact.'; end if;
  return me;
end $$;

-- Owner or admin closes a contact: it's released and can't be claimed until an admin reopens it.
create or replace function public.close_contact(cid text, reason text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if reason not in ('No response', 'Not interested') then raise exception 'Unknown reason.'; end if;
  update public.contact_access
    set owner_name = null, sharing = 'ask', claimed_at = null, reminder_sent_at = null,
        closed_reason = reason, closed_at = now()
  where contact_id = cid and owner_name is not null and (owner_name = public.my_name() or public.is_admin());
  if not found then raise exception 'Only the owner or an admin can close this contact.'; end if;
  update public.access_requests set status = 'denied', decided_at = now(), decided_by = 'closed'
  where contact_id = cid and status = 'pending';
end $$;

-- Admin reopens a closed contact so it can be claimed again.
create or replace function public.reopen_contact(cid text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only admins can reopen a closed contact.'; end if;
  update public.contact_access set closed_reason = null, closed_at = null where contact_id = cid and closed_reason is not null;
  if not found then raise exception 'That contact isn''t closed.'; end if;
end $$;

-- Logging outreach keeps a claim alive. Any board member who logs outreach calls this.
create or replace function public.touch_contact(cid text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.my_name() is null then raise exception 'You need a board name first.'; end if;
  update public.contact_access set last_outreach_at = now() where contact_id = cid;
end $$;

-- Release claims older than 30 days with no outreach since the claim. Any signed-in board member's
-- page load may trigger it; the rule is the same whoever calls. Returns what was released so the
-- server can clear the sheet's Owner and tell the owner.
create or replace function public.release_stale_claims()
returns table (contact_id text, owner_name text, owner_email text)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  if public.my_name() is null and not public.is_staff() then return; end if;
  return query
  with stale as (
    select a.contact_id, a.owner_name from public.contact_access a
    where a.owner_name is not null and a.claimed_at is not null
      and a.claimed_at < now() - interval '30 days'
      and (a.last_outreach_at is null or a.last_outreach_at < a.claimed_at)
    for update
  ), done as (
    update public.contact_access a set owner_name = null, sharing = 'ask', claimed_at = null, reminder_sent_at = null
    from stale s where a.contact_id = s.contact_id
    returning s.contact_id, s.owner_name
  )
  select d.contact_id, d.owner_name, m.email from done d left join public.members m on m.full_name = d.owner_name;
end $$;

-- Claims due a reminder (day 23 to 30, no outreach yet, not reminded). Marks them reminded in the
-- same step, so two page loads at once can't send the same reminder twice.
create or replace function public.claim_reminders()
returns table (contact_id text, owner_name text, owner_email text, days_left int)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  if public.my_name() is null and not public.is_staff() then return; end if;
  return query
  with due as (
    select a.contact_id, a.owner_name, a.claimed_at from public.contact_access a
    where a.owner_name is not null and a.claimed_at is not null and a.reminder_sent_at is null
      and a.claimed_at < now() - interval '23 days'
      and (a.last_outreach_at is null or a.last_outreach_at < a.claimed_at)
    for update
  ), marked as (
    update public.contact_access a set reminder_sent_at = now() from due d where a.contact_id = d.contact_id
    returning d.contact_id, d.owner_name, d.claimed_at
  )
  select k.contact_id, k.owner_name, m.email,
         greatest(0, 30 - extract(day from now() - k.claimed_at)::int)
  from marked k left join public.members m on m.full_name = k.owner_name;
end $$;

-- Email of a contact's owner, for "X asked for your contact" emails. Board emails only.
create or replace function public.owner_email(cid text) returns text
language sql stable security definer set search_path = '' as $$
  select m.email from public.contact_access a join public.members m on m.full_name = a.owner_name
  where a.contact_id = cid and public.my_name() is not null
$$;

-- decide_request now returns the requester's email, so the server can tell them.
drop function public.decide_request(bigint, boolean);
create function public.decide_request(request_id bigint, approve boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare who uuid;
begin
  update public.access_requests set status = case when approve then 'approved' else 'denied' end,
    decided_at = now(), decided_by = public.my_name()
  where id = request_id and status = 'pending' and (owner_name = public.my_name() or public.is_admin())
  returning requester_id into who;
  if who is null then raise exception 'That request is already decided, or isn''t yours to decide.'; end if;
  return (select email from public.members where user_id = who);
end $$;

-- The overview now says which contacts are closed, and when each claim was made.
drop function public.sharing_overview();
create function public.sharing_overview()
returns table (contact_id text, owner_name text, sharing text, blocked boolean, closed_reason text, claimed_at timestamptz, last_outreach_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select a.contact_id, a.owner_name, a.sharing, public.chen_blocked(a.approval), a.closed_reason, a.claimed_at, a.last_outreach_at
  from public.contact_access a
  where public.my_name() is not null or public.is_staff()
$$;

revoke execute on function public.close_contact(text, text), public.reopen_contact(text), public.touch_contact(text),
  public.release_stale_claims(), public.claim_reminders(), public.owner_email(text),
  public.decide_request(bigint, boolean), public.sharing_overview() from public, anon;
grant execute on function public.close_contact(text, text), public.reopen_contact(text), public.touch_contact(text),
  public.release_stale_claims(), public.claim_reminders(), public.owner_email(text),
  public.decide_request(bigint, boolean), public.sharing_overview(), public.claim_contact(text) to authenticated;

commit;
