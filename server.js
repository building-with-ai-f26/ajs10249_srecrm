const path = require("path");
const express = require("express");
const { SheetShapeError, ConflictError } = require("./lib/mapData");
const { createSampleSource } = require("./lib/sources/sample");
const { createXlsxSource } = require("./lib/sources/xlsx");
const { createGoogleSource } = require("./lib/sources/google");
const { createOrgProfiles } = require("./lib/orgProfile");
const { createAccess } = require("./lib/access");
const { TAGS, DECISIONS, withApprovals } = require("./lib/approvals");
const { askHelp } = require("./lib/helpAssistant");
const { STAGES, CLOSED, SETTABLE, withStages } = require("./lib/stages");
const { planRecords } = require("./lib/records");
const { draftOutreach } = require("./lib/outreachDraft");

const PORT = Number(process.env.PORT) || 3000;
const MODE = process.env.DATA_SOURCE || "sample";
// Render sets RENDER=true. PUBLIC=1 lets you rehearse the public setup locally.
const IS_PUBLIC = Boolean(process.env.RENDER) || process.env.PUBLIC === "1";
// GOOGLE_SIGNIN_DOMAIN=nyu.edu turns on "Google sign-in only, NYU emails only" (board site).
// Leave it unset until the Google provider is set up in Supabase, or nobody can sign in.
const access = createAccess({
  url: process.env.SUPABASE_URL,
  publishableKey: process.env.SUPABASE_PUBLISHABLE_KEY,
  googleDomain: process.env.GOOGLE_SIGNIN_DOMAIN || "",
});
// The live sheet online is opt-in (REAL_DATA_ONLINE=1, set only on the board site, never the demo).
// Google mode acts as the admin's Google account, so every /api call must come from an invited
// board member (Supabase sign-in + a members row with a board name set by an admin).
const REAL_DATA_ONLINE = process.env.REAL_DATA_ONLINE === "1";
if (IS_PUBLIC && MODE === "xlsx") throw new Error("Refusing to start: the Excel copy is for localhost only.");
if (IS_PUBLIC && MODE === "google" && !REAL_DATA_ONLINE) {
  throw new Error("Refusing to start: DATA_SOURCE=google on a public host needs REAL_DATA_ONLINE=1 (board site only).");
}
if (IS_PUBLIC && !access.enabled) throw new Error("Refusing to start: a public host needs SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY for sign-in.");
// Real data with sign-in on: only people an admin has named in `members` get in.
const INVITE_ONLY = MODE !== "sample" && access.enabled;
const HOST = IS_PUBLIC ? "0.0.0.0" : "127.0.0.1";

function createSource() {
  if (MODE === "google") {
    return createGoogleSource({
      sheetId: process.env.GOOGLE_SHEET_ID,
      clientFile: process.env.GOOGLE_OAUTH_CLIENT_FILE,
      tokenFile: process.env.GOOGLE_TOKEN_FILE,
      redirectUri: `http://localhost:${PORT}/oauth2callback`,
    });
  }
  if (MODE === "xlsx") return createXlsxSource({ file: process.env.XLSX_FILE });
  if (MODE === "sample") return createSampleSource();
  throw new Error(`Unknown DATA_SOURCE "${MODE}" (use sample, xlsx or google)`);
}

const source = createSource();
const app = express();
app.set("trust proxy", 1); // Render's proxy: req.ip is the visitor, not the proxy
app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));

// Analytics settings for the browser. The PostHog project key is a public, write-only key,
// but it still lives in .env so each deployment chooses its own project (or none).
app.get("/api/config", (req, res) => {
  res.json({
    posthogKey: process.env.POSTHOG_KEY || "",
    posthogHost: process.env.POSTHOG_HOST || "https://us.i.posthog.com",
    dataMode: MODE,
    inviteOnly: INVITE_ONLY, // board site: no "Create account"; invite links set a password
    supabaseUrl: access.enabled ? process.env.SUPABASE_URL : "",
    supabasePublishableKey: access.enabled ? process.env.SUPABASE_PUBLISHABLE_KEY : "", // public by design; RLS protects data
    googleDomain: access.enabled ? access.googleDomain : "", // set: show only "Sign in with Google"
    googleHd: access.enabled ? access.googleHd : "",
    // "Not on the list? Email the admin": who gets access requests (Render env, not in the repo).
    accessRequestEmail: process.env.ACCESS_REQUEST_EMAIL || "",
    accessRequestName: process.env.ACCESS_REQUEST_NAME || "an admin",
  });
});

// ---------- Sign-in and access (Supabase RLS) ----------
// Every /api route below this line needs a signed-in person when Supabase is configured.
app.use("/api", async (req, res, next) => {
  if (!access.enabled) return next(); // local google/xlsx mode without Supabase: localhost only
  try {
    const token = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    req.access = await access.forToken(token);
    if (!req.access) return res.status(401).json({ error: "Please sign in.", needLogin: true });
    if (req.access.denied) {
      const error = req.access.denied === "domain"
        ? `Only ${access.googleDomain} Google accounts can use SRECRM. Sign in with your NYU account.`
        : `Please sign in with your NYU Google account (${access.googleDomain}).`;
      return res.status(403).json({ error, googleRequired: true });
    }
    if (INVITE_ONLY && !req.access.name) {
      return res.status(403).json({ error: "You're signed in, but not on the board list yet. Ask an admin to add you.", notInvited: true });
    }
    next();
  } catch (err) {
    console.error("Access check failed:", err.message);
    res.status(503).json({ error: "Could not check your access right now. Try again in a minute." });
  }
});

// True if the signed-in person may see and work this contact (RLS returned its ID).
function canWork(req, contactId) {
  return !req.access || req.access.allowed.has(contactId);
}
function forbidden(res) {
  return res.status(403).json({ error: "You don't have access to this contact. Ask its owner or an admin." });
}

