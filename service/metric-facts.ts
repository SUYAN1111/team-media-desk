import { materialApprovalShare, materialStats } from './rankings.ts'
import { limits } from '../src/capability-rules.js'
import { materialCategory } from '../src/material-library.js'

export const ratio = (part, total) => total ? part / total : null
const count = (rows, name) => rows.reduce((sum, row) => sum + row[name], 0)
const recommendationIds = entries => new Set(entries.map(entry => typeof entry === 'string' ? entry : entry.id))

function recommendationCounts(recommendations) {
  const scores = { hits:0, misses:0, recommended:0, chosen:0 }
  for (const row of recommendations) {
    if (!Array.isArray(row.chosen)) continue
    const recommended = recommendationIds(row.items)
    const chosen = recommendationIds(row.chosen)
    scores.recommended += recommended.size
    scores.chosen += chosen.size
    for (const id of chosen) {
      if (recommended.has(id)) scores.hits++
      else scores.misses++
    }
  }
  return { hit:ratio(scores.hits,scores.recommended), miss:ratio(scores.misses,scores.chosen) }
}

const window = column => column + '>=b.start_at AND ' + column + '<b.end_at'
const owner = column => '(b.person IS NULL OR ' + column + '=b.person)'
const inPeriod = (at, person) => window(at) + (person ? ' AND ' + owner(person) : '')
const bounds = `WITH b AS (
  SELECT id AS team_id,$4::text AS person,
    $2::date::timestamp AT TIME ZONE timezone AS start_at,
    ($3::date+1)::timestamp AT TIME ZONE timezone AS end_at
  FROM teams WHERE id=$1
) `
const artifactJoin = " JOIN desk_records r ON r.team_id=b.team_id AND r.id=f.artifact_id AND r.kind='artifact' "
const materialJoin = " JOIN desk_records r ON r.team_id=b.team_id AND r.id=f.material_id AND r.kind='material' "
const returnedSql = "coalesce(r.data#>>'{making,returned}'='true',false)"
const origins = ['original','hot','copy','chat']

async function aiSignals(query, groups) {
  const codes = new Set(groups.map(row => row.cardId))
  return [
    codes.has('T2') ? await query(`SELECT f.run_id,f.published_at FROM b
      JOIN desk_candidate_facts f ON f.team_id=b.team_id JOIN desk_ai_runs ar ON ar.team_id=b.team_id AND ar.id=f.run_id
      WHERE ` + window('ar.created_at')) : [],
    codes.has('T4') ? await query(recommendationsSql + ' AND ' + window('ar.created_at')) : [],
    [...codes].some(id => /^T[5-9]$/.test(id)) ? await query(`SELECT DISTINCT ar.card_id AS "cardId",ar.card_version AS "cardVersion",
      ar.code_revision AS "codeRevision",ar.subject_id AS subject,`+returnedSql+` AS returned
      FROM b JOIN desk_ai_runs ar ON ar.team_id=b.team_id
      JOIN desk_makings m ON m.team_id=b.team_id AND m.id=ar.subject_id
      JOIN desk_records r ON r.team_id=b.team_id AND r.id=m.id AND r.kind='artifact'
      WHERE ar.subject_kind='making' AND ar.card_id IN ('T5','T6','T7','T8','T9') AND `+window('ar.created_at')) : [],
    [...codes].some(id => ['T10','T11','T12'].includes(id)) ? await query(`SELECT DISTINCT ar.card_id AS "cardId",
      ar.card_version AS "cardVersion",ar.code_revision AS "codeRevision",i.id AS issue,i.adopted_at
      FROM b JOIN desk_ai_runs ar ON ar.team_id=b.team_id
      JOIN desk_reviews v ON v.team_id=b.team_id AND (v.run_ids ? ar.id OR (ar.subject_kind='review' AND ar.subject_id=v.id))
      JOIN desk_issues i ON i.team_id=b.team_id AND i.review_id=v.id
      WHERE ar.card_id IN ('T10','T11','T12') AND `+window('ar.created_at')) : []
  ]
}

