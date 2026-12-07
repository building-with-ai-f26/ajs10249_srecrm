// Turns raw sheet tabs (a header row followed by data rows) into the shape the
// frontend uses. Columns are always found by header name, never by position.
// Only the fields the app shows are passed on: emails, phones and notes stay in the sheet.

const REQUIRED = {
  Contacts: ["Contact_ID", "First_Name", "Last_Name", "Title", "Organization", "Owner", "Status", "Approval"],
  Organizations: ["Org_Name", "Sponsor_Status", "Current_Tier", "Outreach_Stage"],
  Outreach_Log: ["Date", "Contact_ID", "Channel", "Owner", "Summary"],
  Lists: ["Channel"],
};
const TABS = Object.keys(REQUIRED);

// Tabs the app creates the first time it writes to them. Reading works without them.
const OPTIONAL_TABS = {
  Relationships: ["Date", "Contact_ID", "Contact", "Team_Member", "Relationship", "Note"],
  Assignment_Log: ["Date", "Kind", "Record", "Previous_Owner", "New_Owner"],
  Tasks: ["Task_ID", "Created", "Due", "Assigned_To", "Task", "Contact_ID", "Contact", "Org_Name", "Event_Name", "Status", "Done_Date", "Done_Note"],
  // Chen Institute decisions, one row each. The newest row per contact and tag is the current status.
  Approval_Log: ["Date", "Time", "Contact_ID", "Contact", "Tag", "Decision", "Note", "Decided_By"],
  // Funnel stage changes, one row each. The newest row per contact is its stage (lib/stages.js).
  Stage_Log: ["Date", "Time", "Contact_ID", "Contact", "Stage", "Set_By", "Note"],
  // Outreach entries an admin deleted: a copy of the cleared row, so a mistake can be put back.
  Outreach_Deleted: ["Deleted_On", "Deleted_By", "Sheet_Row", "Date", "Contact_ID", "Channel", "Owner", "Summary"],
  // Club tabs the app only reads, and only if they exist.
  Panelists: [],
  Event_Attendance: [],
  Events: [],
};
// Tabs the app writes to and may create. Panelists/Events above are read-only.
const APP_TABS = ["Relationships", "Assignment_Log", "Tasks", "Approval_Log", "Outreach_Deleted", "Stage_Log"];
const RELATIONSHIP_TYPES = ["Worked with", "Stern classmate", "Met at an event", "Friend or family", "Other"];

class SheetShapeError extends Error {}
// Someone changed the cell in the sheet after this page loaded it.
class ConflictError extends Error {}

function str(v) {
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

function headerOf(values) {
  return (values[0] || []).map(str);
}

function rowsToObjects(tab, values = []) {
  const names = headerOf(values);
  const missing = REQUIRED[tab].filter(h => !names.includes(h));
  if (missing.length) {
    throw new SheetShapeError(`The "${tab}" tab is missing column(s): ${missing.join(", ")}`);
  }
  return values.slice(1).map(r => Object.fromEntries(names.map((h, i) => [h, r ? r[i] : ""])));
}

// Dates can arrive as a JS Date (Excel file), a serial number (Sheets API) or text.
// Everything becomes YYYY-MM-DD so history sorts correctly.
function toISODate(v) {
  if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10);
  if (typeof v === "number") {
    return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  }
  const s = str(v);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return s;
}

// Only pass through real http(s) links, so a cell can never become a javascript: link.
function webUrl(v) {
  const s = str(v);
  if (!s) return "";
  const withScheme = /^https?:\/\//i.test(s) ? s : "https://" + s;
  try {
    const u = new URL(withScheme);
    return /^https?:$/.test(u.protocol) && u.hostname.includes(".") ? u.href : "";
  } catch { return ""; }
}

function linkedInUrl(v) {
  const u = webUrl(v);
  return /^https:\/\/([a-z]+\.)?linkedin\.com\//i.test(u) ? u : "";
}

function listColumn(objects, name) {
  return [...new Set(objects.map(o => str(o[name])).filter(Boolean))];
}

// Rows of an optional tab as objects by header name; a missing tab gives no rows.
function looseRows(values = []) {
  const names = headerOf(values);
  return values.slice(1).map(r => Object.fromEntries(names.map((h, i) => [h, r ? r[i] : ""])));
}

// Same person = same name and same firm, ignoring case, spaces and punctuation.
function personKey(c) {
  const n = s => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
  return n(c.Name) ? n(c.Name) + "|" + n(c.Organization) : "";
}

