# Build 5 video: script and shot list (2:00)

Your voice, recorded in short clips (one per section), so a flub costs one clip, not the whole take.
About 290 spoken words: a calm pace fits 2:00. Read it as written, or talk it in your own words.

## Before you record (10 min)
- Open https://srecrm-board.onrender.com 2 minutes early so the free server wakes up. Sign in.
- Browser at 100% zoom, one window, close other tabs, hide the bookmarks bar (Ctrl+Shift+B).
- **Privacy:** the board site shows real people. The video goes on YouTube (unlisted), so:
  - Never open a contact's email on camera. Stay on firm pages, the Dashboard, Help, and one contact you own.
  - Pick one firm and one contact ahead of time where showing a name and title is fine
    (a public, senior person at a well-known firm). Or record shots 3–4 on local sample data
    (`npm start`, same code) and say "shown on sample data".
- Record with Clipchamp (Windows: Start → Clipchamp → Record & create → Screen and camera),
  or Win+Alt+R with the Xbox Game Bar. Mic on, notifications off (Win+N → Do not disturb).

## Shot list and script

| Time | Shot (what's on screen) | What you say |
|---|---|---|
| **0:00–0:15** Problem | The old Google Sheet (scroll across the 200+ rows), then cut to SRECRM Home. | "I'm the AVP of Sponsorships for the Stern Real Estate Club. Our sponsor pipeline lived in a 200-row spreadsheet, Slack and people's heads. Nobody knew who owned a firm, who'd already been emailed, or who we're not allowed to contact, so outreach got duplicated or never happened." |
| **0:15–0:30** Solution | Home: sign-in with NYU Google, then the Home page. | "SRECRM is the board's sponsorship CRM. Board members sign in with their Stern Google account, and the sheet stays the source of truth: the app reads it and writes back to log tabs." |
| **0:30–1:00** Real task, part 1 | Click **Where do I start?** → type "capital markets", pick a firm type, title level, tick Stern alumni → results with reasons → click **Claim** on one. | "A new board member clicks 'Where do I start?', says what kind of people they want — say capital markets, senior, Stern alumni — and gets the best matches nobody owns yet. One click claims them. You can own up to 30, and a claim with no outreach in 30 days goes back to the board, with an email reminder first." |
| **1:00–1:20** Real task, part 2 | The claimed contact: Stage box with next step → Log outreach (Email, one line) → Stage shows **Contacted** → click **Interested**. Then Dashboard → Funnel chart. | "Each contact has a stage and a suggested next step. Logging outreach moves them to Contacted automatically; the owner marks Interested or Engaged as it goes. The Dashboard shows the whole board's funnel." |
| **1:20–1:45** Proof + the technical piece | **? Help** → ask "How do I share a contact with another member?" → answer appears. Then a quick cut of the Build 4 scorecard image (docs/img/build4-scorecard.png) and 2 seconds of code (lib/stages.js or the Supabase migration). | "AI is built in two ways. A Help assistant answers how-to questions from the app's own guide and never sees contact data. And each firm gets an AI profile; I built an eval with ten real firms and four rules, and fixed the sourcing problem it found: Claude Haiku went from 31 to 40 out of 40. Access is enforced in the database, so you only see emails you're allowed to see." |
| **1:45–2:00** Cost + next | Product Page budget table, or back to Home. | "It runs for about zero dollars a month: free hosting, a free database, and AI capped with hard spending limits, about a cent and a half per firm profile. Next: the Chen Institute's do-not-contact list, and handing it to next year's board." |

## Using AI on the edit ("your voice, AI extends it")
1. Record each row above as its own clip; don't worry about ums.
2. In Clipchamp: drag the clips in order → select each audio → **Noise suppression** on.
   **Captions** (Clipchamp → Captions → Turn on auto captions) generates subtitles from your voice.
3. Paste your auto-caption transcript back to me: I'll tighten wording, flag anything over 2:00, and
   suggest where to trim. If a line needs re-recording, I'll give you the exact replacement sentence.
4. Export 1080p → YouTube → **Unlisted** → copy the link. I'll embed it on the Product Page.

Optional: Descript (free tier, new account) edits video by editing the transcript and removes filler
words in one click. Only worth it if Clipchamp's result feels rough.
