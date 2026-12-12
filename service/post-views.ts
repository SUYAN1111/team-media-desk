import { defaultPlatforms } from '../src/capability-rules.js'
import { calendarDaysBetween, teamDay } from './team-time.ts'

const deliveryPrefix='delivery:'
const legacyMetricLabels={
  impressions:'曝光', impression_count:'曝光', views:'浏览',
  likes:'点赞', like_count:'点赞', replies:'回复', reply_count:'回复',
  shares:'分享', retweets:'转发', retweet_count:'转发', forwards:'转发',
  quotes:'引用', quote_count:'引用', bookmarks:'收藏', bookmark_count:'收藏',
  comments:'评论', reactions:'表态'
}

export async function activePublishedLinks(db,teamId,artifactId) {
  const {rows}=await db.query(
    "SELECT id,platform_name AS platform,url FROM desk_posts WHERE team_id=$1 AND artifact_id=$2 AND removed_at IS NULL "+
    "ORDER BY published_on,created_at,id",[teamId,artifactId])
  return rows
}

function deliveryUrl(row) {
  const id=String(row.receipt?.ids?.[0]??'')
  if (!/^\d+$/.test(id)) return ''
  if (row.platform==='x') return 'https://x.com/i/web/status/'+id
  if (row.platform==='telegram' && /^-100\d+$/.test(row.target_id))
    return 'https://t.me/c/'+row.target_id.slice(4)+'/'+id
  return ''
}

export function displayPlatform(platforms,id,name) {
  return id==='other'?'其他 · '+name:(platforms.find(item=>item.id===id)?.name??name)
}

export function platformMetrics(platforms,id) {
  return (id==='other'?defaultPlatforms:platforms).find(item=>item.id===id)?.metrics??[]
}

export function readingLabel(options,metric) {
  return options.find(item=>item.id===metric)?.label??legacyMetricLabels[metric]??metric
}

const postQuery=`
  WITH posts AS (
    SELECT p.id,'post' AS kind,p.artifact_id,p.artifact_version,p.owner_id,p.platform,p.platform_name,p.url,
      p.published_on,p.origin,p.version,p.created_at,NULL::timestamptz AS actual_at,
      NULL::jsonb AS receipt,''::text AS target_id,''::text AS label,NULL::text AS sent_body,NULL::jsonb AS sent_files,p.content_bound,
      false AS redacted
    FROM desk_posts p WHERE p.team_id=$1 AND p.removed_at IS NULL AND ($7::text IS NULL OR p.id=$7) AND $8::text IS NULL
    UNION ALL
    SELECT d.id,'delivery',d.artifact_id,d.artifact_version,d.owner_id,c.platform,c.platform,''::text,
      (coalesce(d.actual_at,d.scheduled_at) AT TIME ZONE $2)::date,'legacy-api',d.version,d.created_at,
      d.actual_at,d.receipt,c.target_id,c.label,d.body,d.attachments,true,
      EXISTS(SELECT 1 FROM desk_post_monitor m WHERE m.delivery_id=d.id AND m.redacted)
    FROM desk_deliveries d JOIN desk_connections c ON c.team_id=d.team_id AND c.id=d.connection_id
    WHERE d.team_id=$1 AND d.status='sent' AND ($7::text IS NULL OR d.id=$8)
  )
  SELECT p.*,p.published_on::text AS day,coalesce(v.snapshot->>'title',r.title,p.artifact_id) AS title,
    coalesce(p.sent_body,v.snapshot->>'body','') AS body,
    coalesce(nullif(m.display_name,''),p.owner_id) AS author_name,m.avatar_url,
    coalesce(p.sent_files,v.snapshot#>'{data,attachments}','[]'::jsonb) AS attachments
  FROM posts p LEFT JOIN desk_records r ON r.team_id=$1 AND r.id=p.artifact_id AND r.kind='artifact'
  LEFT JOIN desk_versions v ON v.team_id=$1 AND v.id=p.artifact_id AND v.version=p.artifact_version
  LEFT JOIN team_members m ON m.team_id=$1 AND m.user_id=p.owner_id
  WHERE ($3::text IS NULL OR p.platform=$3) AND ($4::text IS NULL OR p.owner_id=$4)
    AND ($5::date IS NULL OR p.published_on >= $5) AND ($6::date IS NULL OR p.published_on <= $6)
    AND ($9::text IS NULL OR p.artifact_id=$9)
  ORDER BY p.published_on DESC,coalesce(p.actual_at,p.created_at) DESC,p.id`

