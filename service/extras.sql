CREATE TABLE IF NOT EXISTS desk_import_posts (
  id text PRIMARY KEY, team_id text NOT NULL, owner_id text NOT NULL,
  platform text NOT NULL, account_id text NOT NULL, external_id text NOT NULL,
  title text NOT NULL, body text NOT NULL, url text, published_at timestamptz,
  observed_at timestamptz NOT NULL DEFAULT now(), profile jsonb NOT NULL,
  UNIQUE(team_id,owner_id,platform,account_id,external_id)
);
CREATE INDEX IF NOT EXISTS desk_import_owner ON desk_import_posts(team_id,owner_id,published_at);
CREATE TABLE IF NOT EXISTS desk_import_reads (
  post_id text NOT NULL REFERENCES desk_import_posts(id), observed_at timestamptz NOT NULL DEFAULT now(),
  counts jsonb NOT NULL, PRIMARY KEY(post_id,observed_at)
);
CREATE TABLE IF NOT EXISTS desk_style_previews (
  id text PRIMARY KEY, team_id text NOT NULL, owner_id text NOT NULL,
  style jsonb NOT NULL, saved_id text,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '1 day',
  FOREIGN KEY(team_id,owner_id) REFERENCES team_members(team_id,user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS desk_style_preview_expiry ON desk_style_previews(expires_at);
