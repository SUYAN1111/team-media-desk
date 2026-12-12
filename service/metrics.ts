import { limits } from '../src/capability-rules.js'
import { materialCategories } from '../src/material-library.js'
import { failure } from './auth.ts'
import { transaction } from './core.ts'
import { metricFacts } from './metric-facts.ts'
import { platformMetrics, readingLabel } from './post-views.ts'
import { calendarDaysBetween, periodKey, periodRange, teamClock, teamDay } from './team-time.ts'

export function postIsStale(post,latestAt,clock) {
  const age=calendarDaysBetween(post.publishedOn,clock.today)
  if (age<0 || age>limits.postStaleWindowDays) return false
  const last=latestAt?teamDay(clock.zone,new Date(latestAt)):post.publishedOn
  return calendarDaysBetween(last,clock.today)>limits.postStaleDays
}

export function externalCards(posts,states,platforms,clock,{from=null,to=null}={}) {
  const groups=new Map(), stale=[]
  for (const post of posts) {
    const key=JSON.stringify([post.platform,post.customPlatform??''])
    const group=groups.get(key)??{platform:post.platform,platformName:post.platformName,
      posts:0,totals:new Map(),changes:new Map(),top:[]}
    groups.set(key,group)
    const publishedInRange=(!from||post.publishedOn>=from)&&(!to||post.publishedOn<=to)
    if (publishedInRange) group.posts++
    const {history,series}=states.get(post.id)
    if (publishedInRange && postIsStale(post,history[0]?.observedAt,clock))
      stale.push({id:post.id,authorId:post.authorId,lastObservedAt:history[0]?.observedAt??null})
    const options=platformMetrics(platforms,post.platform)
    for (const [metric,points] of series) {
      const label=readingLabel(options,metric)
      const latest=points[0]
      if (publishedInRange) {
        const total=group.totals.get(metric)??{metric,label,value:0,approximate:false,oldestOn:latest.observedOn}
        total.value+=latest.value
        total.approximate ||= latest.approximate
        if (latest.observedOn<total.oldestOn) total.oldestOn=latest.observedOn
        group.totals.set(metric,total)
      }
      const inside=points.filter(point=>(!from||point.observedOn>=from)&&(!to||point.observedOn<=to))
      if (!inside.length) continue
      const before=from?points.find(point=>point.observedOn<from):undefined
      const baseline=before??inside.at(-1)
      const change=group.changes.get(metric)??{metric,label,value:null,approximate:false,comparable:0,insufficient:0}
      if (!before && inside.length===1) change.insufficient++
      else {
        change.value=(change.value??0)+inside[0].value-baseline.value
        change.approximate ||= inside[0].approximate || baseline.approximate
        change.comparable++
      }
      group.changes.set(metric,change)
    }
    const leading=options.find(metric=>metric.active)
    const latest=leading && series.get(leading.id)?.[0]
    if (publishedInRange && latest) group.top.push({id:post.id,artifactId:post.artifactId,artifactVersion:post.artifactVersion,title:post.title,url:post.url,
      metric:leading.id,label:leading.label,value:latest.value,approximate:latest.approximate,
      daysAtReading:calendarDaysBetween(post.publishedOn,latest.observedOn),observedAt:latest.observedAt})
  }
  const byPlatform=[...groups.values()]
  const projection=(group,items)=>({platform:group.platform,platformName:group.platformName,items})
  return {
    counts:byPlatform.filter(group=>group.posts).map(group=>({platform:group.platform,platformName:group.platformName,count:group.posts})),
    totals:byPlatform.filter(group=>group.posts).map(group=>projection(group,[...group.totals.values()])),
    changes:byPlatform.filter(group=>group.changes.size).map(group=>projection(group,[...group.changes.values()])),
    stale:{count:stale.length,items:stale},
    top:byPlatform.filter(group=>group.posts).map(group=>projection(group,group.top.sort((a,b)=>b.value-a.value||
      a.daysAtReading-b.daysAtReading||a.id.localeCompare(b.id)).slice(0,3)))
  }
}