// Per-visitor rate limits (in memory; reset when the server restarts).
function rateLimit(name, max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const key = (req.access && req.access.userId) || req.ip;
    const now = Date.now();
    let h = hits.get(key);
    if (!h || now > h.reset) hits.set(key, h = { count: 0, reset: now + windowMs });
    if (++h.count > max) {
      res.set("Retry-After", String(Math.ceil((h.reset - now) / 1000)));
      return res.status(429).json({ error: `Too many requests. Try again in ${Math.ceil((h.reset - now) / 1000)} seconds.` });
    }
    if (hits.size > 10000) for (const [k, v] of hits) if (now > v.reset) hits.delete(k);
    next();
  };
}
const writeLimit = rateLimit("writes", 20, 60_000);  // database/sheet writes
const aiLimit = rateLimit("ai", 10, 60_000);         // paid OpenRouter calls
app.post("/api/*", writeLimit);

// Chen Institute members browse the CRM read-only. Their only write is an approval decision.
// Podmates (testers) switch in the app between acting as a Chen reviewer and as a board member.
// The page sends X-Act-As; it only matters for role 'podmate', and either way RLS still applies.
const isPodmate = req => Boolean(req.access && req.access.role === "podmate");
const actingAs = req => (isPodmate(req) && req.get("x-act-as") === "chen" ? "chen" : "board");
const isChen = req => Boolean(req.access && (req.access.role === "chen" || (isPodmate(req) && actingAs(req) === "chen")));
const SEES_APPROVAL_NOTES = ["chen", "admin", "approver", "podmate"];
app.post("/api/*", (req, res, next) => {
  if (isChen(req) && !["/api/approvals", "/api/approvals/note", "/api/help"].includes(req.path)) {
    return res.status(403).json({ error: "Chen Institute accounts can review and approve, but not edit the CRM." });
  }
  next();
});

// Hide what RLS didn't allow: no email (or phone) for contacts this person can't work.
// The raw Approval_Log stays on the server; each contact carries its current decisions instead.
// Notes on decisions are for Chen, admins and approvers only.
function filterForPerson(data, req) {
  const { Approval_Log, Stage_Log, ...rest } = data; // raw logs stay server-side; contacts carry their stage
  if (!req.access) return rest;
  const seesNotes = SEES_APPROVAL_NOTES.includes(req.access.role);
  return {
    ...rest,
    Contacts: data.Contacts.map(c => {
      let out = c;
      if (!seesNotes) {
        const Approvals = {};
        for (const [tag, a] of Object.entries(c.Approvals || {})) { const { Note, ...keep } = a; Approvals[tag] = keep; }
        out = { ...c, Approvals };
      }
      if (req.access.claims) {
        // Sharing status and my request, so the page can show Claim / Ask owner / Requested.
        const s = req.access.sharing.get(c.Contact_ID) || {};
        const mine = req.access.requests.find(r => r.contact_id === c.Contact_ID && r.requester_name === req.access.name);
        out = { ...out, Sharing: s.sharing || "ask", Blocked: Boolean(s.blocked), My_Request: mine ? mine.status : "" };
        // Closed in Supabase wins over the sheet (e.g. a stage row that hasn't been read yet).
        if (s.closed_reason) out.Stage = s.closed_reason;
        out.Closed = Boolean(s.closed_reason) || CLOSED.includes(out.Stage);
        // Claims with no outreach since claiming: days left before the 30-day release.
        if (s.claimed_at && s.owner_name && (!s.last_outreach_at || s.last_outreach_at < s.claimed_at)) {
          out.Days_Left = Math.max(0, 30 - Math.floor((Date.now() - Date.parse(s.claimed_at)) / 86400000));
        }
      }
      if (canWork(req, c.Contact_ID)) return out;
      const { Email, Phone, ...locked } = out;
      return { ...locked, Locked: true };
    }),
    // Pending "Ask owner" requests this person can decide (theirs, or all of them for admins).
    Requests: req.access.claims ? req.access.requests
      .filter(r => r.status === "pending" && (r.owner_name === req.access.name || req.access.role === "admin"))
      .map(r => ({ Id: r.id, Contact_ID: r.contact_id, From: r.requester_name, Owner: r.owner_name, Date: String(r.created_at).slice(0, 10) })) : [],
    Claims: Boolean(req.access.claims),
    Me: { email: req.access.email, name: req.access.name, role: req.access.role, canApprove: isChen(req),
      actingAs: isPodmate(req) ? actingAs(req) : undefined },
  };
}

// Real data is held in memory only and refreshed at most once a minute.
let cache = null;
async function getData() {
  if (cache && Date.now() - cache.at < source.cacheMs) return cache.data;
  const data = withStages(withApprovals(await source.read()));
  cache = { data, at: Date.now() };
  return data;
}

async function needsSignIn() {
  return Boolean(source.signedIn) && !(await source.signedIn());
}

// Turn data-source failures into short, safe messages for the browser.
function sendSourceError(res, err, fallback) {
  if (err && err.userMessage) return res.status(400).json({ error: err.userMessage }); // a rule in Supabase said no
  if (err instanceof SheetShapeError) return res.status(500).json({ error: err.message });
  if (err instanceof ConflictError) return res.status(409).json({ error: err.message });
  const msg = String((err && err.message) || "");
  if (/invalid_grant|No refresh token|invalid_token/i.test(msg) || (err && err.code === 401)) {
    if (IS_PUBLIC) {
      console.error("Google token rejected: reconnect locally and update the Render secret file.");
      return res.status(503).json({ error: "The sheet connection needs to be renewed. Please tell the admin." });
    }
    return res.status(401).json({ error: "Google sign-in expired.", signIn: "/auth/google" });
  }
  if (err && err.code === 403) {
    return res.status(403).json({ error: "This Google account can't open or edit that part of the sheet. Check sharing and protected ranges." });
  }
  console.error(fallback + ":", msg);
  return res.status(500).json({ error: fallback });
}

