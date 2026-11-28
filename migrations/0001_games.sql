-- Saved Jeopardy boards. One table only — the whole board (6 categories x
-- 5 clues) is stored as JSON in board_json, so no per-clue tables needed.
CREATE TABLE IF NOT EXISTS saved_games (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  board_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_saved_games_updated ON saved_games (updated_at DESC);
