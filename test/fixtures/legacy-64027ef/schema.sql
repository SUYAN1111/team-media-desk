-- Frozen in migration order from 64027ef:service/. Do not update when changing the current migrations.
-- 64027ef:service/schema.sql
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
-- 64027ef:service/core.sql
CREATE TABLE IF NOT EXISTS desk_records (
  team_id text NOT NULL,
  id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('idea','material','draft','artifact','style')),
  author_id text NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  subtype text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  data jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  first_published_at timestamptz,
  modified_at timestamptz,
  PRIMARY KEY(team_id,id)
);
CREATE INDEX IF NOT EXISTS desk_team_kind_time ON desk_records(team_id,kind,created_at DESC);
ALTER TABLE desk_records ADD COLUMN IF NOT EXISTS archived_at timestamptz;
CREATE INDEX IF NOT EXISTS desk_author_records ON desk_records(team_id,author_id,kind);
-- Classify archived works by their actual attachments, including old string-only file references.
CREATE OR REPLACE FUNCTION desk_artifact_kind(team text, data jsonb)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN bool_or(f.mime LIKE 'video/%') THEN
    CASE WHEN bool_or(f.mime LIKE 'image/%') THEN 'mixed' ELSE 'video' END
    ELSE 'article' END
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(data->'attachments')='array'
    THEN data->'attachments' ELSE '[]'::jsonb END) a
  JOIN desk_files f ON f.id=coalesce(a->>'id',a#>>'{}') AND f.team_id=team
$$;
CREATE INDEX IF NOT EXISTS desk_record_tags ON desk_records USING gin(tags);
CREATE TABLE IF NOT EXISTS desk_versions (
  team_id text NOT NULL,
  id text NOT NULL,
  version integer NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY(team_id,id,version),
  FOREIGN KEY(team_id,id) REFERENCES desk_records(team_id,id)
);
UPDATE desk_records SET subtype=desk_artifact_kind(team_id,data) WHERE kind='artifact' AND subtype='script';
UPDATE desk_versions SET snapshot=jsonb_set(snapshot,'{kind}',to_jsonb(desk_artifact_kind(team_id,snapshot->'data')))
WHERE snapshot->>'entityType'='artifact' AND snapshot->>'kind'='script';
CREATE TABLE IF NOT EXISTS desk_activity (
  team_id text NOT NULL, metric text NOT NULL, source_id text NOT NULL,
  draft_id text NOT NULL DEFAULT '', day_key text NOT NULL DEFAULT '',
  owner_id text NOT NULL, actor_id text NOT NULL, origin text NOT NULL DEFAULT '',
  happened_at timestamptz, PRIMARY KEY(team_id,metric,source_id,draft_id,day_key)
);
CREATE TABLE IF NOT EXISTS desk_idea_copy_feed (
  team_id text NOT NULL, id text NOT NULL, version integer NOT NULL,
  verified boolean NOT NULL, content_key text NOT NULL,
  visible_since timestamptz, content_changed_at timestamptz,
  PRIMARY KEY(team_id,id), FOREIGN KEY(team_id,id) REFERENCES desk_records(team_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS desk_idea_copy_source ON desk_records(team_id,author_id,(data->'origin'->>'id'),(data->'origin'->>'version'))
 WHERE kind='idea' AND data ? 'origin';
CREATE INDEX IF NOT EXISTS desk_activity_time ON desk_activity(team_id,happened_at,owner_id);

-- A material copied through several colleagues still credits its first contributor.
CREATE OR REPLACE FUNCTION desk_material_origins(t text, ids text[])
RETURNS TABLE(id text,author_id text) LANGUAGE sql STABLE AS $$
  WITH RECURSIVE chain(selected,current,author,parent,path) AS (
    SELECT m.id,m.id,m.author_id,m.data->'origin'->>'id',ARRAY[m.id]
      FROM desk_records m WHERE m.team_id=t AND m.id=ANY(ids) AND m.kind='material'
    UNION ALL
    SELECT c.selected,m.id,m.author_id,m.data->'origin'->>'id',c.path||m.id
      FROM chain c JOIN desk_records m ON m.team_id=t AND m.id=c.parent AND m.kind='material'
      WHERE NOT m.id=ANY(c.path)
  ), roots AS (
    SELECT DISTINCT ON (selected) current,author FROM chain ORDER BY selected,cardinality(path) DESC
  ) SELECT DISTINCT current,author FROM roots
$$;
CREATE TABLE IF NOT EXISTS desk_positions (
  team_id text NOT NULL,
  owner_id text NOT NULL,
  idea_id text NOT NULL,
  x double precision NOT NULL,
  y double precision NOT NULL,
  r double precision NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY(team_id,owner_id,idea_id),
  FOREIGN KEY(team_id,idea_id) REFERENCES desk_records(team_id,id)
);
CREATE INDEX IF NOT EXISTS desk_board ON desk_positions(team_id,owner_id);
CREATE TABLE IF NOT EXISTS desk_preferences (
  team_id text NOT NULL, user_id text NOT NULL, data jsonb NOT NULL,
  PRIMARY KEY(team_id,user_id)
);
CREATE TABLE IF NOT EXISTS desk_requests (
  team_id text NOT NULL, user_id text NOT NULL, key text NOT NULL, fingerprint text NOT NULL,
  response jsonb, PRIMARY KEY(team_id,user_id,key)
);
CREATE TABLE IF NOT EXISTS desk_undo (
  seq bigserial PRIMARY KEY, team_id text NOT NULL, user_id text NOT NULL,
  target text NOT NULL, operation text NOT NULL, prior jsonb NOT NULL,
  after_version integer NOT NULL, consumed boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS desk_member_undo ON desk_undo(team_id,user_id,seq DESC) WHERE NOT consumed;
CREATE TABLE IF NOT EXISTS desk_migration_files (
  team_id text NOT NULL, user_id text NOT NULL, digest text NOT NULL, name text NOT NULL,
  descriptor jsonb NOT NULL, PRIMARY KEY(team_id,user_id,digest,name)
);

CREATE TABLE IF NOT EXISTS desk_material_captures (
  team_id text NOT NULL, capture_key text NOT NULL, material_id text NOT NULL,
  PRIMARY KEY(team_id,capture_key),
  FOREIGN KEY(team_id,material_id) REFERENCES desk_records(team_id,id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE IF NOT EXISTS desk_material_feedback (
  team_id text NOT NULL,
  material_id text NOT NULL,
  id text NOT NULL,
  version integer NOT NULL,
  author_id text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(team_id,material_id,id),
  FOREIGN KEY(team_id,material_id,version) REFERENCES desk_versions(team_id,id,version)
);

CREATE INDEX IF NOT EXISTS desk_material_usage
  ON desk_activity(team_id,source_id) WHERE metric='materialUses';


CREATE TABLE IF NOT EXISTS desk_hot_idea_notes (
  team_id text NOT NULL, idea_id text NOT NULL, id text NOT NULL, author_id text NOT NULL,
  draft text NOT NULL DEFAULT '', body text NOT NULL DEFAULT '',
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('public','private')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), modified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(team_id,idea_id,id), FOREIGN KEY(team_id,idea_id) REFERENCES desk_records(team_id,id)
);

CREATE TABLE IF NOT EXISTS desk_makings (
  team_id text NOT NULL, id text NOT NULL, author_id text NOT NULL,
  brief text NOT NULL, files jsonb NOT NULL DEFAULT '[]', plan jsonb,
  status text NOT NULL DEFAULT 'started', problem text NOT NULL DEFAULT '',
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY(team_id,id), FOREIGN KEY(team_id,id) REFERENCES desk_records(team_id,id)
);
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS preparing_until timestamptz;

CREATE TABLE IF NOT EXISTS desk_artifact_comments (
  team_id text NOT NULL, artifact_id text NOT NULL, id text NOT NULL,
  version integer NOT NULL, author_id text NOT NULL, body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(team_id,artifact_id,id),
  FOREIGN KEY(team_id,artifact_id,version) REFERENCES desk_versions(team_id,id,version)
);
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS excluded_files jsonb NOT NULL DEFAULT '[]';
ALTER TABLE desk_makings ADD COLUMN IF NOT EXISTS requires_template boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS desk_import_staging (
  team_id text NOT NULL, user_id text NOT NULL, digest text NOT NULL, name text NOT NULL,
  file_id text NOT NULL UNIQUE, PRIMARY KEY(team_id,user_id,digest,name)
);
-- 64027ef:service/jobs.sql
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
-- 64027ef:service/creation.sql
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
-- 64027ef:service/extras.sql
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
-- 64027ef:service/calendar.sql
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS display_name text;
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS avatar_url text;
ALTER TABLE desk_deliveries ADD COLUMN IF NOT EXISTS confirmed_at timestamptz;
ALTER TABLE desk_deliveries ADD COLUMN IF NOT EXISTS time_retry_at timestamptz;
-- Separate legacy receipt times from platform-confirmed publication dates.
UPDATE desk_deliveries
SET confirmed_at=COALESCE((SELECT max(a.ended_at) FROM desk_delivery_attempts a WHERE a.delivery_id=desk_deliveries.id),actual_at,created_at),
    actual_at=CASE WHEN receipt->>'sentAt' IS NOT NULL THEN (receipt->>'sentAt')::timestamptz END
WHERE status='sent' AND confirmed_at IS NULL;
CREATE INDEX IF NOT EXISTS desk_calendar_published ON desk_deliveries(team_id,actual_at,owner_id) WHERE status='sent';
CREATE INDEX IF NOT EXISTS desk_pending_platform_time ON desk_deliveries(time_retry_at) WHERE status='sent' AND actual_at IS NULL;
-- 64027ef:service/accounts.sql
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
-- 64027ef:service/dashboard.sql
CREATE OR REPLACE VIEW desk_dashboard_posts AS
  SELECT d.id,d.team_id,d.owner_id,c.platform,c.target_id AS target,c.label,d.artifact_id,
    d.artifact_version,d.receipt,d.actual_at,
    coalesce(v.snapshot->>'title',d.body) AS title,
    CASE WHEN jsonb_array_length(d.attachments)=0 THEN 'text'
         WHEN jsonb_array_length(d.attachments)>1 THEN 'album'
         WHEN EXISTS (SELECT 1 FROM desk_files f WHERE f.team_id=d.team_id AND f.id=d.attachments->>0
           AND f.mime LIKE 'video/%') THEN 'video' ELSE 'image' END AS media,d.confirmed_at
  FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
  LEFT JOIN desk_versions v ON v.team_id=d.team_id AND v.id=d.artifact_id AND v.version=d.artifact_version
  WHERE d.status='sent' AND d.actual_at IS NOT NULL;

CREATE OR REPLACE VIEW desk_dashboard_fields(platform,field) AS VALUES
 ('x','impression_count'),('x','like_count'),('x','reply_count'),('x','retweet_count'),
 ('x','quote_count'),('x','bookmark_count'),('telegram','views'),('telegram','forwards');

CREATE TABLE IF NOT EXISTS desk_post_monitor (
  delivery_id text PRIMARY KEY REFERENCES desk_deliveries(id), active boolean NOT NULL DEFAULT true,
  redacted boolean NOT NULL DEFAULT false, cleanup_pending boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS desk_archive_gc (
  object_key text PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS desk_dashboard_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), started_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS desk_dashboard_dirty (
  team_id text NOT NULL, day date NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(team_id,day)
);
CREATE INDEX IF NOT EXISTS desk_official_observed_time ON desk_observations(boundary, delivery_id)
  WHERE source IN ('x','telegram');
CREATE INDEX IF NOT EXISTS desk_metric_actual_time ON desk_observations(delivery_id,source,metric,observed_at DESC);
CREATE INDEX IF NOT EXISTS desk_actual_time ON desk_observations(observed_at);
CREATE INDEX IF NOT EXISTS desk_success_time ON desk_deliveries(team_id,actual_at,owner_id) WHERE status='sent';
CREATE INDEX IF NOT EXISTS desk_report_delivery_time ON desk_deliveries(team_id,coalesce(actual_at,scheduled_at));
CREATE TABLE IF NOT EXISTS desk_dashboard_period (
  team_id text NOT NULL, unit text NOT NULL, day date NOT NULL, owner_id text NOT NULL,
  platform text NOT NULL, target text NOT NULL, media text NOT NULL, metric text NOT NULL,
  value bigint, change bigint, known integer NOT NULL DEFAULT 0, expected integer NOT NULL DEFAULT 0,
  changed_count integer NOT NULL DEFAULT 0, observed_at timestamptz,
  PRIMARY KEY(team_id,unit,day,owner_id,platform,target,media,metric)
);
CREATE TABLE IF NOT EXISTS desk_observation_archives (
  team_id text NOT NULL, month date NOT NULL, delivery_id text NOT NULL, object_key text PRIMARY KEY,
  checksum text NOT NULL, row_count int NOT NULL, stored_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS desk_archive_month ON desk_observation_archives(team_id,month,delivery_id);
CREATE TABLE IF NOT EXISTS desk_observation_baseline (
  delivery_id text NOT NULL, metric text NOT NULL, source text NOT NULL, boundary timestamptz NOT NULL,
  value bigint, observed_at timestamptz NOT NULL, PRIMARY KEY(delivery_id,metric,source)
);
CREATE OR REPLACE FUNCTION desk_mark_day(t text, d date) RETURNS void LANGUAGE sql AS $$
  INSERT INTO desk_dashboard_dirty(team_id,day) SELECT t,d WHERE d IS NOT NULL
  ON CONFLICT(team_id,day) DO UPDATE SET updated_at=now()
$$;
CREATE OR REPLACE FUNCTION desk_dirty_batch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Queue each affected team/day once per capture batch, including the next day's comparison.
  INSERT INTO desk_dashboard_dirty(team_id,day)
    SELECT DISTINCT p.team_id,(o.observed_at AT TIME ZONE h.timezone)::date+delta.n
    FROM changed o JOIN desk_deliveries p ON p.id=o.delivery_id JOIN teams h ON h.id=p.team_id
    CROSS JOIN (VALUES (0),(1)) delta(n) WHERE o.source IN ('x','telegram')
    ORDER BY 1,2 ON CONFLICT(team_id,day) DO UPDATE SET updated_at=now();
  RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION desk_dirty_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.happened_at IS NOT NULL THEN
    PERFORM desk_mark_day(NEW.team_id,(NEW.happened_at AT TIME ZONE
      (SELECT timezone FROM teams WHERE id=NEW.team_id))::date);
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION desk_dirty_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE z text;
BEGIN
  SELECT timezone INTO z FROM teams WHERE id=NEW.team_id;
  IF TG_OP='UPDATE' AND OLD.status='sent' THEN
    PERFORM desk_mark_day(OLD.team_id,(OLD.actual_at AT TIME ZONE z)::date);
  END IF;
  IF NEW.status='sent' THEN PERFORM desk_mark_day(NEW.team_id,(NEW.actual_at AT TIME ZONE z)::date); END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS desk_observation_changed ON desk_observations;
CREATE OR REPLACE TRIGGER desk_observations_inserted AFTER INSERT ON desk_observations
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION desk_dirty_batch();
CREATE OR REPLACE TRIGGER desk_observations_updated AFTER UPDATE ON desk_observations
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION desk_dirty_batch();
CREATE OR REPLACE TRIGGER desk_activity_changed AFTER INSERT ON desk_activity
  FOR EACH ROW EXECUTE FUNCTION desk_dirty_activity();
CREATE OR REPLACE TRIGGER desk_delivery_changed AFTER INSERT OR UPDATE OF actual_at,status ON desk_deliveries
  FOR EACH ROW EXECUTE FUNCTION desk_dirty_delivery();
DO $$
BEGIN
  INSERT INTO desk_dashboard_state(singleton) VALUES(true) ON CONFLICT DO NOTHING;
  IF FOUND THEN
    INSERT INTO desk_activity(team_id,metric,source_id,owner_id,actor_id,origin,happened_at)
      SELECT team_id,CASE kind WHEN 'idea' THEN 'ideas' WHEN 'material' THEN 'materials' ELSE 'artifacts' END,
        id,author_id,author_id,CASE WHEN data ? 'origin' THEN 'copy' ELSE coalesce(data->'source'->>'type','original') END,
        coalesce(first_published_at,created_at)
      FROM desk_records WHERE kind IN ('idea','material','artifact') ON CONFLICT DO NOTHING;
    -- Prior uses have reliable identities but old versions do not record the time a reference was added.
    INSERT INTO desk_activity(team_id,metric,source_id,draft_id,owner_id,actor_id)
      SELECT v.team_id,'materialUses',m.id,v.id,m.author_id,v.snapshot->>'authorId'
      FROM desk_versions v CROSS JOIN LATERAL jsonb_array_elements(coalesce(v.snapshot->'data'->'materials','[]'::jsonb)) ref
      CROSS JOIN LATERAL desk_material_origins(v.team_id,ARRAY[ref->>'id']) m
      WHERE v.snapshot->>'entityType'='draft' ON CONFLICT DO NOTHING;
    INSERT INTO desk_activity(team_id,metric,source_id,draft_id,owner_id,actor_id)
      SELECT d.team_id,'ideaUses',i.id,d.id,i.author_id,d.author_id FROM desk_records d JOIN desk_records i
        ON d.team_id=i.team_id AND i.id=d.data->>'rootIdeaId' AND i.kind='idea'
      WHERE d.kind='draft' ON CONFLICT DO NOTHING;
    INSERT INTO desk_dashboard_dirty(team_id,day)
      SELECT d.team_id,(o.boundary AT TIME ZONE t.timezone)::date FROM desk_observations o
      JOIN desk_deliveries d ON d.id=o.delivery_id JOIN teams t ON t.id=d.team_id
      WHERE o.source IN ('x','telegram') GROUP BY 1,2 ON CONFLICT DO NOTHING;
    INSERT INTO desk_dashboard_dirty(team_id,day)
      SELECT d.team_id,(actual_at AT TIME ZONE t.timezone)::date FROM desk_deliveries d
      JOIN teams t ON t.id=d.team_id WHERE status='sent' AND actual_at IS NOT NULL
      GROUP BY 1,2 ON CONFLICT DO NOTHING;
  END IF;
END $$;

-- 64027ef:service/team-publish-x.sql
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
-- 64027ef:service/team-publish-telegram.sql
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
-- 64027ef:service/lifecycle.sql
-- Ages are measured from publication, in hours. next_at is the intended observation
-- time. retry_at is a lease or backoff and must never replace the observation time.
CREATE TABLE IF NOT EXISTS desk_monitor_schedule (
  delivery_id text PRIMARY KEY REFERENCES desk_deliveries(id) ON DELETE CASCADE,
  next_at timestamptz, milestone_hours integer, last_hours integer NOT NULL DEFAULT 0,
  focus boolean NOT NULL DEFAULT false, evergreen boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'planned', last_error text, retry_at timestamptz,
  revision text, lease text, attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS desk_monitor_due ON desk_monitor_schedule(next_at) WHERE next_at IS NOT NULL;
ALTER TABLE desk_observations ADD COLUMN IF NOT EXISTS milestone_hours integer;
CREATE TABLE IF NOT EXISTS desk_read_budget (
  team_id text PRIMARY KEY REFERENCES teams(id), monthly_cents integer NOT NULL CHECK(monthly_cents>=0)
);
CREATE TABLE IF NOT EXISTS desk_read_usage (
  team_id text REFERENCES teams(id), month date NOT NULL, units integer NOT NULL DEFAULT 0,
  PRIMARY KEY(team_id,month)
);
CREATE TABLE IF NOT EXISTS desk_x_read_gate (
  team_id text PRIMARY KEY REFERENCES teams(id), retry_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS desk_telegram_read_gate (
  account_key text PRIMARY KEY, until_at timestamptz NOT NULL, lease text
);
CREATE TABLE IF NOT EXISTS desk_monitor_denied (
  team_id text NOT NULL, platform text NOT NULL, revision text NOT NULL, target text NOT NULL,
  reason text NOT NULL, PRIMARY KEY(team_id,platform,revision,target)
);
CREATE OR REPLACE FUNCTION desk_next_milestone(age_hours numeric, focus boolean, evergreen boolean)
RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(min(h), CASE WHEN evergreen THEN greatest(2880, (floor(age_hours/720)+1)::integer*720) END)
  FROM unnest(ARRAY[2,6,12,24,72,168,336,720,1440,2160]) h
  WHERE h>age_hours AND (focus OR h NOT IN(6,12))
$$;
-- During an upgrade, begin at the first future checkpoint. No historical readings
-- are invented. The trigger initializes new deliveries even while the worker is down.
INSERT INTO desk_monitor_schedule(delivery_id,next_at,milestone_hours,status)
  SELECT id,origin+h*interval '1 hour',h,CASE WHEN h IS NULL THEN 'archived' ELSE 'planned' END
  FROM desk_deliveries CROSS JOIN LATERAL (SELECT coalesce(actual_at,confirmed_at) AS origin) o
  CROSS JOIN LATERAL (SELECT desk_next_milestone(extract(epoch FROM now()-origin)/3600,false,false) AS h) point
  WHERE status='sent' AND origin IS NOT NULL ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION desk_start_monitor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status='sent' AND coalesce(NEW.actual_at,NEW.confirmed_at) IS NOT NULL THEN
    INSERT INTO desk_monitor_schedule(delivery_id,next_at,milestone_hours)
      VALUES(NEW.id,coalesce(NEW.actual_at,NEW.confirmed_at)+interval '2 hours',2) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS desk_start_monitor ON desk_deliveries;
CREATE TRIGGER desk_start_monitor AFTER INSERT OR UPDATE OF status,actual_at,confirmed_at ON desk_deliveries
  FOR EACH ROW EXECUTE FUNCTION desk_start_monitor();
-- 64027ef:service/creator-review.sql
CREATE TABLE IF NOT EXISTS desk_creator_analysis (
  team_id text NOT NULL,
  owner_id text NOT NULL,
  delivery_id text NOT NULL REFERENCES desk_deliveries(id) ON DELETE CASCADE,
  evidence_key text NOT NULL,
  model_key text NOT NULL,
  lease text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  result jsonb,
  PRIMARY KEY(team_id,owner_id,delivery_id,evidence_key,model_key),
  FOREIGN KEY(team_id,owner_id) REFERENCES team_members(team_id,user_id)
);
-- 64027ef:service/hotspot-search.sql
-- A disappearing item keeps its last verified appearance on each board.
CREATE TABLE IF NOT EXISTS desk_hot_archive (
  board_key text NOT NULL, item_id text NOT NULL, source_key text NOT NULL,
  search_id text NOT NULL, as_of timestamptz NOT NULL, item jsonb NOT NULL,
  ref_url text NOT NULL, title_terms text NOT NULL, identifier_terms text NOT NULL,
  summary_terms text NOT NULL, source_terms text NOT NULL,
  PRIMARY KEY(board_key,item_id)
);
CREATE INDEX IF NOT EXISTS desk_hot_archive_group ON desk_hot_archive(search_id);
CREATE INDEX IF NOT EXISTS desk_hot_archive_url ON desk_hot_archive(md5(ref_url));
CREATE TABLE IF NOT EXISTS desk_hot_search_excerpts (
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  url_hash text NOT NULL, url text NOT NULL, excerpt text NOT NULL,
  PRIMARY KEY(team_id,url_hash)
);
CREATE INDEX IF NOT EXISTS desk_hot_saved_sources ON desk_records(team_id,md5(data->'source'->>'url'))
  WHERE kind IN ('idea','material') AND data->'source'->>'type'='hot';
-- 64027ef:service/wecom-forms.sql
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
-- 64027ef:service/wecom-worker-sites.sql
CREATE TABLE IF NOT EXISTS desk_wecom_workers (
  origin text PRIMARY KEY,
  seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS desk_wecom_worker_routes (
  team_id text PRIMARY KEY REFERENCES teams(id),
  origin text NOT NULL
);
-- 64027ef:service/plugin-discovery.sql
-- Retire the regenerable npm census cache; saved ideas/materials are separate records.
INSERT INTO desk_hot_boards(board_key) VALUES ('dsh-popular'),('dsh-discover') ON CONFLICT DO NOTHING;
DELETE FROM desk_hot_npm_samples;
DELETE FROM desk_hot_npm_periods;
WITH retired AS (
  DELETE FROM desk_hot_boards WHERE board_key IN ('dsh-downloads','dsh-growth') RETURNING board_key
)
UPDATE desk_hot_edition SET signature=NULL,edition_day=NULL,as_of=NULL,items='[]',featured_count=0
WHERE EXISTS(SELECT 1 FROM retired);
UPDATE desk_hot_boards SET items=(SELECT jsonb_agg(value ORDER BY n)
  FROM jsonb_array_elements(items) WITH ORDINALITY AS entries(value,n) WHERE n<=30),
  previous_items='[]',previous_as_of=NULL,next_fetch=LEAST(next_fetch,now()),revision=revision+1
WHERE board_key='hn' AND jsonb_array_length(items)>30;
