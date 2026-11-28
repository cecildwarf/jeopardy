// Jeopardy — Cloudflare Worker + Durable Object + Workers AI + D1.
// One Durable Object ("main") holds the live game: teams, board, current
// clue, buzzer state and scores. Presenter + phones all join the same room.
// First buzz wins server-side (arrival order in the DO). A team marked
// wrong is excluded from follow-up buzzes on that clue until the next clue.
//
// Two extra server-side features (no keys ever reach the browser):
//  - Workers AI (env.AI) generates categories / whole themed boards.
//  - D1 (env.DB) is the saved-games library. The DO stays the live game;
//    D1 only stores named boards the host can load later.

const TEAM_DEFS = [
  { id: "t1", name: "Team 1", color: "#e5484d" },
  { id: "t2", name: "Team 2", color: "#3b82f6" },
  { id: "t3", name: "Team 3", color: "#f5b301" },
];

const AI_MODEL = "@cf/meta/llama-3.1-8b-instruct";
const VALUES = [200, 400, 600, 800, 1000];

function defaultBoard() {
  const c = (title, clues) => ({ title, clues: clues.map(([value, question, answer]) => ({ value, question, answer, used: false })) });
  return {
    categories: [
      c("ANIMALS", [
        [200, "This black-and-white bear eats almost nothing but bamboo.", "What is a giant panda?"],
        [400, "A group of wolves is called this.", "What is a pack?"],
        [600, "This flightless bird is the fastest runner on two legs.", "What is an ostrich?"],
        [800, "Octopuses have this many hearts.", "What is three?"],
        [1000, "This mammal is the only one that can truly fly.", "What is a bat?"],
      ]),
      c("FOOD & DRINK", [
        [200, "This fruit is famously curved and yellow.", "What is a banana?"],
        [400, "Sushi is traditionally wrapped in this dried seaweed.", "What is nori?"],
        [600, "This spice, made from dried orchid pods, flavours ice cream.", "What is vanilla?"],
        [800, "France's most famous soup, made with onions and topped with cheese and bread.", "What is French onion soup?"],
        [1000, "This soft white Italian cheese is the main ingredient in tiramisu cream.", "What is mascarpone?"],
      ]),
      c("MOVIES", [
        [200, "This 1994 film follows a lion cub named Simba.", "What is The Lion King?"],
        [400, "In this film, a cowboy named Woody worries about being replaced by Buzz Lightyear.", "What is Toy Story?"],
        [600, "This wizard school is where Harry Potter learns magic.", "What is Hogwarts?"],
        [800, "This 2003 Pixar film follows a clownfish father searching for his son.", "What is Finding Nemo?"],
        [1000, "This director made Jurassic Park, E.T., and Jaws.", "Who is Steven Spielberg?"],
      ]),
      c("SCIENCE", [
        [200, "This planet is known as the Red Planet.", "What is Mars?"],
        [400, "Water is made of hydrogen and this element.", "What is oxygen?"],
        [600, "This force keeps us on the ground and pulls apples from trees.", "What is gravity?"],
        [800, "The powerhouse of the cell is this organelle.", "What is the mitochondrion?"],
        [1000, "This is the chemical symbol for gold.", "What is Au?"],
      ]),
      c("GEOGRAPHY", [
        [200, "This is the largest desert in the world (hot, not polar).", "What is the Sahara?"],
        [400, "The capital of Australia is this city.", "What is Canberra?"],
        [600, "This river is the longest in the world.", "What is the Nile?"],
        [800, "This country is home to the kangaroo and the Great Barrier Reef.", "What is Australia?"],
        [1000, "This is the smallest country in the world.", "What is Vatican City?"],
      ]),
      c("SPORTS", [
        [200, "In soccer, this is awarded when a player scores three goals in one game.", "What is a hat trick?"],
        [400, "This sport uses a shuttlecock instead of a ball.", "What is badminton?"],
        [600, "In basketball, a shot from behind the arc is worth this many points.", "What is three?"],
        [800, "This is the only sport to have been played on the Moon.", "What is golf?"],
        [1000, "The Olympic Games originated in this country.", "What is Greece?"],
      ]),
    ],
  };
}

function freshState() {
  return {
    teams: TEAM_DEFS.map((t) => ({ ...t, score: 0, joined: false })),
    board: defaultBoard(),
    current: null, // {cat, clue, value, phase, buzzer, winner, excluded[], revealed}
    updatedAt: Date.now(),
  };
}

function eligibleTeams(state) {
  if (!state.current) return [];
  return state.teams.filter((t) => t.joined && !state.current.excluded.includes(t.id));
}