// The sheet has the same person on several rows (e.g. an import run twice). Show each
// person once: keep the first row's ID, fill blanks from the other copies, and remember
// the other IDs so their outreach and relationships still count. The sheet isn't changed.
function mergeDuplicateContacts(rows) {
  const byKey = new Map();
  const contacts = [];
  const aliases = {}; // other Contact_ID -> kept Contact_ID
  let duplicateRows = 0;
  for (const c of rows) {
    const key = personKey(c);
    const kept = key && byKey.get(key);
    if (!kept) {
      const copy = { ...c, Alt_IDs: [] };
      if (key) byKey.set(key, copy);
      contacts.push(copy);
      continue;
    }
    duplicateRows++;
    for (const [field, value] of Object.entries(c)) {
      if (field === "Contact_ID") continue;
      if (field === "Has_Email") kept.Has_Email = kept.Has_Email || value;
      else if (!kept[field] && value) kept[field] = value;
    }
    if (c.Contact_ID !== kept.Contact_ID && !kept.Alt_IDs.includes(c.Contact_ID)) {
      kept.Alt_IDs.push(c.Contact_ID);
      aliases[c.Contact_ID] = kept.Contact_ID;
    }
  }
  return { contacts, aliases, duplicateRows };
}

function buildData(tabs) {
  const Contacts = rowsToObjects("Contacts", tabs.Contacts)
    .filter(c => str(c.Contact_ID))
    .map(c => ({
      Contact_ID: str(c.Contact_ID),
      Name: [str(c.First_Name), str(c.Last_Name)].filter(Boolean).join(" "),
      Title: str(c.Title),
      Organization: str(c.Organization),
      Owner: str(c.Owner),
      Status: str(c.Status),
      Approval: str(c.Approval),
      Stern_Alum: str(c.Stern_Alum),
      LinkedIn: linkedInUrl(c.LinkedIn),
      // Emails are never sent to the browser. Only whether one exists, for the locked Email button.
      Has_Email: Boolean(str(c.Email)),
    }));

  const { contacts: Merged, aliases, duplicateRows } = mergeDuplicateContacts(Contacts);

  const Organizations = rowsToObjects("Organizations", tabs.Organizations)
    .filter(o => str(o.Org_Name))
    .map(o => ({
      Org_Name: str(o.Org_Name),
      Sponsor_Status: str(o.Sponsor_Status),
      Current_Tier: str(o.Current_Tier),
      Outreach_Stage: str(o.Outreach_Stage),
      Type: str(o.Type),
      Website: webUrl(o.Website),
      HQ_City: str(o.HQ_City),
      Owner: str(o.Owner),
    }));

  // Row = the entry's row number in the sheet (header is row 1), so an admin can delete it.
  const Outreach_Log = rowsToObjects("Outreach_Log", tabs.Outreach_Log)
    .map((r, i) => ({ ...r, __row: i + 2 }))
    .filter(r => str(r.Contact_ID))
    .map(r => ({
      Row: r.__row,
      Date: toISODate(r.Date),
      Contact_ID: aliases[str(r.Contact_ID)] || str(r.Contact_ID),
      Channel: str(r.Channel),
      Owner: str(r.Owner),
      Summary: str(r.Summary),
    }));

  // Who on the board knows whom. A missing tab just means nobody has added one yet.
  const Relationships = looseRows(tabs.Relationships)
    .filter(r => str(r.Contact_ID) && str(r.Team_Member))
    .map(r => ({
      Date: toISODate(r.Date),
      Contact_ID: aliases[str(r.Contact_ID)] || str(r.Contact_ID),
      Team_Member: str(r.Team_Member),
      Relationship: str(r.Relationship),
      Note: str(r.Note),
    }));

  const Tasks = looseRows(tabs.Tasks)
    .filter(t => str(t.Task_ID) && str(t.Task))
    .map(t => ({
      Task_ID: str(t.Task_ID),
      Created: toISODate(t.Created),
      Due: toISODate(t.Due),
      Assigned_To: str(t.Assigned_To),
      Task: str(t.Task),
      Contact_ID: aliases[str(t.Contact_ID)] || str(t.Contact_ID),
      Org_Name: str(t.Org_Name),
      Event_Name: str(t.Event_Name),
      Status: /^done$/i.test(str(t.Status)) ? "Done" : "Open",
      Done_Date: toISODate(t.Done_Date),
      Done_Note: str(t.Done_Note),
    }));

  // Who spoke at which event, so a whole panel can get follow-up tasks in one go.
  const eventDates = new Map(looseRows(tabs.Events).map(e => [str(e.Event_Name), toISODate(e.Date)]));
  const panelMap = new Map();
  for (const p of looseRows(tabs.Panelists)) {
    const event = str(p.Event_Name);
    const id = aliases[str(p.Contact_ID)] || str(p.Contact_ID);
    if (!event || !id) continue;
    if (!panelMap.has(event)) panelMap.set(event, { Event_Name: event, Date: eventDates.get(event) || "", Contact_IDs: [] });
    const ids = panelMap.get(event).Contact_IDs;
    if (!ids.includes(id)) ids.push(id);
  }
  const Panels = [...panelMap.values()].sort((a, b) => b.Date.localeCompare(a.Date));

  // Club engagement: events each contact spoke at, attended or registered for. Read-only tabs;
  // Notes columns are never passed on. One entry per contact and event, speaking wins.
  const eventInfo = new Map(looseRows(tabs.Events).map(e => [str(e.Event_Name), { Date: toISODate(e.Date), Type: str(e.Event_Type) }]));
  const yes = v => /^(y|yes|true|x|1)$/i.test(str(v));
  const engagement = new Map();
  const addEngagement = (row, kind, detail) => {
    const event = str(row.Event_Name);
    const id = aliases[str(row.Contact_ID)] || str(row.Contact_ID);
    if (!event || !id) return;
    const key = id + "|" + event;
    if (engagement.has(key) && engagement.get(key).Kind === "Spoke") return;
    const info = eventInfo.get(event) || {};
    engagement.set(key, { Contact_ID: id, Event_Name: event, Date: info.Date || "", Event_Type: info.Type || "", Kind: kind, Detail: detail });
  };
  for (const p of looseRows(tabs.Panelists)) addEngagement(p, "Spoke", str(p.Panel_Title) || str(p.Role));
  for (const a of looseRows(tabs.Event_Attendance)) {
    const role = str(a.Role);
    const kind = /speaker|panel|moderat|keynote/i.test(role) ? "Spoke"
      : yes(a.Attended) ? "Attended" : yes(a.Registered) ? "Registered" : "Listed";
    addEngagement(a, kind, kind === "Spoke" || kind === "Listed" ? role : "");
  }
  const Engagement = [...engagement.values()].sort((a, b) => b.Date.localeCompare(a.Date));

  // Sheets turns "14:05" into a fraction of a day; show it as HH:MM again.
  const asTime = v => typeof v === "number"
    ? new Date(Math.round((v % 1) * 86400000)).toISOString().slice(11, 16) : str(v);
  // Row = the row's number in the sheet (header is row 1), so a note can be edited in place.
  const Approval_Log = looseRows(tabs.Approval_Log)
    .map((r, i) => ({ r, Row: i + 2 }))
    .filter(({ r }) => str(r.Contact_ID) && str(r.Tag))
    .map(({ r, Row }) => ({
      Row,
      Date: toISODate(r.Date),
      Time: asTime(r.Time),
      Contact_ID: aliases[str(r.Contact_ID)] || str(r.Contact_ID),
      Tag: str(r.Tag),
      Decision: str(r.Decision),
      Note: str(r.Note),
      Decided_By: str(r.Decided_By),
    }));

  const Stage_Log = looseRows(tabs.Stage_Log)
    .filter(r => str(r.Contact_ID) && str(r.Stage))
    .map(r => ({
      Date: toISODate(r.Date),
      Time: asTime(r.Time),
      Contact_ID: aliases[str(r.Contact_ID)] || str(r.Contact_ID),
      Stage: str(r.Stage),
      Set_By: str(r.Set_By),
      Note: str(r.Note),
    }));

  const lists = rowsToObjects("Lists", tabs.Lists);
  return {
    Organizations,
    Contacts: Merged,
    Duplicates: { rows: duplicateRows, people: Merged.filter(c => c.Alt_IDs.length).length },
    Outreach_Log,
    Relationships,
    Relationship_Types: RELATIONSHIP_TYPES,
    Tasks,
    Approval_Log,
    Stage_Log,
    Panels,
    Engagement,
    // Club events (name, date, type only; never Notes), newest first, for "Invite to an event".
    Events: looseRows(tabs.Events).map(e => ({ Event_Name: str(e.Event_Name), Date: toISODate(e.Date), Event_Type: str(e.Event_Type) }))
      .filter(e => e.Event_Name).sort((a, b) => (b.Date || "").localeCompare(a.Date || "")),
    Channels: listColumn(lists, "Channel"),
    Owners: listColumn(lists, "Sponsorship Team"),
    Org_Types: listColumn(lists, "Org_Type"),
  };
}

module.exports = { TABS, OPTIONAL_TABS, APP_TABS, RELATIONSHIP_TYPES, toISODate, SheetShapeError, ConflictError, buildData, headerOf, str };
