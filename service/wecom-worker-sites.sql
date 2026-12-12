CREATE TABLE IF NOT EXISTS desk_wecom_workers (
  origin text PRIMARY KEY,
  seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS desk_wecom_worker_routes (
  team_id text PRIMARY KEY REFERENCES teams(id),
  origin text NOT NULL
);
