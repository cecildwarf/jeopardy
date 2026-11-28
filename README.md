# Jeopardy — Cloudflare version

Presenter board for the TV / projector + phone buzzers for up to 3 teams.
Hosted on Cloudflare Workers. No server of your own to keep running.

**How it works:** a Cloudflare Worker serves the site (`public/`) and a
Durable Object (`GameRoom`, one room called `"main"`) holds the whole game —
teams, board, current clue, buzzer state and scores. Presenter and phones
all connect to the same room over WebSocket, so the first buzz wins
server-side and every screen updates instantly. If the socket drops, the
client falls back to polling `GET /api/state`.

## Files

| File | What it is |
|---|---|
| `wrangler.toml` | Worker name `jeopardy`, serves `public/`, Durable Object binding `GAME_ROOM`, Workers AI binding `AI`, D1 binding `DB` |
| `src/index.js` | Worker entry + `GameRoom` Durable Object (all game rules live here) + AI generation + D1 saved-games endpoints |
| `migrations/0001_games.sql` | D1 table `saved_games` (one table, board as JSON) |
| `public/index.html` | Presenter + phone UI (one page, `?view=play` = phone) |
| `public/style.css` | Dark TV-first styling, big touch targets |
| `public/app.js` | WebSocket client, buzzer logic, board editor, AI generate + saved-games UI |
| `package.json` | `wrangler dev` / `wrangler deploy` scripts |

> **Playbook lesson, don't re-learn it:** the live Worker serves
> `public/index.html`. A copy at the repo root is *not* what the site
> serves — edit `public/index.html` directly and keep any root copy in sync.

## Deploy (Cecil's steps)

Same flow as Letter Runner / Organizer:

1. **Create the repo** — on GitHub, create an **empty private repo**
   `cecildwarf/jeopardy` (the Muse GitHub App cannot create repos, so this
   step is yours). Default branch `main`.
2. **Push these files** to that repo on `main`.
3. **Cloudflare Dashboard → Workers & Pages → Create → Workers → Connect to Git**
   → select `cecildwarf/jeopardy`, production branch `main`.
   - Build command: *(leave empty — no build step)*
   - Deploy command: *(leave empty)*
   - Deploy. Cloudflare redeploys automatically on every push to `main`.
4. **Verify** the live URL, e.g. `https://jeopardy.cecildwarf.workers.dev`
   — the board should load, and `…/?view=play` should show the phone join screen.
   - Wait a beat after a push before the first live check — Cloudflare can
     serve the old build for a minute or two. Only report / trust a check
     that shows the new version.

No API keys or secrets needed. Workers AI and D1 are Cloudflare-native
bindings — the Worker calls them server-side, so nothing leaks to the
browser. Durable Objects, Workers AI and D1 on the free tier cover a
family game night comfortably.

## One-time setup: D1 saved-games library

The code ships with a placeholder `database_id` in `wrangler.toml`
(a random UUID, so local dev starts). Before deploying, create the real
database once:

```bash
npx wrangler d1 create jeopardy-games
# copy the database_id it prints into wrangler.toml,
# replacing the placeholder b1010537-… (keep binding = "DB" as-is)
npx wrangler d1 migrations apply jeopardy-games --local   # local dev DB
npx wrangler d1 migrations apply jeopardy-games --remote  # the live DB
```

That creates one table, `saved_games` (`migrations/0001_games.sql`):
`id, name, board_json, created_at, updated_at`. The whole board lives
in `board_json` — no per-clue tables. If D1 isn't set up yet, the
Saved Games section just says so instead of crashing, and the rest of
the game still works.

## ✨ Generate games with AI

Open **Edit Board** (presenter, top right) and use the **Generate with AI**
section at the top. It uses Workers AI (`@cf/meta/llama-3.1-8b-instruct`,
bound as `AI` in `wrangler.toml`) — no account or key to add.

- **Theme box → "Generate full game from theme":** type any theme
  ("Harry Potter", "Space", "90s music") and get a full 6-category board.
  Takes 20–60 seconds; you'll see "Generating your game…".
- **"✨ Generate questions" on a category:** type a category name, tap it,
  and just that category's 5 clues are replaced — the other 5 stay as they are.
