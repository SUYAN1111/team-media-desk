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
