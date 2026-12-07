// Adding firms and contacts from the app, and the duplicate rules that guard it. The server runs
// these against a fresh read of the sheet inside the write queue, so two people adding the same
// firm at once can't both succeed. public/index.html has a copy of normFirm for live hints.

// "The Related Companies, LLC" and "related cos" both become "related".
const FIRM_SUFFIXES = /\b(the|inc|incorporated|llc|l l c|lp|llp|ltd|limited|corp|corporation|co|cos|company|companies|group|holdings|plc|na|usa|us)\b/g;
function normFirm(name) {
  return String(name || "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9 ]+/g, " ")
    .replace(FIRM_SUFFIXES, " ").replace(/\s+/g, " ").trim();
}
function normPerson(first, last) {
  return `${first || ""} ${last || ""}`.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z ]+/g, "").replace(/\s+/g, " ").trim();
}
const normEmail = e => String(e || "").trim().toLowerCase();

// Edit distance, for near-misses like "Brookfeild" vs "Brookfield".
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}

// exact: a firm that is the same after normalizing (always blocked).
// similar: likely the same firm (one name contains the other, shares most words, or a typo away).
function firmMatches(name, firms) {
  const n = normFirm(name);
  if (!n) return { exact: null, similar: [] };
  const words = new Set(n.split(" ").filter(w => w.length > 2));
  let exact = null;
  const similar = [];
  for (const f of firms) {
    const m = normFirm(f);
    if (!m) continue;
    if (m === n) { exact = exact || f; continue; }
    const mw = m.split(" ").filter(w => w.length > 2);
    const shared = mw.filter(w => words.has(w)).length;
    const contains = (m.length >= 4 && n.includes(m)) || (n.length >= 4 && m.includes(n));
    const typo = Math.min(m.length, n.length) >= 5 && distance(m, n) <= 2;
    const overlap = shared && shared / Math.max(words.size, mw.length) >= 0.6;
    if (contains || typo || overlap) similar.push(f);
  }
  return { exact, similar: similar.slice(0, 5) };
}

// Problems with one new contact against everyone already in the sheet (and earlier rows in the
// same request). Same email anywhere, or the same name at the same firm, is a duplicate.
function contactProblem(c, firm, existing) {
  const email = normEmail(c.Email);
  const person = normPerson(c.First_Name, c.Last_Name);
  const f = normFirm(firm);
  for (const x of existing) {
    if (email && normEmail(x.Email) === email) return `${c.First_Name} ${c.Last_Name}: that email is already on ${x.First_Name} ${x.Last_Name} (${x.Contact_ID}).`;
    if (person && normPerson(x.First_Name, x.Last_Name) === person && normFirm(x.Organization) === f) {
      return `${c.First_Name} ${c.Last_Name} is already in SRECRM at ${x.Organization} (${x.Contact_ID}).`;
    }
  }
  return "";
}

// Next IDs after the highest C### in the sheet: C224 -> C225, C226...
function nextContactIds(ids, count) {
  const max = Math.max(0, ...ids.map(id => (/^C(\d+)$/i.exec(String(id).trim()) || [])[1]).filter(Boolean).map(Number));
  return Array.from({ length: count }, (_, i) => "C" + String(max + 1 + i).padStart(3, "0"));
}

// Checks a whole request against the current sheet. Returns { error, similar } or the rows to add.
function planRecords({ org, firmName, contacts, confirmSimilar }, sheetFirms, sheetContacts) {
  let firm = firmName;
  if (org) {
    const { exact, similar } = firmMatches(org.Org_Name, sheetFirms);
    if (exact) return { error: `${exact} is already in SRECRM. Pick it instead of adding a new firm.`, existing: exact };
    if (similar.length && !confirmSimilar) return { error: "These firms look similar. Pick one, or confirm it's a different firm.", similar };
    firm = org.Org_Name;
  } else if (!sheetFirms.includes(firmName)) {
    return { error: "That firm isn't in SRECRM anymore. Refresh and try again." };
  }
  const seen = [...sheetContacts];
  for (const c of contacts) {
    const problem = contactProblem(c, firm, seen);
    if (problem) return { error: problem };
    seen.push({ ...c, Organization: firm, Contact_ID: "this form" });
  }
  const ids = nextContactIds(sheetContacts.map(c => c.Contact_ID), contacts.length);
  return { firm, newOrg: org || null, contacts: contacts.map((c, i) => ({ ...c, Contact_ID: ids[i], Organization: firm })) };
}

module.exports = { normFirm, firmMatches, contactProblem, nextContactIds, planRecords };