export async function publishedPosts(db,actor,clock,platforms,{platform=null,owner=null,from=null,to=null,artifactId=null,id=null}={}) {
  const legacyId=typeof id==='string' && id.startsWith(deliveryPrefix)?id.slice(deliveryPrefix.length):null
  const {rows}=await db.query(postQuery,[actor.teamId,clock.zone,platform,owner,from,to,id,legacyId,artifactId])
  const fileIds=new Set<string>()
  const attachmentIds=entries=>Array.isArray(entries)?entries.flatMap(entry=>{
    const id=typeof entry==='string'?entry:entry?.id
    return typeof id==='string'?[id]:[]
  }):[]
  for (const row of rows) for (const id of attachmentIds(row.attachments)) fileIds.add(id)
  const files=fileIds.size?(await db.query("SELECT id,name,mime AS type FROM desk_files WHERE team_id=$1 AND id=ANY($2::text[]) AND state='ready'",
    [actor.teamId,[...fileIds]])).rows:[]
  const fileById=new Map(files.map(file=>[file.id,file]))
  return rows.map(row=>{
    const legacy=row.kind==='delivery'
    return {id:legacy?deliveryPrefix+row.id:row.id,key:row.kind+':'+row.id,kind:row.kind,
      originalId:row.id,artifactId:row.artifact_id,artifactVersion:row.artifact_version,title:row.title,text:row.body,
      publishedOn:row.day,day:row.day,actualAt:row.actual_at,unknownTime:legacy&&!row.actual_at,
      authorId:row.owner_id,ownerId:row.owner_id,authorName:row.author_name,avatarUrl:row.avatar_url,targetId:row.target_id,label:row.label,
      platform:row.platform,platformName:displayPlatform(platforms,row.platform,row.platform_name),
      ...(row.platform==='other'&&{customPlatform:row.platform_name}),url:legacy?deliveryUrl(row):row.url,origin:row.origin,
      contentBound:row.content_bound,version:row.version,own:!legacy&&row.owner_id===actor.id,
      canLearnStyle:legacy&&row.owner_id===actor.id&&!row.redacted&&Boolean(row.body.trim()),
      media:attachmentIds(row.attachments).map(id=>fileById.get(id)).filter(Boolean)}
  })
}

export async function postReadingSeries(db,teamId,posts,zone) {
  const manualIds=posts.filter(row=>row.kind==='post').map(row=>row.originalId)
  const deliveryIds=posts.filter(row=>row.kind==='delivery').map(row=>row.originalId)
  const {rows}=await db.query(
    "SELECT post_id AS id,batch_id,metric,value,approximate,observed_at,'' AS source FROM desk_post_readings " +
    "WHERE team_id=$1 AND archived_at IS NULL AND post_id=ANY($2::text[]) UNION ALL " +
    "SELECT 'delivery:'||o.delivery_id,o.observed_at::text,o.metric,o.value,false,o.observed_at,o.source " +
    "FROM desk_observations o JOIN desk_deliveries d ON d.id=o.delivery_id " +
    "WHERE d.team_id=$1 AND d.status='sent' AND o.value IS NOT NULL AND d.id=ANY($3::text[]) " +
    "AND NOT EXISTS(SELECT 1 FROM desk_post_monitor m WHERE m.delivery_id=d.id AND m.redacted) " +
    "ORDER BY observed_at DESC,source,batch_id DESC",[teamId,manualIds,deliveryIds])
  const byId=new Map(posts.map(post=>[post.id,{history:[],batches:new Map(),series:new Map()}]))
  for (const row of rows) {
    const state=byId.get(row.id)
    if (!state.batches.has(row.batch_id)) {
      const batch={id:row.batch_id,observedAt:new Date(row.observed_at).toISOString(),readings:[]}
      state.batches.set(row.batch_id,batch)
      state.history.push(batch)
    }
    const batch=state.batches.get(row.batch_id)
    if (batch.readings.some(item=>item.metric===row.metric)) continue
    const point={metric:row.metric,value:Number(row.value),approximate:row.approximate,
      observedAt:batch.observedAt,observedOn:teamDay(zone,new Date(row.observed_at))}
    batch.readings.push(point)
    if (!state.series.has(row.metric)) state.series.set(row.metric,[])
    state.series.get(row.metric).push(point)
  }
  return byId
}

export function postSummary(post,state,platforms,zone) {
  const recent=state.history[0]
  const metricOptions=platformMetrics(platforms,post.platform)
  return {...post,latest:[...state.series.values()].map(([point])=>({...point,label:readingLabel(metricOptions,point.metric)})),
    readingCount:state.history.length,
    lastObservedAt:recent?.observedAt??null,daysAtReading:recent?
      calendarDaysBetween(post.publishedOn,teamDay(zone,new Date(recent.observedAt))):null,
    metricOptions}
}
