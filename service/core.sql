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
