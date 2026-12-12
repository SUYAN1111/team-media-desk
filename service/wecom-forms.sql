CREATE TABLE IF NOT EXISTS desk_wecom_forms (
  team_id text PRIMARY KEY REFERENCES teams(id),
  config jsonb NOT NULL, secret text NOT NULL, revision text NOT NULL,
  enabled boolean NOT NULL DEFAULT true, next_sync timestamptz NOT NULL DEFAULT now(),
  lease text, lease_until timestamptz
);
CREATE TABLE IF NOT EXISTS desk_wecom_form_members (
  team_id text NOT NULL, corp_id text NOT NULL, member_id text NOT NULL, userid text NOT NULL,
  PRIMARY KEY(team_id,corp_id,member_id), UNIQUE(team_id,corp_id,userid),
  FOREIGN KEY(team_id,member_id) REFERENCES team_members(team_id,user_id)
);
CREATE TABLE IF NOT EXISTS desk_wecom_form_pairings (
  team_id text NOT NULL, member_id text NOT NULL, revision text NOT NULL,
  digest text NOT NULL UNIQUE, expires_at timestamptz NOT NULL,
  PRIMARY KEY(team_id,member_id), FOREIGN KEY(team_id,member_id) REFERENCES team_members(team_id,user_id)
);
ALTER TABLE desk_wecom_form_pairings ADD COLUMN IF NOT EXISTS userid text;
ALTER TABLE desk_wecom_form_pairings ADD COLUMN IF NOT EXISTS claim_id text;
ALTER TABLE desk_wecom_form_pairings ADD COLUMN IF NOT EXISTS claimed_userid text;
CREATE TABLE IF NOT EXISTS desk_wecom_form_progress (
  team_id text NOT NULL REFERENCES teams(id), scope text NOT NULL, cursor text, last_run jsonb,
  PRIMARY KEY(team_id,scope)
);
CREATE TABLE IF NOT EXISTS desk_wecom_form_staging (
  file_id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id),
  lease text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS desk_wecom_form_staging_time ON desk_wecom_form_staging(created_at);
CREATE TABLE IF NOT EXISTS desk_wecom_form_entries (
  team_id text NOT NULL, corp_id text NOT NULL, doc_id text NOT NULL, sheet_id text NOT NULL,
  record_id text NOT NULL, member_id text NOT NULL, title text NOT NULL, attachment_count integer NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','pending_attachment','saved')), detail text NOT NULL,
  idea_id text, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(team_id,corp_id,doc_id,sheet_id,record_id),
  FOREIGN KEY(team_id,member_id) REFERENCES team_members(team_id,user_id),
  FOREIGN KEY(team_id,idea_id) REFERENCES desk_records(team_id,id)
);
CREATE INDEX IF NOT EXISTS desk_wecom_form_entries_member ON desk_wecom_form_entries
  (team_id,corp_id,doc_id,sheet_id,member_id,updated_at DESC);
