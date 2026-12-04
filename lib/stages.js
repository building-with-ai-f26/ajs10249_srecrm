// Funnel stages. Each change is one row in the sheet's Stage_Log tab; a contact's stage is its newest
// row, with two automatic rules on top so the funnel stays right even when people forget to click:
//   - no Stage_Log row yet: Unclaimed if nobody owns them, else Contacted if any outreach, else Claimed
//   - an open stage whose owner is gone (released) goes back to Unclaimed
//   - Claimed with outreach logged on or after the claim counts as Contacted
// Closed stages (No response, Not interested) stick until an admin reopens the contact.
const STAGES = ["Unclaimed", "Claimed", "Contacted", "Interested", "Engaged", "No response", "Not interested"];
const CLOSED = ["No response", "Not interested"];
// Stages an owner (or admin) can pick by hand. Unclaimed/Claimed come from claiming and releasing.
const SETTABLE = ["Contacted", "Interested", "Engaged", "No response", "Not interested"];

function withStages(data) {
  const latest = new Map();
  for (const r of data.Stage_Log || []) {
    if (!STAGES.includes(r.Stage)) continue;
    const cur = latest.get(r.Contact_ID);
    if (!cur || `${r.Date} ${r.Time}` >= `${cur.Date} ${cur.Time}`) latest.set(r.Contact_ID, r);
  }
  const lastOutreach = new Map();
  for (const o of data.Outreach_Log || []) {
    if (!lastOutreach.has(o.Contact_ID) || o.Date > lastOutreach.get(o.Contact_ID)) lastOutreach.set(o.Contact_ID, o.Date);
  }
  const Contacts = data.Contacts.map(c => {
    const ids = [c.Contact_ID, ...(c.Alt_IDs || [])];
    const row = ids.map(id => latest.get(id)).filter(Boolean).sort((a, b) => `${b.Date} ${b.Time}`.localeCompare(`${a.Date} ${a.Time}`))[0];
    const touched = ids.map(id => lastOutreach.get(id)).filter(Boolean).sort().pop() || "";
    let stage;
    if (!row) stage = c.Owner ? (touched ? "Contacted" : "Claimed") : "Unclaimed";
    else stage = row.Stage;
    if (!CLOSED.includes(stage)) {
      if (!c.Owner) stage = "Unclaimed";
      else if (stage === "Unclaimed") stage = touched ? "Contacted" : "Claimed";
      else if (stage === "Claimed" && touched && (!row || touched >= row.Date)) stage = "Contacted";
    }
    return { ...c, Stage: stage, Stage_Date: row ? row.Date : "", Stage_By: row ? row.Set_By : "", Last_Outreach: touched };
  });
  return { ...data, Contacts };
}

module.exports = { STAGES, CLOSED, SETTABLE, withStages };
