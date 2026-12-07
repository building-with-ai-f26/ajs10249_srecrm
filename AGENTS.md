# SRECRM: a sponsorship CRM for the NYU Stern Real Estate Club board

One job: let a board member find a firm or contact, see the history, and log an outreach in under a minute.

Live app: https://srecrm-board.onrender.com (NYU/Stern Google sign-in, invite-only). The public demo (srecrm-demo) is retired.

## Run it locally (Windows, PowerShell)
1. Node 22.9 or newer: `node --version`.
2. `npm ci` (installs from package-lock.json).
3. `Copy-Item .env.example .env`. With no other changes it runs on made-up data (`DATA_SOURCE=sample`), no Google or Supabase needed.
4. Check port 3000 is free (`Get-NetTCPConnection -LocalPort 3000`), then `npm start` and open http://localhost:3000. Use the "Test as" picker to act as different board members.
5. Live sheet locally (AJ only): set `DATA_SOURCE=google` and the `GOOGLE_*` paths in .env (files live in `C:\Users\spagn\srecrm-private`, never in the repo), `npm start`, then open http://localhost:3000/auth/google once to connect Google.
6. Other commands: `npm run eval` (firm-profile eval, needs OPENROUTER_API_KEY), `npm run dedupe` (dry run first), `npm run access:sql`, `npm run members:add -- <csv>` (dry run; add `--apply` to create accounts).
7. Sample data changes during tests: restore it with `git checkout data/sample/sample.json`.

## Run SRECRM (same steps as README.md)

```bash
npm install
cp .env.example .env   # then pick DATA_SOURCE and fill the paths
npm start              # http://localhost:3000
```

- `DATA_SOURCE=sample` (default): made-up data in `data/sample/`. Use for screenshots.
- `DATA_SOURCE=xlsx`: a downloaded copy of the sheet, read-only. Keep it outside the repo and OneDrive.
- `DATA_SOURCE=google`: the live sheet. Needs an OAuth "Web application" client (Internal app in an NYU Cloud project, Sheets API enabled, redirect `http://localhost:3000/oauth2callback`). Its JSON and the sign-in token stay outside the repo. Open the app and click **Sign in with Google** once.

## Project map
- `server.js`: the Express server; every `/api/*` route, sign-in check, rate limits and write queue.
- `lib/`: server logic; data sources (Google Sheet, sample, Excel copy), sheet-to-app mapping, access/claims, funnel stages and the AI helpers.
- `public/`: the browser app (`index.html`, one file) and its images.
- `scripts/`: admin tools (add board members, access SQL, dedupe, sheet surveys, evals) and migration self-checks in `scripts/sql/`.
- `migrations/`: Supabase schema, RLS policies and database functions, run in order by AJ in the SQL Editor.

## File map
| Path | What it is |
|---|---|
| `server.js` | Express server: every `/api/*` route, sign-in check, rate limits, write queue, claim/stage/email logic, the daily 30-day release check |
| `public/index.html` | The whole front end (one file): Home, Dashboard, Firms & Outreach, Tasks, contact/firm pages, "Where do I start?", Help chat, PostHog events |
| `lib/sources/google.js` | Live Google Sheet reads/writes (log tabs + Owner only) and Gmail sending |
| `lib/sources/sample.js` | Made-up data in `data/sample/sample.json`, same interface as google.js |
| `lib/sources/xlsx.js` | Read-only Excel copy of the sheet |
| `lib/mapData.js` | Turns sheet tabs into app data; tab and column names; merges duplicate contacts |
| `lib/access.js` | Supabase sign-in check (Google, NYU domains), members, claims, sharing, RPC calls with the person's own token |
| `lib/stages.js` | Funnel stages from the Stage_Log tab |
| `lib/approvals.js` | Chen approval decisions (dormant since Dec 4) |
| `lib/orgProfile.js` | AI firm profiles (OpenRouter), cached |
| `lib/helpAssistant.js` | In-app Help assistant (OpenRouter), knows only `docs/help-guide.md` |
| `docs/help-guide.md` | Everything the Help assistant knows; keep in step with the app |
| `docs/index.html` | Product Page: PRD, build log, screenshots |
| `migrations/00N_*.sql` | Supabase schema and RLS, run by AJ in order in the SQL Editor |
| `scripts/sql/00N_check.sql` | Rollback-only self-checks for each migration |
| `scripts/` | Admin tools: add members, access SQL, dedupe, sheet/folder surveys, eval |
| `tests/evals/` | Firm-profile eval cases and before/after results |
| `render.yaml` | Render services (board site; demo retired) |
| `SECURITY.md` | Security review and secret scan |

## Rules
- Small changes. Commit after each working step with a clear message.
- Never commit secrets. Keys, the service-account JSON, and the Google Sheet ID live in .env (listed in .gitignore).
- Never commit real contact data. Sheet contents (names, emails, phone numbers, alumni rows) stay in the sheet. The repo holds sample data only, in data/sample/.
- The Google Sheet is the source of truth. The app reads it via Google sign-in (OAuth) and writes only to log tabs (Outreach_Log, Event_Attendance, Relationships, Assignment_Log, Tasks, Approval_Log, Outreach_Deleted, Stage_Log) plus one core field: the Owner column on Contacts and Organizations (assigning). Since Dec 7 it also appends NEW rows to Organizations and Contacts from the guided Add window (`/api/records`, lib/records.js): duplicates are re-checked on a fresh read inside the write queue, IDs continue the C### sequence, and existing rows are never edited. Every Owner change is recorded in Assignment_Log. All other core fields are edited in the sheet by design. Admins can delete an outreach entry: the row is copied to Outreach_Deleted, then its typed cells are cleared (never the row itself, so the Contact formula block stays intact).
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

## Shipping (board site on Render)
1. Test locally on sample data first (`npm start`), including the changed flow in Chrome. Restore sample data afterwards.
2. Rerun the security checks: no-login 401 on `/api/*`, secret-key grep of the repo is clean, `npm audit --omit=dev` has no high-severity issues.
3. New schema: add `migrations/00N_*.sql` plus a `scripts/sql/00N_check.sql`; AJ runs both in the board Supabase SQL Editor BEFORE the code that needs them is pushed.
4. Commit, then `git push` to main. Render auto-deploys `srecrm-board` from main (about 1 minute).
5. Verify the live site: the new page is served (grep the live HTML for a new function name), `/api/*` without sign-in is 401, and the live page source has no secret keys.
6. Rollback (2 minutes): Render → srecrm-board → Events → the last good deploy → Rollback. Or `git revert <bad commit>` and push. Migrations only add columns and functions, so old code keeps working on the newer database.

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
