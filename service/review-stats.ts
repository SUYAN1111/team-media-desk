import { createHash } from 'node:crypto'
import { limits } from '../src/capability-rules.js'
import { externalCards, internalMetrics } from './metrics.ts'
import { postReadingSeries, publishedPosts } from './post-views.ts'
import { postsContext } from './posts.ts'
import { referenceKey, reviewReferences } from './review-sources.ts'
import { calendarDaysBetween, periodKey, periodRange, previousPeriod, teamDay } from './team-time.ts'
import { anonymize, materialRatingSample } from './visibility.ts'

const interval=(column,day)=>column+(day?' > $2 AND ':' >= $2 AND ')+column+(day?' <= $3':' < $3')
const countBy=(rows,key)=>Object.fromEntries([...new Set(rows.map(row=>row[key]))].map(id=>[id,
  anonymize(rows.filter(row=>row[key]===id),row=>row)]))

export async function reviewBounds(db,teamId,{from,to}) {
  const {rows:[row]}=await db.query(`SELECT
    ($2::date::timestamp AT TIME ZONE timezone)::text AS "since",
    (($3::date+1)::timestamp AT TIME ZONE timezone)::text AS "until"
    FROM teams WHERE id=$1`,[teamId,from,to])
  return row
}

export async function evaluationStatistics(db,teamId,{since,until},day=false) {
  const args=[teamId,since,until]
  const {rows:scores}=await db.query(`SELECT
    i.material_id AS "materialId",coalesce(m.title,i.material_id) AS material,i.rating,i.reasons,
    coalesce(a.data#>>'{making,format}',a.subtype,'unknown') AS format
    FROM desk_evaluation_items i
    JOIN desk_evaluations e ON e.team_id=i.team_id AND e.id=i.evaluation_id
    JOIN desk_records a ON a.team_id=e.team_id AND a.id=e.artifact_id AND a.kind='artifact'
    LEFT JOIN desk_records m ON m.team_id=i.team_id AND m.id=i.material_id AND m.kind='material'
    WHERE i.team_id=$1 AND `+interval('i.updated_at',day),args)
  const {rows:[events]}=await db.query(`SELECT
    (SELECT count(*)::int FROM desk_evaluation_history h
      CROSS JOIN LATERAL jsonb_array_elements(h.snapshot->'items') AS old(item)
      LEFT JOIN desk_evaluation_history n ON n.team_id=h.team_id AND n.evaluation_id=h.evaluation_id AND n.version=h.version+1
      LEFT JOIN LATERAL (
        SELECT item FROM jsonb_array_elements(n.snapshot->'items') AS next_score(item)
        WHERE item->>'materialId'=old.item->>'materialId'
      ) next ON true
      LEFT JOIN desk_evaluation_items live ON live.team_id=h.team_id AND live.evaluation_id=h.evaluation_id
        AND live.material_id=old.item->>'materialId'
      WHERE h.team_id=$1 AND 'scores'=ANY(h.changed)
        AND old.item IS DISTINCT FROM CASE WHEN n.version IS NOT NULL THEN next.item
        WHEN live.material_id IS NOT NULL THEN jsonb_build_object('materialId',live.material_id,
          'materialVersion',live.material_version,'rating',live.rating,'reasons',live.reasons) END
        AND `+interval('h.replaced_at',day)+`) AS "changedRatings",
    (SELECT count(*)::int FROM desk_evaluations e WHERE team_id=$1 AND recommendation IS NOT NULL
      AND `+interval('e.scores_updated_at',day)+`) AS "recommendationsRated",
    (SELECT count(*)::int FROM desk_evaluations e WHERE team_id=$1 AND body~'[^[:space:]]'
      AND `+interval('e.text_updated_at',day)+`) AS "evaluationText",
    (SELECT count(*)::int FROM desk_material_feedback f WHERE team_id=$1
      AND `+interval('f.created_at',day)+`) AS feedback,
    (SELECT count(*)::int FROM desk_artifact_comments c WHERE team_id=$1
      AND `+interval('c.created_at',day)+`) AS comments,
    (SELECT count(*)::int FROM desk_artifact_likes l WHERE team_id=$1
      AND `+interval('l.created_at',day)+`) AS likes`,args)
  const materials=countBy(scores,'materialId'), names=new Map(scores.map(row=>[row.materialId,row.material]))
  const priorities=[]
  for (const [materialId,counts] of Object.entries(materials)) {
    const rank=counts.reasons
    if (rank['过时或有错']||rank['用不了']||(rank['不相关']??0)>=limits.irrelevantHighlight)
      priorities.push({materialId,title:names.get(materialId),
        urgent:Boolean(rank['过时或有错']||rank['用不了']),irrelevant:(rank['不相关']??0)>=limits.irrelevantHighlight})
  }
  priorities.sort((a,b)=>Number(b.urgent)-Number(a.urgent)||a.materialId.localeCompare(b.materialId))
  return {ratings:anonymize(scores,row=>row),
    byMaterial:Object.entries(materials).map(([materialId,data])=>({materialId,title:names.get(materialId),...materialRatingSample(data.total,data)})),
    byFormat:countBy(scores,'format'), priorities, ...events}
}

