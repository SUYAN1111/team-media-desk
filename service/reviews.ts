import { randomUUID } from 'node:crypto'
import { limits, tiers } from '../src/capability-rules.js'
import { failure, lockedMemberRole } from './auth.ts'
import { transaction } from './core.ts'
import { transaction as inTransaction } from './jobs.ts'
import { upsertMissingDemand } from './demands.ts'
import { startOperation } from './operations.ts'
import { issuesFor } from './review-issues.ts'
import { plannedDailyCalls, runDailyReview, runPeriodReview, verifyCurrentSources } from './review-model.ts'
import { proposalsFor, storeProposals, validateProposalTargets } from './review-proposals.ts'
import { evaluationStatistics, periodReviewBundle, reviewBounds } from './review-stats.ts'
import { pendingReviewText, referenceKey, reviewReferences } from './review-sources.ts'
import { periodKey, periodRange, previousPeriod, teamClock } from './team-time.ts'
import { consume, refund } from './usage.ts'

const endpoint='/v1/teams/:teamId/reviews'
const lease="clock_timestamp()+interval '45 seconds'"
const ownLease="team_id=$1 AND id=$2 AND holder=$3 AND status='running'"
const liveLease=ownLease+" AND lease_until>clock_timestamp()"
const emptySummary='今天没有新评价'
const levels=new Set(['day','week','month','year'])
const periodic=['week','month','year'] as const
const dayKind='daily-review'

function dates(level,key) {
  try {
    if (typeof key!=='string'||key.replace(/^W/,'').startsWith('0000')) throw Error()
    return periodRange(level,key)
  } catch { throw failure(422,'复盘期别无效') }
}

async function reviewsAt(db,teamId,level,key=null) {
  return (await db.query(`SELECT *,watermark_from::text AS since,watermark_to::text AS until,
    lease_until>clock_timestamp() AS fresh FROM desk_reviews WHERE team_id=$1 AND level=$2
    AND ($3::text IS NULL OR period_key=$3) ORDER BY period_key DESC,seq DESC`,[teamId,level,key])).rows
}

export async function dueReviews(db,teamId,clock) {
  const result=[]
  for (const level of periodic) {
    const prior=previousPeriod(level,clock.today)
    const rows=await reviewsAt(db,teamId,level,prior.key)
    if (!rows.some(row=>row.status==='done'))
      result.push({level,periodKey:prior.key,from:prior.from,to:prior.to,running:rows.some(row=>row.status==='running'&&row.fresh)})
  }
  return result
}

async function refundDay(tx,teamId,row) {
  if (row.level!=='day'||row.model_started||row.quota_refunded||row.status==='empty') return
  await refund(tx,teamId,'team',dayKind,row.quota_day??row.period_key)
  await tx.query('UPDATE desk_reviews SET quota_refunded=true WHERE team_id=$1 AND id=$2',[teamId,row.id])
}

async function nextSequence(tx,teamId,level,key) {
  const {rows:[row]}=await tx.query(
    'SELECT coalesce(max(seq),0)+1 AS seq FROM desk_reviews WHERE team_id=$1 AND level=$2 AND period_key=$3',
    [teamId,level,key])
  return row.seq
}

async function saveClaim(tx,actor,{previous,id,level,key,seq,holder,bounds,stats,empty=false,fingerprint=null}) {
  const teamId=actor.teamId
  const values=[teamId,id,actor.id,actor.role==='admin',holder,JSON.stringify(stats),empty?'empty':'running',
    empty?emptySummary:'',fingerprint]
  const query=previous ? `UPDATE desk_reviews SET generated_by=$3,admin_run=$4,holder=$5,stats=$6::jsonb,status=$7,
    summary=$8,digest='',problem='',input_fingerprint=$9,attempt=attempt+1,finished_at=CASE WHEN $7='empty' THEN now() END,
    lease_until=CASE WHEN $7='running' THEN `+lease+` END WHERE team_id=$1 AND id=$2 RETURNING *` :
    `INSERT INTO desk_reviews(team_id,id,generated_by,admin_run,holder,stats,status,summary,input_fingerprint,
      level,period_key,seq,watermark_from,watermark_to,lease_until,finished_at,quota_day)
      VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,
        CASE WHEN $7='running' THEN `+lease+` END,CASE WHEN $7='empty' THEN now() END,CASE WHEN $10='day' AND $7='running' THEN $11 END) RETURNING *`
  const {rows:[row]}=await tx.query(query,previous?values:[...values,level,key,seq,bounds.since,bounds.until])
  return row
}