export class GameRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sessions = new Set();
    this.state = null;
    this.ctx.blockConcurrencyWhile(async () => {
      this.state = (await this.ctx.storage.get("state")) || freshState();
    });
  }

  async save() {
    this.state.updatedAt = Date.now();
    await this.ctx.storage.put("state", this.state);
    this.broadcast();
  }

  broadcast() {
    const msg = JSON.stringify({ type: "state", state: this.state });
    for (const ws of [...this.sessions]) {
      try { ws.send(msg); } catch { this.sessions.delete(ws); }
    }
  }

  // Returns { ok, error?, won? } — mutates this.state.
  apply(action) {
    const s = this.state;
    const a = action || {};
    const team = (id) => s.teams.find((t) => t.id === id);

    switch (a.type) {
      case "join": {
        const t = team(a.teamId);
        if (!t) return { ok: false, error: "No such team" };
        if (t.joined) return { ok: false, error: "That team is already taken" };
        if (a.name && String(a.name).trim()) t.name = String(a.name).trim().slice(0, 24);
        t.joined = true;
        return { ok: true };
      }
      case "leave": {
        const t = team(a.teamId);
        if (t) { t.joined = false; }
        return { ok: true };
      }
      case "renameTeam": {
        const t = team(a.teamId);
        if (!t || !a.name) return { ok: false, error: "Missing team or name" };
        t.name = String(a.name).slice(0, 24);
        return { ok: true };
      }
      case "selectClue": {
        const cat = s.board.categories[a.cat];
        const clue = cat && cat.clues[a.clue];
        if (!clue || clue.used) return { ok: false, error: "Clue not available" };
        s.current = { cat: a.cat, clue: a.clue, value: clue.value, phase: "clue", buzzer: "idle", winner: null, excluded: [], revealed: false };
        return { ok: true };
      }
      case "arm": {
        if (!s.current) return { ok: false, error: "No clue selected" };
        if (s.current.winner) return { ok: false, error: "Someone already buzzed in" };
        if (!eligibleTeams(s).length) return { ok: false, error: "No teams left to buzz in" };
        s.current.buzzer = "armed";
        return { ok: true };
      }
      case "buzz": {
        if (!s.current) return { ok: false, error: "No clue selected" };
        if (s.current.winner) return { ok: false, error: "Too slow — someone else buzzed first", won: false };
        if (s.current.buzzer !== "armed") return { ok: false, error: "Buzzers are not armed", won: false };
        const t = team(a.teamId);
        if (!t || !t.joined) return { ok: false, error: "Join a team first", won: false };
        if (s.current.excluded.includes(a.teamId)) return { ok: false, error: "Your team already got this one wrong", won: false };
        if (s.current.winner) return { ok: false, error: "Too slow — someone else buzzed first", won: false };
        // First arrival in the DO wins. No race: actions are serialised here.
        s.current.winner = a.teamId;
        s.current.buzzer = "locked";
        return { ok: true, won: true };
      }
      case "correct": {
        if (!s.current || !s.current.winner) return { ok: false, error: "No one has buzzed in" };
        const t = team(s.current.winner);
        if (t) t.score += s.current.value;
        const clue = s.board.categories[s.current.cat].clues[s.current.clue];
        if (clue) clue.used = true;
        s.current.phase = "scored";
        s.current.buzzer = "idle";
        s.current.revealed = true;
        return { ok: true };
      }
      case "wrong": {
        if (!s.current || !s.current.winner) return { ok: false, error: "No one has buzzed in" };
        const t = team(s.current.winner);
        if (t) t.score -= s.current.value;
        // Wrong team is out for every follow-up buzz on this clue.
        if (!s.current.excluded.includes(s.current.winner)) s.current.excluded.push(s.current.winner);
        s.current.winner = null;
        s.current.buzzer = "idle";
        return { ok: true };
      }
      case "reopen": {
        if (!s.current) return { ok: false, error: "No clue selected" };
        if (s.current.winner) return { ok: false, error: "Someone already buzzed in" };
        if (!eligibleTeams(s).length) return { ok: false, error: "No teams left to buzz in" };
        s.current.buzzer = "armed";
        return { ok: true };
      }
      case "reveal": {
        if (!s.current) return { ok: false, error: "No clue selected" };
        s.current.revealed = true;
        return { ok: true };
      }
      case "backToBoard": {
        s.current = null;
        return { ok: true };
      }
      case "resetBuzzers": {
        if (s.current) { s.current.winner = null; s.current.excluded = []; s.current.buzzer = "idle"; }
        return { ok: true };
      }
      case "resetGame": {
        const board = s.board;
        for (const cat of board.categories) for (const clue of cat.clues) clue.used = false;
        for (const t of s.teams) { t.score = 0; t.joined = false; t.name = TEAM_DEFS.find((d) => d.id === t.id).name; }
        s.current = null;
        return { ok: true };
      }
      case "updateBoard": {
        if (!a.board || !Array.isArray(a.board.categories) || a.board.categories.length !== 6) {
          return { ok: false, error: "Board needs exactly 6 categories" };
        }
        for (const cat of a.board.categories) {
          if (!cat.title || !Array.isArray(cat.clues) || cat.clues.length !== 5) {
            return { ok: false, error: "Each category needs a title and 5 clues" };
          }
        }
        s.board = a.board;
        s.current = null;
        return { ok: true };
      }
      default:
        return { ok: false, error: "Unknown action: " + a.type };
    }
  }

  async handleAction(action) {
    const result = this.apply(action);
    if (result.ok) await this.save();
    return { ...result, state: this.state };
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      this.sessions.add(server);
      server.send(JSON.stringify({ type: "state", state: this.state }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/api/state") {
      return Response.json({ state: this.state });
    }

    if (url.pathname === "/api/action" && request.method === "POST") {
      let action;
      try { action = await request.json(); } catch { return Response.json({ ok: false, error: "Bad JSON" }, { status: 400 }); }
      const result = await this.handleAction(action);
      return Response.json(result);
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws, message) {
    let action;
    try { action = JSON.parse(message); } catch { ws.send(JSON.stringify({ type: "error", error: "Bad JSON" })); return; }
    const result = await this.handleAction(action);
    // Broadcast already sent on save; also reply directly so the caller
    // gets its own result (e.g. buzz won/lost) even if broadcast raced it.
    try { ws.send(JSON.stringify({ type: "result", result: { ok: result.ok, error: result.error, won: result.won } })); } catch {}
  }

  async webSocketClose(ws) { this.sessions.delete(ws); }
  async webSocketError(ws) { this.sessions.delete(ws); }
}

// ================= Workers AI generation =================

function cleanText(v) {
  return typeof v === "string" ? v.trim() : "";
}

function norm(s) {
  return cleanText(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

// Pull the JSON object out of a model reply (it may add fences / chatter).
function extractJson(text) {
  if (typeof text !== "string") return null;
  let t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(t.slice(start, end + 1)); } catch { return null; }
}

// Validate one category's 5 clues; returns a normalised category or an error string.
function validateCategory(raw, fallbackTitle) {
  if (!raw || typeof raw !== "object") return "Category is not an object.";
  const title = cleanText(raw.title || raw.category || fallbackTitle);
  if (!title) return "Category is missing a title.";
  const clues = raw.clues;
  if (!Array.isArray(clues) || clues.length !== 5) return `Category "${title}" needs exactly 5 clues.`;
  const seen = new Set();
  const out = [];
  for (let i = 0; i < 5; i++) {
    const c = clues[i];
    if (!c || typeof c !== "object") return `Category "${title}" has a bad clue.`;
    const value = Number(c.value);
    if (value !== VALUES[i]) return `Category "${title}" clue ${i + 1} must be worth $${VALUES[i]}.`;
    const question = cleanText(c.question);
    const answer = cleanText(c.answer);
    if (!question || !answer) return `Category "${title}" has an empty question or answer.`;
    const nq = norm(question);
    if (seen.has(nq)) return `Category "${title}" repeats a question.`;
    seen.add(nq);
    out.push({ value, question, answer, used: false });
  }
  return { title: title.toUpperCase(), clues: out };
}

function validateBoard(raw) {
  if (!raw || typeof raw !== "object") return "Board is not an object.";
  const cats = raw.categories;
  if (!Array.isArray(cats) || cats.length !== 6) return "A board needs exactly 6 categories.";
  const seenTitles = new Set();
  const out = [];
  for (const rawCat of cats) {
    const v = validateCategory(rawCat, "");
    if (typeof v === "string") return v;
    const nt = norm(v.title);
    if (seenTitles.has(nt)) return `Board repeats the category "${v.title}".`;
    seenTitles.add(nt);
    out.push(v);
  }
  return { categories: out };
}

async function runAI(env, system, user, maxTokens) {
  if (!env.AI || typeof env.AI.run !== "function") {
    const e = new Error("AI generation isn't set up on this Worker yet — add the [ai] binding in wrangler.toml and redeploy.");
    e.status = 502;
    throw e;
  }
  const res = await env.AI.run(AI_MODEL, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    max_tokens: maxTokens,
    temperature: 0.7,
  });
  const text = typeof res === "string" ? res : cleanText(res && res.response);
  if (!text) throw Object.assign(new Error("The AI came back empty — please try again."), { status: 502 });
  return text;
}

const GEN_SYSTEM = `You are a Jeopardy question writer. You write factual, family-friendly trivia: PG-13 and under, no horror, no gore, no explicit content. Every answer is phrased Jeopardy-style, starting "What is" or "Who is" (e.g. "What is Mars?"). Difficulty rises with the dollar value: $200 is easy and well-known, $1000 is genuinely hard. Never repeat a question. Reply with ONLY a JSON object — no intro, no markdown fences, no explanation.`;

async function generateCategoryAI(env, category) {
  const user = `Write one Jeopardy category called "${category}". Reply with ONLY this JSON object:\n{"category": "${category}", "clues": [{"value": 200, "question": "...", "answer": "What is ...?"}, {"value": 400, "question": "...", "answer": "What is ...?"}, {"value": 600, "question": "...", "answer": "What is ...?"}, {"value": 800, "question": "...", "answer": "What is ...?"}, {"value": 1000, "question": "...", "answer": "What is ...?"}]}`;
  let lastErr = "The AI returned something I couldn't use.";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const text = await runAI(env, GEN_SYSTEM, user, 2048);
      const parsed = extractJson(text);
      if (!parsed) { lastErr = "The AI didn't return valid JSON."; continue; }
      const v = validateCategory({ title: parsed.category || category, clues: parsed.clues }, category);
      if (typeof v === "string") { lastErr = v; continue; }
      return v;
    } catch (e) {
      lastErr = e.message || String(e);
      if (e.status === 502 && /isn't set up/.test(lastErr)) throw e;
    }
  }
  throw Object.assign(new Error(lastErr), { status: 502 });
}