const material = '素材', artifact = '成品', idea = '灵感与发现', participation = '参与与反馈', ai = 'AI 能力'
const define = (id,label,group,scope,note,compute,unit='count') => ({id,label,group,scope,note,unit,compute})
const metrics = [
  define('materialsPublished','发布素材数',material,'A','按素材首次发布的时间和作者统计。',async f=>(await f.publications()).materials),
  define('usedByOthers','被他人引用次数',material,'A','一件成品引用同一条素材只计一次，归于素材的根作者。',async f=>(await f.materialUses()).others),
  define('usedBySelf','自己引用次数',material,'B','只计作者本人在自己的制作中对同一条素材的引用，每次制作计一次。',async f=>(await f.materialUses()).self),
  define('distinctUsers','被多少位成员用过',material,'A','期内用过这些素材的不同成员人数，包括作者本人。',async f=>(await f.materialUses()).users),
  define('coverage','素材使用覆盖率',material,'C','期内被引用过的可用素材数 ÷ 期内可用素材数。',f=>f.coverage(),'ratio'),
  define('materialUps','素材 👍 次数',material,'A','归于素材根作者，按单项最新评分的保存时间统计。',async f=>(await f.scores()).up),
  define('materialShare','素材好评率',material,'B','👍 ÷（👍 + 😐 + 除不相关外的 👎）。不足 3 份评价显示样本不足。',async f=>(await f.scores()).share,'ratio'),
  define('flaggedMaterials','待更新或疑似失效的素材数',material,'B','当前仍有有效标记的素材条数，每条素材只计一次，与日期范围无关。',f=>f.flagged()),
  define('feedbackReceived','收到的心得数',material,'A','按收到心得的时间统计，作者写给自己的心得不计入。',f=>f.feedbackReceived()),
  define('makings','一键制作次数',artifact,'A','按开始时间统计各制作类型，包含空白开始。',async f=>{
    const cohort=await f.makingCohort()
    return {value:cohort.total,breakdown:cohort.formats}
  }),
  define('returnRate','回传率',artifact,'B','期内开始的制作中，已经回传的占比。回传可以发生在期外。',async f=>(await f.makingCohort()).returnRate,'ratio'),
  define('artifactLikes','成品点赞数',artifact,'A','按点赞时间归到成品作者。',f=>f.likes()),
  define('likedRate','成品点赞率',artifact,'B','期内回传的成品中，至少有一个赞的占比。不足 3 件显示样本不足。',f=>f.likedRate(),'ratio'),
  define('artifactComments','成品评论数',artifact,'A','按评论时间统计他人评论，计在成品作者名下。',f=>f.comments()),
  define('postsRegistered','登记的帖子数',artifact,'A','按成员手工登记的时间统计。',f=>f.posts()),
  define('ideas','灵感数',idea,'A','期内新增的灵感，按自己写、热点、复制同事或宿主对话统计。',async f=>{
    const cohort=await f.ideaCohort()
    return {value:cohort.total,breakdown:cohort.origins}
  }),
  define('ideasToMaterials','灵感转成素材的数量',idea,'A','已首次发布的素材计在来源灵感作者名下。',f=>f.ideasToMaterials()),
  define('publicNotes','公开笔记数',idea,'A','按笔记第一次公开的时间归期。',f=>f.publicNotes()),
  define('ideaReused','灵感被同事收藏或改编的次数',idea,'A','期内同事的收藏与采用计在原灵感作者名下。',f=>f.ideaReused()),
  define('evaluationRate','评价卡填写率',participation,'B','期内回传的制作中已填评价卡的占比。',f=>f.evaluationRate(),'ratio'),
  define('textFeedback','文字评价数',participation,'A','按首次填写时间统计评价卡署名文字、心得及成品评论。',f=>f.textFeedback()),
  define('demandsRaised','需求池提出数',participation,'A','期内成员在需求池提出的需求条数。',f=>f.demandsRaised()),
  define('demandsMet','需求池被满足数',participation,'A','按标为已满足的时间统计，计在提出需求的人名下。',f=>f.demandsMet()),
  define('adoptedSuggestions','建议被采纳的次数',participation,'A','期内其观点所属议题被采纳的条数，已检验的仍计入。',f=>f.adoptedSuggestions()),
  define('recommendHit','推荐命中率',ai,'C','期内已有选材结果的推荐中，被勾选的推荐素材数 ÷ 推荐素材数。',async f=>(await f.recommendations()).hit,'ratio'),
  define('recommendMiss','推荐漏推率',ai,'C','勾选但未被推荐的素材数 ÷ 勾选的素材数。新素材体验位不计为推荐。',async f=>(await f.recommendations()).miss,'ratio'),
  define('candidateAdoption','AI 素材候选采纳率',ai,'C','期内生成的候选中，之后成功发布的比例。',f=>f.candidateAdoption(),'ratio'),
  define('directionRetention','方向搜索留存率',ai,'C','期内已展示的方向搜索结果中，来源已收进灵感的比例。',f=>f.directionRetention(),'ratio'),
  define('cardVersions','任务卡版本对比',ai,'C','按任务卡、卡片版本和代码修订号统计运行、成功率与结果信号。',f=>f.cardVersions(),'table')
]