app.get("/api/data", async (req, res) => {
  try {
    if (await needsSignIn()) {
      if (IS_PUBLIC) return res.status(503).json({ error: "The sheet isn't connected yet. Please tell the admin." });
      return res.status(401).json({ error: "Sign in with Google to load the sheet.", signIn: "/auth/google" });
    }
    res.json({ ...filterForPerson(await getData(), req), Source: { mode: source.mode, canWrite: source.canWrite && !isChen(req) } });
    housekeeping(req); // after the response, so the page never waits on it
  } catch (err) {
    sendSourceError(res, err, "Could not load data");
  }
});

// Connecting the Google account happens on localhost only. Online, nobody can re-link the
// server to a different Google account; the saved token comes from a Render secret file.
if (source.authUrl && !IS_PUBLIC) {
  app.get("/auth/google", async (req, res) => {
    try {
      res.redirect(await source.authUrl());
    } catch (err) {
      console.error("Could not start sign-in:", err.message);
      res.status(500).send("Could not start Google sign-in. Check GOOGLE_OAUTH_CLIENT_FILE.");
    }
  });

  app.get("/oauth2callback", async (req, res) => {
    try {
      if (req.query.error) throw new Error(String(req.query.error));
      await source.handleCallback(String(req.query.code || ""), String(req.query.state || ""));
      cache = null;
      res.redirect("/");
    } catch (err) {
      console.error("Sign-in failed:", err.message);
      res.status(400).send('Google sign-in failed. <a href="/auth/google">Try again</a>.');
    }
  });
}

const profiles = createOrgProfiles({
  apiKey: process.env.OPENROUTER_API_KEY,
  cacheFile: process.env.ORG_PROFILE_CACHE_FILE,
});

// Firm profile from the web. Only works for firms that exist in the data,
// so the endpoint can't be used to send arbitrary prompts.
// Help assistant: "how do I…?" answered from docs/help-guide.md. No contact data is sent.
app.post("/api/help", aiLimit, async (req, res) => {
  if (!process.env.OPENROUTER_API_KEY) return res.status(503).json({ error: "The help assistant isn't set up here (no OpenRouter key)." });
  const raw = Array.isArray((req.body || {}).messages) ? req.body.messages : [];
  const messages = raw.slice(-8)
    .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map(m => ({ role: m.role, content: m.content.slice(0, 800) }));
  if (!messages.length || messages[messages.length - 1].role !== "user") return res.status(400).json({ error: "Ask a question." });
  try {
    const answer = await askHelp(messages, { apiKey: process.env.OPENROUTER_API_KEY, role: req.access && req.access.role });
    res.json({ answer });
  } catch (err) {
    console.error("Help assistant failed:", err.message);
    res.status(502).json({ error: "The help assistant is unavailable right now. Try again in a minute." });
  }
});

// Draft an outreach message (lib/outreachDraft.js). The contact and event are looked up here, so
// only name, title, firm and event details reach the model, never emails or notes.
app.post("/api/draft", aiLimit, async (req, res) => {
  if (!process.env.OPENROUTER_API_KEY) return res.status(503).json({ error: "Drafting isn't set up here (no OpenRouter key)." });
  const b = req.body || {};
  const purpose = ["coffee", "event", "club"].includes(b.Purpose) ? b.Purpose : "coffee";
  try {
    const data = filterForPerson(await getData(), req);
    const c = data.Contacts.find(x => x.Contact_ID === clean(b.Contact_ID, 20));
    if (!c) return res.status(400).json({ error: "Unknown contact." });
    if (c.Blocked) return res.status(403).json({ error: "The Chen Institute asked us not to contact this person." });
    if (c.Closed) return res.status(403).json({ error: "This contact is closed. Ask an admin to reopen it first." });
    let event = null;
    if (purpose === "event") {
      const e = (data.Events || []).find(x => x.Event_Name === clean(b.Event_Name, 200));
      if (!e) return res.status(400).json({ error: "Pick an event." });
      event = { name: e.Event_Name, date: e.Date, type: e.Event_Type };
    }
    const draft = await draftOutreach({
      contact: { name: c.Name, title: c.Title, firm: c.Organization, alum: /^yes$/i.test(c.Stern_Alum || "") },
      event, purpose, channel: b.Channel === "LinkedIn" ? "LinkedIn" : "Email",
      why: clean(b.Why, 400), topics: clean(b.Topics, 600), aboutMe: clean(b.AboutMe, 300),
      sender: (req.access && req.access.name) || clean(b.Sender, 80),
    }, { apiKey: process.env.OPENROUTER_API_KEY });
    res.json(draft);
  } catch (err) {
    console.error("Draft failed:", err.message);
    res.status(502).json({ error: "Couldn't draft right now. Try again in a minute." });
  }
});

app.get("/api/org-profile", aiLimit, async (req, res) => {
  if (!profiles.enabled) return res.status(503).json({ error: "Add OPENROUTER_API_KEY to .env to look up firms." });
  try {
    const name = String(req.query.name || "");
    const org = (await getData()).Organizations.find(o => o.Org_Name === name);
    if (!org) return res.status(404).json({ error: "Unknown firm" });
    res.json(await profiles.get(org));
  } catch (err) {
    console.error("Firm profile failed:", err.message);
    res.status(502).json({ error: "Could not look up this firm right now." });
  }
});

