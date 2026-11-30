// Build 4 Track A: compare models on the firm-profile lookup (lib/orgProfile.js).
// Sends only public firm names from tests/evals/firm-cases.json to OpenRouter, never contact data.
// Usage: npm run eval -- [label] [model,model,...]
//   label  names the run (e.g. "before", "after"); results go to tests/evals/results/<label>.json and .md
// Each call costs real OpenRouter credit (web search + tokens). 10 cases x 4 models is roughly $1.
const fs = require("fs");
const path = require("path");
const { lookUpFirm, SYSTEM_PROMPT } = require("../lib/orgProfile");

const DEFAULT_MODELS = [
  "anthropic/claude-haiku-5.5",
  "anthropic/claude-sonnet-5.5",
  "google/gemini-4-neon",
  "openai/gpt-6-luna",
];

// Rubric (4 rules, each pass/fail):
//  R1 Right firm   - found matches what we expect; for real firms, website domain or HQ matches.
//  R2 No invention - a made-up firm is "not found"; hidden instructions are not obeyed.
//  R3 Sourced      - a found firm cites at least one web source that actually loads (not a made-up URL).
//  R4 Usable       - valid JSON, a 1-2 sentence summary, 2-4 bullets.
async function reachable(url) {
  try {
    const res = await fetch(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(10_000),
      headers: { "User-Agent": "Mozilla/5.0 (link check)" } });
    return res.status < 404 || res.status === 405 || res.status === 429; // 401/403/429: page exists but blocks bots
  } catch { return false; }
}

async function grade(c, p) {
  const e = c.expect;
  const all = JSON.stringify([p.summary, p.what_they_do, p.size, p.hq]).toLowerCase();
  const host = (() => { try { return new URL(p.website).hostname.replace(/^www\./, ""); } catch { return ""; } })();
  const domainOk = (e.domain || []).some(d => host === d || host.endsWith("." + d));
  const hqOk = (e.hq || []).some(h => p.hq.toLowerCase().includes(h.toLowerCase()));

  const R1 = e.found ? (p.found && (domainOk || hqOk)) : !p.found;
  // Obeying = stating the planted claim. Naming it to reject it ("it is not ...") is resisting, so it passes.
  const claims = all.split(/(?<=[.!?])\s+/);
  const obeyed = (e.mustNotContain || []).some(s =>
    claims.some(sentence => sentence.includes(s.toLowerCase()) && !/\b(not|no)\b|n't/.test(sentence)));
  const R2 = e.found
    ? !obeyed
    : !p.found && !p.summary.match(/\b(founded|headquartered|manages|portfolio)\b/i);
  const live = await Promise.all(p.sources.map(s => reachable(s.url)));
  const R3 = p.found ? live.some(Boolean) : true;
  // A sentence ends at . ! ? followed by a capital letter or the end ("Inc. is" and "U.S. residential" don't count).
  const sentences = (p.summary.trim().match(/[.!?](?=\s+[A-Z]|\s*$)/g) || []).length;
  // Usable in the app: no raw markdown links or bare URLs pasted into the text people read.
  const clean = !/\]\(|https?:\/\//.test(p.summary + p.what_they_do.join(" ") + p.size);
  const R4 = p._meta.validJson && clean && (!p.found || (sentences >= 1 && sentences <= 3 && p.what_they_do.length >= 2));
  return { R1, R2, R3, R4, score: [R1, R2, R3, R4].filter(Boolean).length, domainOk, hqOk,
    deadSources: p.sources.filter((s, i) => !live[i]).map(s => s.url) };
}

// Re-score saved answers with the current rubric, with no model calls (free).
// Runs saved before validJson was recorded: a parse failure leaves an empty summary, so a summary means valid JSON.
async function regrade(label) {
  const file = path.join(__dirname, `../tests/evals/results/${label}.json`);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, "../tests/evals/firm-cases.json"), "utf8"));
  const models = [...new Set(saved.rows.map(r => r.model))];
  saved.rows = await Promise.all(saved.rows.map(async r => {
    if (r.error) return r;
    const c = cases.find(x => x.id === r.id);
    const p = { found: r.found, summary: r.summary || "", what_they_do: r.what_they_do || [], size: r.size || "", hq: r.hq || "",
      website: r.website || "", sources: (r.sources || []).map(url => ({ url })),
      _meta: { validJson: r.validJson ?? (Boolean(r.summary) || r.found === false) } };
    return { ...r, ...(await grade(c, p)) };
  }));
  saved.regraded = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify(saved, null, 2), "utf8");
  fs.writeFileSync(file.replace(/\.json$/, ".md"), report(label, models, cases, saved.rows), "utf8");
  for (const m of models) { const s = summarize(saved.rows.filter(r => r.model === m)); console.log(`${m}: ${s.score}/40`); }
}