export async function materialScoreTotals(db,teamId,ids) {
  if (!ids.length) return {}
  const {rows}=await db.query(
    'SELECT material_id AS "materialId",rating FROM desk_evaluation_items WHERE team_id=$1 AND material_id=ANY($2::text[])',
    [teamId,ids])
  return countBy(rows,'materialId')
}

function dateOffset(day,offset) {
  const date=new Date(day+'T00:00:00Z')
  date.setUTCDate(date.getUTCDate()+offset)
  return date.toISOString().slice(0,10)
}

const lowerLevel={week:'day',month:'week',year:'month'}

async function relevantEvents(db,teamId,bounds) {
  const {rows}=await db.query(`SELECT kind,id,change FROM (
    SELECT 'evaluation' AS kind,id,version::text AS change FROM desk_evaluations
      WHERE team_id=$1 AND (scores_updated_at OR_NULL OR text_updated_at OR_NULL)
    UNION ALL SELECT 'score',evaluation_id||':'||material_id,updated_at::text FROM desk_evaluation_items
      WHERE team_id=$1 AND updated_at OR_NULL
    UNION ALL SELECT 'feedback',id,version::text FROM desk_material_feedback WHERE team_id=$1 AND created_at OR_NULL
    UNION ALL SELECT 'comment',id,version::text FROM desk_artifact_comments WHERE team_id=$1 AND created_at OR_NULL
    UNION ALL SELECT 'like',artifact_id||':'||user_id,created_at::text FROM desk_artifact_likes WHERE team_id=$1 AND created_at OR_NULL
    UNION ALL SELECT 'run',id,status FROM desk_ai_runs WHERE team_id=$1 AND created_at OR_NULL AND card_id NOT IN ('T10','T11','T12','T16')
    UNION ALL SELECT 'recommendation',id,coalesce(chosen_at::text,'') FROM desk_recommendations WHERE team_id=$1 AND created_at OR_NULL
    UNION ALL SELECT 'exposure',search_id||':'||topic_id||':'||source_key,shown::text FROM desk_direction_exposures
      WHERE team_id=$1 AND shown_at OR_NULL
    UNION ALL SELECT 'demand',id,version::text FROM desk_demands
      WHERE team_id=$1 AND (created_at OR_NULL OR met_at OR_NULL)
    UNION ALL SELECT 'issue',id,version::text FROM desk_issues WHERE team_id=$1 AND
      (created_at OR_NULL OR adopted_at OR_NULL OR verified_at OR_NULL)
    UNION ALL SELECT 'reading',post_id||':'||batch_id||':'||metric,value::text||':'||approximate::text FROM desk_post_readings
      WHERE team_id=$1 AND archived_at IS NULL AND observed_at OR_NULL
    UNION ALL SELECT 'record',kind||':'||id,version::text FROM desk_records WHERE team_id=$1 AND created_at OR_NULL
  ) events ORDER BY kind,id,change`.replaceAll('OR_NULL','BETWEEN $2::timestamptz AND ($3::timestamptz - interval \'1 microsecond\')'),
  [teamId,bounds.since,bounds.until])
  return rows
}

async function proposalChecks(db,actor,range,clock,level) {
  const checkedPeriod=level==='year'?range:previousPeriod(level,range.from)
  const bounds=await reviewBounds(db,actor.teamId,checkedPeriod)
  const {rows}=await db.query(`SELECT id,kind,target,status,check_metric,applied_at FROM desk_proposals
    WHERE team_id=$1 AND applied_at >= $2 AND applied_at < $3 AND ($4 OR check_metric<>'')
    ORDER BY applied_at,id`,[actor.teamId,bounds.since,bounds.until,level==='year'])
  const elapsed=calendarDaysBetween(range.from,range.to)+1
  const results=[]
  for (const row of rows) {
    const day=teamDay(clock.zone,new Date(row.applied_at))
    const check=async (from,to)=>(await internalMetrics(db,actor,{from,to,ids:row.check_metric,person:''})).items[0].value
    const end=dateOffset(day,elapsed-1)
    const before=row.check_metric?await check(dateOffset(day,-elapsed),dateOffset(day,-1)):null
    const after=row.check_metric?await check(day,end<clock.today?end:clock.today):null
    results.push({id:row.id,kind:row.kind,metric:row.check_metric,before,after,
      ...(level==='year'&&{target:row.target,status:row.status,appliedOn:day})})
  }
  return results
}