const recommendationsSql = `SELECT f.id,f.artifact_id,f.run_id,f.items,f.chosen,e.recommendation,
  ar.card_version AS "cardVersion",ar.code_revision AS "codeRevision"
  FROM b JOIN desk_recommendations f ON f.team_id=b.team_id
  LEFT JOIN desk_evaluations e ON e.team_id=b.team_id AND e.artifact_id=f.artifact_id
  LEFT JOIN desk_ai_runs ar ON ar.team_id=b.team_id AND ar.id=f.run_id
  WHERE f.chosen IS NOT NULL`

function summarizeRunSignals(row, candidates, recommendations, returns, issues) {
  const sameVersion = item => item.cardVersion === row.cardVersion && item.codeRevision === row.codeRevision
  if (row.cardId === 'T2') {
    const items = candidates.filter(item => row.runIds.includes(item.run_id))
    return {adoption:ratio(items.filter(item => item.published_at).length,items.length)}
  }
  if (row.cardId === 'T4') {
    const items = recommendations.filter(sameVersion)
    const options = new Map(items.filter(item => item.recommendation)
      .map(item => [item.artifact_id,item.recommendation]))
    const distribution = Object.fromEntries(['fit','partial','unfit'].map(key =>
      [key,ratio([...options.values()].filter(answer => answer === key).length,options.size)]))
    return {hit:recommendationCounts(items).hit, recommendations:distribution}
  }
  if (/^T[5-9]$/.test(row.cardId)) {
    const items = returns.filter(item => item.cardId === row.cardId && sameVersion(item))
    return {returnRate:ratio(items.filter(item => item.returned).length,items.length)}
  }
  if (['T10','T11','T12'].includes(row.cardId)) {
    const items = issues.filter(item => item.cardId === row.cardId && sameVersion(item))
    return {issueAdoption:ratio(items.filter(item => item.adopted_at).length,items.length)}
  }
  return null
}

