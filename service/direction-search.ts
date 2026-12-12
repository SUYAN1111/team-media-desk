import { limits, tiers } from '../src/capability-rules.js'
import { failure, lockedMemberRole } from './auth.ts'
import { canonicalHotUrl, hotSourceKey } from './hot-capture.ts'
import { searchHotspots } from './hotspot-search.ts'
import { mapLimited, type RequestFn } from './hotspot-sources-common.ts'
import { searchDirectory } from './hotspot-sources-plugins.ts'
import { searchWeb } from './jobs-feed.ts'
import { transaction as inTransaction } from './jobs.ts'
import { startOperation } from './operations.ts'
import { hasPersonalTextModel, isModelFailure } from './personal-model.ts'
import { searchGitHub } from './search-github.ts'
import { runTask } from './task-runner.ts'
import { capabilitySetting, githubToken, monthlyTavilyUsage, tavilyConfigured, tavilyToken } from './team-settings.ts'
import { acquireSource, checkedItems, fixtureSourceResolver, visibleAcquisition } from './source-acquisition.ts'
import { teamClock } from './team-time.ts'
import { consume, refund, usedQuota } from './usage.ts'

const suffix='/search'
const levels=new Set(['high','mid','low'])
// The card's default instructions name the levels in Chinese; accept either spelling.
const levelNames={高:'high',中:'mid',低:'low'}
const maxResults=30,screenSize=20
const searchKind='direction-search'
const notSent=new Set(['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','UND_ERR_CONNECT_TIMEOUT'])
const live="status='running' AND lease_until>clock_timestamp() AND deadline>clock_timestamp()"

export async function directionQuota(db,actor) {
  const clock=await teamClock(db,actor.teamId)
  const {value:settings}=await capabilitySetting(db,actor.teamId,'searchQuota')
  const {month,used,limit}=await monthlyTavilyUsage(db,actor.teamId,clock.today,settings.tavilyMonthly)
  return {month,today:clock.today,
    tavily:{used,limit},daily:{used:await usedQuota(db,actor.teamId,actor.id,'search',clock.today),limit:limits.searchPerMemberDaily}}
}

function combined(request,signal):RequestFn {
  return (url,init={})=>{
    signal.throwIfAborted()
    return request(url,{...init,signal:init.signal?AbortSignal.any([init.signal,signal]):signal})
  }
}

function refundPending(registration) {
  const pending=registration.credits.filter(row=>row.state==='reserved')
  for (const row of pending) row.state='refunded'
  return pending.length
}
async function settleExpired(tx,teamId) {
  const {rows}=await tx.query(`SELECT id,registration FROM desk_operations WHERE team_id=$1 AND kind=$2
    AND NOT (`+live+`) AND registration @> '{"credits":[{"state":"reserved"}]}'::jsonb ORDER BY id FOR UPDATE`,
  [teamId,searchKind])
  for (const {id,registration} of rows) {
    const count=refundPending(registration)
    if (count) await refund(tx,teamId,'team','tavily',registration.month,count)
    await tx.query('UPDATE desk_operations SET registration=$3::jsonb WHERE team_id=$1 AND id=$2',
      [teamId,id,JSON.stringify(registration)])
  }
}

async function creditState(pool,teamId,operationId,topicId,from,to) {
  return inTransaction(pool,async tx=>{
    const {rows:[row]}=await tx.query('SELECT registration,('+live+') AS live FROM desk_operations '+
      'WHERE team_id=$1 AND id=$2 AND kind=$3 FOR UPDATE',[teamId,operationId,searchKind])
    if (!row) return 0
    const registration=row.registration
    const credits=topicId===null?registration.credits:registration.credits.filter(entry=>entry.topicId===topicId)
    const changes=credits.filter(entry=>entry.state===from)
    if (!changes.length) return 0
    if (to==='dispatched'&&!row.live) throw failure(409,'搜索已经结束')
    for (const entry of changes) entry.state=to
    if (to==='refunded') await refund(tx,teamId,'team','tavily',registration.month,changes.length)
    await tx.query('UPDATE desk_operations SET registration=$3::jsonb WHERE team_id=$1 AND id=$2',
      [teamId,operationId,JSON.stringify(registration)])
    return changes.length
  })
}

function sourceError(source,error) {
  return source+(['GitHub 搜索限流'].includes(error?.message)?'请求限流，稍后重试':'暂不可用')
}
function searchCandidates(items,query) {
  const terms=query.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const byUrl=new Map()
  for (const item of items) {
    const url=canonicalHotUrl(item.url)
    if (!url||byUrl.has(url)) continue
    const text=[item.title,item.summary,url].join(' ').normalize('NFKC').toLowerCase()
    const matched=terms.filter(term=>text.includes(term)).length
    byUrl.set(url,{item:{...item,url,sourceKey:hotSourceKey({...item,url}),screen:null},matched})
  }
  return [...byUrl.values()].sort((a,b)=>b.matched-a.matched).slice(0,maxResults).map(row=>row.item)
}

