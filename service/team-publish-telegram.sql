CREATE TABLE IF NOT EXISTS desk_team_telegram_bots (
  team_id text PRIMARY KEY REFERENCES teams(id), bot_id text NOT NULL UNIQUE,
  username text NOT NULL, secret text NOT NULL, revision text NOT NULL,
  next_offset bigint, last_update_at timestamptz, last_poll_at timestamptz
);
ALTER TABLE desk_connections ADD COLUMN IF NOT EXISTS tg_user_id text;
ALTER TABLE desk_connections ADD COLUMN IF NOT EXISTS tg_bot_id text;
CREATE TABLE IF NOT EXISTS desk_team_tg_pairings (
  id text PRIMARY KEY, team_id text NOT NULL REFERENCES desk_team_telegram_bots(team_id) ON DELETE CASCADE,
  owner_id text NOT NULL, target_id text NOT NULL, label text NOT NULL,
  start_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL, tg_user_id text,
  code_hash text, tries integer NOT NULL DEFAULT 0, UNIQUE(team_id,owner_id)
);