function clean(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

// Writes go one at a time so two quick submits can't land in the same row.
let writeQueue = Promise.resolve();

app.post("/api/outreach", (req, res) => {
  if (!source.canWrite) {
    return res.status(403).json({ error: "Logging is off while reading the Excel copy." });
  }
  const body = req.body || {};
  const row = {
    Date: clean(body.Date, 10),
    Contact_ID: clean(body.Contact_ID, 20),
    Channel: clean(body.Channel, 40),
    Owner: clean(body.Owner, 80),
    Summary: clean(body.Summary, 500),
  };

  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.Date) || isNaN(Date.parse(row.Date))) {
    return res.status(400).json({ error: "Date must be YYYY-MM-DD" });
  }
  // Signed-in board members log as themselves, whatever the page sent.
  if (INVITE_ONLY) row.Owner = req.access.name;
  if (!row.Owner) return res.status(400).json({ error: "Owner is required" });
  if (!row.Summary) return res.status(400).json({ error: "Summary is required" });

  writeQueue = writeQueue.then(async () => {
    try {
      if (await needsSignIn()) {
        return res.status(401).json({ error: "Sign in with Google first.", signIn: "/auth/google" });
      }
      const data = await getData();
      if (!data.Channels.includes(row.Channel)) return res.status(400).json({ error: "Pick a channel" });
      const contact = data.Contacts.find(c => c.Contact_ID === row.Contact_ID);
      if (!contact) return res.status(400).json({ error: "Unknown contact" });
      if (!canWork(req, contact.Contact_ID)) return forbidden(res);
      await source.appendOutreach(row, contact);
      // Funnel: first outreach moves Unclaimed/Claimed to Contacted. A claim with outreach never expires.
      if (["Unclaimed", "Claimed"].includes(contact.Stage)) {
        await logStage(contact, "Contacted", row.Owner, "Outreach logged").catch(err => console.error("Stage log failed:", err.message));
      }
      if (req.access && req.access.claims) {
        await access.rpc(req.access.token, "touch_contact", { cid: contact.Contact_ID }).catch(err => console.error("touch_contact failed:", err.message));
      }
      cache = null;
      res.status(201).json(row);
    } catch (err) {
      sendSourceError(res, err, "Could not save outreach");
    }
  });
});

// Assign a board member (or nobody) as Owner of a contact or firm.
app.post("/api/assign", (req, res) => {
  if (!source.canWrite) return res.status(403).json({ error: "Assigning is off while reading the Excel copy." });
  const body = req.body || {};
  const kind = body.kind === "firm" ? "firm" : body.kind === "contact" ? "contact" : "";
  const key = clean(body.key, 200);
  const owner = clean(body.owner, 80);
  // What the page showed before the change, so we don't overwrite an edit made in the sheet.
  const expected = typeof body.expected === "string" ? body.expected.trim() : undefined;
  if (!kind || !key) return res.status(400).json({ error: "Invalid request" });

  writeQueue = writeQueue.then(async () => {
    try {
      if (await needsSignIn()) return res.status(401).json({ error: "Sign in with Google first.", signIn: "/auth/google" });
      const data = await getData();
      const claims = kind === "contact" && req.access && req.access.claims; // migrations/005 is in
      const selfClaim = claims && owner && owner === req.access.name;
      if (owner && !selfClaim && data.Owners.length && !data.Owners.includes(owner)) {
        return res.status(400).json({ error: "Pick someone from the team list" });
      }
      const record = kind === "firm"
        ? data.Organizations.find(o => o.Org_Name === key)
        : data.Contacts.find(c => c.Contact_ID === key);
      if (!record) return res.status(400).json({ error: "Unknown record" });
      if (kind === "contact" && !claims && !canWork(req, record.Contact_ID)) return forbidden(res);
      // Contacts with claims on: Supabase decides first (it checks the rules and the 30-claim cap),
      // then the sheet. If the sheet write fails, the Supabase change is undone.
      let undo = null;
      if (claims) {
        const before = record.Owner || "";
        const t = req.access.token;
        if (selfClaim && !before) {
          await access.rpc(t, "claim_contact", { cid: key });
          undo = () => access.rpc(t, "release_contact", { cid: key });
        } else if (!owner && before === req.access.name) {
          await access.rpc(t, "release_contact", { cid: key });
          undo = () => access.rpc(t, "claim_contact", { cid: key });
        } else if (req.access.role === "admin") {
          await access.rpc(t, "admin_set_owner", { cid: key, new_owner: owner || null });
          undo = () => access.rpc(t, "admin_set_owner", { cid: key, new_owner: before || null });
        } else {
          return res.status(403).json({ error: before ? `${before} owns this contact. Only they or an admin can change it.` : "You can only claim contacts for yourself." });
        }
      }
      const ids = [key, ...(record.Alt_IDs || [])]; // duplicate rows of the same person
      let previous;
      try {
        previous = await source.setOwner(kind, key, owner, expected, ids);
      } catch (err) {
        if (undo) await undo().catch(e => console.error("Could not undo owner change in Supabase:", e.message));
        throw err;
      }
      if (kind === "contact" && owner !== (previous || "")) {
        const by = (req.access && req.access.name) || owner || "admin";
        await logStage(record, owner ? "Claimed" : "Unclaimed", by, owner ? `Owner: ${owner}` : "Released")
          .catch(err => console.error("Stage log failed:", err.message));
      }
      cache = null;
      res.json({ kind, key, owner, previous });
    } catch (err) {
      sendSourceError(res, err, "Could not save the assignment");
    }
  });
});

// Record that a board member knows a contact. Several people can know the same contact.
app.post("/api/relationship", (req, res) => {
  if (!source.canWrite) return res.status(403).json({ error: "Editing is off while reading the Excel copy." });
  const body = req.body || {};
  const rel = {
    Date: new Date().toLocaleDateString("en-CA"),
    Contact_ID: clean(body.Contact_ID, 20),
    Team_Member: clean(body.Team_Member, 80),
    Relationship: clean(body.Relationship, 40),
    Note: clean(body.Note, 200),
  };
  if (!rel.Team_Member) return res.status(400).json({ error: "Who knows them?" });

  writeQueue = writeQueue.then(async () => {
    try {
      if (await needsSignIn()) return res.status(401).json({ error: "Sign in with Google first.", signIn: "/auth/google" });
      const data = await getData();
      if (!data.Relationship_Types.includes(rel.Relationship)) return res.status(400).json({ error: "Pick a relationship type" });
      const contact = data.Contacts.find(c => c.Contact_ID === rel.Contact_ID);
      if (!contact) return res.status(400).json({ error: "Unknown contact" });
      if (!canWork(req, contact.Contact_ID)) return forbidden(res);
      await source.addRelationship(rel, contact);
      cache = null;
      res.status(201).json(rel);
    } catch (err) {
      sendSourceError(res, err, "Could not save the relationship");
    }
  });
});

