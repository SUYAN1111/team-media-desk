import { randomUUID } from 'node:crypto'
import { limits, parseCount } from '../src/capability-rules.js'
import { materialUrl } from '../src/material-library.js'
import { failure } from './auth.ts'
import { createIdea, find, transaction } from './core.ts'
import { externalCards } from './metrics.ts'
import { activePublishedLinks, platformMetrics, postReadingSeries, postSummary, publishedPosts } from './post-views.ts'
import { capabilitySetting } from './team-settings.ts'
import { periodRange, teamClock } from './team-time.ts'

const root='/v1/teams/:teamId'

export async function postsContext(db,teamId) {
  const [{value:platforms},clock]=await Promise.all([capabilitySetting(db,teamId,'platforms'),teamClock(db,teamId)])
  return {platforms,clock}
}

function checkedDay(value) {
  if (typeof value!=='string' || value.startsWith('0000')) throw failure(422,'请选择有效的日期')
  try { return periodRange('day',value).from }
  catch { throw failure(422,'请选择有效的日期') }
}

function postFields(input,old,platforms,clock) {
  const platform=input.platform??old?.platform
  const setting=platforms.find(row=>row.id===platform)
  if (!setting || (!setting.active && platform!==old?.platform)) throw failure(422,'请选择启用的平台')
  const name=input.platformName??(old?.platform===platform?old?.platform_name:undefined)
  const platformName=platform==='other'?(typeof name==='string'?name.trim():''):setting.name
  if (!platformName || platformName.length>100) throw failure(422,'请填写平台名，最多 100 字')
  const raw=input.url??old?.url
  const url=typeof raw==='string' && raw.length<=4096?materialUrl(raw):''
  if (!url) throw failure(422,'请填写实际帖子链接')
  const publishedOn=checkedDay(input.publishedOn??old?.day??clock.today)
  if (publishedOn>clock.today) throw failure(422,'发布日期不能晚于今天')
  return {platform,platformName,url,publishedOn}
}

async function ensureUniqueLink(tx,actor,id,url,except=null) {
  const duplicate=await tx.query("SELECT 1 FROM desk_posts WHERE team_id=$1 AND artifact_id=$2 AND url=$3 " +
    "AND removed_at IS NULL AND ($4::text IS NULL OR id<>$4) LIMIT 1",[actor.teamId,id,url,except])
  if (duplicate.rowCount) throw failure(409,'该成品已登记这条帖子链接')
}

async function editablePost(tx,actor,id,artifactId?) {
  if (id.startsWith('delivery:')) throw failure(403,'旧 API 投递只供读取')
  const {rows:[post]}=await tx.query("SELECT *,published_on::text AS day FROM desk_posts WHERE team_id=$1 AND id=$2 " +
    "AND removed_at IS NULL AND ($3::text IS NULL OR artifact_id=$3) FOR UPDATE",[actor.teamId,id,artifactId??null])
  if (!post) throw failure(404,'帖子不存在')
  if (post.owner_id!==actor.id) throw failure(403,'只有登记人可以修改帖子')
  return post
}

async function postLock(tx,actor,id) {
  const {rows:[candidate]}=await tx.query('SELECT artifact_id,owner_id FROM desk_posts WHERE team_id=$1 AND id=$2 AND removed_at IS NULL',
    [actor.teamId,id])
  if (!candidate && id.startsWith('delivery:')) throw failure(403,'旧 API 投递只供读取')
  if (!candidate) throw failure(404,'帖子不存在')
  if (candidate.owner_id!==actor.id) throw failure(403,'只有登记人可以修改帖子')
  const artifact=await find(tx,actor,'artifact',candidate.artifact_id,{lock:true})
  return {artifact,post:await editablePost(tx,actor,id,artifact.id)}
}

async function insertPost(tx,actor,artifact,input,context) {
  const {platforms,clock}=context
  const values=postFields(input,null,platforms,clock)
  const {rows:[count]}=await tx.query('SELECT count(*)::int AS n FROM desk_posts WHERE team_id=$1 AND artifact_id=$2 AND removed_at IS NULL',
    [actor.teamId,artifact.id])
  if (count.n>=limits.maxPostsPerArtifact) throw failure(422,'最多登记 '+limits.maxPostsPerArtifact+' 条帖子链接')
  await ensureUniqueLink(tx,actor,artifact.id,values.url)
  const id=randomUUID()
  await tx.query("INSERT INTO desk_posts(team_id,id,artifact_id,artifact_version,owner_id,platform,platform_name,url,published_on,origin,content_bound) " +
    "VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'manual',$10)",
    [actor.teamId,id,artifact.id,artifact.version,actor.id,values.platform,values.platformName,values.url,values.publishedOn,
      !artifact.data.making || artifact.data.making.returned===true])
  return id
}

