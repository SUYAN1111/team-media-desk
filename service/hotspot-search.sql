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