async function fetchDirection(pool,actor,options,context,topic,tavily,token,tavilyKey) {
  const {operationId,signal}=context
  const request=combined(options.request,signal)
  const resolver=options.resolver ?? (options.request!==fetch ? fixtureSourceResolver : undefined)
  const run=(source,provider,credential,fallback,memberPending=undefined)=>acquireSource(pool,actor,'search',
    {source,query:topic.label,...(credential&&{credential})},{signal,fallback,memberPending,
      validate:items=>checkedItems(items,{signal,resolver,provider,max:10})})
  const sourceActions=[
    ['GitHub 项目搜索',()=>run('github-repositories','GitHub',token,()=>searchGitHub(request,topic.label,token,'repositories'))],
    ...(token?[['GitHub 技能搜索',()=>run('github-code','GitHub',token,()=>searchGitHub(request,topic.label,token,'code'))]]:[]),
    ['DSH 插件目录',()=>run('dsh','DSH',null,()=>searchDirectory(request,topic.label))]
  ]
  if (tavily) sourceActions.push(['Tavily',async()=>{
    signal.throwIfAborted()
    if (!tavilyKey && !options.tavilyConfigured?.()) {
      await creditState(pool,actor.teamId,operationId,topic.id,'reserved','refunded')
      throw new Error('未配置')
    }
    if (!await creditState(pool,actor.teamId,operationId,topic.id,'reserved','dispatched'))
      throw failure(409,'这次 Tavily 预留已结算')
    let attempted=false, memberMayHaveSent=false
    const send:RequestFn=(url,init)=>{
      signal.throwIfAborted()
      attempted=true
      return request(url,init)
    }
    try {return await run('tavily','Tavily',tavilyKey,async()=>
      (await options.tavily(topic.label,send,tavilyKey ?? '')).items,()=>{memberMayHaveSent=true})}
    catch (error) {
      if (!memberMayHaveSent&&(!attempted||error?.beforeSend===true||notSent.has(error?.cause?.code??error?.code)))
        await creditState(pool,actor.teamId,operationId,topic.id,'dispatched','refunded')
      throw error
    }
  }])
  const results=await Promise.allSettled(sourceActions.map(([,run])=>run()))
  signal.throwIfAborted()
  const acquisitions=[]
  const items=searchCandidates(results.flatMap((row,index)=>{
    if (row.status!=='fulfilled') return []
    const acquisition=visibleAcquisition(row.value.acquisition,actor.teamId)
    acquisitions.push({source:sourceActions[index][0],...acquisition})
    return row.value.value.map(item=>({...item,acquisition}))
  }),topic.label)
  const errors=results.flatMap((row,i)=>row.status==='rejected'?[sourceError(sourceActions[i][0],row.reason)]:[])
  return {topic,items,errors,acquisitions,succeeded:results.some(row=>row.status==='fulfilled')}
}

async function screenBatch(pool,actor,context,topic,items) {
  const sample=items.slice(0,screenSize)
  if (!sample.length) return null
  const indexed=new Set((await searchHotspots(pool,actor.teamId,{q:topic.label})).items.map(item=>canonicalHotUrl(item.url)).filter(Boolean))
  const choices=sample.map((item,index)=>({id:'E'+(index+1),url:item.url,title:item.title,
    source:item.source,summary:item.summary??'',alreadyIndexed:indexed.has(item.url)}))
  const urls=new Set(choices.map(row=>row.url))
  try {
    const result=await runTask(pool,actor,'T15','main',{
      operationId:context.operationId,signal:context.signal,subject:{kind:'direction',id:topic.id},
      evidence:choices.map(row=>({id:row.id,label:row.title,text:JSON.stringify(row),
        source:{kind:'direction-result',id:row.url,field:'summary'}})),
      payload:{direction:topic.label,urls:[...urls]},
      async onInvoke() {
        if (!await lockedMemberRole(pool,actor)) throw failure(403,'工作台访问权已撤回')
      },
      validate(raw) {
        if (!Array.isArray(raw.items)||raw.items.length!==choices.length) return {ok:false}
        const value=new Map()
        for (const item of raw.items) {
          const url=canonicalHotUrl(item?.url)
          const relevance=levelNames[item?.relevance]??item?.relevance
          if (!urls.has(url)||value.has(url)||!levels.has(relevance)||typeof item.reason!=='string'||
            !item.reason.trim()||item.reason.length>300||typeof item.kind!=='string'||item.kind.length>60) return {ok:false}
          value.set(url,{relevance,reason:item.reason.trim(),kind:item.kind.trim()})
        }
        return {ok:true,value}
      }
    })
    return {items:result.value,runId:result.run.id}
  } catch (error) {
    context.signal.throwIfAborted()
    if (!isModelFailure(error)) throw error
    return null
  }
}

