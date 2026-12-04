-- Self-check for migrations/006 (closing, reopening, 30-day release, reminders). Paste into the
-- SQL Editor AFTER 006. It ends with an error ON PURPOSE so every change is rolled back.
do $$
declare
  a uuid; a_name text; b uuid; adm uuid;
  out text := '';
  n int;
begin
  select user_id, full_name into a, a_name from public.members where role = 'member' and full_name is not null order by full_name limit 1;
  select user_id into b from public.members where role = 'member' and full_name is not null and user_id <> a order by full_name limit 1;
  select user_id into adm from public.members where role = 'admin' and full_name is not null limit 1;
  if a is null or b is null or adm is null then raise exception 'Need two named members and one admin first.'; end if;

  insert into public.contact_access (contact_id, owner_name, claimed_at, last_outreach_at) values
    ('T6-CLOSE', null, null, null),
    ('T6-OLD', a_name, now() - interval '31 days', null),          -- stale: should be released
    ('T6-OLD-WORKED', a_name, now() - interval '31 days', now() - interval '5 days'), -- outreach logged: keep
    ('T6-REMIND', a_name, now() - interval '24 days', null),       -- reminder due
    ('T6-LEGACY', a_name, null, null);                             -- owned before claims: never expires

  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  perform public.claim_contact('T6-CLOSE');
  perform public.close_contact('T6-CLOSE', 'Not interested');
  execute 'reset role';
  select count(*) into n from public.contact_access where contact_id = 'T6-CLOSE' and owner_name is null and closed_reason = 'Not interested';
  out := out || E'\n' || case when n = 1 then 'ok  ' else 'FAIL' end || ' closing releases the contact and marks it Not interested';
  execute 'set local role authenticated';

  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  begin
    perform public.claim_contact('T6-CLOSE');
    out := out || E'\n' || 'FAIL a closed contact was claimed';
  exception when others then out := out || E'\n' || 'ok   a closed contact cannot be claimed';
  end;
  begin
    perform public.reopen_contact('T6-CLOSE');
    out := out || E'\n' || 'FAIL a member reopened a contact';
  exception when others then out := out || E'\n' || 'ok   members cannot reopen';
  end;
  begin
    perform public.close_contact('T6-OLD', 'No response');
    out := out || E'\n' || 'FAIL B closed A''s contact';
  exception when others then out := out || E'\n' || 'ok   B cannot close A''s contact';
  end;

  perform set_config('request.jwt.claims', json_build_object('sub', adm, 'role', 'authenticated')::text, true);
  perform public.reopen_contact('T6-CLOSE');
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  perform public.claim_contact('T6-CLOSE');
  out := out || E'\n' || 'ok   after an admin reopens, B can claim it';

  -- Same order as the app (housekeeping in server.js): release stale claims first, then reminders.
  select count(*) into n from public.release_stale_claims() r where r.contact_id like 'T6-%';
  out := out || E'\n' || case when n = 1 then 'ok  ' else 'FAIL (' || n || ')' end || ' exactly one stale claim released (31 days, no outreach)';

  select count(*) into n from public.claim_reminders() r where r.contact_id like 'T6-%';
  out := out || E'\n' || case when n = 1 then 'ok  ' else 'FAIL (' || n || ')' end || ' one reminder due (day 24, no outreach)';
  select count(*) into n from public.claim_reminders() r where r.contact_id like 'T6-%';
  out := out || E'\n' || case when n = 0 then 'ok  ' else 'FAIL' end || ' the reminder is not sent twice';

  execute 'reset role';
  select count(*) into n from public.contact_access where contact_id in ('T6-OLD-WORKED', 'T6-LEGACY') and owner_name = a_name;
  out := out || E'\n' || case when n = 2 then 'ok  ' else 'FAIL' end || ' claims with outreach, and pre-claims owners, are kept';

  raise exception E'SELF-CHECK 006 DONE (all changes rolled back):%', out;
end $$;
