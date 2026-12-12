CREATE TABLE IF NOT EXISTS desk_team_x_apps (
  team_id text PRIMARY KEY REFERENCES teams(id),
  client_id text NOT NULL, secret text NOT NULL, revision text NOT NULL
);
-- Existing member grants and authorizations retain their original application.
ALTER TABLE desk_oauth ADD COLUMN IF NOT EXISTS x_app_scope text NOT NULL DEFAULT 'personal'
  CHECK (x_app_scope IN ('personal','team'));
ALTER TABLE desk_oauth ADD COLUMN IF NOT EXISTS x_target_id text;
ALTER TABLE desk_oauth ADD COLUMN IF NOT EXISTS x_claimed boolean NOT NULL DEFAULT false;
ALTER TABLE desk_oauth ADD COLUMN IF NOT EXISTS x_result text;
ALTER TABLE desk_oauth ADD COLUMN IF NOT EXISTS x_ready_at timestamptz;
CREATE INDEX IF NOT EXISTS desk_oauth_pending_x ON desk_oauth(team_id,owner_id,x_ready_at) WHERE x_result IS NOT NULL;
ALTER TABLE desk_connections ADD COLUMN IF NOT EXISTS x_app_scope text NOT NULL DEFAULT 'personal'
  CHECK (x_app_scope IN ('personal','team'));
