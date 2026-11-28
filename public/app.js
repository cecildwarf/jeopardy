// Jeopardy client — presenter + phone buzzer, one shared game via /ws.
// WebSocket first, REST polling fallback if the socket drops.
(function () {
  "use strict";
  const params = new URLSearchParams(location.search);
  const isPlay = params.get("view") === "play" || location.hash === "#play" || location.pathname.replace(/\/$/, "") === "/play";
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];

  let state = null;
  let ws = null;
  let wsOk = false;
  let pollTimer = null;
  let myTeamId = localStorage.getItem("jeopardy-teamId") || null;
  let lastResult = null;

  const joinUrl = () => location.origin + location.pathname + "?view=play";
  const money = (n) => "$" + n;

  function toast(msg) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add("hidden"), 3500);
  }

  function wsUrl() {
    return (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws";
  }

  function connect() {
    try {
      ws = new WebSocket(wsUrl());
      ws.onopen = () => { wsOk = true; setStatus(true); };
      ws.onmessage = (e) => {
        let msg; try { msg = JSON.parse(e.data); } catch { return; }
        if (msg.type === "state" && msg.state) { state = msg.state; render(); }
        if (msg.type === "result") { lastResult = msg.result; if (msg.result && msg.result.error) toast(msg.result.error); render(); }
      };
      ws.onclose = () => { wsOk = false; setStatus(false); startPolling(); setTimeout(connect, 3000); };
      ws.onerror = () => { try { ws.close(); } catch {} };
    } catch { startPolling(); }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(async () => {
      if (wsOk) return;
      try {
        const r = await fetch("/api/state");
        const d = await r.json();
        if (d.state) { state = d.state; render(); }
      } catch {}
    }, 1000);
  }

  async function send(action) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(action));
      return { ok: true };
    }
    try {
      const r = await fetch("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action) });
      const d = await r.json();
      if (d.state) { state = d.state; render(); }
      if (!d.ok && d.error) toast(d.error);
      return d;
    } catch { toast("Couldn't reach the game — check your connection."); }
  }

  function setStatus(online) {
    $$(".status-pill").forEach((el) => {
      el.innerHTML = '<span class="dot' + (online ? "" : " off") + '"></span>' + (online ? "Live" : "Reconnecting…");
    });
  }

  function teamById(id) { return state ? state.teams.find((t) => t.id === id) : null; }

  // ---------- shared: score bar ----------
  function renderScores() {
    const bar = $("#scorebar");
    if (!bar || !state) return;
    const winnerId = state.current && state.current.winner;
    bar.innerHTML = state.teams.map((t) => {
      const cls = "score-chip" + (t.joined ? "" : " empty") + (winnerId === t.id ? " winner-flash" : "");
      const sc = t.score < 0 ? "neg" : "";
      return '<div class="' + cls + '" style="--team:' + t.color + '">' +
        '<span class="nm">' + escapeHtml(t.name) + (t.joined ? "" : " — open") + "</span>" +
        '<span class="sc ' + sc + '">' + (t.score < 0 ? "−$" : "$") + Math.abs(t.score) + "</span></div>";
    }).join("");
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // ---------- presenter ----------
  function renderPresenter() {
    if (!state) return;
    const board = $("#board");
    if (board) {
      let html = "";
      state.board.categories.forEach((cat) => { html += '<div class="cat">' + escapeHtml(cat.title) + "</div>"; });
      for (let r = 0; r < 5; r++) {
        state.board.categories.forEach((cat, ci) => {
          const clue = cat.clues[r];
          html += '<button class="cell" data-cat="' + ci + '" data-clue="' + r + '"' + (clue.used ? " disabled" : "") + ">" + (clue.used ? "—" : money(clue.value)) + "</button>";
        });
      }
      board.innerHTML = html;
      $$("#board .cell:not(:disabled)").forEach((b) => b.onclick = () => send({ type: "selectClue", cat: +b.dataset.cat, clue: +b.dataset.clue }));
    }
    const setup = $("#setup");
    if (setup) {
      const url = joinUrl();
      $("#joinUrl").textContent = url;
      const qr = $("#qrImg");
      if (qr) {
        qr.src = "https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=8&data=" + encodeURIComponent(url);
        qr.onerror = () => { qr.style.display = "none"; };
      }
      const copyBtn = $("#copyJoin");
      if (copyBtn) copyBtn.onclick = async () => {
        try { await navigator.clipboard.writeText(url); toast("Join link copied."); } catch { toast(url); }
      };
    }
    renderClueOverlay();
    renderScores();
  }

  function renderClueOverlay() {
    const ov = $("#clueOverlay");
    if (!ov || !state) return;
    const cur = state.current;
    if (!cur) { ov.classList.add("hidden"); return; }
    const cat = state.board.categories[cur.cat];
    const clue = cat.clues[cur.clue];
    ov.classList.remove("hidden");
    $("#clueValue").textContent = money(cur.value);
    $("#clueCat").textContent = cat.title;
    $("#clueQ").textContent = clue.question;
    const ans = $("#clueA");
    ans.textContent = cur.revealed ? clue.answer : "";
    ans.style.display = cur.revealed ? "block" : "none";

    const banner = $("#buzzerBanner");
    const winner = cur.winner ? teamById(cur.winner) : null;
    if (winner) {
      banner.className = "buzzer-banner won";
      banner.style.setProperty("--team", winner.color);
      banner.style.background = winner.color;
      banner.textContent = "🔔 " + winner.name + " buzzed first!";
    } else if (cur.buzzer === "armed") {
      banner.className = "buzzer-banner armed";
      banner.style.background = "";
      banner.textContent = "Buzzers are OPEN — first buzz wins!";
    } else {
      banner.className = "buzzer-banner";
      banner.style.background = "";
      banner.textContent = cur.phase === "scored" ? "Correct! Well played." : "Buzzers closed";
    }
    const excl = $("#excludedNote");
    if (cur.excluded && cur.excluded.length) {
      const names = cur.excluded.map((id) => { const t = teamById(id); return t ? t.name : id; }).join(", ");
      excl.textContent = "Out for this clue: " + names;
      excl.style.display = "block";
    } else { excl.style.display = "none"; }

    // Host buttons enable/disable by state.
    const setDis = (id, dis) => { const b = $(id); if (b) b.disabled = !!dis; };
    setDis("#btnArm", cur.buzzer !== "idle" || cur.phase === "scored");
    setDis("#btnReveal", cur.revealed || cur.phase === "scored");
    setDis("#btnCorrect", !cur.winner);
    setDis("#btnWrong", !cur.winner);
    const eligible = state.teams.some((t) => t.joined && !cur.excluded.includes(t.id));
    setDis("#btnReopen", cur.buzzer !== "idle" || !!cur.winner || !eligible || cur.phase === "scored");
  }

  // ---------- phone ----------
  function renderPlay() {
    if (!state) return;
    const me = myTeamId ? teamById(myTeamId) : null;
    const joinCard = $("#joinCard");
    const buzzCard = $("#buzzCard");
    const joined = !!(me && me.joined);
    if (joinCard) joinCard.style.display = joined ? "none" : "block";
    if (buzzCard) buzzCard.style.display = joined ? "block" : "none";
    if (!joined) { renderJoinOptions(); renderScores(); return; }

    $("#myTeamName").textContent = me.name;
    $("#myTeamName").style.color = me.color;
    const cur = state.current;
    const btn = $("#buzzBtn");
    const st = $("#buzzState");
    const banner = $("#buzzBanner");
    document.body.classList.remove("buzzed-first");

    if (!cur) {
      btn.disabled = true; btn.classList.remove("armed");
      st.textContent = "Waiting for the host to pick a clue…";
      banner.textContent = "";
      renderScores(); return;
    }
    const cat = state.board.categories[cur.cat];
    $("#clueLabel").textContent = cat.title + " — " + money(cur.value);
    const excluded = cur.excluded.includes(myTeamId);
    const winner = cur.winner;

    if (winner === myTeamId) {
      document.body.classList.add("buzzed-first");
      btn.disabled = true; btn.classList.remove("armed");
      banner.innerHTML = '<div class="buzzed-banner">YOU BUZZED FIRST — Answer!</div>';
      st.textContent = "The host will mark you right or wrong.";
    } else if (winner) {
      const wt = teamById(winner);
      btn.disabled = true; btn.classList.remove("armed");
      banner.textContent = "";
      st.textContent = (wt ? wt.name : "Someone") + " buzzed first. Hang on…";
    } else if (excluded) {
      btn.disabled = true; btn.classList.remove("armed");
      banner.textContent = "";
      st.textContent = "Your team got this one wrong — you're out for this clue.";
    } else if (cur.buzzer === "armed") {
      btn.disabled = false; btn.classList.add("armed");
      banner.textContent = "";
      st.textContent = "BUZZERS OPEN — tap fast!";
    } else if (cur.phase === "scored") {
      btn.disabled = true; btn.classList.remove("armed");
      st.textContent = "That one is done — next clue coming up.";
    } else {
      btn.disabled = true; btn.classList.remove("armed");
      st.textContent = "Buzzers closed — listen to the question…";
    }
    renderScores();
  }

  function renderJoinOptions() {
    const wrap = $("#teamPick");
    if (!wrap || !state) return;
    wrap.innerHTML = state.teams.map((t) =>
      '<button class="team-btn" data-team="' + t.id + '" style="--tc:' + t.color + ';background:' + t.color + '"' +
      (t.joined ? " disabled" : "") + ">" + escapeHtml(t.name) + (t.joined ? " — taken" : "") + "</button>"
    ).join("");
    $$("#teamPick .team-btn:not(:disabled)").forEach((b) => {
      b.onclick = () => {
        $$("#teamPick .team-btn").forEach((x) => x.classList.remove("selected"));
        b.classList.add("selected");
        myTeamId = b.dataset.team;
      };
    });
  }

  // ---------- board editor ----------
  // The editor works on a draft copy. Generated boards land in the draft for
  // the host to edit — nothing goes live until "Save Board" is pressed.
  let draftBoard = null;
  let currentSavedId = null;

  function defaultSaveName() {
    const theme = ($("#themeInput") ? $("#themeInput").value.trim() : "");
    if (theme) return theme;
    return "Game — " + new Date().toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }

  function renderEditor() {
    const wrap = $("#editorCats");
    if (!wrap || !draftBoard) return;
    wrap.innerHTML = draftBoard.categories.map((cat, ci) => {
      let rows = cat.clues.map((clue, ri) =>
        '<div class="editor-row"><div class="val">' + money(clue.value) + '</div><div>' +
        '<input data-cat="' + ci + '" data-clue="' + ri + '" data-field="question" value="' + escapeHtml(clue.question) + '" placeholder="Question / clue">' +
        '<input data-cat="' + ci + '" data-clue="' + ri + '" data-field="answer" value="' + escapeHtml(clue.answer) + '" placeholder="Answer">' +
        "</div></div>"
      ).join("");
      return '<div class="editor-cat"><div class="editor-cat-head">' +
        '<input data-cat="' + ci + '" data-field="title" value="' + escapeHtml(cat.title) + '" placeholder="Category name" style="font-weight:800;text-transform:uppercase">' +
        '<button class="btn gen-cat-btn" type="button" data-gen-cat="' + ci + '">✨ Generate questions</button>' +
        "</div>" + rows + "</div>";
    }).join("");
  }

  // Read the editor inputs back into a board object (keeps manual edits).
  function collectEditorBoard() {
    const board = JSON.parse(JSON.stringify(draftBoard || state.board));
    $$("#editorCats input").forEach((inp) => {
      const ci = +inp.dataset.cat;
      if (inp.dataset.field === "title") board.categories[ci].title = inp.value.trim() || board.categories[ci].title;
      else board.categories[ci].clues[+inp.dataset.clue][inp.dataset.field] = inp.value.trim();
    });
    return board;
  }

  function setStatus(el, msg, isError) {
    if (!el) return;
    el.textContent = msg || "";
    el.classList.toggle("error", !!isError);
  }

  function openEditor() {
    if (!state) return;
    draftBoard = JSON.parse(JSON.stringify(state.board));
    currentSavedId = null;
    renderEditor();
    setStatus($("#genStatus"), "");
    setStatus($("#saveStatus"), "");
    const nameInput = $("#saveNameInput");
    if (nameInput && !nameInput.value.trim()) nameInput.value = defaultSaveName();
    $("#editorModal").classList.remove("hidden");
    loadSavedGames();
  }

  function saveEditor() {
    if (!state) return;
    const board = collectEditorBoard();
    draftBoard = board;
    send({ type: "updateBoard", board }).then(() => {
      $("#editorModal").classList.add("hidden");
      toast("Board saved.");
    });
  }

  // ---------- AI generation ----------
  async function generateTheme() {
    const theme = ($("#themeInput") ? $("#themeInput").value.trim() : "");
    if (!theme) { setStatus($("#genStatus"), "Type a theme first — e.g. Harry Potter, Space, 90s music.", true); return; }
    const btn = $("#btnGenTheme");
    btn.disabled = true;
    setStatus($("#genStatus"), "Generating your game… this can take 20–60 seconds.");
    try {
      const r = await fetch("/api/generate-theme", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ theme }) });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || "Generation failed.");
      draftBoard = d.board;
      renderEditor();
      const nameInput = $("#saveNameInput");
      if (nameInput && !nameInput.value.trim()) nameInput.value = theme;
      setStatus($("#genStatus"), "Done — edit anything you like, then press Save Board to play it.");
    } catch (e) {
      setStatus($("#genStatus"), "Couldn't generate that game: " + (e.message || "please try again."), true);
    } finally {
      btn.disabled = false;
    }
  }

  async function generateCategory(ci, btn) {
    // Keep manual edits elsewhere before replacing this one category.
    draftBoard = collectEditorBoard();
    const title = (draftBoard.categories[ci] && draftBoard.categories[ci].title) || "";
    if (!title.trim()) { toast("Give this category a name first."); return; }
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = "Generating…";
    try {
      const r = await fetch("/api/generate-category", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ category: title }) });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || "Generation failed.");
      draftBoard.categories[ci] = d.category;
      renderEditor();
      toast("Questions generated for " + d.category.title + ".");
    } catch (e) {
      toast("Couldn't generate questions: " + (e.message || "please try again."));
      btn.disabled = false;
      btn.textContent = orig;
    }
  }

  // ---------- saved games (D1) ----------
  async function loadSavedGames() {
    const list = $("#savedList");
    if (!list) return;
    try {
      const r = await fetch("/api/games");
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || "Couldn't load saved games.");
      if (!d.games.length) {
        list.innerHTML = '<p class="muted-note">No saved games yet — generate or write a board, then save it here.</p>';
        return;
      }
      list.innerHTML = d.games.map((g) =>
        '<div class="saved-row"><div class="saved-info"><b>' + escapeHtml(g.name) + '</b>' +
        '<span>' + new Date(g.updated_at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) + "</span></div>" +
        '<div class="saved-actions">' +
        '<button class="btn" type="button" data-saved-edit="' + g.id + '">Edit</button>' +
        '<button class="btn primary" type="button" data-saved-load="' + g.id + '">Load &amp; Play</button>' +
        '<button class="btn danger" type="button" data-saved-del="' + g.id + '" data-saved-name="' + escapeHtml(g.name) + '">Delete</button>' +
        "</div></div>"
      ).join("");
    } catch (e) {
      list.innerHTML = '<p class="muted-note">' + escapeHtml(e.message || "Couldn't load saved games.") + "</p>";
    }
  }

  async function saveGame(asNew) {
    const nameInput = $("#saveNameInput");
    const name = (nameInput ? nameInput.value.trim() : "") || defaultSaveName();
    const board = collectEditorBoard();
    const btn = asNew ? $("#btnSaveGameNew") : $("#btnSaveGame");
    if (btn) btn.disabled = true;
    setStatus($("#saveStatus"), "Saving…");
    try {
      const r = await fetch("/api/games", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: asNew ? null : currentSavedId, name, board }),
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || "Couldn't save.");
      currentSavedId = d.game.id;
      if (nameInput) nameInput.value = d.game.name;
      setStatus($("#saveStatus"), "Saved as “" + d.game.name + "”.");
      loadSavedGames();
    } catch (e) {
      setStatus($("#saveStatus"), "Couldn't save: " + (e.message || "please try again."), true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function editSavedGame(id) {
    try {
      const r = await fetch("/api/games/" + encodeURIComponent(id));
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || "Couldn't load that game.");
      draftBoard = d.game.board;
      currentSavedId = d.game.id;
      const nameInput = $("#saveNameInput");
      if (nameInput) nameInput.value = d.game.name;
      renderEditor();
      setStatus($("#saveStatus"), "Loaded “" + d.game.name + "” into the editor — press Save Board to play it, or Save to update it.");
      $("#editorModal").scrollTop = 0;
    } catch (e) {
      toast(e.message || "Couldn't load that game.");
    }
  }

  async function loadAndPlaySavedGame(id) {
    try {
      const r = await fetch("/api/games/" + encodeURIComponent(id) + "/load", { method: "POST" });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || "Couldn't load that game.");
      $("#editorModal").classList.add("hidden");
      toast("Game loaded — ready to play.");
    } catch (e) {
      toast(e.message || "Couldn't load that game.");
    }
  }

  async function deleteSavedGame(id, name) {
    if (!confirm('Delete "' + name + '"? This can\'t be undone.')) return;
    try {
      const r = await fetch("/api/games/" + encodeURIComponent(id), { method: "DELETE" });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || "Couldn't delete.");
      if (currentSavedId === id) currentSavedId = null;
      loadSavedGames();
      toast("Deleted.");
    } catch (e) {
      toast(e.message || "Couldn't delete.");
    }
  }

  // ---------- wiring ----------
  function wire() {
    const bind = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
    bind("#btnArm", () => send({ type: "arm" }));
    bind("#btnReveal", () => send({ type: "reveal" }));
    bind("#btnCorrect", () => send({ type: "correct" }));
    bind("#btnWrong", () => send({ type: "wrong" }));
    bind("#btnReopen", () => send({ type: "reopen" }));
    bind("#btnBack", () => send({ type: "backToBoard" }));
    bind("#btnResetBuzz", () => send({ type: "resetBuzzers" }));
    bind("#btnResetGame", () => { if (confirm("Reset the whole game? Scores go back to $0 and all teams are cleared.")) send({ type: "resetGame" }); });
    bind("#btnEditBoard", openEditor);
    bind("#btnCloseEditor", () => $("#editorModal").classList.add("hidden"));
    bind("#btnSaveBoard", saveEditor);
    bind("#btnGenTheme", generateTheme);
    bind("#btnSaveGame", () => saveGame(false));
    bind("#btnSaveGameNew", () => saveGame(true));
    // Per-category "Generate questions" buttons are re-rendered with the
    // editor, so delegate clicks from the container.
    const cats = $("#editorCats");
    if (cats) cats.addEventListener("click", (e) => {
      const b = e.target.closest("[data-gen-cat]");
      if (b) generateCategory(+b.dataset.genCat, b);
    });
    // Saved-games list buttons (Edit / Load & Play / Delete).
    const saved = $("#savedList");
    if (saved) saved.addEventListener("click", (e) => {
      const edit = e.target.closest("[data-saved-edit]");
      if (edit) { editSavedGame(edit.dataset.savedEdit); return; }
      const load = e.target.closest("[data-saved-load]");
      if (load) { loadAndPlaySavedGame(load.dataset.savedLoad); return; }
      const del = e.target.closest("[data-saved-del]");
      if (del) deleteSavedGame(del.dataset.savedDel, del.dataset.savedName || "this game");
    });
    bind("#btnLeave", () => {
      if (myTeamId) { send({ type: "leave", teamId: myTeamId }); }
      myTeamId = null; localStorage.removeItem("jeopardy-teamId"); render();
    });
    bind("#buzzBtn", () => { if (myTeamId) send({ type: "buzz", teamId: myTeamId }); });
    bind("#btnJoin", () => {
      const name = ($("#teamName") ? $("#teamName").value.trim() : "");
      if (!myTeamId) { toast("Pick a team first."); return; }
      localStorage.setItem("jeopardy-teamId", myTeamId);
      if (name) localStorage.setItem("jeopardy-teamName", name);
      send({ type: "join", teamId: myTeamId, name: name || undefined });
    });
    // Note: if the host resets the game, teams go back to unjoined and the
    // phone falls back to the join screen (renderPlay checks me.joined).
  }

  function render() {
    if (!state) return;
    if (isPlay) renderPlay(); else renderPresenter();
  }

  document.addEventListener("DOMContentLoaded", () => {
    wire();
    connect();
    startPolling();
    // First paint: fetch state immediately so the page isn't blank.
    fetch("/api/state").then((r) => r.json()).then((d) => { if (d.state) { state = d.state; render(); } }).catch(() => {});
  });
})();
