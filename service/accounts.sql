CREATE TABLE IF NOT EXISTS desk_x_apps (
  team_id text NOT NULL REFERENCES teams(id), owner_id text NOT NULL,
  client_id text NOT NULL, secret text NOT NULL, revision text NOT NULL,
  PRIMARY KEY(team_id,owner_id)
);
ALTER TABLE desk_connections ADD COLUMN IF NOT EXISTS app_revision text;
ALTER TABLE desk_connections ADD COLUMN IF NOT EXISTS checked_at timestamptz;
ALTER TABLE desk_connections ADD COLUMN IF NOT EXISTS last_error text;
ALTER TABLE desk_oauth ADD COLUMN IF NOT EXISTS app_revision text;
ALTER TABLE desk_oauth ADD COLUMN IF NOT EXISTS redirect_uri text;

CREATE TABLE IF NOT EXISTS desk_collectors (
  team_id text NOT NULL REFERENCES teams(id), platform text NOT NULL CHECK(platform IN('x','telegram')),
  secret text NOT NULL, revision text NOT NULL, targets jsonb NOT NULL DEFAULT '[]',
  sample_fields jsonb NOT NULL DEFAULT '[]', checked_at timestamptz NOT NULL DEFAULT now(),
  last_success timestamptz, last_error text, PRIMARY KEY(team_id,platform)
);
CREATE TABLE IF NOT EXISTS desk_tg_logins (
  id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id), admin_id text NOT NULL,
  step text NOT NULL, secret text NOT NULL, expires_at timestamptz NOT NULL,
  UNIQUE(team_id,admin_id)
);
CREATE INDEX IF NOT EXISTS desk_tg_login_expiry ON desk_tg_logins(expires_at);

ALTER TABLE desk_connections ADD COLUMN IF NOT EXISTS auth_revision text;

-- Only the identity of a team connection's configurator survives rotations, never its credentials.
CREATE TABLE IF NOT EXISTS desk_collector_sources (
  revision text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id), platform text NOT NULL,
  configured_by text
);
INSERT INTO desk_collector_sources(revision,team_id,platform)
SELECT revision,team_id,platform FROM desk_collectors ON CONFLICT DO NOTHING;
ALTER TABLE desk_observations ADD COLUMN IF NOT EXISTS collector_revision text;