const metricById = new Map(metrics.map(metric=>[metric.id,metric]))
export const metricCatalog = metrics.map(({compute,...entry})=>entry)
const catalogById = new Map(metricCatalog.map(entry=>[entry.id,entry]))
const metricRoot='/v1/teams/:teamId/metrics'

function metricDate(value) {
  if (typeof value!=='string' || value.startsWith('0000')) throw failure(422,'请输入有效的日期')
  try { return periodRange('day',value).from }
  catch { throw failure(422,'请输入有效的日期') }
}
function queryRange(query,today) {
  const from=query.from ? metricDate(query.from) : today
  const to=query.to ? metricDate(query.to) : today
  if (from>to) throw failure(422,'起始日期不能晚于结束日期')
  return {from,to}
}
function requestedMetrics(value) {
  if (value===undefined) return metrics
  if (typeof value!=='string' || !value) throw failure(422,'请选择要读取的指标')
  const ids=[...new Set(value.split(','))]
  if (ids.some(id=>!metricById.has(id))) throw failure(422,'指标不存在')
  return ids.map(id=>metricById.get(id))
}
async function teamPerson(db,actor,value) {
  if (value===undefined || value==='') return null
  if (value==='me' || value===actor.id) return actor.id
  if (typeof value!=='string' || value.length>200) throw failure(422,'请选择团队成员')
  const {rowCount}=await db.query('SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2',[actor.teamId,value])
  if (!rowCount) throw failure(422,'请选择团队成员')
  return value
}

async function metricValues(db,actor,range,person,definitions=metrics) {
  const facts=metricFacts(db,actor.teamId,range,person)
  const items=[]
  for (const metric of definitions) {
    const header=catalogById.get(metric.id)
    if (person && (metric.scope==='C' || metric.scope==='B' && person!==actor.id)) {
      items.push({...header,value:null,reason:metric.scope==='C'?'仅显示全队数据':'仅本人可查看个人值'})
      continue
    }
    const value=await metric.compute(facts)
    items.push(value?.breakdown ? {...header,...value} : {...header,value})
  }
  return items
}

export async function internalMetrics(db,actor,query={}) {
  const clock=await teamClock(db,actor.teamId)
  const range=queryRange(query,clock.today)
  const person=await teamPerson(db,actor,query.person)
  const items=await metricValues(db,actor,range,person,requestedMetrics(query.ids))
  return {...range,today:clock.today,person,items}
}

export async function defaultTeamMetrics(db,teamId,selectedRange?) {
  const today=selectedRange?.to??(await teamClock(db,teamId)).today
  const range=selectedRange??{from:today,to:today}
  return {...range,items:await metricValues(db,{teamId},range,null)}
}

