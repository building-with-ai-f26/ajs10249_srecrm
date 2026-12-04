-- Self-check for migrations/005 (claims, sharing, Ask owner). Paste into the SQL Editor AFTER 005.
-- It acts as two real board members (role member, with names) on made-up contacts TEST-*, then
-- RAISES AN ERROR ON PURPOSE at the end, so every change is rolled back. Nothing is saved.
-- Read the result in the error message: each line says ok or FAIL.
do $$
declare
  a uuid; a_name text; b uuid; b_name text; s uuid;
  out text := '';
  n int;
  rid bigint;
begin
  select user_id, full_name into a, a_name from public.members where role = 'member' and full_name is not null order by full_name limit 1;
  select user_id, full_name into b, b_name from public.members where role = 'member' and full_name is not null and user_id <> a order by full_name limit 1;
  select user_id into s from public.members where role in ('admin', 'podmate') and full_name is not null limit 1;
  if a is null or b is null or s is null then raise exception 'Need two members with names and one admin first.'; end if;

  insert into public.contact_access (contact_id, owner_name, approval) values
    ('TEST-1', null, null), ('TEST-2', null, 'No'), ('TEST-3', null, null);

  -- As member A
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  select count(*) into n from public.contact_access where contact_id = 'TEST-1';
  out := out || E'\n' || case when n = 0 then 'ok  ' else 'FAIL' end || ' unclaimed contact hidden from a member';

  perform public.claim_contact('TEST-1');
  select count(*) into n from public.contact_access where contact_id = 'TEST-1';
  out := out || E'\n' || case when n = 1 then 'ok  ' else 'FAIL' end || ' after claiming, A sees it';

  begin
    perform public.claim_contact('TEST-2');
    out := out || E'\n' || 'FAIL Chen-No contact could be claimed';
  exception when others then out := out || E'\n' || 'ok   Chen-No contact cannot be claimed';
  end;

  -- As member B
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  select count(*) into n from public.contact_access where contact_id = 'TEST-1';
  out := out || E'\n' || case when n = 0 then 'ok  ' else 'FAIL' end || ' B cannot see A''s Ask-Owner-First contact';

  begin
    perform public.claim_contact('TEST-1');
    out := out || E'\n' || 'FAIL B took A''s contact';
  exception when others then out := out || E'\n' || 'ok   B cannot claim A''s contact';
  end;

  begin
    perform public.set_sharing('TEST-1', 'free');
    out := out || E'\n' || 'FAIL B changed A''s sharing';
  exception when others then out := out || E'\n' || 'ok   B cannot change A''s sharing';
  end;

  perform public.request_access('TEST-1');
  select id into rid from public.access_requests where contact_id = 'TEST-1' and status = 'pending';
  out := out || E'\n' || case when rid is not null then 'ok  ' else 'FAIL' end || ' B can ask A for TEST-1';

  begin
    perform public.decide_request(rid, true);
    out := out || E'\n' || 'FAIL B approved their own request';
  exception when others then out := out || E'\n' || 'ok   B cannot approve their own request';
  end;

  -- Back to A: approve B
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  perform public.decide_request(rid, true);
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  select count(*) into n from public.contact_access where contact_id = 'TEST-1';
  out := out || E'\n' || case when n = 1 then 'ok  ' else 'FAIL' end || ' after A approves, B sees TEST-1';

  -- A sets Do Not Contact: B's approval no longer opens it
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  perform public.set_sharing('TEST-1', 'dnc');
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  select count(*) into n from public.contact_access where contact_id = 'TEST-1';
  out := out || E'\n' || case when n = 0 then 'ok  ' else 'FAIL' end || ' Do Not Contact hides it from B';

  -- A sets Free to Connect: everyone sees it
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  perform public.set_sharing('TEST-1', 'free');
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  select count(*) into n from public.contact_access where contact_id = 'TEST-1';
  out := out || E'\n' || case when n = 1 then 'ok  ' else 'FAIL' end || ' Free to Connect opens it to B';

  select count(*) into n from public.sharing_overview() where contact_id like 'TEST-%';
  out := out || E'\n' || case when n = 3 then 'ok  ' else 'FAIL' end || ' sharing overview lists all 3 test contacts';

  -- Cap: give B 30 contacts (as the database owner), then B claims one more
  execute 'reset role';
  insert into public.contact_access (contact_id, owner_name) select 'TEST-CAP-' || g, b_name from generate_series(1, 30) g;
  execute 'set local role authenticated';
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  begin
    perform public.claim_contact('TEST-3');
    out := out || E'\n' || 'FAIL B claimed a 31st contact';
  exception when others then out := out || E'\n' || 'ok   31st claim refused (cap 30)';
  end;

  -- Admin/podmate (staff) sees unclaimed contacts; admin can reassign
  perform set_config('request.jwt.claims', json_build_object('sub', s, 'role', 'authenticated')::text, true);
  select count(*) into n from public.contact_access where contact_id = 'TEST-3';
  out := out || E'\n' || case when n = 1 then 'ok  ' else 'FAIL' end || ' staff sees unclaimed contacts';

  -- A can't use admin_set_owner
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  begin
    perform public.admin_set_owner('TEST-3', a_name);
    out := out || E'\n' || 'FAIL a member used admin_set_owner';
  exception when others then out := out || E'\n' || 'ok   members cannot use admin_set_owner';
  end;

  -- A releases TEST-1
  perform public.release_contact('TEST-1');
  execute 'reset role';
  select count(*) into n from public.contact_access where contact_id = 'TEST-1' and owner_name is null;
  out := out || E'\n' || case when n = 1 then 'ok  ' else 'FAIL' end || ' A can release their contact';

  raise exception E'SELF-CHECK DONE (all changes rolled back). Tested as % and %:%', a_name, b_name, out;
end $$;