async function generateThemeAI(env, theme) {
  const user = `Write a full Jeopardy board about the theme "${theme}": 6 distinct categories that all fit the theme, 5 clues each, values $200/$400/$600/$800/$1000. Reply with ONLY this JSON object:\n{"categories": [{"title": "...", "clues": [{"value": 200, "question": "...", "answer": "What is ...?"}, {"value": 400, "question": "...", "answer": "What is ...?"}, {"value": 600, "question": "...", "answer": "What is ...?"}, {"value": 800, "question": "...", "answer": "What is ...?"}, {"value": 1000, "question": "...", "answer": "What is ...?"}]}, ... 6 categories total ...]}`;
  let lastErr = "The AI returned something I couldn't use.";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const text = await runAI(env, GEN_SYSTEM, user, 8192);
      const parsed = extractJson(text);
      if (!parsed) { lastErr = "The AI didn't return valid JSON."; continue; }
      const v = validateBoard(parsed);
      if (typeof v === "string") { lastErr = v; continue; }
      return v;
    } catch (e) {
      lastErr = e.message || String(e);
      if (e.status === 502 && /isn't set up/.test(lastErr)) throw e;
    }
  }
  throw Object.assign(new Error(lastErr), { status: 502 });
}

// ================= D1 saved games =================

const D1_MISSING = "D1 not set up yet — see README: run `npx wrangler d1 create jeopardy-games`, paste the database_id into wrangler.toml, then apply the migration.";