// ---------- Tasks: assigned to-dos that become an outreach log entry when done ----------
const crypto = require("crypto");
const today = () => new Date().toLocaleDateString("en-CA");
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));

// Run a sheet write after earlier ones, with the usual sign-in check and error handling.
function queued(res, fallback, work) {
  writeQueue = writeQueue.then(async () => {
    try {
      if (await needsSignIn()) return res.status(401).json({ error: "Sign in with Google first.", signIn: "/auth/google" });
      await work(await getData());
    } catch (err) {
      sendSourceError(res, err, fallback);
    }
  });
}

function checkAssignee(data, name) {
  return name && (!data.Owners.length || data.Owners.includes(name));
}

// One task, or one per person when the request lists several contacts (e.g. a whole panel).
app.post("/api/tasks", (req, res) => {
  if (!source.canWrite) return res.status(403).json({ error: "Tasks are off while reading the Excel copy." });
  const body = req.body || {};
  const base = {
    Task: clean(body.Task, 300),
    Assigned_To: clean(body.Assigned_To, 80),
    Due: clean(body.Due, 10),
    Org_Name: clean(body.Org_Name, 200),
    Event_Name: clean(body.Event_Name, 200),
  };
  const ids = (Array.isArray(body.Contact_IDs) ? body.Contact_IDs : [body.Contact_ID])
    .map(id => clean(id, 20)).filter(Boolean).slice(0, 100);
  if (!base.Task) return res.status(400).json({ error: "Say what needs doing" });
  if (base.Due && !isDate(base.Due)) return res.status(400).json({ error: "Due date must be YYYY-MM-DD" });

  queued(res, "Could not save the task", async data => {
    if (!checkAssignee(data, base.Assigned_To)) return res.status(400).json({ error: "Assign it to someone on the team" });
    if (base.Org_Name && !data.Organizations.some(o => o.Org_Name === base.Org_Name)) return res.status(400).json({ error: "Unknown firm" });
    const contacts = ids.map(id => data.Contacts.find(c => c.Contact_ID === id || (c.Alt_IDs || []).includes(id)));
    if (contacts.some(c => !c)) return res.status(400).json({ error: "Unknown contact" });
    if (contacts.some(c => !canWork(req, c.Contact_ID))) return forbidden(res);
    const people = contacts.length ? contacts : [null];
    const tasks = people.map(c => ({
      ...base,
      Task_ID: "T" + crypto.randomBytes(4).toString("hex"),
      Created: today(),
      Contact_ID: c ? c.Contact_ID : "",
      Contact: c ? c.Name : "",
      Org_Name: base.Org_Name || (c ? c.Organization : ""),
      Status: "Open",
      Done_Date: "",
      Done_Note: "",
    }));
    await source.addTasks(tasks);
    cache = null;
    res.status(201).json(tasks.map(({ Contact, ...t }) => t));
  });
});

app.post("/api/tasks/assign", (req, res) => {
  if (!source.canWrite) return res.status(403).json({ error: "Tasks are off while reading the Excel copy." });
  const body = req.body || {};
  const id = clean(body.Task_ID, 20), to = clean(body.Assigned_To, 80);
  const expected = typeof body.expected === "string" ? body.expected.trim() : undefined;
  queued(res, "Could not reassign the task", async data => {
    if (!checkAssignee(data, to)) return res.status(400).json({ error: "Assign it to someone on the team" });
    await source.updateTask(id, { Assigned_To: to }, cur => {
      if (expected !== undefined && cur.Assigned_To !== expected) {
        throw new ConflictError(`This task was reassigned to "${cur.Assigned_To || "nobody"}" in the sheet. Refresh and try again.`);
      }
    });
    cache = null;
    res.json({ Task_ID: id, Assigned_To: to });
  });
});

// Check a task off: mark it Done and, if it's about a person, log the outreach too.
app.post("/api/tasks/done", (req, res) => {
  if (!source.canWrite) return res.status(403).json({ error: "Tasks are off while reading the Excel copy." });
  const body = req.body || {};
  const id = clean(body.Task_ID, 20);
  const note = clean(body.Note, 300);
  const channel = clean(body.Channel, 40);
  const doneBy = INVITE_ONLY ? req.access.name : clean(body.Done_By, 80);
  queued(res, "Could not complete the task", async data => {
    const task = data.Tasks.find(t => t.Task_ID === id);
    if (!task) return res.status(400).json({ error: "Unknown task" });
    if (task.Status === "Done") return res.status(409).json({ error: "Already done. Refresh the page." });
    const contact = task.Contact_ID && data.Contacts.find(c => c.Contact_ID === task.Contact_ID);
    if (contact && !canWork(req, contact.Contact_ID)) return forbidden(res);
    if (contact && !data.Channels.includes(channel)) return res.status(400).json({ error: "Pick how you reached out" });

    // Log first: if marking done then fails, the task stays open and visible
    // rather than leaving a "done" task with no record of the outreach.
    let logged = null;
    if (contact) {
      logged = {
        Date: today(),
        Contact_ID: contact.Contact_ID,
        Channel: channel,
        Owner: doneBy || task.Assigned_To || "",
        Summary: (note ? `${task.Task}: ${note}` : task.Task).slice(0, 500),
      };
      await source.appendOutreach(logged, contact);
    }
    await source.updateTask(id, { Status: "Done", Done_Date: today(), Done_Note: note }, cur => {
      if (/^done$/i.test(cur.Status)) throw new ConflictError("Someone already checked this off. Refresh the page.");
    });
    cache = null;
    res.json({ Task_ID: id, Status: "Done", Done_Date: today(), Done_Note: note, logged });
  });
});

// ---------- Funnel stages, closing, the 30-day release and notification emails ----------
function logStage(contact, stage, by, note) {
  const now = new Date();
  return source.addStages([{
    Date: now.toLocaleDateString("en-CA"), Time: now.toTimeString().slice(0, 5),
    Contact_ID: contact.Contact_ID, Contact: contact.Name, Stage: stage, Set_By: by || "", Note: note || "",
  }]);
}

