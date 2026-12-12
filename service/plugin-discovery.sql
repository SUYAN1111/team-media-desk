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