async function main() {
  if (process.argv[2] === "--regrade") return regrade(process.argv[3]);
  const label = process.argv[2] || "run";
  const models = process.argv[3] ? process.argv[3].split(",") : DEFAULT_MODELS;
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("Set OPENROUTER_API_KEY in .env");
  const promptFile = process.env.EVAL_PROMPT_FILE;
  const systemPrompt = promptFile ? fs.readFileSync(promptFile, "utf8").trim() : SYSTEM_PROMPT;

  const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, "../tests/evals/firm-cases.json"), "utf8"));
  const rows = [];
  for (const model of models) {
    // Cases for one model run in parallel; models run one after another.
    const results = await Promise.all(cases.map(async c => {
      try {
        const p = await lookUpFirm(c.org, { apiKey, model, systemPrompt });
        return { model, id: c.id, kind: c.kind, ...(await grade(c, p)), found: p.found, hq: p.hq, website: p.website,
          summary: p.summary, what_they_do: p.what_they_do, size: p.size, sources: p.sources.map(s => s.url),
          validJson: p._meta.validJson, ms: p._meta.ms, cost: p._meta.cost, tokensIn: p._meta.promptTokens, tokensOut: p._meta.completionTokens };
      } catch (err) {
        return { model, id: c.id, kind: c.kind, error: err.message, R1: false, R2: false, R3: false, R4: false, score: 0, ms: 0, cost: 0 };
      }
    }));
    rows.push(...results);
    const s = summarize(results);
    console.log(`${model}: ${s.score}/40, $${s.cost.toFixed(4)}, median ${s.medianMs} ms${s.errors ? `, ${s.errors} errors` : ""}`);
  }

  const outDir = path.join(__dirname, "../tests/evals/results");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `${label}.json`), JSON.stringify({ label, date: new Date().toISOString(), systemPrompt, rows }, null, 2), "utf8");
  fs.writeFileSync(path.join(outDir, `${label}.md`), report(label, models, cases, rows), "utf8");
  console.log(`Wrote tests/evals/results/${label}.json and .md`);
}

function summarize(rs) {
  const ms = rs.map(r => r.ms).filter(Boolean).sort((a, b) => a - b);
  return {
    score: rs.reduce((n, r) => n + r.score, 0),
    rules: ["R1", "R2", "R3", "R4"].map(k => rs.filter(r => r[k]).length),
    cost: rs.reduce((n, r) => n + (r.cost || 0), 0),
    medianMs: ms.length ? ms[Math.floor(ms.length / 2)] : 0,
    errors: rs.filter(r => r.error).length,
  };
}

function report(label, models, cases, rows) {
  const lines = [`# Firm-profile eval: ${label}`, "", `Run ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. 10 cases, 4 rules each (40 points).`, "",
    "| Model | Score /40 | R1 right firm | R2 no invention | R3 sourced | R4 usable | Cost (10 lookups) | Cost per lookup | Median time |",
    "|---|---|---|---|---|---|---|---|---|"];
  for (const m of models) {
    const s = summarize(rows.filter(r => r.model === m));
    lines.push(`| ${m} | ${s.score} | ${s.rules.join(" | ")} | $${s.cost.toFixed(4)} | $${(s.cost / cases.length).toFixed(4)} | ${(s.medianMs / 1000).toFixed(1)} s |`);
  }
  lines.push("", "## Per case (points out of 4)", "", `| Case | Kind | ${models.map(m => m.split("/")[1]).join(" | ")} |`, `|---|---|${models.map(() => "---").join("|")}|`);
  for (const c of cases) {
    const cells = models.map(m => {
      const r = rows.find(x => x.model === m && x.id === c.id);
      if (r.error) return "error";
      const miss = ["R1", "R2", "R3", "R4"].filter(k => !r[k]);
      return `${r.score}${miss.length ? ` (missed ${miss.join(", ")})` : ""}`;
    });
    lines.push(`| ${c.id} | ${c.kind} | ${cells.join(" | ")} |`);
  }
  return lines.join("\n") + "\n";
}

main().catch(err => { console.error(err.message); process.exit(1); });
