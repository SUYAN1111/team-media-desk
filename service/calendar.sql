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
