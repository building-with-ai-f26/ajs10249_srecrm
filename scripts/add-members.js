// Create board members' Supabase accounts from a CSV kept OUTSIDE the repo (real names and emails
// never go in git), then write a SQL file that sets their board names and roles.
//   npm run members:add -- <file.csv>           dry run: shows what would change, writes nothing
//   npm run members:add -- <file.csv> --apply   creates the accounts and writes members-names.sql
// CSV columns: name,email,role   (role: admin or member; lines starting with # are skipped)
//
// Uses the BOARD project's secret key (SUPABASE_SECRET_BOARD in .env) because creating accounts
// needs the admin API. Accounts are created already confirmed, with NO password and NO email sent:
// people sign in with Google. Names and roles go in a SQL file you paste in the SQL Editor (the key
// has no grant on public.members, by design). The secret key is used only here, never by the server.
const fs = require("fs");
const path = require("path");

const URL_ = (process.env.SUPABASE_URL_BOARD || "").replace(/\/$/, "");
const KEY = process.env.SUPABASE_SECRET_BOARD || "";
const DOMAINS = (process.env.GOOGLE_SIGNIN_DOMAIN || "nyu.edu,stern.nyu.edu").split(",").map(d => d.trim().toLowerCase());
const ROLES = ["admin", "member"];

async function api(p, opts = {}) {
  const res = await fetch(URL_ + p, {
    ...opts,
    headers: { apikey: KEY, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${opts.method || "GET"} ${p.split("?")[0]} returned ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

function readList(file) {
  const rows = [];
  const problems = [];
  fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith("#") || i === 0) return;
    const [name, email, role] = t.split(",").map(s => (s || "").trim());
    const e = (email || "").toLowerCase();
    if (!name || !e) return problems.push(`line ${i + 1}: needs name and email`);
    if (!DOMAINS.some(d => e.endsWith("@" + d))) return problems.push(`line ${i + 1}: ${e} is not ${DOMAINS.map(d => "@" + d).join(" or ")}`);
    if (!ROLES.includes(role)) return problems.push(`line ${i + 1}: role must be admin or member`);
    rows.push({ name, email: e, role });
  });
  const seen = new Set();
  for (const r of rows) {
    for (const k of [r.email, r.name.toLowerCase()]) {
      if (seen.has(k)) problems.push(`duplicate: ${k}`);
      seen.add(k);
    }
  }
  return { rows, problems };
}

const q = v => `'${String(v).replace(/'/g, "''")}'`;

async function main() {
  const file = process.argv[2];
  const apply = process.argv.includes("--apply");
  if (!file) throw new Error("Usage: npm run members:add -- <file.csv> [--apply]");
  if (!URL_ || !KEY.startsWith("sb_secret_")) throw new Error("Set SUPABASE_URL_BOARD and SUPABASE_SECRET_BOARD in .env");

  const { rows, problems } = readList(file);
  if (problems.length) {
    console.log("Fix these first:\n  " + problems.join("\n  "));
    process.exit(1);
  }

  const { users } = await api("/auth/v1/admin/users?per_page=1000");
  const byEmail = new Map(users.map(u => [String(u.email || "").toLowerCase(), u]));
  console.log(`Board project now has ${users.length} account(s): ${users.map(u => u.email).join(", ")}`);

  const toCreate = rows.filter(r => !byEmail.has(r.email));
  console.log(`\n${apply ? "Applying" : "Dry run"}: ${toCreate.length} account(s) to create, ${rows.length - toCreate.length} already exist.`);
  for (const r of rows) console.log(`  ${byEmail.has(r.email) ? "exists" : "create"} ${r.name} <${r.email}> ${r.role}`);
  const notListed = users.filter(u => !rows.some(r => r.email === String(u.email || "").toLowerCase()));
  if (notListed.length) console.log(`\nNot in the file (left as they are): ${notListed.map(u => u.email).join(", ")}`);
  if (!apply) {
    console.log("\nNothing was changed. Rerun with --apply to do it.");
    return;
  }

  for (const r of toCreate) {
    await api("/auth/v1/admin/users", { method: "POST", body: JSON.stringify({ email: r.email, email_confirm: true }) });
    console.log(`  created ${r.email}`);
  }
  // The signup trigger (migrations/001) already made a members row for each account.
  const sql = [
    `-- SRECRM board members, ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. Paste into the BOARD project's SQL Editor.`,
    ...rows.map(r => `update public.members set full_name = ${q(r.name)}, role = ${q(r.role)} where lower(email) = ${q(r.email)};`),
    "select email, full_name, role from public.members order by role, full_name;",
    "",
  ].join("\n");
  const out = path.join(path.dirname(path.resolve(file)), "members-names.sql");
  fs.writeFileSync(out, sql, "utf8");
  console.log(`\nAccounts done (no email sent). Now paste ${out} into the SQL Editor to set names and roles.`);
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