function postIdentity(value) {
  const url=new URL(value)
  const host=url.hostname.replace(/^www\./,'')
  if (['x.com','twitter.com','mobile.twitter.com'].includes(host)) {
    const status=/^\/(?:i\/web|[^/]+)\/status\/(\d+)(?:\/|$)/.exec(url.pathname)
    if (status) return 'x:'+status[1]
  }
  url.hash=''
  for (const key of [...url.searchParams.keys()])
    if (/^utm_/i.test(key)) url.searchParams.delete(key)
  url.searchParams.sort()
  url.pathname=url.pathname.replace(/\/+$/,'')||'/'
  return url.href
}

async function patchPost(tx,actor,post,input,context) {
  const values=postFields(input,post,context.platforms,context.clock)
  if (post.url!==values.url) await ensureUniqueLink(tx,actor,post.artifact_id,values.url,post.id)
  const changedPost=post.platform!==values.platform ||
    post.platform==='other' && post.platform_name!==values.platformName ||
    postIdentity(post.url)!==postIdentity(values.url)
  if (changedPost) {
    const args=[actor.teamId,post.id]
    if (input.confirmReset===true) await tx.query(
      'UPDATE desk_post_readings SET archived_at=now(),archived_url=$3 WHERE team_id=$1 AND post_id=$2 AND archived_at IS NULL',
      [...args,post.url])
    else if ((await tx.query(
      'SELECT 1 FROM desk_post_readings WHERE team_id=$1 AND post_id=$2 AND archived_at IS NULL LIMIT 1',args)).rowCount)
      throw Object.assign(failure(409,'更换帖子会归档原读数，并从零开始录数。请确认后保存。'),
        {code:'POST_READINGS_RESET_REQUIRED'})
  }
  await tx.query("UPDATE desk_posts SET platform=$3,platform_name=$4,url=$5,published_on=$6,version=version+1 "+
    "WHERE team_id=$1 AND id=$2",[actor.teamId,post.id,values.platform,values.platformName,values.url,values.publishedOn])
}
async function removePost(tx,actor,post) {
  await tx.query('UPDATE desk_posts SET removed_at=now(),version=version+1 WHERE team_id=$1 AND id=$2',[actor.teamId,post.id])
  return {id:post.id,removed:true}
}

async function onePost(tx,actor,id,context) {
  const [row]=await publishedPosts(tx,actor,context.clock,context.platforms,{id})
  if (!row) throw failure(404,'帖子不存在')
  return row
}

export async function bindPostsAtReturn(tx,teamId,artifactId,version) {
  await tx.query("UPDATE desk_posts SET artifact_version=$3,content_bound=true WHERE team_id=$1 AND artifact_id=$2 "+
    "AND content_bound=false AND removed_at IS NULL",[teamId,artifactId,version])
}

export async function writeLegacyPublishedLink(tx,actor,artifact,input) {
  const context=await postsContext(tx,actor.teamId)
  const named=typeof input.platform==='string' ? input.platform.trim() : ''
  const platform=context.platforms.find(item=>item.id===named || item.name===named)
  const requested={platform:platform?.id??'other',platformName:named,url:input.url,publishedOn:input.publishedOn,confirmReset:input.confirmReset}
  if (input.id!==undefined) {
    if (typeof input.id!=='string') throw failure(422,'帖子编号无效')
    const post=await editablePost(tx,actor,input.id,artifact.id)
    if (input.remove===true) await removePost(tx,actor,post)
    else await patchPost(tx,actor,post,requested,context)
  } else if (input.remove!==true) {
    await insertPost(tx,actor,artifact,requested,context)
  } else throw failure(422,'请选择要移除的帖子')
  return activePublishedLinks(tx,actor.teamId,artifact.id)
}

function checkVersion(post,input) {
  if (!Number.isSafeInteger(input) || post.version!==input) throw failure(409,'帖子已更新，请重新读取')
}

