-- Only fresh invitation deployments get this marker, never a migrated Work roster.
CREATE TABLE IF NOT EXISTS desk_invite_teams (
  team_id text PRIMARY KEY REFERENCES teams(id)
);
CREATE TABLE IF NOT EXISTS desk_invites (
  digest text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id),
  issued_by text NOT NULL, member_id text, expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS desk_sessions (
  digest text PRIMARY KEY, team_id text NOT NULL, user_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  FOREIGN KEY(team_id,user_id) REFERENCES team_members(team_id,user_id)
);
CREATE INDEX IF NOT EXISTS desk_sessions_member ON desk_sessions(team_id,user_id);
