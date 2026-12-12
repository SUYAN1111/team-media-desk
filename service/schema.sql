CREATE TABLE IF NOT EXISTS teams (
  id text PRIMARY KEY, name text NOT NULL, timezone text NOT NULL DEFAULT 'Asia/Shanghai'
);
CREATE TABLE IF NOT EXISTS team_members (
  team_id text NOT NULL REFERENCES teams(id), user_id text NOT NULL,
  role text NOT NULL CHECK(role IN ('admin','member')), active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (team_id,user_id)
);
CREATE INDEX IF NOT EXISTS team_members_by_user ON team_members(user_id,team_id);
CREATE TABLE IF NOT EXISTS desk_files (
  id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id), owner_id text NOT NULL,
  name text NOT NULL, mime text NOT NULL, size bigint NOT NULL,
  object_key text NOT NULL UNIQUE, state text NOT NULL
);

CREATE TABLE IF NOT EXISTS desk_delegations (team_id text NOT NULL, user_id text NOT NULL, ciphertext text, PRIMARY KEY(team_id,user_id), FOREIGN KEY(team_id,user_id) REFERENCES team_members(team_id,user_id));
