// In-app help assistant: answers "how do I…?" questions from docs/help-guide.md, through
// OpenRouter with a small, cheap model. It is never sent contact data: only the guide, the
// person's role (so it can say what they may do) and their chat messages.
const fs = require("fs");
const path = require("path");

const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = process.env.OPENROUTER_HELP_MODEL || "anthropic/claude-haiku-5.5";
const GUIDE = fs.readFileSync(path.join(__dirname, "..", "docs", "help-guide.md"), "utf8");

const SYSTEM = `You are the SRECRM help assistant for NYU Stern Real Estate Club board members.
Answer ONLY from the guide below. Walk people through the app step by step, naming the exact
buttons and tabs. Keep answers short (under 120 words), friendly and plain; use numbered steps for
how-tos. If the guide doesn't cover it, say so and suggest asking an admin. Never invent features.
You have no access to contacts, emails or the sheet: if asked for specific people, explain how to
use "Where do I start?" or search instead. Never ask for passwords.

<guide>
${GUIDE}
</guide>`;

// messages: [{ role: "user" | "assistant", content }], newest last.
async function askHelp(messages, { apiKey, role }) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-Title": "SRECRM help" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1500, // room for hidden reasoning; answers themselves stay under ~120 words
      provider: { data_collection: "deny" },
      messages: [
        { role: "system", content: `${SYSTEM}\n\nThe person asking has the role: ${role || "member"}.` },
        ...messages,
      ],
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json.error && json.error.message) || `OpenRouter error ${res.status}`);
  const text = String(((json.choices || [])[0] || {}).message?.content || "").trim();
  return text || "Sorry, I couldn't come up with an answer. Try asking another way, or ask an admin.";
}

module.exports = { askHelp, MODEL };