- **Generated boards are drafts.** They land in the editor for you to fix,
  tweak or rewrite — nothing goes live until you press **Save Board**.
  Every generated question and answer stays fully editable, and categories
  can be renamed like any manual board.
- **If generation fails:** you'll get a plain-language error in the editor
  ("The AI didn't return valid JSON", "Binding AI needs to be run
  remotely", …). Nothing half-made is ever shown as a working board —
  check your connection, wait a moment and try again, or just type the
  clues in by hand. Generation needs the deployed Worker (or `wrangler dev`
  with a Cloudflare login); it does not work in fully-local `wrangler dev
  --local`, where the AI binding can't run.

The server validates every generated board before accepting it: exactly
6 categories (or 5 clues for one category), values $200–$1000 in order,
no empty questions or answers, no repeated questions or categories,
Jeopardy-style answers ("What is…?" / "Who is…?"), PG-13 and under, no
horror. A bad reply is retried once, then reported as a failure.

## 💾 Saved Games library

In **Edit Board**, under the board, is the Saved Games library:

- **Save current board:** name it (defaults to the theme, or today's
  date) and tap **Save current board**. Saving again updates that same
  game; **Save as new** keeps a separate copy.
- **Edit:** loads a saved game back into the editor as a draft — change
  anything, then Save Board to play it or Save to update it.
- **Load & Play:** puts that board straight into the live game.
- **Delete:** asks for confirmation first — no silent deletes.
- Manual boards work exactly as before: write or paste your own
  categories and clues, save them, and they'll be there next time.

## Test locally (optional)

```bash
npm install
npx wrangler dev
# open http://localhost:8787/            (presenter — put this on the TV)
# open http://localhost:8787/?view=play (phone — join a team, buzz in)
```

`wrangler dev` runs the Durable Object locally (Miniflare) with the same
code as production.

## How to play

1. Open the presenter URL on the computer hooked to the TV / projector.
2. Phones open the join link shown on the presenter (or scan the QR code),
   pick one of the 3 teams (max 3 — a taken team can't be picked twice),
   optionally rename it, and tap **Join Game**.
3. Host clicks a clue → the question fills the TV. Host taps **Arm Buzzers**.
4. First phone to tap **BUZZ!** wins — their phone goes full green
   ("YOU BUZZED FIRST — Answer!") and their team is highlighted on the TV.
   Everyone else is locked out.
5. Host taps **✓ Correct** (+ clue value) or **✗ Wrong** (− clue value).
   - **Wrong:** that team is out for this clue. Host taps **↻ Reopen Buzzers**
     and the other teams can buzz in — the wrong team can't, until the next clue.
   - **Correct:** the clue is marked used and you're back to the board.
6. Scores sit in the bar pinned to the bottom of the TV *and* on every phone.
7. **Edit Board** (presenter, top right) edits all 6 categories, questions
   and answers. It saves into the Durable Object, so it survives reloads.
   **Reset Game** asks for confirmation first, then zeroes scores, clears
   teams and marks every clue unused. See "Generate games with AI" and
   "Saved Games library" above for spinning up a themed game in seconds
   and keeping boards for later.

## Game rules (server-side, in `src/index.js`)

- Max 3 teams. A team slot can only be joined once.
- Buzzing only counts while buzzers are **armed**, and only for joined teams
  not already excluded on that clue. Actions are serialised inside the
  Durable Object, so the first buzz to arrive wins — no tie, no race.
- Correct: + clue value. Wrong: − clue value, team added to `excluded`
  for that clue. Reopen only re-arms teams that are joined and not excluded.
- If every joined team has been excluded, Reopen is disabled — reveal the
  answer and go back to the board.
- Scores are never negative-clamped: a wrong answer can take a team below $0,
  just like real Jeopardy.

## Troubleshooting

- **Phones can't reach the game:** they must open the `*.workers.dev` URL —
  no same-Wi-Fi requirement, unlike the local Node version. That's the point
  of the Cloudflare version.
- **Board looks old after a push:** Cloudflare deploy lag. Wait a couple of
  minutes and hard-reload. Check Deployments in the Cloudflare dashboard if
  it still hasn't flipped.
- **Buzzers feel laggy:** check the "Live" pill (top right). If it says
  "Reconnecting…", the client is on 1-second polling fallback — it still
  works, just slower. Reload the phone page to re-open the socket.
