// Made-up sample data in data/sample/sample.json. The default mode, safe for screenshots.
const path = require("path");
const fs = require("fs/promises");
const { RELATIONSHIP_TYPES, ConflictError } = require("../mapData");

const DATA_FILE = path.join(__dirname, "..", "..", "data", "sample", "sample.json");
const CHANNELS = ["Email", "Call", "LinkedIn", "In Person", "Other"];

async function readFile() {
  return JSON.parse(await fs.readFile(DATA_FILE, "utf8"));
}

// Write to a temp file, then rename, so a crash mid-write can't corrupt the data.
async function writeFile(data) {
  const tmp = DATA_FILE + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n");
  // OneDrive/antivirus can hold the file for a moment after a write; retry briefly.
  for (let attempt = 0; ; attempt++) {
    try { return await fs.rename(tmp, DATA_FILE); } catch (err) {
      if (err.code !== "EPERM" && err.code !== "EBUSY" || attempt >= 5) throw err;
      await new Promise(r => setTimeout(r, 100 * (attempt + 1)));
    }
  }
}

function createSampleSource() {
  return {
    mode: "sample",
    canWrite: true,
    cacheMs: 0, // re-read each time so edits to the file show without a restart
    async read() {
      const data = await readFile();
      const owners = [...new Set(data.Contacts.map(c => c.Owner).filter(Boolean))].sort();
      return {
        Channels: CHANNELS, Owners: owners, Relationships: [], Relationship_Types: RELATIONSHIP_TYPES,
        Tasks: [], Panels: data.Contacts.length >= 3
          ? [{ Event_Name: "Sample Panel Night", Date: "2026-10-20", Contact_IDs: data.Contacts.slice(0, 3).map(c => c.Contact_ID) }]
          : [],
        // Made-up club engagement so the demo shows the section.
        Engagement: [
          ...data.Contacts.slice(0, 3).map(c => ({ Contact_ID: c.Contact_ID, Event_Name: "Sample Panel Night", Date: "2026-10-20", Event_Type: "Panel", Kind: "Spoke", Detail: "Capital markets panel" })),
          ...data.Contacts.slice(0, 6).map(c => ({ Contact_ID: c.Contact_ID, Event_Name: "Sample Fall Networking Night", Date: "2026-09-15", Event_Type: "Networking", Kind: "Attended", Detail: "" })),
          ...data.Contacts.slice(4, 8).map(c => ({ Contact_ID: c.Contact_ID, Event_Name: "Sample Spring Conference", Date: "2026-03-06", Event_Type: "Conference", Kind: "Registered", Detail: "" })),
        ],
        // Made-up club events for "Invite to an event".
        Events: [
          { Event_Name: "Sample Winter Mixer", Date: "2027-01-28", Event_Type: "Networking" },
          { Event_Name: "Sample Spring Conference", Date: "2027-03-05", Event_Type: "Conference" },
          { Event_Name: "Sample Panel Night", Date: "2026-10-20", Event_Type: "Panel" },
        ],
        ...data,
        Organizations: data.Organizations.map(o => ({ Owner: "", ...o })),
        Approval_Log: (data.Approval_Log || []).map((r, Row) => ({ ...r, Row })),
        Outreach_Log: data.Outreach_Log.map((r, Row) => ({ ...r, Row })),
      };
    },
    async appendOutreach(row) {
      const data = await readFile();
      data.Outreach_Log.push(row);
      await writeFile(data);
    },
    async setOwner(kind, key, owner, expected) {
      const data = await readFile();
      const record = kind === "firm"
        ? data.Organizations.find(o => o.Org_Name === key)
        : data.Contacts.find(c => c.Contact_ID === key);
      if (!record) throw new ConflictError("That record is no longer in the data. Refresh the page.");
      const previous = record.Owner || "";
      if (expected !== undefined && previous !== expected) throw new ConflictError("The owner changed. Refresh and try again.");
      record.Owner = owner;
      await writeFile(data);
      return previous;
    },
    async addTasks(tasks) {
      const data = await readFile();
      (data.Tasks = data.Tasks || []).push(...tasks);
      await writeFile(data);
    },
    async updateTask(taskId, fields, check) {
      const data = await readFile();
      const task = (data.Tasks || []).find(t => t.Task_ID === taskId);
      if (!task) throw new ConflictError("That task is no longer there. Refresh the page.");
      const current = { ...task };
      if (check) check(current);
      Object.assign(task, fields);
      await writeFile(data);
      return current;
    },
    async addRecords(plan) {
      const data = await readFile();
      // Sample contacts keep one Name; split it so the duplicate check compares like the sheet.
      const people = data.Contacts.map(c => {
        const [first, ...rest] = String(c.Name || "").split(" ");
        return { ...c, First_Name: first, Last_Name: rest.join(" ") };
      });
      const result = plan(data.Organizations.map(o => o.Org_Name), people);
      if (result.error) return result;
      if (result.newOrg) data.Organizations.push(result.newOrg);
      data.Contacts.push(...result.contacts.map(({ First_Name, Last_Name, ...c }) => ({ ...c, Name: `${First_Name} ${Last_Name}`.trim(), Owner: "" })));
      await writeFile(data);
      return result;
    },
    async addStages(rows) {
      const data = await readFile();
      (data.Stage_Log = data.Stage_Log || []).push(...rows);
      await writeFile(data);
    },
    // Sample mode never sends email: it just notes what would have gone out.
    async sendMail({ to, subject }) {
      console.log(`[sample] would email ${to}: ${subject}`);
    },
    async addApprovals(rows) {
      const data = await readFile();
      (data.Approval_Log = data.Approval_Log || []).push(...rows);
      await writeFile(data);
    },
    // Row = position in Outreach_Log (set in read). Moves the entry to Outreach_Deleted.
    async deleteOutreach(row, deletedBy, check) {
      const data = await readFile();
      const r = data.Outreach_Log[row];
      if (!r) throw new ConflictError("That outreach entry is no longer there. Refresh the page.");
      check({ ...r });
      data.Outreach_Log.splice(row, 1);
      (data.Outreach_Deleted = data.Outreach_Deleted || []).push({ Deleted_On: new Date().toISOString().slice(0, 16), Deleted_By: deletedBy, ...r });
      await writeFile(data);
    },
    // Row = position in Approval_Log (set in read). `check(current)` refuses if the row changed.
    async updateApprovalNote(row, note, check) {
      const data = await readFile();
      const r = (data.Approval_Log || [])[row];
      if (!r) throw new ConflictError("That decision is no longer there. Refresh the page.");
      check({ ...r });
      r.Note = note;
      await writeFile(data);
    },
    async addRelationship(rel) {
      const data = await readFile();
      (data.Relationships = data.Relationships || []).push(rel);
      await writeFile(data);
    },
  };
}

module.exports = { createSampleSource };