async function claimDay(tx,actor,clock) {
  const rows=await reviewsAt(tx,actor.teamId,'day')
  if (rows.some(row=>row.status==='running'&&row.fresh)) throw failure(409,'复盘正在进行，请稍后查看')
  const last=rows.filter(row=>['done','empty'].includes(row.status))
    .sort((a,b)=>Date.parse(b.until)-Date.parse(a.until))[0]
  const previous=rows.find(row=>['running','failed'].includes(row.status)&&(!last||Date.parse(row.until)>=Date.parse(last.until)))
  if (previous) await refundDay(tx,actor.teamId,previous)
  const bounds=previous?{since:previous.since,until:previous.until}:
    {since:last?.until??'-infinity',until:clock.now.toISOString()}
  const stats=await evaluationStatistics(tx,actor.teamId,bounds,true)
  const texts=await pendingReviewText(tx,actor)
  const empty=!texts.length&&!stats.ratings.total&&!stats.changedRatings&&!stats.recommendationsRated
  const key=previous?.period_key??clock.today
  if (!empty&&!previous&&!await consume(tx,actor.teamId,'team',dayKind,key,limits.dailyReviewsPerTeam))
    throw failure(429,'今天的团队复盘次数已用完')
  const row=await saveClaim(tx,actor,{previous,id:previous?.id??randomUUID(),level:'day',key,
    seq:previous?.seq??await nextSequence(tx,actor.teamId,'day',key),holder:randomUUID(),bounds,stats,empty})
  return {row,actor,stats,texts,adminRun:row.admin_run,empty}
}

async function claimPeriod(tx,actor,clock,level,key,regenerate) {
  const range=dates(level,key)
  if (range.to>=clock.today) throw failure(422,'这期复盘尚未到期')
  if (regenerate&&actor.role!=='admin') throw failure(403,'只有管理员可以重新生成复盘')
  const rows=await reviewsAt(tx,actor.teamId,level,key)
  if (rows.some(row=>row.status==='running'&&row.fresh)) throw failure(409,'复盘正在进行，请稍后查看')
  const completed=rows.find(row=>row.status==='done')
  if (!regenerate&&completed) throw failure(409,'这一期已经生成')
  if (regenerate&&!completed) throw failure(422,'这一期还没有已完成的复盘')
  if (regenerate&&completed.seq>=1+limits.reviewRegeneratePerPeriod)
    throw failure(429,'这一期重新生成的次数已用完')
  const seq=regenerate?completed.seq+1:1
  const previous=rows.find(row=>row.seq===seq)
  const bundle=await periodReviewBundle(tx,actor,level,key)
  if (regenerate&&!previous) {
    if (bundle.fingerprint===completed.input_fingerprint)
      throw failure(422,'这一期没有新数据，不需要重新生成')
    if (!await consume(tx,actor.teamId,'team','review-regenerate:'+level,key,limits.reviewRegeneratePerPeriod))
      throw failure(429,'这一期重新生成的次数已用完')
  }
  const bounds=await reviewBounds(tx,actor.teamId,range)
  const row=await saveClaim(tx,actor,{previous,id:previous?.id??randomUUID(),level,key,seq,holder:randomUUID(),
    bounds,stats:bundle.stats,fingerprint:bundle.fingerprint})
  const publicStats={...bundle.stats}
  let verificationSources=[]
  if (publicStats.verify) {
    const issues=await issuesFor(tx,actor,{publicOnly:true,status:'adopted'})
    publicStats.verify=issues.map(issue=>({id:issue.id,title:issue.title,targetKind:issue.target.kind}))
    verificationSources=issues.flatMap(issue=>issue.quotes.map(quote=>quote.source))
  }
  const restrictedIssueCount=actor.role==='admin'?Number((await tx.query(`SELECT count(*)::int AS n
    FROM desk_issues WHERE team_id=$1 AND restricted AND created_at >= $2 AND created_at < $3`,
  [actor.teamId,bounds.since,bounds.until])).rows[0].n):0
  return {row,actor,...bundle,stats:publicStats,level,adminRun:row.admin_run,restrictedIssueCount,verificationSources,empty:false}
}