async function metricsForPeople(db,actor,query) {
  const metric=metricById.get(query.id)
  if (!metric) throw failure(422,'指标不存在')
  if (metric.scope!=='A') throw failure(403,'此指标不提供按成员比较')
  const {today}=await teamClock(db,actor.teamId)
  const range=queryRange(query,today)
  const {rows:members}=await db.query(
    "SELECT user_id AS id,coalesce(nullif(display_name,''),user_id) AS name FROM team_members "+
    "WHERE team_id=$1 AND active ORDER BY user_id",[actor.teamId])
  const items=[]
  for (const member of members) {
    const [result]=await metricValues(db,actor,range,member.id,[metric])
    items.push({...member,value:result.value,...(result.breakdown && {breakdown:result.breakdown})})
  }
  items.sort((a,b)=>b.value-a.value||a.name.localeCompare(b.name,'zh-CN')||a.id.localeCompare(b.id))
  return {...range,metric:catalogById.get(metric.id),items}
}

function daysAfter(day,offset) {
  const date=new Date(day+'T00:00:00Z')
  date.setUTCDate(date.getUTCDate()+offset)
  return date.toISOString().slice(0,10)
}

function trendBuckets(level,anchor,today) {
  const whole=periodRange(level,periodKey(level,anchor))
  const to=whole.to<today?whole.to:today
  const unit=level==='month'?'week':'month'
  const buckets=[]
  for (let from=whole.from;from<=to;) {
    const key=periodKey(unit,from)
    const ending=periodRange(unit,key).to
    buckets.push({key,from,to:ending<to?ending:to})
    from=daysAfter(ending,1)
  }
  return {from:whole.from,to,unit,buckets}
}

const trendComputations={
  1:async f=>({materialsPublished:(await f.publications()).materials,usedByOthers:(await f.materialUses()).others}),
  2:async f=>{
    const {up,mid,down}=await f.scores()
    return {up,mid,down}
  },
  3:async f=>{
    const {total,formats,returnRate}=await f.makingCohort()
    return {total,formats,returnRate}
  },
  4:async f=>{
    const {materials,artifacts}=await f.publications()
    return {ideas:(await f.ideaCohort()).total,materials,artifacts}
  },
  5:async f=>{
    const inventory=await f.materialInventory()
    return Object.fromEntries(materialCategories.map(([id])=>[id,inventory[id]??0]))
  }
}

async function metricTrends(db,actor,query) {
  if (!/^[1-5]$/.test(query.chart??'') || !['month','year'].includes(query.range))
    throw failure(422,'请选择趋势图和月度或年度范围')
  const {today}=await teamClock(db,actor.teamId)
  const anchor=query.at?metricDate(query.at):today
  if (anchor>today) throw failure(422,'趋势日期不能晚于今天')
  const person=await teamPerson(db,actor,query.person)
  const chart=Number(query.chart)
  const {from,to,unit,buckets}=trendBuckets(query.range,anchor,today)
  if (chart===2 && person) return {chart,from,to,unit,points:[],reason:'评分构成仅显示全队数据'}
  const points=[]
  for (const bucket of buckets) {
    const facts=metricFacts(db,actor.teamId,bucket,person)
    const values=await trendComputations[chart](facts)
    points.push({...bucket,values:chart===3 && person && person!==actor.id ?
      {...values,returnRate:null}:values})
  }
  return {chart,from,to,unit,points}
}

export function registerMetrics(app,pool) {
  app.get(metricRoot+'/catalog',req=>transaction(pool,req,false,async(tx,actor)=>{
    const {today}=await teamClock(tx,actor.teamId)
    return {today,items:metricCatalog}
  }))
  app.get(metricRoot+'/people',req=>transaction(pool,req,false,(tx,actor)=>metricsForPeople(tx,actor,req.query??{})))
  app.get(metricRoot+'/trends',req=>transaction(pool,req,false,(tx,actor)=>metricTrends(tx,actor,req.query??{})))
}
