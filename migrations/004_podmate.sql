-- Podmate testers (Dec 1, 2026). Paste into the BOARD project's SQL Editor and Run once.
-- A 'podmate' sees every contact and can act either as a Chen reviewer (approve) or as a board
-- member (outreach, owners, tasks), switching in the app. Their writes carry their "Podmate: ..." name.
-- Undo: restore the sheet from a named version in Google Sheets history, then re-run
-- `npm run access:sql` and paste it, so Supabase approvals match the restored Approval_Log.

-- 1. Allow the new role.
alter table public.members drop constraint members_role_check;
alter table public.members add constraint members_role_check
  check (role in ('admin', 'approver', 'chen', 'member', 'podmate'));

-- 2. Podmates see every contact, like admins, approvers and Chen.
drop policy "contacts this person may work" on public.contact_access;
create policy "contacts this person may work" on public.contact_access
  for select to authenticated
  using (
    public.my_role() in ('admin', 'approver', 'chen', 'podmate')
    or (
      coalesce(approval, '') <> 'Do Not Contact'
      and (
        (owner_name is not null and owner_name = public.my_name())
        or (approval in ('Yes', 'Approved') and not owner_hold)
      )
    )
  );

-- 3. Podmates may set approval (Yes/No) when acting as Chen, exactly like Chen accounts.
drop policy "chen sets approval" on public.contact_access;
create policy "chen sets approval" on public.contact_access
  for update to authenticated
  using (public.my_role() in ('chen', 'podmate'))
  with check (public.my_role() in ('chen', 'podmate') and approval in ('Yes', 'No'));

drop policy "chen adds approval for a new contact" on public.contact_access;
create policy "chen adds approval for a new contact" on public.contact_access
  for insert to authenticated
  with check (public.my_role() in ('chen', 'podmate') and approval in ('Yes', 'No') and owner_name is null and owner_hold = false);