// The board site's own address, for links in emails.
const siteUrl = req => process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`;

// Send an email from the connected Google account. Never fails the request: a missing gmail.send
// permission or a bad address is logged, and the in-app notice still works.
async function notify(to, subject, text) {
  if (!to || !source.sendMail) return;
  try {
    await source.sendMail({ to, subject, text });
  } catch (err) {
    console.error(`Email to ${to.replace(/^(.).*@/, "$1…@")} failed:`, err.message);
  }
}

// Owner (or admin) moves a contact along the funnel. Closing (No response / Not interested) also
// releases it; with claims on, Supabase marks it closed so nobody can claim it until an admin reopens.
app.post("/api/stage", (req, res) => {
  if (!source.canWrite) return res.status(403).json({ error: "Editing is off while reading the Excel copy." });
  const body = req.body || {};
  const id = clean(body.Contact_ID, 20);
  const stage = SETTABLE.includes(body.Stage) ? body.Stage : "";
  const note = clean(body.Note, 200);
  if (!id || !stage) return res.status(400).json({ error: "Pick a stage." });
  queued(res, "Could not save the stage", async data => {
    const c = data.Contacts.find(x => x.Contact_ID === id);
    if (!c) return res.status(400).json({ error: "Unknown contact." });
    const me = req.access ? req.access.name : "";
    const isAdminReq = !req.access || req.access.role === "admin";
    if (!isAdminReq && (!c.Owner || c.Owner !== me)) {
      return res.status(403).json({ error: c.Owner ? `Only ${c.Owner} or an admin can change this contact's stage.` : "Claim this contact first." });
    }
    const by = me || "admin";
    if (CLOSED.includes(stage)) {
      if (req.access && req.access.claims) await access.rpc(req.access.token, "close_contact", { cid: id, reason: stage });
      if (c.Owner) await source.setOwner("contact", id, "", c.Owner, [id, ...(c.Alt_IDs || [])]);
    }
    await logStage(c, stage, by, note);
    cache = null;
    res.json({ Contact_ID: id, Stage: stage, released: CLOSED.includes(stage) });
  });
});