async function yearlyDirections(db,actor,bounds) {
  const {rows}=await db.query(`WITH exposures AS (
    SELECT e.owner_id,e.topic_id,e.source_key,e.shown_at FROM desk_direction_exposures e
    WHERE e.team_id=$1 AND e.owner_id IN ('',$2) AND e.topic_id<>'' AND e.shown
      AND e.shown_at >= $3 AND e.shown_at < $4
  ), grouped AS (
    SELECT e.owner_id,e.topic_id,count(*)::int AS shown,
      count(*) FILTER(WHERE EXISTS(SELECT 1 FROM desk_records r WHERE r.team_id=$1 AND r.kind='idea'
        AND (e.owner_id='' OR r.author_id=e.owner_id) AND r.created_at>e.shown_at AND r.created_at<$4
        AND r.data#>>'{source,sourceKey}'=e.source_key))::int AS retained
    FROM exposures e GROUP BY e.owner_id,e.topic_id
  ), directions AS (
    SELECT owner_id,id,label FROM desk_hot_directions WHERE team_id=$1 AND owner_id IN ('',$2)
  )
  SELECT coalesce(d.owner_id,g.owner_id) AS scope,coalesce(d.id,g.topic_id) AS id,d.label,
    coalesce(g.shown,0) AS shown,coalesce(g.retained,0) AS retained
  FROM directions d FULL JOIN grouped g ON d.owner_id=g.owner_id AND d.id=g.topic_id
  ORDER BY scope,id`,[actor.teamId,actor.id,bounds.since,bounds.until])
  const effects=rows.map(({scope,...row})=>({...row,kind:scope?'personal-direction':'direction',
    rate:row.shown?row.retained/row.shown:null}))
  return {team:effects.filter(row=>row.kind==='direction'),personal:effects.filter(row=>row.kind==='personal-direction')}
}

export async function periodReviewBundle(db,actor,level,key) {
  const range=periodRange(level,key)
  const bounds=await reviewBounds(db,actor.teamId,range)
  const stats=await evaluationStatistics(db,actor.teamId,bounds)
  const metricResult=await internalMetrics(db,actor,{...range,person:''})
  // Review runs themselves are generated by this action. They still appear in the report,
  // but cannot make the same report eligible for regeneration without a new input event.
  const metrics=Object.fromEntries(metricResult.items.map(row=>[row.id,row.value]))
  const {clock,platforms}=await postsContext(db,actor.teamId)
  const posts=await publishedPosts(db,actor,clock,platforms)
  const readings=await postReadingSeries(db,actor.teamId,posts,clock.zone)
  const external=externalCards(posts,readings,platforms,{...clock,today:range.to},range)
  const {rows:previous}=await db.query(`SELECT id,seq,period_key AS "periodKey",digest,evidence_sources
    FROM desk_reviews WHERE team_id=$1 AND level=$2
    AND status IN ('done','empty') AND period_key >= $3 AND period_key <= $4 ORDER BY period_key,seq`,
  [actor.teamId,lowerLevel[level],periodKey(lowerLevel[level],range.from),periodKey(lowerLevel[level],range.to)])
  const currentSources=await reviewReferences(db,actor.teamId,previous.flatMap(row=>row.evidence_sources))
  const lower=previous.flatMap(({evidence_sources,...row})=>{
    return evidence_sources.every(ref=>currentSources.get(referenceKey(ref))?.restricted===false)?
      [{...row,sources:evidence_sources}]:[]
  })
  const {rows:verify}=await db.query(`SELECT id,title,target_kind AS "targetKind" FROM desk_issues
    WHERE team_id=$1 AND status='adopted' AND NOT restricted ORDER BY adopted_at,id`,[actor.teamId])
  const checks=await proposalChecks(db,actor,range,clock,level)
  const effects=level==='year'?await yearlyDirections(db,actor,bounds):null
  const events=await relevantEvents(db,actor.teamId,bounds)
  const stableMetrics={...metrics,cardVersions:metrics.cardVersions.filter(row=>!['T10','T11','T12','T16'].includes(row.cardId))}
  const fingerprint=createHash('sha256').update(JSON.stringify({events,lower:lower.map(({sources,...row})=>row),verify,checks,stableMetrics,directionEffects:effects?.team,
    posts:{...external,stale:external.stale.items.map(({id,lastObservedAt})=>({id,lastObservedAt}))}})).digest('hex')
  return {range,stats:{...stats,metrics,external:{...external,stale:{count:external.stale.count}},
    ...(level==='week'&&{verify}),...(effects&&{directionEffects:effects.team}),proposalChecks:checks},
    personalDirectionEffects:effects?.personal,lower,fingerprint}
}
