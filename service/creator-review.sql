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