// Add a firm and/or contacts from the guided "Add firm or contact" window. Any board member can.
// Duplicates are checked against a fresh read of the sheet inside the write queue (lib/records.js):
// an exact firm match is refused, a similar one needs confirmSimilar, and a contact with the same
// email anywhere, or the same name at the same firm, is refused. New contacts start unowned.
app.post("/api/records", (req, res) => {
  if (!source.canWrite || !source.addRecords) return res.status(403).json({ error: "Adding is off while reading the Excel copy." });
  const body = req.body || {};
  const by = (req.access && req.access.name) || clean(body.By, 80) || "SRECRM";
  const stamp = `Added in SRECRM by ${by} on ${today()}`;
  const org = body.Org ? {
    Org_Name: clean(body.Org.Org_Name, 120),
    Type: clean(body.Org.Type, 60),
    Website: clean(body.Org.Website, 200),
    Sponsor_Status: "Prospect",
    Notes: stamp,
  } : null;
  if (org && org.Org_Name.length < 2) return res.status(400).json({ error: "Type the firm's name." });
  if (org && org.Website && !/^(https?:\/\/)?[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(org.Website)) return res.status(400).json({ error: "That website doesn't look right." });
  const firmName = org ? "" : clean(body.Firm, 120);
  if (!org && !firmName) return res.status(400).json({ error: "Pick a firm, or add a new one." });
  const list = Array.isArray(body.Contacts) ? body.Contacts.slice(0, 10) : [];
  const contacts = [];
  for (const c of list) {
    const row = {
      First_Name: clean(c.First_Name, 60), Last_Name: clean(c.Last_Name, 60), Title: clean(c.Title, 120),
      Email: clean(c.Email, 120).toLowerCase(), LinkedIn: clean(c.LinkedIn, 200),
      Stern_Alum: c.Stern_Alum ? "Yes" : "", Source: stamp,
    };
    if (!row.First_Name && !row.Last_Name && !row.Title && !row.Email) continue; // blank row in the form
    if (!row.First_Name || !row.Last_Name) return res.status(400).json({ error: "Each person needs a first and last name." });
    if (row.Email && !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(row.Email)) return res.status(400).json({ error: `${row.First_Name}'s email doesn't look right.` });
    if (row.LinkedIn && !/^(https?:\/\/)?([\w-]+\.)?linkedin\.com\//i.test(row.LinkedIn)) return res.status(400).json({ error: `${row.First_Name}'s LinkedIn should be a linkedin.com link.` });
    contacts.push(row);
  }
  if (!org && !contacts.length) return res.status(400).json({ error: "Add at least one person." });
  queued(res, "Could not add to the sheet", async () => {
    const result = await source.addRecords((firms, people) =>
      planRecords({ org, firmName, contacts, confirmSimilar: Boolean(body.ConfirmSimilar) }, firms, people));
    if (result.error) return res.status(409).json({ error: result.error, similar: result.similar || [], existing: result.existing || "" });
    cache = null;
    res.status(201).json({ Firm: result.firm, NewFirm: Boolean(result.newOrg), Contacts: result.contacts.map(c => ({ Contact_ID: c.Contact_ID, Name: `${c.First_Name} ${c.Last_Name}` })) });
  });
});

// Admin reopens a closed contact so it can be claimed again.
app.post("/api/reopen", (req, res) => {
  if (req.access && req.access.role !== "admin") return res.status(403).json({ error: "Only admins can reopen a closed contact." });
  if (!source.canWrite) return res.status(403).json({ error: "Editing is off while reading the Excel copy." });
  const id = clean((req.body || {}).Contact_ID, 20);
  queued(res, "Could not reopen the contact", async data => {
    const c = data.Contacts.find(x => x.Contact_ID === id);
    if (!c) return res.status(400).json({ error: "Unknown contact." });
    if (req.access && req.access.claims) await access.rpc(req.access.token, "reopen_contact", { cid: id });
    await logStage(c, "Unclaimed", (req.access && req.access.name) || "admin", "Reopened");
    cache = null;
    res.json({ Contact_ID: id, Stage: "Unclaimed" });
  });
});

// The daily check, run when someone opens the app (at most every 10 minutes server-wide):
// release claims with no outreach after 30 days, and remind owners from day 23. The database
// decides who's due and marks it in the same step, so nothing is released or emailed twice.
let lastHousekeeping = 0;
function housekeeping(req) {
  if (!req.access || !req.access.claims || Date.now() - lastHousekeeping < 10 * 60 * 1000) return;
  lastHousekeeping = Date.now();
  const token = req.access.token;
  const link = siteUrl(req);
  (async () => {
    const released = await access.rpc(token, "release_stale_claims", {}).catch(err => { console.error("Release check failed:", err.message); return []; });
    const reminders = await access.rpc(token, "claim_reminders", {}).catch(err => { console.error("Reminder check failed:", err.message); return []; });
    if (!(released || []).length && !(reminders || []).length) return;
    const data = await getData();
    const nameOf = id => (data.Contacts.find(c => c.Contact_ID === id) || {}).Name || id;
    for (const r of released || []) {
      const c = data.Contacts.find(x => x.Contact_ID === r.contact_id);
      writeQueue = writeQueue.then(async () => {
        try {
          if (c && c.Owner === r.owner_name) await source.setOwner("contact", c.Contact_ID, "", r.owner_name, [c.Contact_ID, ...(c.Alt_IDs || [])]);
          if (c) await logStage(c, "Unclaimed", "SRECRM", "Released after 30 days with no outreach");
          cache = null;
        } catch (err) { console.error("Sheet release failed:", err.message); }
      });
      await notify(r.owner_email, `SRECRM: ${nameOf(r.contact_id)} was released`,
        `Hi ${r.owner_name},\n\nYour claim on ${nameOf(r.contact_id)} was released because no outreach was logged within 30 days. Anyone on the board can claim them now.\n\n${link}\n`);
    }
    for (const r of reminders || []) {
      await notify(r.owner_email, `SRECRM: your claim on ${nameOf(r.contact_id)} expires in ${r.days_left} days`,
        `Hi ${r.owner_name},\n\nYou claimed ${nameOf(r.contact_id)} but haven't logged any outreach yet. Reach out and log it in SRECRM within ${r.days_left} days, or the contact goes back to the board.\n\n${link}\n`);
    }
  })().catch(err => console.error("Housekeeping failed:", err.message));
}

// ---------- Admin cleanup: delete an outreach entry ----------
// Admins only. The row is copied to Outreach_Deleted (so it can be put back), then cleared in
// Outreach_Log. Localhost without sign-in counts as admin, like every other route there.
app.post("/api/outreach/delete", (req, res) => {
  if (req.access && req.access.role !== "admin") return res.status(403).json({ error: "Only admins can delete outreach." });
  if (!source.canWrite || !source.deleteOutreach) return res.status(403).json({ error: "Deleting is off while reading the Excel copy." });
  const body = req.body || {};
  const row = Number(body.Row);
  if (!Number.isInteger(row) || row < 0) return res.status(400).json({ error: "Unknown outreach entry." });
  queued(res, "Could not delete the outreach", async data => {
    const entry = data.Outreach_Log.find(o => o.Row === row);
    if (!entry || entry.Contact_ID !== clean(body.Contact_ID, 20) || entry.Summary !== String(body.Summary || "").trim()) {
      return res.status(409).json({ error: "That entry changed in the sheet. Refresh and try again." });
    }
    const by = (req.access && (req.access.name || req.access.email)) || "admin (localhost)";
    await source.deleteOutreach(row, by, cur => {
      if (String(cur.Summary || "").trim() !== entry.Summary || String(cur.Owner || "").trim() !== entry.Owner) {
        throw new ConflictError("That row changed in the sheet. Refresh and try again.");
      }
    });
    cache = null;
    res.json({ deleted: true, Row: row });
  });
});

// ---------- Sharing and "Ask owner" (migrations/005) ----------
// These change access facts only (Supabase), never the sheet. The database functions check who may
// do what; their messages come back to the person as is.
function claimsRoute(handler) {
  return async (req, res) => {
    if (!req.access || !req.access.claims) return res.status(409).json({ error: "Sharing isn't switched on yet (database update pending)." });
    try {
      await handler(req, res, req.access.token);
    } catch (err) {
      if (res.headersSent) return console.error("After-response step failed:", err.message); // e.g. the email
      if (err.userMessage) return res.status(400).json({ error: err.userMessage });
      console.error("Sharing action failed:", err.message);
      res.status(503).json({ error: "Could not save that right now. Try again in a minute." });
    }
  };
}
const SHARING = ["free", "ask", "dnc"];

app.post("/api/sharing", claimsRoute(async (req, res, token) => {
  const id = clean((req.body || {}).Contact_ID, 20);
  const value = SHARING.includes((req.body || {}).Sharing) ? req.body.Sharing : "";
  if (!id || !value) return res.status(400).json({ error: "Pick Free to Connect, Ask Owner First or Do Not Contact." });
  await access.rpc(token, "set_sharing", { cid: id, value });
  res.json({ Contact_ID: id, Sharing: value });
}));

app.post("/api/request-access", claimsRoute(async (req, res, token) => {
  const id = clean((req.body || {}).Contact_ID, 20);
  if (!id) return res.status(400).json({ error: "Pick a contact." });
  const owner = await access.rpc(token, "request_access", { cid: id });
  res.status(201).json({ Contact_ID: id, Owner: owner });
  // Tell the owner by email (after responding; a failed email never blocks the request).
  const email = await access.rpc(token, "owner_email", { cid: id }).catch(() => null);
  const c = (await getData()).Contacts.find(x => x.Contact_ID === id);
  await notify(email, `SRECRM: ${req.access.name} asked to reach ${c ? c.Name : "one of your contacts"}`,
    `Hi ${owner},\n\n${req.access.name} would like to reach out to ${c ? c.Name : "one of your contacts"}${c && c.Organization ? ` (${c.Organization})` : ""}.\nApprove or decline on the SRECRM Home page:\n\n${siteUrl(req)}\n`);
}));

app.post("/api/requests/decide", claimsRoute(async (req, res, token) => {
  const id = Number((req.body || {}).Id);
  const approve = (req.body || {}).Approve === true;
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Unknown request." });
  const requesterEmail = await access.rpc(token, "decide_request", { request_id: id, approve });
  res.json({ Id: id, Approved: approve });
  const r = req.access.requests.find(x => x.id === id);
  const c = r && (await getData()).Contacts.find(x => x.Contact_ID === r.contact_id);
  const who = c ? c.Name : "the contact you asked about";
  await notify(typeof requesterEmail === "string" ? requesterEmail : "", `SRECRM: ${req.access.name} ${approve ? "approved" : "declined"} your request for ${who}`,
    approve
      ? `Good news: ${req.access.name} approved your request. ${who}'s email now shows on their SRECRM page. Remember to log your outreach.\n\n${siteUrl(req)}\n`
      : `${req.access.name} would rather handle ${who} for now. Try "Where do I start?" in SRECRM for other people to reach.\n\n${siteUrl(req)}\n`);
}));

// ---------- Chen Institute approvals ----------
// One decision (Yes/No) on one tag for one or many contacts. Each contact gets its own Approval_Log row.
// An Outreach decision also updates Supabase right away, so board members' email access follows it.
app.post("/api/approvals", (req, res) => {
  if (!isChen(req)) return res.status(403).json({ error: "Only Chen Institute accounts can approve contacts." });
  if (!source.canWrite) return res.status(403).json({ error: "Approvals are off while reading the Excel copy." });
  const body = req.body || {};
  const tag = TAGS.includes(body.Tag) ? body.Tag : "";
  const decision = DECISIONS.includes(body.Decision) ? body.Decision : "";
  const note = clean(body.Note, 300);
  const ids = [...new Set((Array.isArray(body.Contact_IDs) ? body.Contact_IDs : []).map(id => clean(id, 20)).filter(Boolean))];
  if (!tag || !decision) return res.status(400).json({ error: "Pick Outreach or Sponsorship, and Yes or No." });
  if (!ids.length) return res.status(400).json({ error: "Pick at least one contact." });
  if (ids.length > 200) return res.status(400).json({ error: "Up to 200 contacts at a time." });

  queued(res, "Could not save the approval", async data => {
    const contacts = ids.map(id => data.Contacts.find(c => c.Contact_ID === id));
    if (contacts.some(c => !c)) return res.status(400).json({ error: "Unknown contact. Refresh the page." });
    const now = new Date();
    const rows = contacts.map(c => ({
      Date: now.toLocaleDateString("en-CA"),
      Time: now.toTimeString().slice(0, 5),
      Contact_ID: c.Contact_ID,
      Contact: c.Name,
      Tag: tag,
      Decision: decision,
      Note: note,
      Decided_By: req.access.name || req.access.email,
    }));
    // The sheet is the record, so it's written first. If Supabase then fails, say so plainly.
    await source.addApprovals(rows);
    cache = null;
    let warning = "";
    if (tag === "Outreach") {
      try {
        await access.setApproval(req.access.token, contacts.map(c => c.Contact_ID), decision);
      } catch (err) {
        console.error("Approval saved to the sheet, but Supabase update failed:", err.message);
        warning = "Saved, but email access didn't update yet. Tell an admin.";
      }
    }
    res.status(201).json({ saved: rows.length, tag, decision, warning });
  });
});

// Who may change or delete the note on a decision: admins, any note; Chen reviewers, their own.
// (Localhost without sign-in: everyone, as with every other route there.)
function canEditApprovalNote(req, a) {
  if (!req.access) return true;
  if (req.access.role === "admin") return true;
  return isChen(req) && Boolean(a.By) && a.By === (req.access.name || req.access.email);
}

// Change or clear (Note "") the note on a contact's current decision for one tag.
// Only the Note cell changes: the decision, date and reviewer stay as they were.
app.post("/api/approvals/note", (req, res) => {
  if (!source.canWrite) return res.status(403).json({ error: "Editing is off while reading the Excel copy." });
  const body = req.body || {};
  const id = clean(body.Contact_ID, 20);
  const tag = TAGS.includes(body.Tag) ? body.Tag : "";
  const note = clean(body.Note, 300);
  if (!id || !tag) return res.status(400).json({ error: "Pick a contact and Outreach or Sponsorship." });

  queued(res, "Could not save the note", async data => {
    const c = data.Contacts.find(x => x.Contact_ID === id);
    const a = c && c.Approvals && c.Approvals[tag];
    if (!a || a.From !== "app" || !a.Row) return res.status(404).json({ error: "There's no note on that decision. Refresh the page." });
    if (!canEditApprovalNote(req, a)) {
      return res.status(403).json({ error: "Only an admin, or the reviewer who wrote this note, can change it." });
    }
    await source.updateApprovalNote(a.Row, note, cur => {
      if (cur.Tag !== tag || cur.Decided_By !== a.By || (cur.Note || "") !== (a.Note || "")) {
        throw new ConflictError("That decision changed in the sheet. Refresh and try again.");
      }
    });
    cache = null;
    res.json({ Contact_ID: id, Tag: tag, Note: note });
  });
});

// Return short JSON errors (e.g. malformed request body) instead of a stack trace.
app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ error: err.status === 400 ? "Invalid request" : "Server error" });
});

app.listen(PORT, HOST, () => {
  console.log(`SRECRM running on ${HOST}:${PORT} (data: ${source.mode}, sign-in: ${access.enabled ? "Supabase" : "off"})`);
});
