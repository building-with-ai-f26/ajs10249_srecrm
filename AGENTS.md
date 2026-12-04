# SRECRM: a sponsorship CRM for the NYU Stern Real Estate Club board

One job: let a board member find a firm or contact, see the history, and log an outreach in under a minute.

## Rules
- Small changes. Commit after each working step with a clear message.
- Never commit secrets. Keys, the service-account JSON, and the Google Sheet ID live in .env (listed in .gitignore).
- Never commit real contact data. Sheet contents (names, emails, phone numbers, alumni rows) stay in the sheet. The repo holds sample data only, in data/sample/.
- The Google Sheet is the source of truth. The app reads it via Google sign-in (OAuth) and writes only to log tabs (Outreach_Log, Event_Attendance, Relationships, Assignment_Log, Tasks, Approval_Log, Outreach_Deleted, Stage_Log) plus one core field: the Owner column on Contacts and Organizations (assigning). Every Owner change is recorded in Assignment_Log. All other core fields are edited in the sheet by design. Admins can delete an outreach entry: the row is copied to Outreach_Deleted, then its typed cells are cleared (never the row itself, so the Contact formula block stays intact).
- Read sheet columns by header name, never by position.
- Plain stack: Node + Express backend, plain HTML/CSS/JS frontend, no framework, no build step, unless I say otherwise.
- Before saying "done", run the app and tell me exactly how you verified it.
- Keep docs/index.html (Product Page = PRD + build log) up to date.
- Keep docs/help-guide.md in step with the app: the in-app Help assistant (lib/helpAssistant.js) answers only from it. When a feature, button name or rule changes, update the guide in the same commit. The assistant never gets contact data.
- If a task gets big or confusing, stop and propose a smaller slice.

- Supabase holds ONLY access facts: members (login, board name, role) and contact_access (Contact_ID, owner, approval, hold, sharing, claimed_at) and access_requests (who asked an owner for which Contact_ID). Never put names, emails, phones or outreach in Supabase, and never write from Supabase back to the sheet.
- Funnel stages (lib/stages.js): a contact's stage is its newest Stage_Log row, corrected by ownership and outreach (released → Unclaimed; Claimed + outreach → Contacted). Closing (No response / Not interested) releases the contact and, with claims on, sets `contact_access.closed_reason` (migration 006) so nobody can claim it until an admin reopens. The raw Stage_Log never goes to the browser.
- 30-day release and day-23 reminders run on page load (`housekeeping` in server.js, at most every 10 minutes) through `release_stale_claims` / `claim_reminders`, which pick and mark in one statement so nothing is released or emailed twice. Logging outreach calls `touch_contact`. Emails go through `source.sendMail` (gmail.send scope on the connected Google account); `notify` never fails a request.
- Chen reviewer role and the Approvals tab are retired in the UI (Dec 4); Chen restrictions will come from their do-not-contact list. Until that intake exists, the old approval code below stays dormant, not deleted.
- Chen Institute approvals (dormant): a reviewer (role `chen`) decides Yes/No on two tags, Outreach and Sponsorship. Each decision is a new Approval_Log row (the newest row wins); the app never edits Contacts.Approval. An Outreach decision also sets `contact_access.approval`, made with the reviewer's own token. Any future sheet-to-Supabase sync must take approval from the newest Approval_Log row, not the Contacts column, or it will undo Chen decisions.
- Claims and sharing (migrations/005): members claim unowned contacts (cap 30), owners set sharing (free / ask / dnc), others ask the owner. Every change goes through a security-definer function (claim_contact, release_contact, admin_set_owner, set_sharing, request_access, decide_request) called with the person's token; those functions hold the rules. A claim writes Supabase first, then the sheet Owner, and undoes Supabase if the sheet fails. scripts/sql/005_check.sql tests the rules and rolls back.
- Board members: `npm run members:add -- <csv>` (CSV kept in srecrm-private, never git) dry-runs, then `--apply` creates confirmed accounts with no password via the admin API (the ONE use of the secret key) and writes members-names.sql to paste. Never ask anyone for a NetID password.
- Server calls to Supabase use the signed-in person's token with the publishable key, so RLS applies. Never use the secret key for reads: it skips RLS.
- Schema changes go in a new numbered file in migrations/, committed to git. Never edit a migration that has already been run.

## Rules from real mistakes
- Twice, a stale server still holding port 3000 served old code during a test. Before testing, check the port (`Get-NetTCPConnection -LocalPort 3000`) and stop any old process.
- A scripted (heredoc/sed) edit silently turned the login regex `\s+` into `s+`, and every sign-in failed. Use the Edit tool for anything with backslashes, regexes or template strings, then grep the changed line to confirm it.

## Shipping (public demo on Render)
1. Run locally as the host would: `$env:PUBLIC="1"; $env:PORT="3100"; npm start`. It must start with `DATA_SOURCE=sample` and refuse google/xlsx.
2. Rerun the security checks: no-login 401, Account B can't see C003's email (app and direct Supabase), 30 AI calls hit 429, secret-key grep of repo and history is clean, `npm audit --omit=dev` has no high-severity issues.
3. Commit, then `git push` to main. Render auto-deploys from main (render.yaml). New schema: add `migrations/00N_*.sql` and ask me to run it in the Supabase SQL Editor before pushing code that needs it.
4. Verify the live site: open it at phone width, sign in, find a firm, open a contact, log an outreach; then rerun the 401 / RLS / 429 checks against the live URL and grep the live page source for secret keys.
5. Rollback: in Render, Events → pick the last good deploy → Rollback (or `git revert` the bad commit and push).

## Board site (live sheet online, render.yaml `srecrm-board`)
- Runs only with `REAL_DATA_ONLINE=1`, its OWN Supabase project (public sign-ups off), and the Google token as a Render secret file. Never set REAL_DATA_ONLINE on the demo.
- Google sign-in, NYU only: with `GOOGLE_SIGNIN_DOMAIN=nyu.edu`, the page shows only "Sign in with NYU Google" and lib/access.js turns away any session that isn't a Google sign-in (`amr` oauth + a linked google identity) with a confirmed @nyu.edu email. Members still need an account the admin created plus a `members.full_name`. Never set it before the Google provider is on in Supabase, or nobody can sign in.
- Invite-only is enforced in server.js too: a signed-in person with no `members.full_name` gets 403. Outreach and task completion are logged as the signed-in member.
- Access facts: `npm run access:sql` writes a SQL file next to the Google token; I review and paste it. Rerun it after owners or approvals change in the sheet.
- Test it with the local rehearsal (`PUBLIC=1`, `DATA_SOURCE=google`, `REAL_DATA_ONLINE=1`, a stand-in Supabase), and never test writes against the real sheet without asking.

## Ask me first
- Deleting data or changing the database: any SQL that drops, deletes, updates or alters; running migrations; editing the Google Sheet outside the log tabs and Owner; `npm run dedupe` without dry run.
- Keys, secrets and permissions: creating, rotating, reading out or pasting any key; changing .env or Render env vars; Supabase Auth settings, grants or RLS policies; Google OAuth scopes or sharing.
- Anything that costs money: paid plans, OpenRouter credit limits, new paid APIs.
- Force-push, rewriting git history, or deploying anything other than DATA_SOURCE=sample publicly.

## Weekly build (due Monday noon)
- Add a build-log entry to docs/index.html: what shipped, what broke, what it cost (tokens, API, hosting, hours), what is next.

## Prior work
- docs/prior-work/ holds the design summary of an earlier Google Apps Script version. Reuse its data model and feature decisions; do not reuse its architecture.