async function writeSearch(tx,actor,claim,groups,operationId) {
  // Scope-level serialization keeps the newest temporary batch when searches finish out of order.
  if (!claim.owner) await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE',[actor.teamId])
  const {rows:[op]}=await tx.query('SELECT created_at FROM desk_operations WHERE team_id=$1 AND id=$2',[actor.teamId,operationId])
  const stamp=op.created_at
  const tempArgs=[actor.teamId,claim.owner,stamp]
  let canSaveTemporary=true
  if (claim.temporary) {
    canSaveTemporary=!(await tx.query("SELECT 1 FROM desk_hot_direction_results WHERE team_id=$1 AND owner_id=$2 "+
      "AND topic_id='' AND observed_at>$3 LIMIT 1",tempArgs)).rowCount
    if (canSaveTemporary) await tx.query("DELETE FROM desk_hot_direction_results WHERE team_id=$1 AND owner_id=$2 "+
      "AND topic_id='' AND observed_at<=$3",tempArgs)
  }
  let count=0
  for (const {topic,items,screen} of groups) {
    if (!items.length) continue
    const active=claim.temporary?canSaveTemporary:(await tx.query("SELECT 1 FROM desk_hot_directions WHERE team_id=$1 AND owner_id=$2 "+
      'AND id=$3 AND active AND label=$4',[actor.teamId,claim.owner,topic.id,topic.label])).rowCount>0
    for (const entry of items) {
      const checked=screen?.items.get(entry.url)??null
      const item={...entry,screen:checked,directionLabel:topic.label,searchId:operationId}
      let current=false
      if (active) {
        const kept=await tx.query(`INSERT INTO desk_hot_direction_results(team_id,owner_id,topic_id,source_key,item,observed_at)
          VALUES($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT(team_id,owner_id,topic_id,source_key)
          DO UPDATE SET item=excluded.item,observed_at=excluded.observed_at
          WHERE desk_hot_direction_results.observed_at<=excluded.observed_at`,
        [actor.teamId,claim.owner,topic.id,item.sourceKey,JSON.stringify(item),stamp])
        current=kept.rowCount>0
      }
      const shown=current&&checked?.relevance!=='low'
      await tx.query(`INSERT INTO desk_direction_exposures(team_id,search_id,owner_id,topic_id,source_key,provider,
        relevance,screen_run_id,shown) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [actor.teamId,operationId,claim.owner,topic.id,item.sourceKey,item.provider,checked?.relevance??null,
        checked?screen.runId:null,shown])
      if (shown) count++
    }
    if (active&&!claim.temporary) await tx.query(`DELETE FROM desk_hot_direction_results WHERE team_id=$1 AND owner_id=$2
      AND topic_id=$3 AND source_key IN (SELECT source_key FROM desk_hot_direction_results
        WHERE team_id=$1 AND owner_id=$2 AND topic_id=$3 ORDER BY observed_at DESC,source_key OFFSET $4)`,
    [actor.teamId,claim.owner,topic.id,maxResults])
  }
  const errors=[...new Set(groups.flatMap(group=>group.errors))]
  if (claim.quotaExhausted) errors.push('本月 Tavily 额度已用完，其他免费来源仍可使用')
  return {scope:claim.scope,count,errors,acquisitions:groups.map(group=>({topicId:group.topic.id,sources:group.acquisitions}))}
}

async function pendingResults(tx,actor,selection) {
  const {owner,topics}=selection
  const ids=topics.map(topic=>topic.id)
  const {rows}=await tx.query(`SELECT source_key,topic_id,item FROM desk_hot_direction_results WHERE team_id=$1 AND owner_id=$2
    AND (topic_id=ANY($3::text[]) OR ($4 AND topic_id='')) AND item->>'searchId' IS NOT NULL AND item->>'screen' IS NULL
    ORDER BY topic_id,observed_at DESC,source_key`,[actor.teamId,owner,ids,selection.scope==='personal'&&!selection.single])
  const groups=new Map()
  for (const row of rows) {
    const topic=topics.find(topic=>topic.id===row.topic_id)??{id:'',label:row.item.directionLabel}
    if (!groups.has(topic.id)) groups.set(topic.id,{topic,items:[]})
    const group=groups.get(topic.id)
    if (group.items.length<screenSize) group.items.push({...row.item,sourceKey:row.source_key})
  }
  return [...groups.values()]
}

export function registerDirectionSearch(app,pool,endpoint,select,config={}) {
  const options={request:fetch,tavily:searchWeb,...config}
  app.post(endpoint+suffix,async(req,reply)=>{
    let claim,actor
    const accepted=await startOperation(pool,req,searchKind,undefined,
      ()=>Math.max(2,claim.topics.length*2),async context=>{
        const [token, tavilyKey]=await Promise.all([githubToken(pool,actor.teamId).catch(()=>null),
          tavilyToken(pool,actor.teamId).catch(()=>null)])
        // Look for the screening model while the acquisition nodes wake; an offline member waits only once.
        const [groups,hadTextModel]=await Promise.all([
          mapLimited(claim.topics,2,topic=>fetchDirection(pool,actor,options,context,topic,
            claim.credits.some(credit=>credit.topicId===topic.id&&credit.state==='reserved'),token,tavilyKey)),
          hasPersonalTextModel(pool,actor,{wait:true,signal:context.signal})
        ])
        if (!groups.some(group=>group.succeeded)) throw failure(502,'联网来源均暂不可用，已收录热点仍可使用')
        if (hadTextModel || await hasPersonalTextModel(pool,actor)) {
          for (const group of groups) group.screen=await screenBatch(pool,actor,context,group.topic,group.items)
        }
        context.commit((tx,current)=>writeSearch(tx,current,claim,groups,context.operationId))
      },tiers.medium,async(tx,current)=>{
        actor=current
        claim=await select(tx,actor,req.body??{})
        if (!claim.topics.length) throw failure(422,'请先添加或启用要搜索的方向')
        await settleExpired(tx,actor.teamId)
        const quota=await directionQuota(tx,actor)
        if (!await consume(tx,actor.teamId,actor.id,'search',quota.today,quota.daily.limit))
          throw failure(429,'今天的搜索次数已用完')
        const credits=[]
        let quotaExhausted=false
        if (options.tavilyConfigured?.() ?? await tavilyConfigured(tx,actor.teamId)) for (const topic of claim.topics) {
          const reserved=await consume(tx,actor.teamId,'team','tavily',quota.month,quota.tavily.limit)
          credits.push({topicId:topic.id,state:reserved?'reserved':'unavailable'})
          if (!reserved) quotaExhausted=true
        }
        Object.assign(claim,{credits,quotaExhausted})
        return {month:quota.month,credits}
      },{onFailure:(_error,id)=>creditState(pool,actor.teamId,id,null,'reserved','refunded')})
    return reply.code(202).send(accepted)
  })
  app.post(endpoint+'/screen-pending',async(req,reply)=>{
    let groups,selection,actor
    const accepted=await startOperation(pool,req,'direction-screen',undefined,()=>Math.max(2,groups.length*2),async context=>{
      if (!await hasPersonalTextModel(pool,actor,{wait:true,signal:context.signal})) throw failure(503,'个人模型节点未上线')
      for (const group of groups) group.screen=await screenBatch(pool,actor,context,group.topic,group.items)
      context.commit(async(tx,current)=>{
        let count=0
        for (const {topic,items,screen} of groups) {
          if (!screen) continue
          for (const item of items) {
            const value=screen.items.get(item.url)
            const args=[current.teamId,selection.owner,topic.id,item.sourceKey,item.searchId]
            const update=await tx.query(`UPDATE desk_hot_direction_results SET item=jsonb_set(item,'{screen}',$6::jsonb)
              WHERE team_id=$1 AND owner_id=$2 AND topic_id=$3 AND source_key=$4 AND item->>'searchId'=$5
              AND item->>'screen' IS NULL RETURNING 1`,[...args,JSON.stringify(value)])
            if (!update.rowCount) continue
            await tx.query(`UPDATE desk_direction_exposures SET relevance=$6,screen_run_id=$7,shown=shown AND $6<>'low'
              WHERE team_id=$1 AND owner_id=$2 AND topic_id=$3 AND source_key=$4 AND search_id=$5`,
            [...args,value.relevance,screen.runId])
            count++
          }
        }
        return {count}
      })
    },tiers.medium,async(tx,current)=>{
      actor=current
      if (req.body?.query!==undefined) throw failure(422,'请选择已保存的搜索结果')
      selection=await select(tx,actor,req.body??{})
      groups=await pendingResults(tx,actor,selection)
    })
    return reply.code(202).send(accepted)
  })
}
