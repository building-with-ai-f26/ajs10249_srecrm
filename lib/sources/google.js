// Live Google Sheet, accessed as the person who signs in with Google (OAuth).
// No service-account key: the app holds a revocable sign-in token stored outside
// the repo (GOOGLE_TOKEN_FILE). Writes touch only the app's log tabs (Outreach_Log,
// Relationships, Assignment_Log, Tasks) and the Owner cell on Contacts and Organizations.
const fs = require("fs/promises");
const crypto = require("crypto");
const { auth, sheets } = require("@googleapis/sheets");
const { TABS, OPTIONAL_TABS, APP_TABS, SheetShapeError, ConflictError, buildData, headerOf, str } = require("../mapData");

// Sheets: read and write the sheet. Drive (read-only): let scripts/survey-folder.js list
// the SREC master folder (SREC_FOLDER_ID). The app never changes or deletes Drive files.
const SCOPES = [
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/drive.readonly",
  // Send notification emails (Ask-owner requests, decisions, claim reminders) from the connected account.
  "https://www.googleapis.com/auth/gmail.send",
];

function colLetter(i) {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// Text starting with = + - @ would be run as a formula; a leading ' keeps it plain text.
function asText(v) {
  return /^[=+\-@]/.test(v) ? "'" + v : v;
}

function isFormula(v) {
  return typeof v === "string" && v.startsWith("=");
}

function today() {
  return new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local time
}

function createGoogleSource({ sheetId, clientFile, tokenFile, redirectUri }) {
  if (!sheetId || !clientFile || !tokenFile) {
    throw new Error("Set GOOGLE_SHEET_ID, GOOGLE_OAUTH_CLIENT_FILE and GOOGLE_TOKEN_FILE in .env");
  }
  const pendingStates = new Set();
  let client;
  let api;

  async function saveToken(tokens) {
    let current = {};
    try { current = JSON.parse(await fs.readFile(tokenFile, "utf8")); } catch {}
    await fs.writeFile(tokenFile, JSON.stringify({ ...current, ...tokens }, null, 2), { mode: 0o600 });
  }

  async function getClient() {
    if (client) return client;
    const raw = JSON.parse(await fs.readFile(clientFile, "utf8"));
    const c = raw.web || raw.installed;
    client = new auth.OAuth2(c.client_id, c.client_secret, redirectUri);
    // Google sends a fresh access token about every hour; keep the saved copy current.
    client.on("tokens", t => saveToken(t).catch(err => console.error("Could not save token:", err.message)));
    try { client.setCredentials(JSON.parse(await fs.readFile(tokenFile, "utf8"))); } catch {}
    api = sheets({ version: "v4", auth: client });
    return client;
  }

  // Tab names, so optional tabs are only read once they exist.
  let titles = null;
  async function tabTitles() {
    if (!titles) {
      const res = await api.spreadsheets.get({ spreadsheetId: sheetId, fields: "sheets.properties.title" });
      titles = new Set(res.data.sheets.map(s => s.properties.title));
    }
    return titles;
  }

  // Add a new tab with its header row the first time the app writes to it.
  async function ensureTab(name) {
    if ((await tabTitles()).has(name)) return;
    if (!APP_TABS.includes(name)) throw new SheetShapeError(`The "${name}" tab is missing`);
    await api.spreadsheets.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: name } } }] },
    });
    await api.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `'${name}'!A1`,
      valueInputOption: "RAW",
      requestBody: { values: [OPTIONAL_TABS[name]] },
    });
    titles.add(name);
  }

  const DATE_FIELDS = new Set(["Date", "Created", "Due", "Done_Date"]);
  const cellValue = (h, v) => (DATE_FIELDS.has(h) ? String(v || "") : asText(String(v == null ? "" : v)));

  // Append rows to an app-owned tab, matching values to its header names.
  async function appendRows(name, list) {
    await ensureTab(name);
    const res = await api.spreadsheets.values.get({ spreadsheetId: sheetId, range: `'${name}'!1:1` });
    const header = headerOf(res.data.values || []);
    await api.spreadsheets.values.append({
      spreadsheetId: sheetId,
      range: `'${name}'!A1`,
      valueInputOption: "USER_ENTERED",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: list.map(fields => header.map(h => (h in fields ? cellValue(h, fields[h]) : ""))) },
    });
  }
  const appendRow = (name, fields) => appendRows(name, [fields]);

  // Change named cells in the one row of an app-owned tab whose key column matches.
  // `check(current)` can refuse the change if the row moved on since the page loaded.
  async function updateRow(name, keyName, key, fields, check) {
    const res = await api.spreadsheets.values.get({ spreadsheetId: sheetId, range: `'${name}'`, valueRenderOption: "FORMULA" });
    const values = res.data.values || [];
    const header = headerOf(values);
    const k = header.indexOf(keyName);
    const r = values.findIndex((row, i) => i > 0 && k !== -1 && str((row || [])[k]) === key);
    if (r === -1) throw new ConflictError("That item is no longer in the sheet. Refresh the page.");
    const current = Object.fromEntries(header.map((h, i) => [h, str((values[r] || [])[i])]));
    if (check) check(current);
    const data = Object.entries(fields).filter(([h]) => header.includes(h)).map(([h, v]) => ({
      range: `'${name}'!${colLetter(header.indexOf(h))}${r + 1}`, values: [[cellValue(h, v)]],
    }));
    await api.spreadsheets.values.batchUpdate({ spreadsheetId: sheetId, requestBody: { valueInputOption: "USER_ENTERED", data } });
    return current;
  }

  return {
    mode: "google",
    canWrite: true,
    cacheMs: 60 * 1000,

    async signedIn() {
      return Boolean((await getClient()).credentials.refresh_token);
    },

    async authUrl() {
      const state = crypto.randomBytes(16).toString("hex");
      pendingStates.add(state);
      setTimeout(() => pendingStates.delete(state), 10 * 60 * 1000);
      return (await getClient()).generateAuthUrl({
        access_type: "offline",
        prompt: "consent",
        scope: SCOPES,
        state,
      });
    },

    async handleCallback(code, state) {
      if (!pendingStates.delete(state)) throw new Error("Sign-in expired or was not started here. Try again.");
      const c = await getClient();
      const { tokens } = await c.getToken(code);
      c.setCredentials(tokens);
      await saveToken(tokens);
    },

    async read() {
      await getClient();
      const titles = await tabTitles();
      const names = [...TABS, ...Object.keys(OPTIONAL_TABS).filter(t => titles.has(t))];
      const res = await api.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges: names.map(t => `'${t}'`),
        valueRenderOption: "UNFORMATTED_VALUE",
        dateTimeRenderOption: "SERIAL_NUMBER",
      });
      const tabs = {};
      names.forEach((t, i) => { tabs[t] = res.data.valueRanges[i].values || []; });
      return buildData(tabs);
    },

    // Change one Owner cell on Contacts or Organizations, found by ID/name (never by row
    // position), then record the change in Assignment_Log.
    // `ids` = every row ID for this person (duplicates included), so all copies stay in step.
    async setOwner(kind, key, owner, expected, ids = [key]) {
      await getClient();
      const tab = kind === "firm" ? "Organizations" : "Contacts";
      const keyName = kind === "firm" ? "Org_Name" : "Contact_ID";
      const res = await api.spreadsheets.values.get({
        spreadsheetId: sheetId,
        range: `'${tab}'`,
        valueRenderOption: "FORMULA",
      });
      const values = res.data.values || [];
      const header = headerOf(values);
      const keyCol = header.indexOf(keyName);
      const ownerCol = header.indexOf("Owner");
      if (keyCol === -1 || ownerCol === -1) throw new SheetShapeError(`The "${tab}" tab needs ${keyName} and Owner columns`);
      const rows = [];
      values.forEach((row, i) => { if (i > 0 && ids.includes(str((row || [])[keyCol]))) rows.push(i); });
      if (!rows.length) throw new ConflictError("That record is no longer in the sheet. Refresh the page.");
      if (rows.some(r => isFormula((values[r] || [])[ownerCol]))) {
        throw new ConflictError("Owner is a formula in the sheet for this row; change it there.");
      }
      // Same rule the app uses to show a merged person: the first non-blank owner.
      const previous = rows.map(r => str((values[r] || [])[ownerCol])).find(Boolean) || "";
      if (expected !== undefined && previous !== expected) {
        throw new ConflictError(`Someone changed the owner in the sheet to "${previous || "nobody"}". Refresh and try again.`);
      }
      await api.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: rows.map(r => ({ range: `'${tab}'!${colLetter(ownerCol)}${r + 1}`, values: [[asText(owner)]] })),
        },
      });
      await appendRow("Assignment_Log", {
        Date: today(), Kind: kind === "firm" ? "Firm" : "Contact", Record: key, Previous_Owner: previous, New_Owner: owner,
      });
      return previous;
    },

    async addRelationship(rel, contact) {
      await getClient();
      await appendRow("Relationships", { ...rel, Contact: contact.Name });
    },

    async addTasks(tasks) {
      await getClient();
      await appendRows("Tasks", tasks);
    },

    // New firm and/or contacts, added from the app's guided form. `plan(firmNames, contacts)` runs on
    // a fresh read of both tabs (duplicates, next IDs) and returns the rows, or { error }. Rows are
    // appended after the last row, matched to header names; nothing existing is touched.
    async addRecords(plan) {
      await getClient();
      const [orgRes, conRes] = await Promise.all(["Organizations", "Contacts"].map(tab =>
        api.spreadsheets.values.get({ spreadsheetId: sheetId, range: `'${tab}'` })));
      const orgVals = orgRes.data.values || [], conVals = conRes.data.values || [];
      const oh = headerOf(orgVals), ch = headerOf(conVals);
      const col = (h, row, name) => str((row || [])[h.indexOf(name)]);
      const firms = orgVals.slice(1).map(r => col(oh, r, "Org_Name")).filter(Boolean);
      const people = conVals.slice(1).filter(r => col(ch, r, "Contact_ID")).map(r => Object.fromEntries(
        ["Contact_ID", "First_Name", "Last_Name", "Organization", "Email"].map(n => [n, col(ch, r, n)])));
      const result = plan(firms, people);
      if (result.error) return result;
      const append = (tab, header, rows) => api.spreadsheets.values.append({
        spreadsheetId: sheetId, range: `'${tab}'!A1`, valueInputOption: "USER_ENTERED", insertDataOption: "INSERT_ROWS",
        requestBody: { values: rows.map(f => header.map(h => (h in f ? asText(String(f[h] == null ? "" : f[h])) : ""))) },
      });
      if (result.newOrg) await append("Organizations", oh, [result.newOrg]);
      if (result.contacts.length) await append("Contacts", ch, result.contacts);
      return result;
    },

    // Funnel stage changes (lib/stages.js reads them back).
    async addStages(rows) {
      await getClient();
      await appendRows("Stage_Log", rows);
    },

    // One plain-text email from the connected Google account. Throws if the saved sign-in doesn't
    // include the gmail.send permission yet (reconnect Google locally, then update the Render token).
    async sendMail({ to, subject, text }) {
      const c = await getClient();
      const enc = v => "=?UTF-8?B?" + Buffer.from(v, "utf8").toString("base64") + "?=";
      const mime = [
        `To: ${to}`, `Subject: ${enc(subject)}`, "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", Buffer.from(text, "utf8").toString("base64"),
      ].join("\r\n");
      await c.request({
        url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
        method: "POST",
        data: { raw: Buffer.from(mime, "utf8").toString("base64url") },
      });
    },

    // Chen Institute decisions go to their own log tab; Contacts is never edited.
    async addApprovals(rows) {
      await getClient();
      await appendRows("Approval_Log", rows);
    },

    async updateTask(taskId, fields, check) {
      await getClient();
      return updateRow("Tasks", "Task_ID", taskId, fields, check);
    },

    // Admin cleanup: copy one Outreach_Log row to Outreach_Deleted, then clear its typed cells.
    // Formula cells (e.g. the Contact name column) are left alone and the row isn't removed, so
    // the formula block stays intact and the next logged outreach reuses the empty row.
    // `check(current)` refuses if the row no longer holds the entry the page showed.
    async deleteOutreach(row, deletedBy, check) {
      await getClient();
      const res = await api.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges: ["'Outreach_Log'!1:1", `'Outreach_Log'!${row}:${row}`],
        valueRenderOption: "FORMULA",
      });
      const header = headerOf(res.data.valueRanges[0].values || []);
      const cells = (res.data.valueRanges[1].values || [])[0] || [];
      const current = Object.fromEntries(header.map((h, i) => [h, isFormula(cells[i]) ? "" : str(cells[i])]));
      check(current);
      await appendRow("Outreach_Deleted", {
        Deleted_On: new Date().toISOString().slice(0, 16).replace("T", " "),
        Deleted_By: deletedBy,
        Sheet_Row: String(row),
        Date: current.Date, Contact_ID: current.Contact_ID, Channel: current.Channel, Owner: current.Owner, Summary: current.Summary,
      });
      const ranges = header.map((h, i) => (isFormula(cells[i]) || !str(cells[i]) ? null : `'Outreach_Log'!${colLetter(i)}${row}`)).filter(Boolean);
      if (ranges.length) await api.spreadsheets.values.batchClear({ spreadsheetId: sheetId, requestBody: { ranges } });
    },

    // Change only the Note cell of one Approval_Log row (sheet row number from read()).
    // `check(current)` refuses if that row no longer holds the same decision (e.g. rows were moved).
    async updateApprovalNote(row, note, check) {
      await getClient();
      const res = await api.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges: ["'Approval_Log'!1:1", `'Approval_Log'!${row}:${row}`],
      });
      const header = headerOf(res.data.valueRanges[0].values || []);
      const cells = (res.data.valueRanges[1].values || [])[0] || [];
      const noteCol = header.indexOf("Note");
      if (noteCol === -1) throw new SheetShapeError('The "Approval_Log" tab needs a Note column');
      check(Object.fromEntries(header.map((h, i) => [h, str(cells[i])])));
      await api.spreadsheets.values.update({
        spreadsheetId: sheetId,
        range: `'Approval_Log'!${colLetter(noteCol)}${row}`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [[asText(note)]] },
      });
    },

    // The Contact column is filled by a formula, so a plain append would land below
    // the formula block. Instead, write into the first row whose cells are all empty
    // or formulas, and never overwrite a formula.
    async appendOutreach(row, contact) {
      await getClient();
      const res = await api.spreadsheets.values.get({
        spreadsheetId: sheetId,
        range: "'Outreach_Log'",
        valueRenderOption: "FORMULA",
      });
      const values = res.data.values || [];
      const header = headerOf(values);
      let r = 1;
      while (r < values.length && (values[r] || []).some(v => str(v) && !isFormula(v))) r++;
      const existing = values[r] || [];

      const fields = { ...row, Contact: contact.Name };
      const data = [];
      for (const [name, value] of Object.entries(fields)) {
        const c = header.indexOf(name);
        if (c === -1 || isFormula(existing[c])) continue;
        data.push({
          range: `'Outreach_Log'!${colLetter(c)}${r + 1}`,
          values: [[name === "Date" ? value : asText(value)]],
        });
      }
      await api.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetId,
        requestBody: { valueInputOption: "USER_ENTERED", data },
      });
    },
  };
}

module.exports = { createGoogleSource };