function issueRecipient(issue,result) {
  if (issue.to) return issue.to
  if (issue.target.kind==='personal-direction') return issue.points[0].source.author_id
  if (issue.target.kind==='material') return result.refs.materials.get(issue.target.id)?.author_id||result.admin
  return result.admin
}

async function saveIssue(tx,teamId,reviewId,issue,result) {
  const id=randomUUID(),to=issueRecipient(issue,result)
  const people=new Set(issue.points.map(point=>point.source.author_id)).size
  const specific=issue.points.some(point=>point.specific),urgent=issue.points.some(point=>point.urgent)
  await tx.query(`INSERT INTO desk_issues(team_id,id,review_id,title,action,to_user,target_kind,target_id,
    people,specific,urgent,restricted,visible_to)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [teamId,id,reviewId,issue.title,issue.action,to,issue.target.kind,issue.target.id,
      people,specific,urgent,issue.restricted,to?[to]:[]])
  if (!issue.restricted&&issue.action==='record-missing'&&issue.target.kind!=='personal-direction') {
    const missing=issue.points.find(point=>point.type==='missing')
    if (missing) await upsertMissingDemand(tx,teamId,missing.quote)
  }
  return id
}

async function saveDailyOutput(tx,actor,claim,result) {
  await verifyCurrentSources(tx,actor,claim.texts)
  const linked=new Map(), teamId=actor.teamId, reviewId=claim.row.id
  for (const issue of result.issues) {
    const id=await saveIssue(tx,teamId,reviewId,issue,result)
    for (const point of issue.points) linked.set(point.id,id)
  }
  for (const {id,source,target,type,quote,specific} of result.points) await tx.query(`INSERT INTO desk_review_points
    (team_id,id,review_id,source_kind,source_id,source_version,author_id,restricted,visible_to,
      target_kind,target_id,point_type,quote,specific,issue_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [teamId,id,reviewId,source.kind,source.id,source.version,source.author_id,source.restricted,source.target_authors,
      target.kind,target.id,type,quote,specific,linked.get(id)??null])
  for (const source of claim.texts) await tx.query(`INSERT INTO desk_text_processing
    (team_id,source_kind,source_id,source_version,review_id) VALUES($1,$2,$3,$4,$5)`,
    [teamId,source.kind,source.id,source.version,reviewId])
}

async function finishReview(tx,actor,claim,result,operationId) {
  if (claim.adminRun&&actor.role!=='admin') throw failure(403,'管理员权限已经变更')
  const args=[actor.teamId,claim.row.id,claim.row.holder]
  const owned=await tx.query('SELECT 1 FROM desk_reviews WHERE '+liveLease+' FOR UPDATE',args)
  if (!owned.rowCount) throw failure(409,'复盘租约已失效')
  await verifyCurrentSources(tx,actor,result.publicSources,{publicOnly:true})
  if (claim.level) {
    await storeProposals(tx,actor,claim.row.id,result.proposals)
    for (const issue of result.personal) await saveIssue(tx,actor.teamId,claim.row.id,issue,result)
    for (const demand of result.missing) await upsertMissingDemand(tx,actor.teamId,demand)
  } else await saveDailyOutput(tx,actor,claim,result)
  const updated=await tx.query(`UPDATE desk_reviews SET status='done',summary=$4,digest=$5,stats=$6::jsonb,finished_at=now(),
    run_ids=coalesce((SELECT run_ids FROM desk_operations WHERE team_id=$1 AND id=$7),'[]'::jsonb),evidence_sources=$8::jsonb
    WHERE `+liveLease,[...args,result.summary,result.digest,JSON.stringify(claim.stats),operationId,
    JSON.stringify([...new Map(result.publicSources.map(ref=>[referenceKey(ref),ref])).values()])])
  if (!updated.rowCount) throw failure(409,'复盘租约已失效')
  return {id:claim.row.id,status:'done'}
}

async function recordFailure(pool,claim,error,operationId) {
  if (!claim||claim.empty) return
  const tx=await pool.connect()
  try {
    await tx.query('BEGIN')
    await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE',[claim.actor.teamId])
    const args=[claim.actor.teamId,claim.row.id,claim.row.holder]
    const {rows:[row]}=await tx.query('SELECT * FROM desk_reviews WHERE '+ownLease+' FOR UPDATE',args)
    if (row) {
      await refundDay(tx,claim.actor.teamId,row)
      const safe=error?.statusCode>=400&&error.statusCode<500?error.message:'复盘未完成，可以重试'
      await tx.query(`UPDATE desk_reviews SET status='failed',problem=$4,finished_at=now(),
        run_ids=coalesce((SELECT run_ids FROM desk_operations WHERE team_id=$1 AND id=$5),'[]'::jsonb)
        WHERE `+ownLease,[...args,safe,operationId])
    }
    await tx.query('COMMIT')
  } catch (error) {
    await tx.query('ROLLBACK')
    throw error
  } finally {tx.release()}
}

async function modelPermission(pool,claim,rows,options,clockOf) {
  const actor=claim.actor
  await inTransaction(pool,async tx=>{
    const role=await lockedMemberRole(tx,actor)
    if (!role||claim.adminRun&&role!=='admin') throw failure(403,'成员资格或管理权限已变更')
    await verifyCurrentSources(tx,{...actor,role},rows,options)
    await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE',[actor.teamId])
    const args=[actor.teamId,claim.row.id,claim.row.holder]
    const {rows:[current]}=await tx.query('SELECT level,quota_day,quota_refunded FROM desk_reviews WHERE '+liveLease+' FOR UPDATE',args)
    if (!current) throw failure(409,'复盘租约已失效')
    let quotaDay=current.quota_day
    if (current.level==='day'&&current.quota_refunded) {
      quotaDay=(await clockOf(tx,actor.teamId)).today
      if (!await consume(tx,actor.teamId,'team',dayKind,quotaDay,limits.dailyReviewsPerTeam))
        throw failure(429,'今天的团队复盘次数已用完')
    }
    const {rowCount}=await tx.query('UPDATE desk_reviews SET model_started=true,quota_refunded=false,quota_day=$4 WHERE '+liveLease,
      [...args,quotaDay])
    if (!rowCount) throw failure(409,'复盘租约已失效')
  })
}

async function acceptReview(pool,req,clockOf,level,key=null) {
  let claim
  const day=level==='day'
  return startOperation(pool,req,'review-'+level,key?{kind:'review',id:key}:undefined,
    ()=>day&&!claim.empty?plannedDailyCalls(claim.texts.length):2,async context=>{
      if (claim.empty) return {id:claim.row.id,status:'empty'}
      const input={signal:context.signal,operationId:context.operationId,subject:{kind:'review',id:claim.row.id}}
      const onInvoke=(rows,options)=>modelPermission(pool,claim,rows,options,clockOf)
      const result=day?await runDailyReview(pool,claim.actor,input,onInvoke,claim):
        await runPeriodReview(pool,claim.actor,input,onInvoke,claim,validateProposalTargets)
      context.commit((tx,actor)=>finishReview(tx,actor,claim,result,context.operationId))
    },day?tiers.medium:tiers.large,async(tx,actor)=>{
      await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE',[actor.teamId])
      const clock=await clockOf(tx,actor.teamId)
      claim=day?await claimDay(tx,actor,clock):await claimPeriod(tx,actor,clock,level,key,req.body?.regenerate===true)
    },{
      onHeartbeat:async()=>{
        if (claim?.empty) return
        const {rowCount}=await pool.query('UPDATE desk_reviews SET lease_until='+lease+' WHERE '+liveLease,
          [claim.actor.teamId,claim.row.id,claim.row.holder])
        if (!rowCount) throw failure(409,'复盘租约已失效')
      },
      onFailure:(error,operationId)=>recordFailure(pool,claim,error,operationId)
    })
}

function viewReview(row) {
  const status=row.status==='running'&&row.fresh===false?'failed':row.status
  return {id:row.id,level:row.level,periodKey:row.period_key,seq:row.seq,status,summary:row.summary,digest:row.digest,
    problem:status!==row.status?'服务重启，请重试':row.problem,createdAt:row.created_at,finishedAt:row.finished_at,attempt:row.attempt}
}

async function publicReviewText(db,actor,row) {
  const sources=await reviewReferences(db,actor.teamId,row.evidence_sources)
  return row.evidence_sources.every(ref=>sources.get(referenceKey(ref))?.restricted===false)
}

export function registerReviews(app,pool,clockOf=teamClock) {
  app.post(endpoint+'/day',async(req,reply)=>reply.code(202).send(await acceptReview(pool,req,clockOf,'day')))
  app.post(endpoint+'/:level/:periodKey',async(req,reply)=>{
    if (!periodic.includes(req.params.level)) throw failure(422,'只能按期别生成周、月或年复盘')
    return reply.code(202).send(await acceptReview(pool,req,clockOf,req.params.level,req.params.periodKey))
  })
  app.get(endpoint+'/stats',req=>transaction(pool,req,false,async(tx,actor)=>{
    const {today}=await clockOf(tx,actor.teamId)
    const range={from:dates('day',req.query?.from??today).from,to:dates('day',req.query?.to??today).to}
    if (range.from>range.to) throw failure(422,'起始日期不能晚于结束日期')
    return {...range,stats:await evaluationStatistics(tx,actor.teamId,await reviewBounds(tx,actor.teamId,range))}
  }))
  app.get(endpoint,req=>transaction(pool,req,false,async(tx,actor)=>{
    const clock=await clockOf(tx,actor.teamId)
    const {level,from,to,limit=30}=req.query??{}
    if (level&&!levels.has(level)||!Number.isInteger(Number(limit))||Number(limit)<1||Number(limit)>100)
      throw failure(422,'复盘筛选条件无效')
    const since=from?dates('day',from).from:null,until=to?dates('day',to).to:null
    if (since&&until&&since>until) throw failure(422,'起始日期不能晚于结束日期')
    const rows=[]
    for (const kind of level?[level]:levels) {
      for (const row of await reviewsAt(tx,actor.teamId,kind)) {
        const range=dates(kind,row.period_key)
        if ((!since||range.to>=since)&&(!until||range.from<=until)) rows.push(row)
      }
    }
    rows.sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at)||b.seq-a.seq)
    const items=[]
    for (const row of rows.slice(0,Number(limit))) {
      const view=viewReview(row)
      items.push(await publicReviewText(tx,actor,row)?view:{...view,summary:'',digest:''})
    }
    const {rows:[usage]}=await tx.query(
      "SELECT count FROM desk_usage WHERE team_id=$1 AND subject='team' AND kind=$2 AND period=$3",
      [actor.teamId,dayKind,clock.today])
    return {items,today:clock.today,remaining:Math.max(0,limits.dailyReviewsPerTeam-(usage?.count??0)),
      due:await dueReviews(tx,actor.teamId,clock)}
  }))
  app.get(endpoint+'/:id',req=>transaction(pool,req,false,async(tx,actor)=>{
    const {rows:[row]}=await tx.query(`SELECT *,lease_until>clock_timestamp() AS fresh FROM desk_reviews
      WHERE team_id=$1 AND id=$2`,[actor.teamId,req.params.id])
    if (!row) throw failure(404,'找不到这次复盘')
    const view=viewReview(row)
    const stats={...row.stats}
    if (stats.verify) {
      const visible=new Set((await issuesFor(tx,actor,{publicOnly:true,status:'adopted'})).map(issue=>issue.id))
      stats.verify=stats.verify.filter(issue=>visible.has(issue.id))
    }
    return {...view,...!await publicReviewText(tx,actor,row)&&{summary:'',digest:''},stats,
      issues:await issuesFor(tx,actor,{reviewId:row.id}),proposals:await proposalsFor(tx,actor,{reviewId:row.id})}
  }))
}