function requireDB(env) {
  return env.DB || null;
}

function gameRowToList(row) {
  return { id: row.id, name: row.name, updated_at: row.updated_at };
}

async function handleGames(request, env) {
  const url = new URL(request.url);
  const db = requireDB(env);
  if (!db) return Response.json({ ok: false, error: D1_MISSING }, { status: 503 });

  // POST /api/games/:id/load — load a saved board into the live game.
  const loadMatch = url.pathname.match(/^\/api\/games\/([^/]+)\/load$/);
  if (loadMatch && request.method === "POST") {
    const row = await db.prepare("SELECT board_json FROM saved_games WHERE id = ?").bind(loadMatch[1]).first();
    if (!row) return Response.json({ ok: false, error: "That saved game doesn't exist." }, { status: 404 });
    let board;
    try { board = JSON.parse(row.board_json); } catch { return Response.json({ ok: false, error: "That saved game is corrupted." }, { status: 500 }); }
    const v = validateBoard(board);
    if (typeof v === "string") return Response.json({ ok: false, error: "That saved game is invalid: " + v }, { status: 400 });
    const id = env.GAME_ROOM.idFromName("main");
    const stub = env.GAME_ROOM.get(id);
    const res = await stub.fetch(new Request(new URL("/api/action", request.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "updateBoard", board: v }),
    }));
    const data = await res.json();
    return Response.json(data, { status: res.ok ? 200 : 400 });
  }

  // GET /api/games — list, newest first.
  if (url.pathname === "/api/games" && request.method === "GET") {
    const { results } = await db.prepare("SELECT id, name, updated_at FROM saved_games ORDER BY updated_at DESC LIMIT 50").all();
    return Response.json({ ok: true, games: (results || []).map(gameRowToList) });
  }

  // POST /api/games — save new (or update when id is supplied and exists).
  if (url.pathname === "/api/games" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return Response.json({ ok: false, error: "Bad JSON" }, { status: 400 }); }
    const name = cleanText(body.name).slice(0, 60);
    if (!name) return Response.json({ ok: false, error: "Give the game a name first." }, { status: 400 });
    const v = validateBoard(body.board);
    if (typeof v === "string") return Response.json({ ok: false, error: "That board isn't valid: " + v }, { status: 400 });
    const now = Date.now();
    let id = cleanText(body.id);
    if (id) {
      const existing = await db.prepare("SELECT id FROM saved_games WHERE id = ?").bind(id).first();
      if (existing) {
        await db.prepare("UPDATE saved_games SET name = ?, board_json = ?, updated_at = ? WHERE id = ?")
          .bind(name, JSON.stringify(v), now, id).run();
        return Response.json({ ok: true, game: { id, name, updated_at: now } });
      }
    }
    id = crypto.randomUUID();
    await db.prepare("INSERT INTO saved_games (id, name, board_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, name, JSON.stringify(v), now, now).run();
    return Response.json({ ok: true, game: { id, name, updated_at: now } });
  }

  // GET / DELETE /api/games/:id
  const oneMatch = url.pathname.match(/^\/api\/games\/([^/]+)$/);
  if (oneMatch) {
    const id = oneMatch[1];
    if (request.method === "GET") {
      const row = await db.prepare("SELECT id, name, board_json, created_at, updated_at FROM saved_games WHERE id = ?").bind(id).first();
      if (!row) return Response.json({ ok: false, error: "That saved game doesn't exist." }, { status: 404 });
      let board;
      try { board = JSON.parse(row.board_json); } catch { return Response.json({ ok: false, error: "That saved game is corrupted." }, { status: 500 }); }
      return Response.json({ ok: true, game: { id: row.id, name: row.name, created_at: row.created_at, updated_at: row.updated_at, board } });
    }
    if (request.method === "DELETE") {
      const info = await db.prepare("DELETE FROM saved_games WHERE id = ?").bind(id).run();
      if (!info.meta || info.meta.changes === 0) return Response.json({ ok: false, error: "That saved game doesn't exist." }, { status: 404 });
      return Response.json({ ok: true });
    }
  }

  return Response.json({ ok: false, error: "Not found" }, { status: 404 });
}