/** Reuse results for metrics which read the same records in one range and scope. */
export function metricFacts(db,teamId,range,person=null) {
  const args = [teamId,range.from,range.to,person]
  const query = async sql => (await db.query(bounds+sql,args)).rows
  const cache = new Map()
  function cached(key,load) {
    if (!cache.has(key)) cache.set(key,load())
    return cache.get(key)
  }
  async function total(sql) { return (await query(sql))[0].n }
  const activityRange = metric => " FROM b JOIN desk_activity a ON a.team_id=b.team_id WHERE a.metric='"+metric+"' AND " +
    inPeriod('a.happened_at','a.owner_id')
  const eventCount = (table,at,person,extra='') => total('SELECT count(*)::int n FROM b JOIN '+table+
    ' f ON f.team_id=b.team_id '+extra+' WHERE '+inPeriod(at,person))

  const publications = () => cached('publications', async () => {
    const rows = await query("SELECT a.metric,count(*)::int AS n FROM b JOIN desk_activity a ON a.team_id=b.team_id "+
      "WHERE a.metric IN ('artifacts','materials') AND "+inPeriod('a.happened_at','a.owner_id')+" GROUP BY a.metric")
    return {materials:0,artifacts:0,...Object.fromEntries(rows.map(row => [row.metric,row.n]))}
  })
  const materialUses = () => cached('materialUses', async () => (await query(
    "SELECT count(*) FILTER(WHERE a.actor_id<>a.owner_id)::int AS others,"+
    "count(*) FILTER(WHERE a.actor_id=a.owner_id)::int AS self,count(DISTINCT a.actor_id)::int AS users"+
    activityRange('materialUses')))[0])
  const scores = () => cached('scores',async () => {
    const rows = [...(await materialStats(db,teamId,{...range,person})).values()]
    const up = count(rows,'up'), mid = count(rows,'mid'), ratings = count(rows,'ratings')
    return {up,mid,down:ratings-up-mid, share:ratings<limits.sampleMin?{sampleTooSmall:true}:
      materialApprovalShare({up,mid,downCounted:count(rows,'downCounted')})}
  })
  const makingCohort = () => cached('makingCohort',async () => {
    const rows = await query(`SELECT r.data#>>'{making,format}' AS format,count(*)::int AS started,
      count(*) FILTER(WHERE `+returnedSql+`)::int AS returned FROM b
      JOIN desk_makings m ON m.team_id=b.team_id JOIN desk_records r ON r.team_id=b.team_id AND r.id=m.id AND r.kind='artifact'
      WHERE `+inPeriod('r.created_at','m.author_id')+` GROUP BY r.data#>>'{making,format}'
      ORDER BY r.data#>>'{making,format}'`)
    return {total:count(rows,'started'),returnRate:ratio(count(rows,'returned'),count(rows,'started')),
      formats:Object.fromEntries(rows.map(row => [row.format??'unknown',row.started]))}
  })
  const ideaCohort = () => cached('ideaCohort',async () => {
    const rows = await query("SELECT CASE WHEN a.origin IN ('hot','copy','chat') THEN a.origin ELSE 'original' END AS origin,"+
      "count(*)::int n"+activityRange('ideas')+" GROUP BY 1")
    return {total:count(rows,'n'),origins:Object.fromEntries(origins.map(origin => [origin,rows.find(row => row.origin===origin)?.n??0]))}
  })
  const recommendations = () => cached('recommendations',async () => recommendationCounts(
    await query(recommendationsSql+' AND '+window('f.created_at'))))

  return {
    publications, materialUses, scores, makingCohort, ideaCohort, recommendations,
    async coverage() {
      const [row] = await query(`SELECT count(DISTINCT r.id)::int AS available,
        count(DISTINCT a.source_id)::int AS used FROM b
        JOIN desk_records r ON r.team_id=b.team_id AND r.kind='material'
          AND r.first_published_at<b.end_at AND (r.archived_at IS NULL OR r.archived_at>b.start_at)
        LEFT JOIN desk_activity a ON a.team_id=b.team_id AND a.metric='materialUses' AND a.source_id=r.id
          AND `+window('a.happened_at'))
      return ratio(row.used,row.available)
    },
    async materialInventory() {
      const rows = await query(`SELECT r.subtype,count(*)::int AS n FROM b
        JOIN desk_records r ON r.team_id=b.team_id AND r.kind='material'
        WHERE r.first_published_at<b.end_at AND (r.archived_at IS NULL OR r.archived_at>=b.end_at)
          AND `+owner('r.author_id')+' GROUP BY r.subtype')
      const result = {}
      for (const row of rows) {
        const kind=materialCategory(row.subtype)
        result[kind]=(result[kind]??0)+row.n
      }
      return result
    },
    flagged: () => total(`SELECT count(DISTINCT f.material_id)::int n FROM b
      JOIN desk_material_flags f ON f.team_id=b.team_id`+materialJoin+
      'WHERE f.cleared_at IS NULL AND r.archived_at IS NULL AND '+owner('r.author_id')),
    feedbackReceived: () => total('SELECT count(*)::int n FROM b JOIN desk_material_feedback f ON f.team_id=b.team_id'+
      materialJoin+'WHERE f.author_id<>r.author_id AND '+inPeriod('f.created_at','r.author_id')),
    likes: () => eventCount('desk_artifact_likes','f.created_at','r.author_id',artifactJoin),
    async likedRate() {
      const [row] = await query(`SELECT count(*)::int AS artifacts,
        count(*) FILTER(WHERE EXISTS (SELECT 1 FROM desk_artifact_likes f WHERE f.team_id=b.team_id
          AND f.artifact_id=a.source_id))::int AS liked`+activityRange('artifacts'))
      return row.artifacts<limits.sampleMin?{sampleTooSmall:true}:ratio(row.liked,row.artifacts)
    },
    comments: () => total('SELECT count(*)::int n FROM b JOIN desk_artifact_comments f ON f.team_id=b.team_id'+
      artifactJoin+'WHERE f.author_id<>r.author_id AND '+inPeriod('f.created_at','r.author_id')),
    posts: () => total("SELECT count(*)::int n FROM b JOIN desk_posts f ON f.team_id=b.team_id WHERE f.origin='manual' AND "+
      inPeriod('f.created_at','f.owner_id')),
    ideasToMaterials: () => total(`SELECT count(*)::int n FROM b
      JOIN desk_activity a ON a.team_id=b.team_id AND a.metric='materials'
      JOIN desk_records r ON r.team_id=b.team_id AND r.kind='material' AND r.id=a.source_id
      WHERE r.data#>>'{ideaSource,authorId}' IS NOT NULL AND `+inPeriod('a.happened_at',"r.data#>>'{ideaSource,authorId}'")),
    publicNotes: () => eventCount('desk_hot_idea_notes','f.first_public_at','f.author_id'),
    async ideaReused() {
      const rows = await query(`SELECT count(*)::int n FROM b JOIN desk_records r ON r.team_id=b.team_id AND r.kind='idea'
        WHERE r.data#>>'{origin,authorId}'<>r.author_id AND `+inPeriod('r.created_at',"r.data#>>'{origin,authorId}'")+
        " UNION ALL SELECT count(*)::int n"+activityRange('ideaUses')+' AND a.actor_id<>a.owner_id')
      return count(rows,'n')
    },
    async evaluationRate() {
      const [row] = await query(`SELECT count(*)::int AS should_fill,count(e.id)::int AS filled FROM b
        JOIN desk_activity a ON a.team_id=b.team_id AND a.metric='artifacts'
        JOIN desk_makings m ON m.team_id=b.team_id AND m.id=a.source_id
        LEFT JOIN desk_evaluations e ON e.team_id=b.team_id AND e.artifact_id=a.source_id AND e.author_id=m.author_id
        WHERE `+inPeriod('a.happened_at','m.author_id'))
      return ratio(row.filled,row.should_fill)
    },
    async textFeedback() {
      const rows = await query(`SELECT count(*)::int n FROM b JOIN desk_evaluations e ON e.team_id=b.team_id WHERE `+
        inPeriod('e.first_text_at','e.author_id')+
        " UNION ALL SELECT count(*)::int n FROM b JOIN desk_material_feedback f ON f.team_id=b.team_id WHERE "+
        inPeriod('f.created_at','f.author_id')+
        " UNION ALL SELECT count(*)::int n FROM b JOIN desk_artifact_comments c ON c.team_id=b.team_id WHERE "+
        inPeriod('c.created_at','c.author_id'))
      return count(rows,'n')
    },
    demandsRaised: () => total("SELECT count(*)::int n FROM b JOIN desk_demands f ON f.team_id=b.team_id "+
      "WHERE f.origin='member' AND "+inPeriod('f.created_at','f.author_id')),
    demandsMet: () => total("SELECT count(*)::int n FROM b JOIN desk_demands f ON f.team_id=b.team_id "+
      "WHERE f.origin='member' AND "+inPeriod('f.met_at','f.author_id')),
    adoptedSuggestions: () => total(`SELECT count(*)::int n FROM b JOIN desk_review_points p ON p.team_id=b.team_id
      JOIN desk_issues i ON i.team_id=b.team_id AND i.id=p.issue_id WHERE `+inPeriod('i.adopted_at','p.author_id')),
    async candidateAdoption() {
      const [row] = await query(`SELECT count(*)::int AS total,count(f.published_at)::int AS published FROM b
        JOIN desk_candidate_facts f ON f.team_id=b.team_id WHERE `+window('f.created_at'))
      return ratio(row.published,row.total)
    },
    async directionRetention() {
      const [row] = await query(`SELECT count(*)::int AS total,
        count(*) FILTER(WHERE EXISTS(SELECT 1 FROM desk_records r WHERE r.team_id=b.team_id
          AND r.kind='idea' AND r.created_at>f.shown_at AND r.data#>>'{source,sourceKey}'=f.source_key))::int AS retained
        FROM b JOIN desk_direction_exposures f ON f.team_id=b.team_id WHERE f.shown AND `+window('f.shown_at'))
      return ratio(row.retained,row.total)
    },
    async cardVersions() {
      const groups = await query(`SELECT ar.card_id AS "cardId",ar.card_version AS "cardVersion",ar.code_revision AS "codeRevision",
        count(*)::int AS runs,count(*) FILTER(WHERE ar.status='ok')::int AS success,array_agg(ar.id) AS "runIds"
        FROM b JOIN desk_ai_runs ar ON ar.team_id=b.team_id WHERE `+window('ar.created_at')+
        ' GROUP BY ar.card_id,ar.card_version,ar.code_revision ORDER BY ar.card_id,ar.card_version,ar.code_revision')
      const signals=await aiSignals(query,groups)
      return groups.map(({runIds,success,...entry}) => ({...entry,successRate:ratio(success,entry.runs),
        signal:summarizeRunSignals({runIds,...entry},...signals)}))
    }
  }
}
