// Who is signed in and which contacts they may work, decided by Supabase Row Level Security.
// Every Supabase call here uses the PERSON'S OWN login token with the publishable key, so Postgres
// applies the RLS policies in migrations/001_access.sql. Never use the secret key here: it skips RLS.
// googleDomain (e.g. "nyu.edu,stern.nyu.edu"): when set, only sessions from Google sign-in with an
// email at one of those domains get in. A password or invite-link session is turned away even if
// the account exists.
function createAccess({ url, publishableKey, googleDomain = "" }) {
  const enabled = Boolean(url && publishableKey);
  const domains = String(googleDomain).split(",").map(d => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
  const domain = domains.map(d => "@" + d).join(" or "); // for messages, e.g. "@nyu.edu or @stern.nyu.edu"

  // How this session signed in, from the token's `amr` claim (e.g. [{method:"oauth"}]).
  // Read only after Supabase has accepted the token, so the claim can be trusted.
  function signInMethods(token) {
    try {
      const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
      return (payload.amr || []).map(a => (typeof a === "string" ? a : a && a.method));
    } catch { return []; }
  }

  // Why a valid session isn't good enough under the Google rule, or "" if it is.
  function googleProblem(user, token) {
    if (!domain) return "";
    const email = String(user.email || "").toLowerCase();
    const viaGoogle = signInMethods(token).includes("oauth")
      && (user.identities || []).some(i => i.provider === "google" && String((i.identity_data || {}).email || "").toLowerCase() === email);
    if (!viaGoogle) return "google";
    if (!domains.some(d => email.endsWith("@" + d)) || !user.email_confirmed_at) return "domain";
    return "";
  }

  async function call(path, token) {
    const res = await fetch(url.replace(/\/$/, "") + path, {
      headers: { apikey: publishableKey, Authorization: `Bearer ${token}` },
    });
    // An invalid or expired login token means "not signed in". Any other failure (e.g. a missing
    // grant) is a setup error and must fail loudly, not quietly show nobody any contacts.
    if (path.startsWith("/auth/") && (res.status === 401 || res.status === 403)) return null;
    if (!res.ok) throw new Error(`Supabase ${path.split("?")[0]} returned ${res.status}`);
    return res.json();
  }

  // Returns { userId, email, name, role, allowed:Set<contact_id> }, or null if the token is missing or invalid.
  async function forToken(token) {
    if (!token) return null;
    const user = await call("/auth/v1/user", token); // Supabase checks the token's signature and expiry
    if (!user || !user.id) return null;
    const problem = googleProblem(user, token);
    if (problem) return { denied: problem, email: user.email || "" };
    // Claims and sharing (migrations/005). Until that migration runs, these calls fail and the app
    // works as before (claims = plain sheet assignments), so code and SQL can ship in either order.
    const optional = p => p.catch(() => null);
    const [members, rows, overview, requests] = await Promise.all([
      call(`/rest/v1/members?select=full_name,role&user_id=eq.${encodeURIComponent(user.id)}`, token),
      call("/rest/v1/contact_access?select=contact_id", token),
      optional(call("/rest/v1/rpc/sharing_overview", token)),
      optional(call("/rest/v1/access_requests?select=id,contact_id,requester_name,owner_name,status,created_at&order=created_at.desc&limit=500", token)),
    ]);
    const me = (members && members[0]) || {};
    return {
      userId: user.id,
      email: user.email || "",
      name: me.full_name || "",
      role: me.role || "member",
      allowed: new Set((rows || []).map(r => r.contact_id)),
      claims: Array.isArray(overview), // migration 005 is in
      sharing: new Map((overview || []).map(r => [r.contact_id, r])),
      requests: requests || [],
      token,
    };
  }

  // Call one of the database functions from migrations/005 as the signed-in person.
  // The function checks the rules; its error message is shown to the person as is.
  async function rpc(token, fn, args) {
    const res = await fetch(`${url.replace(/\/$/, "")}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { apikey: publishableKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok) {
      const err = new Error((json && json.message) || `Supabase ${fn} returned ${res.status}`);
      err.userMessage = res.status === 400 && json && json.code === "P0001" ? json.message : "";
      throw err;
    }
    return json;
  }

  // A Chen Institute member's outreach decision, so email access changes right away.
  // Runs as that person: RLS (migrations/003) lets only role 'chen' change the approval column.
  // Update the rows that exist, then insert the rest (no upsert: that would need UPDATE on contact_id).
  async function setApproval(token, contactIds, value) {
    const base = url.replace(/\/$/, "") + "/rest/v1/contact_access";
    const headers = { apikey: publishableKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json", Prefer: "return=representation" };
    const list = contactIds.map(id => `"${String(id).replace(/["\\]/g, "")}"`).join(",");
    const upd = await fetch(`${base}?contact_id=in.(${encodeURIComponent(list)})&select=contact_id`, {
      method: "PATCH", headers, body: JSON.stringify({ approval: value }),
    });
    if (!upd.ok) throw new Error(`Supabase approval update returned ${upd.status}`);
    const done = new Set((await upd.json()).map(r => r.contact_id));
    const missing = contactIds.filter(id => !done.has(id));
    if (!missing.length) return;
    const ins = await fetch(base + "?select=contact_id", {
      method: "POST", headers, body: JSON.stringify(missing.map(id => ({ contact_id: id, approval: value }))),
    });
    if (!ins.ok) throw new Error(`Supabase approval insert returned ${ins.status}`);
  }

  // googleHd: Google's account-picker hint takes one domain, so it's only set when there is one.
  return { enabled, googleDomain: domain, googleHd: domains.length === 1 ? domains[0] : "", forToken, setApproval, googleProblem, rpc };
}

module.exports = { createAccess };
