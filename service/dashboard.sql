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
