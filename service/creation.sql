CREATE TABLE IF NOT EXISTS generation_queue (
 id text PRIMARY KEY, team_id text NOT NULL, owner_id text NOT NULL, record_id text NOT NULL,
 record_version integer NOT NULL, kind text NOT NULL, status text NOT NULL DEFAULT 'queued',
 options jsonb NOT NULL DEFAULT '{}', result jsonb, detail text, lease text,
 lease_until timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS desk_generation_active ON generation_queue(team_id,record_id,record_version,kind)
 WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS desk_generation_pick ON generation_queue(status,created_at);
CREATE INDEX IF NOT EXISTS desk_draft_latest_generation ON generation_queue(team_id,owner_id,record_id,created_at DESC,id DESC)
 WHERE kind IN ('generate','redraw');

CREATE TABLE IF NOT EXISTS desk_model_nodes (
 team_id text NOT NULL, owner_id text NOT NULL, instance text NOT NULL, caps jsonb NOT NULL,
 started_at timestamptz NOT NULL DEFAULT now(), seen timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,owner_id,instance)
);
CREATE TABLE IF NOT EXISTS desk_model_calls (
 id text PRIMARY KEY, team_id text NOT NULL, owner_id text NOT NULL, instance text NOT NULL, kind text NOT NULL,
 payload jsonb NOT NULL, lease text, result jsonb, error text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS desk_model_call_pick ON desk_model_calls(team_id,owner_id,created_at) WHERE lease IS NULL;
CREATE TABLE IF NOT EXISTS desk_hot_chinese (
 team_id text NOT NULL, digest text NOT NULL, kind text NOT NULL, result jsonb NOT NULL,
 owner_id text NOT NULL, PRIMARY KEY(team_id,digest,kind)
);

CREATE TABLE IF NOT EXISTS desk_model_receipts (
 call_id text PRIMARY KEY,team_id text NOT NULL,owner_id text NOT NULL,kind text NOT NULL,
 model_label text NOT NULL,completed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS desk_model_receipt_owner ON desk_model_receipts(team_id,owner_id,completed_at DESC);

CREATE TABLE IF NOT EXISTS desk_hot_notes (
 team_id text NOT NULL, owner_id text NOT NULL, url_digest text NOT NULL, body text NOT NULL,
 PRIMARY KEY(team_id,owner_id,url_digest)
);
CREATE TABLE IF NOT EXISTS desk_hot_processing (
 team_id text NOT NULL,digest text NOT NULL,kind text NOT NULL,lease text NOT NULL,until_at timestamptz NOT NULL,
 PRIMARY KEY(team_id,digest,kind)
);
