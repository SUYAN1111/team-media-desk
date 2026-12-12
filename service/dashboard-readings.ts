// The denominator counts recorded checkpoints only. Quiet days and dates before
// lifecycle monitoring was enabled must not become fictitious missed reads.
export async function checkpointCoverage(db, {team,owner='',platform='',target='',media='',from=null,to=null,deliveryId=null}) {
  const {rows}=await db.query(`WITH scope AS (
    SELECT p.id,p.platform,t.timezone FROM desk_dashboard_posts p JOIN teams t ON t.id=p.team_id
    WHERE p.team_id=$1 AND ($2='' OR p.owner_id=$2) AND ($3='' OR p.platform=$3) AND ($4='' OR p.target=$4)
      AND ($5='' OR p.media=$5) AND ($8::text IS NULL OR p.id=$8)
      AND NOT EXISTS(SELECT 1 FROM desk_post_monitor m WHERE m.delivery_id=p.id AND m.redacted)
  ), points AS (
    SELECT p.id,p.platform,o.milestone_hours AS hours,o.boundary,
      bool_or(o.value IS NOT NULL) AS obtained,false AS waiting
    FROM scope p JOIN desk_observations o ON o.delivery_id=p.id AND o.source=p.platform
    WHERE o.milestone_hours IS NOT NULL AND ($6::date IS NULL OR (o.boundary AT TIME ZONE p.timezone)::date>=$6)
      AND ($7::date IS NULL OR (o.boundary AT TIME ZONE p.timezone)::date<=$7)
      AND ($7::date IS NULL OR (o.observed_at AT TIME ZONE p.timezone)::date<=$7)
    GROUP BY p.id,p.platform,o.milestone_hours,o.boundary
    UNION ALL SELECT p.id,p.platform,s.milestone_hours,s.next_at,false,true FROM scope p
      JOIN desk_monitor_schedule s ON s.delivery_id=p.id
      WHERE s.next_at<=now() AND s.status NOT IN('paused','archived')
      AND ($6::date IS NULL OR (s.next_at AT TIME ZONE p.timezone)::date>=$6)
      AND ($7::date IS NULL OR (s.next_at AT TIME ZONE p.timezone)::date<=$7)
  ), unique_points AS (
    SELECT id,platform,hours,boundary,bool_or(obtained) AS obtained,bool_and(waiting) AS waiting
    FROM points GROUP BY id,platform,hours,boundary
  ) SELECT platform,hours,count(*)::int AS expected,count(*) FILTER(WHERE obtained)::int AS known,
    count(*) FILTER(WHERE waiting)::int AS waiting FROM unique_points GROUP BY platform,hours ORDER BY hours,platform`,
    [team,owner,platform,target,media,from,to,deliveryId])
  return rows
}

// An interval belongs to a bucket only when both observations occurred in that bucket.
// A period-end total uses each post's last successful observation, including a stale one.
export async function measuredMetrics(db, filters, unit, periodTotal) {
  const {team,owner,platform,target,media,from,to} = filters
  const {rows} = await db.query(`WITH limits AS (
    SELECT timezone, $2::date::timestamp AT TIME ZONE timezone AS since,
      ($3::date+1)::timestamp AT TIME ZONE timezone AS until FROM teams WHERE id=$1
  ), posts AS (
    SELECT p.id,p.platform FROM desk_dashboard_posts p CROSS JOIN limits l
    WHERE p.team_id=$1 AND p.actual_at<l.until AND ($4='' OR p.owner_id=$4)
      AND ($5='' OR p.platform=$5) AND ($6='' OR p.target=$6) AND ($7='' OR p.media=$7)
      AND NOT EXISTS(SELECT 1 FROM desk_post_monitor m WHERE m.delivery_id=p.id AND m.redacted)
  ), readings AS (
    SELECT o.delivery_id,o.metric,o.source,o.value,o.observed_at FROM desk_observations o
    UNION ALL SELECT b.delivery_id,b.metric,b.source,b.value,b.observed_at FROM desk_observation_baseline b
    WHERE NOT EXISTS(SELECT 1 FROM desk_observations o WHERE o.delivery_id=b.delivery_id AND o.metric=b.metric
      AND o.source=b.source AND o.boundary=b.boundary)
  ), points AS (
    SELECT p.id,p.platform||'.'||o.metric AS metric,o.value,o.observed_at,
      CASE WHEN $9 THEN $3::date ELSE date_trunc($8,o.observed_at AT TIME ZONE l.timezone)::date END AS bucket
    FROM posts p JOIN readings o ON o.delivery_id=p.id AND o.source=p.platform
    JOIN desk_dashboard_fields f ON f.platform=o.source AND f.field=o.metric CROSS JOIN limits l
    WHERE o.observed_at>=l.since AND o.observed_at<l.until
  ), per_post AS (
    SELECT id,metric,bucket,(array_agg(value ORDER BY observed_at DESC) FILTER (WHERE value IS NOT NULL))[1] AS latest,
      (array_agg(value ORDER BY observed_at) FILTER (WHERE value IS NOT NULL))[1] AS first,
      count(value)::int AS reads,max(observed_at) FILTER (WHERE value IS NOT NULL) AS observed_at
    FROM points GROUP BY id,metric,bucket
  ), ranges AS (
    SELECT bucket AS day,metric,sum(latest)::float8 AS value,
      sum(latest-first) FILTER (WHERE reads>=2)::float8 AS change,
      count(latest)::int AS known,count(*)::int AS expected,count(*) FILTER(WHERE reads>=2)::int AS comparisons,
      max(observed_at) AS "observedAt" FROM per_post GROUP BY bucket,metric
  ), closing AS (
    SELECT $3::date AS day,p.platform||'.'||f.field AS metric,sum(last.value)::float8 AS value,
      count(last.value)::int AS known,count(*)::int AS expected,max(last.observed_at) AS "observedAt"
    FROM posts p JOIN desk_dashboard_fields f ON f.platform=p.platform CROSS JOIN limits l
    LEFT JOIN LATERAL (
      (SELECT o.value,o.observed_at FROM desk_observations o WHERE o.delivery_id=p.id
        AND o.source=p.platform AND o.metric=f.field AND o.value IS NOT NULL AND o.observed_at<l.until
        ORDER BY o.observed_at DESC LIMIT 1)
      UNION ALL (SELECT a.value,a.observed_at FROM desk_observation_baseline a WHERE a.delivery_id=p.id
        AND a.source=p.platform AND a.metric=f.field AND a.value IS NOT NULL AND a.observed_at<l.until)
      ORDER BY observed_at DESC LIMIT 1
    ) last ON true WHERE $9 GROUP BY p.platform,f.field
  )
  SELECT day::text,metric,value,change,known,expected,comparisons,"observedAt" FROM ranges WHERE NOT $9
  UNION ALL SELECT c.day::text,c.metric,c.value,r.change,c.known,c.expected,
    coalesce(r.comparisons,0),c."observedAt" FROM closing c LEFT JOIN ranges r USING(day,metric)
  ORDER BY 1,2`, [team,from,to,owner,platform,target,media,unit,periodTotal])
  return rows
}