function cleanTopic(v) {
  return cleanText(v).slice(0, 80);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // --- Workers AI generation (Worker-level, server-side) ---
    if (url.pathname === "/api/generate-category" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return Response.json({ ok: false, error: "Bad JSON" }, { status: 400 }); }
      const category = cleanTopic(body.category);
      if (!category) return Response.json({ ok: false, error: "Type a category first." }, { status: 400 });
      try {
        const cat = await generateCategoryAI(env, category);
        return Response.json({ ok: true, category: cat });
      } catch (e) {
        return Response.json({ ok: false, error: e.message || "Generation failed — please try again." }, { status: e.status || 502 });
      }
    }

    if (url.pathname === "/api/generate-theme" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return Response.json({ ok: false, error: "Bad JSON" }, { status: 400 }); }
      const theme = cleanTopic(body.theme);
      if (!theme) return Response.json({ ok: false, error: "Type a theme first." }, { status: 400 });
      try {
        const board = await generateThemeAI(env, theme);
        return Response.json({ ok: true, board });
      } catch (e) {
        return Response.json({ ok: false, error: e.message || "Generation failed — please try again." }, { status: e.status || 502 });
      }
    }

    // --- D1 saved games (Worker-level) ---
    if (url.pathname === "/api/games" || url.pathname.startsWith("/api/games/")) {
      try {
        return await handleGames(request, env);
      } catch (e) {
        return Response.json({ ok: false, error: "Couldn't reach the saved-games library: " + (e.message || String(e)) }, { status: 500 });
      }
    }

    // --- Live game (Durable Object) ---
    if (url.pathname === "/ws" || url.pathname.startsWith("/api/")) {
      const id = env.GAME_ROOM.idFromName("main");
      const stub = env.GAME_ROOM.get(id);
      return stub.fetch(request);
    }

    // Everything else: static presenter + phone UI from ./public.
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Assets binding missing — check wrangler.toml [assets]", { status: 500 });
  },
};
