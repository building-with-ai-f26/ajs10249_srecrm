// One-way sync of ACCESS FACTS from the live sheet to Supabase, as a SQL file you review and paste
// into the Supabase SQL Editor yourself. Nothing is written to Supabase or the sheet by this script.
// Usage: npm run access:sql      (needs DATA_SOURCE=google settings in .env and a saved Google token)
//
// Only Contact_ID, owner name and approval leave the sheet: no names, emails, phones or outreach.
// Approval comes from the newest Approval_Log Outreach decision when there is one (lib/approvals.js),
// never the raw Contacts column alone, so a re-sync can't undo a Chen decision.
// owner_hold is left as it is in Supabase (the sheet has no hold column yet).
// The file goes next to the Google token (outside the repo and OneDrive), not into git.
const fs = require("fs");
const path = require("path");
const { createGoogleSource } = require("../lib/sources/google");
const { withApprovals } = require("../lib/approvals");

const q = v => (v ? `'${String(v).replace(/'/g, "''")}'` : "null");

async function main() {
  const source = createGoogleSource({
    sheetId: process.env.GOOGLE_SHEET_ID,
    clientFile: process.env.GOOGLE_OAUTH_CLIENT_FILE,
    tokenFile: process.env.GOOGLE_TOKEN_FILE,
    redirectUri: "http://localhost:3000/oauth2callback",
  });
  if (!(await source.signedIn())) throw new Error("No Google token yet: run the app locally in google mode and sign in first.");
  const data = withApprovals(await source.read());

  const rows = data.Contacts.filter(c => c.Contact_ID);
  const values = rows.map(c => `  (${q(c.Contact_ID)}, ${q(c.Owner)}, ${q(c.Approval)})`).join(",\n");
  const sql = [
    `-- SRECRM access facts from the live sheet, ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC.`,
    `-- ${rows.length} contacts. Review, then paste into the SQL Editor of the BOARD Supabase project (not the demo).`,
    "insert into public.contact_access (contact_id, owner_name, approval) values",
    values,
    "on conflict (contact_id) do update set owner_name = excluded.owner_name, approval = excluded.approval;",
    "",
    "-- Board members: invite each person (Authentication > Users > Invite), then name them here.",
    "-- full_name must match the sheet's Owner value exactly. Roles: admin, approver, chen, member.",
    ...(data.Owners || []).map(n => `-- update public.members set full_name = ${q(n)}, role = 'member' where email = 'their.netid@nyu.edu';`),
    "",
  ].join("\n");

  const out = path.join(path.dirname(process.env.GOOGLE_TOKEN_FILE), "access-facts.sql");
  fs.writeFileSync(out, sql, "utf8");
  const approved = rows.filter(c => ["Yes", "Approved"].includes(c.Approval)).length;
  console.log(`Wrote ${out}`);
  console.log(`${rows.length} contacts, ${rows.filter(c => c.Owner).length} with an owner, ${approved} approved for outreach, ${(data.Owners || []).length} board names.`);
}

main().catch(err => { console.error(err.message); process.exit(1); });