export function registerPosts(app,pool) {
  app.post(root+'/artifacts/:id/posts',req=>transaction(pool,req,true,async(tx,actor)=>{
    const artifact=await find(tx,actor,'artifact',req.params.id,{lock:true})
    const context=await postsContext(tx,actor.teamId)
    return onePost(tx,actor,await insertPost(tx,actor,artifact,req.body??{},context),context)
  }))

  app.patch(root+'/posts/:id',req=>transaction(pool,req,true,async(tx,actor)=>{
    const {post}=await postLock(tx,actor,req.params.id)
    checkVersion(post,req.body?.version)
    const context=await postsContext(tx,actor.teamId)
    await patchPost(tx,actor,post,req.body,context)
    return onePost(tx,actor,post.id,context)
  }))

  app.post(root+'/posts/:id/remove',req=>transaction(pool,req,true,async(tx,actor)=>{
    const {post}=await postLock(tx,actor,req.params.id)
    checkVersion(post,req.body?.version)
    return removePost(tx,actor,post)
  }))

  app.post(root+'/posts/:id/readings',req=>transaction(pool,req,true,async(tx,actor)=>{
    if (!req.headers['idempotency-key']) throw failure(422,'缺少本批读数的重试标识')
    const post=await editablePost(tx,actor,req.params.id)
    const {platforms,clock}=await postsContext(tx,actor.teamId)
    const items=req.body?.readings
    const allowed=new Set(platformMetrics(platforms,post.platform).filter(item=>item.active).map(item=>item.id))
    if (!Array.isArray(items)||!items.length||items.length>allowed.size) throw failure(422,'请填写要更新的启用指标')
    const written=new Map()
    for (const item of items) {
      if (!allowed.has(item?.metric)||written.has(item.metric)) throw failure(422,'请选择互不重复的启用指标')
      const value=parseCount(item.text)
      if (!value) throw failure(422,'请输入非负数，例如 1.2万、3400')
      written.set(item.metric,value)
    }
    const id=randomUUID(), observedAt=clock.now.toISOString()
    for (const [metric,value] of written) await tx.query(
      "INSERT INTO desk_post_readings(team_id,post_id,batch_id,metric,value,approximate,observed_at,recorded_by) "+
      "VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[actor.teamId,post.id,id,metric,value.value,value.approximate,observedAt,actor.id])
    return {id,observedAt,readings:[...written].map(([metric,value])=>({metric,...value}))}
  }))

  app.get(root+'/posts',req=>transaction(pool,req,false,(tx,actor)=>listPosts(tx,actor,req.query??{})))
  app.get(root+'/artifacts/:id/posts',req=>transaction(pool,req,false,async(tx,actor)=>{
    await find(tx,actor,'artifact',req.params.id)
    return listPosts(tx,actor,{},req.params.id)
  }))

  app.get(root+'/posts/:id/readings',req=>transaction(pool,req,false,async(tx,actor)=>{
    const context=await postsContext(tx,actor.teamId)
    const row=await onePost(tx,actor,req.params.id,context)
    const byId=await postReadingSeries(tx,actor.teamId,[row],context.clock.zone)
    const state=byId.get(row.id)
    return {post:postSummary(row,state,context.platforms,context.clock.zone),batches:state.history}
  }))

  app.post(root+'/posts/:id/to-idea',req=>transaction(pool,req,true,async(tx,actor)=>{
    const context=await postsContext(tx,actor.teamId)
    const post=await onePost(tx,actor,req.params.id,context)
    if (!post.contentBound) throw failure(409,'成品回传后才可把这篇帖子存为灵感')
    const {rows:[saved]}=await tx.query("SELECT snapshot FROM desk_versions WHERE team_id=$1 AND id=$2 AND version=$3 "+
      "AND snapshot->>'entityType'='artifact'",[actor.teamId,post.artifactId,post.artifactVersion])
    if (!saved) throw failure(404,'帖子对应的成品版本不可用')
    const reviewSource={kind:post.kind,artifactId:post.artifactId,artifactVersion:post.artifactVersion,
      ...(post.kind==='post'?{postId:post.originalId}:{deliveryId:post.originalId})}
    return createIdea(tx,actor,{title:saved.snapshot.title,body:saved.snapshot.body},{reviewSource})
  }))
}

async function listPosts(tx,actor,filter,artifactId=null) {
  const {platforms,clock}=await postsContext(tx,actor.teamId)
  const platform=filter.platform||null, owner=filter.owner||null
  if (platform && !platforms.some(item=>item.id===platform)) throw failure(422,'请选择有效的平台')
  if (owner && (typeof owner!=='string'||owner.length>200)) throw failure(422,'成员筛选无效')
  const from=filter.from?checkedDay(filter.from):null, to=filter.to?checkedDay(filter.to):null
  if (from && to && from>to) throw failure(422,'起始日期不能晚于结束日期')
  const posts=await publishedPosts(tx,actor,clock,platforms,{platform,owner,artifactId})
  const states=await postReadingSeries(tx,actor.teamId,posts,clock.zone)
  const cards=externalCards(posts,states,platforms,clock,{from,to})
  if (filter.cards==='only') return {today:clock.today,cards}
  const rows=posts.filter(row=>(!from||row.publishedOn>=from)&&(!to||row.publishedOn<=to))
  return {today:clock.today,platforms,cards,
    rows:rows.map(row=>postSummary(row,states.get(row.id),platforms,clock.zone))}
}
