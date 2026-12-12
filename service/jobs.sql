CREATE TABLE IF NOT EXISTS desk_feed_settings (
  team_id text PRIMARY KEY, query text NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS desk_hot_follows (
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  normalized_query text NOT NULL,
  query text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(team_id, normalized_query)
);
CREATE TABLE IF NOT EXISTS desk_feed_cache (
  feed_key text PRIMARY KEY, items jsonb NOT NULL DEFAULT '[]', etag text,
  succeeded_at timestamptz, next_fetch timestamptz NOT NULL DEFAULT now(), error text
);
-- Public source snapshots contain no member searches, notes, or model output.
CREATE TABLE IF NOT EXISTS desk_hot_boards (
  board_key text PRIMARY KEY,
  items jsonb NOT NULL DEFAULT '[]', as_of timestamptz,
  previous_items jsonb NOT NULL DEFAULT '[]', previous_as_of timestamptz,
  checked_at timestamptz, next_fetch timestamptz NOT NULL DEFAULT now(),
  lease_id uuid, lease_until timestamptz, revision bigint NOT NULL DEFAULT 0,
  notice text, error text
);
INSERT INTO desk_hot_boards(board_key) VALUES
  ('aihot'),('aihot-news'),('github-day'),('github-week'),('dsh-stars'),
  ('dsh-popular'),('dsh-discover'),('hn') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS desk_hot_edition (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  edition_day text, signature text, as_of timestamptz,
  items jsonb NOT NULL DEFAULT '[]', featured_count integer NOT NULL DEFAULT 0
);
INSERT INTO desk_hot_edition(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS desk_hot_npm_samples (
  period_end date NOT NULL, package_name text NOT NULL, sample jsonb NOT NULL,
  PRIMARY KEY(period_end,package_name)
);
CREATE TABLE IF NOT EXISTS desk_hot_npm_periods (
  period_end date PRIMARY KEY, complete boolean NOT NULL DEFAULT false
);
ALTER TABLE desk_hot_npm_periods ADD COLUMN IF NOT EXISTS catalog jsonb;

-- Older editions could rank a subset. Adopt a cached board only when its own
-- coverage notice proves every package was included; prior ranks carried no such proof.
ALTER TABLE desk_hot_boards ADD COLUMN IF NOT EXISTS verified_total integer;
WITH legacy AS (
  SELECT board_key, as_of, jsonb_array_length(items) AS n,
    regexp_match(notice, '可核实 ([0-9]+)/([0-9]+) 个包$') AS coverage
  FROM desk_hot_boards
  WHERE board_key IN ('dsh-downloads','dsh-growth') AND verified_total IS NULL
), assessed AS (
  SELECT *, coalesce(as_of IS NOT NULL AND n>0 AND coverage[1]=n::text AND coverage[2]=n::text, false) AS valid
  FROM legacy
), upgraded AS (
  UPDATE desk_hot_boards b SET verified_total=CASE WHEN a.valid THEN a.n ELSE 0 END,
    items=CASE WHEN a.valid THEN b.items ELSE '[]'::jsonb END,
    as_of=CASE WHEN a.valid THEN b.as_of END, notice=CASE WHEN a.valid THEN b.notice END,
    next_fetch=CASE WHEN b.error IS NULL THEN least(b.next_fetch,now()) ELSE b.next_fetch END,
    previous_items='[]', previous_as_of=NULL, revision=b.revision+1
  FROM assessed a WHERE a.board_key=b.board_key RETURNING a.as_of,b.board_key,b.items,b.verified_total
), scopes AS (
  SELECT DISTINCT ON (period_end) period_end,items FROM (
    SELECT (as_of AT TIME ZONE 'UTC')::date AS period_end,board_key,items FROM upgraded WHERE verified_total>0
  ) snapshot ORDER BY period_end,board_key
), frozen AS (
  INSERT INTO desk_hot_npm_periods(period_end,catalog)
  SELECT period_end,(SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'name',entry->>'id','title',entry->>'title','url',entry->>'url','repo',entry->>'repo','summary',entry->>'summary')))
    FROM jsonb_array_elements(items) AS entry) FROM scopes
  ON CONFLICT (period_end) DO UPDATE SET catalog=excluded.catalog WHERE desk_hot_npm_periods.catalog IS NULL
)
UPDATE desk_hot_edition SET items='[]',featured_count=0,edition_day=NULL,as_of=NULL,signature=NULL
WHERE EXISTS (SELECT 1 FROM upgraded WHERE as_of IS NOT NULL);
CREATE TABLE IF NOT EXISTS desk_connections (
  id text PRIMARY KEY, team_id text NOT NULL, owner_id text NOT NULL,
  platform text NOT NULL CHECK (platform IN ('x','telegram')), label text NOT NULL,
  target_id text NOT NULL, secret text NOT NULL, active boolean NOT NULL DEFAULT true,
  UNIQUE(team_id,owner_id,platform,target_id)
);
CREATE TABLE IF NOT EXISTS desk_oauth (
  state text PRIMARY KEY, verifier text NOT NULL, team_id text NOT NULL, owner_id text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS desk_deliveries (
  id text PRIMARY KEY, team_id text NOT NULL, owner_id text NOT NULL, artifact_id text NOT NULL,
  artifact_version integer NOT NULL, connection_id text NOT NULL REFERENCES desk_connections(id),
  body text NOT NULL, attachments jsonb NOT NULL DEFAULT '[]', request_id text NOT NULL,
  scheduled_at timestamptz NOT NULL, version integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'scheduled', lease_until timestamptz, attempt_id text,
  receipt jsonb, actual_at timestamptz, detail text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(team_id,owner_id,request_id)
);
CREATE INDEX IF NOT EXISTS desk_deliveries_pending ON desk_deliveries(status,scheduled_at);
CREATE TABLE IF NOT EXISTS desk_delivery_attempts (
  id text PRIMARY KEY, delivery_id text NOT NULL REFERENCES desk_deliveries(id),
  started_at timestamptz NOT NULL DEFAULT now(), ended_at timestamptz, result text, detail text
);
CREATE TABLE IF NOT EXISTS desk_observations (
  delivery_id text NOT NULL REFERENCES desk_deliveries(id), metric text NOT NULL,
  boundary timestamptz NOT NULL, observed_at timestamptz NOT NULL,
  value bigint, source text NOT NULL, detail text,
  PRIMARY KEY(delivery_id,metric,boundary,source)
);
ALTER TABLE desk_delivery_attempts ADD COLUMN IF NOT EXISTS media_proof jsonb;
CREATE TABLE IF NOT EXISTS desk_inbound (
  enterprise_id text NOT NULL, bot_id text NOT NULL, msg_id text NOT NULL,
  team_id text NOT NULL, owner_id text NOT NULL, raw_text text NOT NULL, idea_id text,
  PRIMARY KEY(enterprise_id,bot_id,msg_id)
);
CREATE TABLE IF NOT EXISTS desk_metric_imports (
  id text PRIMARY KEY, team_id text NOT NULL, owner_id text NOT NULL, row_data jsonb NOT NULL,
  reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE desk_metric_imports ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
CREATE TABLE IF NOT EXISTS desk_history_days (
  delivery_id text NOT NULL REFERENCES desk_deliveries(id), day date NOT NULL, timezone text NOT NULL,
  metric text NOT NULL, value bigint NOT NULL, source text NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(delivery_id,day,timezone,metric,source)
);
CREATE TABLE IF NOT EXISTS desk_capture_runs (
  delivery_id text NOT NULL REFERENCES desk_deliveries(id), boundary timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 1, next_attempt timestamptz NOT NULL, complete boolean NOT NULL DEFAULT false,
  PRIMARY KEY (delivery_id,boundary)
);
CREATE INDEX IF NOT EXISTS desk_artifact_deliveries ON desk_deliveries(team_id,artifact_id,status);
-- Encrypted Work identity proof for an explicitly confirmed, immediate delivery.
-- Scheduled jobs use the member's independent offline delegation.
ALTER TABLE desk_deliveries ADD COLUMN IF NOT EXISTS online_ticket text;
ALTER TABLE desk_deliveries ADD COLUMN IF NOT EXISTS ticket_expires timestamptz;

CREATE TABLE IF NOT EXISTS desk_hot_directions (
 team_id text NOT NULL REFERENCES teams(id), owner_id text NOT NULL, id text NOT NULL,
 key text NOT NULL, label text NOT NULL, active boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(team_id,owner_id,id), UNIQUE(team_id,owner_id,key)
);
CREATE TABLE IF NOT EXISTS desk_hot_direction_results (
 team_id text NOT NULL REFERENCES teams(id), owner_id text NOT NULL, topic_id text NOT NULL,
 source_key text NOT NULL, item jsonb NOT NULL, observed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(team_id,owner_id,topic_id,source_key)
);
