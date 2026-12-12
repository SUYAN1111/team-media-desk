import { randomUUID } from 'node:crypto'
import { tiers } from '../src/capability-rules.js'
import { failure, lockedMemberRole } from './auth.ts'
import { storedWrite, transaction } from './core.ts'
import { addDirection, topicText } from './hot-directions.ts'
import { metricCatalog } from './metrics.ts'
import { startOperation } from './operations.ts'
import { referenceKey, reviewReferences, sourceVisible } from './review-sources.ts'
import { activateCardVersion, createCardVersion, definitionOf, ensureCardInitialized } from './task-cards.ts'
import { runTask } from './task-runner.ts'
import { capabilitySetting, writeCapabilitySetting } from './team-settings.ts'

const endpoint='/v1/teams/:teamId/proposals'
const recorded=new Set(['keep','dev-suggestion'])
const allowedRank=new Set(['promote','demote','trial','stale'])
const proposalStatus=new Set(['pending','approved','candidate-ready','applied','rejected','reverted','recorded','failed'])
const exactKeys=(value,keys)=>value&&Object.keys(value).every(key=>keys.includes(key))
const nonblank=(value,max)=>typeof value==='string'&&value.trim()&&value.length<=max
const settingId=id=>'p-'+id.replaceAll('-','').slice(0,24)
const adminOnly=actor=>{if(actor.role!=='admin')throw failure(403,'只有管理员可以处理提案')}
const conflict=()=>failure(409,'对象已经再次修改，请手动核对')
const invalid=()=>failure(422,'提案目标或修改内容无效')
const proposalState=`p.*,EXISTS(SELECT 1 FROM desk_operations o WHERE o.team_id=p.team_id
  AND o.subject_kind='proposal' AND o.subject_id=p.id AND o.kind='proposal-task-card'
  AND o.status='running' AND o.lease_until>now() AND o.deadline>now()) AS preparing`
const proposalStatusOf=row=>row.kind==='task-card'&&row.status==='approved'&&row.preparing===false?'failed':row.status

const quoteReference=quote=>({...quote.source,quote:quote.text,pointId:quote.id})

async function publicProposalSources(db,actor,row) {
  const refs=row.quotes.filter(quote=>quote.source).map(quoteReference)
  if (row.kind!=='keep'&&!refs.length) throw failure(409,'提案缺少经过验证的原话')
  const sources=await reviewReferences(db,actor.teamId,refs)
  if (refs.some(ref=>sources.get(referenceKey(ref))?.restricted!==false))
    throw failure(409,'提案原话的可见范围已变更，请核对来源')
  return sources
}

async function proposalRow(db,teamId,id,lock=false) {
  const {rows:[row]}=await db.query('SELECT '+proposalState+' FROM desk_proposals p WHERE team_id=$1 AND id=$2'+(lock?' FOR UPDATE OF p':''),
    [teamId,id])
  if (!row) throw failure(404,'提案不存在')
  return row
}

async function directionRow(db,teamId,id,lock=false) {
  const {rows:[row]}=await db.query("SELECT id,key,label,active FROM desk_hot_directions WHERE team_id=$1 AND owner_id='' AND id=$2"+
    (lock?' FOR UPDATE':''),[teamId,id])
  if (!row) throw invalid()
  return row
}

export async function validateProposalTargets(db,actor,items) {
  for (const proposal of items) {
    const {kind,target}=proposal
    if (proposal.checkMetric&&!metricCatalog.some(item=>item.id===proposal.checkMetric)) throw invalid()
    if (kind==='ranking') {
      if (!exactKeys(target,['materialId','op']) || typeof target.materialId!=='string' || !allowedRank.has(target.op)) throw invalid()
      const {rows:[material]}=await db.query("SELECT 1 FROM desk_records WHERE team_id=$1 AND id=$2 AND kind='material' "+
        "AND archived_at IS NULL AND coalesce(data#>>'{card,state}','published')='published'",[actor.teamId,target.materialId])
      if (!material) throw invalid()
    } else if (kind==='direction') {
      if (!exactKeys(target,['op','id','label','active']) || !['add','update','pause'].includes(target.op)) throw invalid()
      if (target.op==='add') topicText(target.label)
      else {
        if (typeof target.id!=='string' || target.active!==undefined && typeof target.active!=='boolean') throw invalid()
        await directionRow(db,actor.teamId,target.id)
        if (target.label!==undefined) topicText(target.label)
      }
    } else if (kind==='recommend') {
      if (!exactKeys(target,['text']) || !nonblank(target.text,800)) throw invalid()
    } else if (kind==='task-card') {
      if (!exactKeys(target,['cardId','version'])||!Number.isSafeInteger(target.version)||target.version<1) throw invalid()
      const card=definitionOf(target.cardId)
      if (card.package || !exactKeys(proposal.beforeAfter,['instructions','prohibitions','before','after'])) throw invalid()
      if (target.version!==1) {
        const {rowCount}=await db.query(
          'SELECT 1 FROM desk_task_card_versions WHERE team_id=$1 AND card_id=$2 AND version=$3',
          [actor.teamId,target.cardId,target.version])
        if (!rowCount) throw invalid()
      }
    } else if (kind==='retain'||kind==='revert') {
      if (!exactKeys(target,['proposalId'])||typeof target.proposalId!=='string') throw invalid()
      const row=await proposalRow(db,actor.teamId,target.proposalId)
      if (row.status!=='applied'||!['ranking','direction','recommend','task-card'].includes(row.kind)) throw invalid()
    } else if (!recorded.has(kind)) throw invalid()
  }
}

export async function storeProposals(db,actor,reviewId,items) {
  await validateProposalTargets(db,actor,items)
  for (const item of items) await db.query(`INSERT INTO desk_proposals
    (team_id,id,review_id,kind,target,problem,quotes,before_after,expected,check_metric,status,evidence_people,evidence_mentions)
    VALUES($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13)`,
  [actor.teamId,randomUUID(),reviewId,item.kind,JSON.stringify(item.target),item.problem,
    JSON.stringify(item.quotes),JSON.stringify(item.beforeAfter),item.expected,item.checkMetric,recorded.has(item.kind)?'recorded':'pending',item.people,item.mentions])
}

function view(row) {
  const status=proposalStatusOf(row)
  return {id:row.id,reviewId:row.review_id,kind:row.kind,target:row.target,problem:row.problem,quotes:row.quotes.map(quote=>quote.source?{...quote,source:quoteReference(quote)}:quote),
    beforeAfter:row.before_after,expected:row.expected,checkMetric:row.check_metric,version:row.version,
    people:row.evidence_people,mentions:row.evidence_mentions,status,reason:status!==row.status?'候选版本未完成，可重新批准':row.reason,applied:row.applied,createdAt:row.created_at}
}

export async function proposalsFor(db,actor,{status=null,reviewId=null}={}) {
  const {rows}=await db.query(`SELECT `+proposalState+` FROM desk_proposals p WHERE team_id=$1
    AND ($2::text IS NULL OR review_id=$2) ORDER BY created_at DESC,id`,[actor.teamId,reviewId])
  const entries=status?rows.filter(row=>proposalStatusOf(row)===status):rows
  const sources=await reviewReferences(db,actor.teamId,entries.flatMap(row=>row.quotes.filter(quote=>quote.source).map(quoteReference)))
  return entries.filter(row=>row.quotes.every(quote=>!quote.source || sourceVisible(actor,sources.get(referenceKey(quoteReference(quote))))))
    .map(view)
}

async function state(tx,actor,row,status,reason='',applied=null) {
  const {rows:[result]}=await tx.query(`UPDATE desk_proposals SET status=$3,reason=$4,version=version+1,
    applied=coalesce($5::jsonb,applied),decided_by=$6,decided_at=now(),
    applied_at=CASE WHEN $3='applied' THEN now() ELSE applied_at END
    WHERE team_id=$1 AND id=$2 RETURNING *`,
  [actor.teamId,row.id,status,reason,applied===null?null:JSON.stringify(applied),actor.id])
  return result
}

async function applyRanking(tx,actor,proposal) {
  const {materialId,op}=proposal.target
  if (op==='stale') {
    const {rows:[material]}=await tx.query("SELECT version FROM desk_records WHERE team_id=$1 AND kind='material' AND id=$2 FOR UPDATE",
      [actor.teamId,materialId])
    if (!material) throw invalid()
    const {rows:[effect]}=await tx.query(`INSERT INTO desk_material_flags
      (team_id,id,material_id,flag,material_version,raised_by_kind)
      VALUES($1,$2,$3,'stale',$4,'proposal') ON CONFLICT DO NOTHING RETURNING id`,
    [actor.teamId,randomUUID(),materialId,material.version])
    return {flagId:effect?.id??null}
  }
  const id=randomUUID()
  await tx.query('INSERT INTO desk_ranking_adjustments(team_id,id,material_id,op,proposal_id) VALUES($1,$2,$3,$4,$5)',
    [actor.teamId,id,materialId,op,proposal.id])
  return {adjustmentId:id}
}

async function applyDirection(tx,actor,{target}) {
  const teamId=actor.teamId
  if (target.op==='add') {
    const {row,created}=await addDirection(tx,teamId,'',target.label)
    return {before:created?null:row,after:row,created}
  }
  const before=await directionRow(tx,teamId,target.id,true)
  const label=target.label===undefined?before.label:topicText(target.label), key=label.toLocaleLowerCase()
  if (key!==before.key && (await tx.query("SELECT 1 FROM desk_hot_directions WHERE team_id=$1 AND owner_id='' AND key=$2",
    [teamId,key])).rowCount) throw failure(409,'已存在同名方向')
  const active=target.op==='pause'?false:target.active??before.active
  const {rows:[after]}=await tx.query("UPDATE desk_hot_directions SET label=$3,key=$4,active=$5 "+
    "WHERE team_id=$1 AND owner_id='' AND id=$2 RETURNING id,label,key,active",
    [teamId,before.id,label,key,active])
  return {before,after,created:false}
}

async function applyPreference(tx,actor,row) {
  const {value,version}=await capabilitySetting(tx,actor.teamId,'recommendPrefs')
  const prefId=settingId(row.id)
  await writeCapabilitySetting(tx,actor,'recommendPrefs',[...value,{id:prefId,text:row.target.text,proposalId:row.id}],version)
  return {prefId}
}

async function revertProposal(tx,actor,row) {
  const prior=await proposalRow(tx,actor.teamId,row.target.proposalId,true)
  const effect=prior.applied
  if (prior.status!=='applied'||!effect) throw conflict()
  const teamId=actor.teamId
  if (prior.kind==='ranking') {
    if (effect.adjustmentId) await tx.query(
      'UPDATE desk_ranking_adjustments SET revoked_at=now() WHERE team_id=$1 AND id=$2 AND proposal_id=$3 AND revoked_at IS NULL',
      [teamId,effect.adjustmentId,prior.id])
    if (effect.flagId) await tx.query("UPDATE desk_material_flags SET cleared_at=now(),clear_reason='proposal-reverted' "+
      "WHERE team_id=$1 AND id=$2 AND raised_by_kind='proposal' AND cleared_at IS NULL",[teamId,effect.flagId])
  } else if (prior.kind==='direction') {
    const now=await directionRow(tx,teamId,effect.after.id,true).catch(()=>{throw conflict()})
    if (['label','key','active'].some(key=>now[key]!==effect.after[key])) throw failure(409,'方向已被再次修改，请手动处理')
    if (effect.created) await tx.query("UPDATE desk_hot_directions SET active=false WHERE team_id=$1 AND owner_id='' AND id=$2",
      [teamId,now.id])
    else if (effect.before) {
      const existing=await tx.query("SELECT 1 FROM desk_hot_directions WHERE team_id=$1 AND owner_id='' AND key=$2 AND id<>$3",
        [teamId,effect.before.key,now.id])
      if (existing.rowCount) throw conflict()
      await tx.query("UPDATE desk_hot_directions SET key=$3,label=$4,active=$5 WHERE team_id=$1 AND owner_id='' AND id=$2",
        [teamId,now.id,effect.before.key,effect.before.label,effect.before.active])
    }
  } else if (prior.kind==='recommend') {
    const {value,version}=await capabilitySetting(tx,teamId,'recommendPrefs')
    await writeCapabilitySetting(tx,actor,'recommendPrefs',value.filter(item=>item.id!==effect.prefId||item.proposalId!==prior.id),version)
  } else if (prior.kind==='task-card') {
    const active=await ensureCardInitialized(tx,teamId,prior.target.cardId,true)
    if (active.revision!==effect.activatedRevision||active.version!==effect.candidateVersion) throw conflict()
    await activateCardVersion(tx,actor,prior.target.cardId,effect.priorVersion,active.revision,false)
  } else throw invalid()
  await state(tx,actor,prior,'reverted')
  return {proposalId:prior.id}
}

function validateDecision(row,input) {
  if (input?.version!==row.version) throw failure(409,'提案已更新，请刷新后处理')
  if (!['approve','reject'].includes(input.decision)||input.reason!==undefined&&typeof input.reason!=='string'||
      (input.reason??'').length>2000||input.decision==='reject'&&!input.reason?.trim())
    throw failure(422,'请选择处理方式，驳回应填写理由')
}

async function decide(tx,actor,req) {
  adminOnly(actor)
  await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE',[actor.teamId])
  const row=await proposalRow(tx,actor.teamId,req.params.id,true)
  validateDecision(row,req.body)
  if (row.status!=='pending') throw failure(409,'提案当前状态不可处理')
  const reason=req.body.reason?.trim()??''
  if (req.body.decision==='reject') return view(await state(tx,actor,row,'rejected',reason))
  await publicProposalSources(tx,actor,row)
  await validateProposalTargets(tx,actor,[{...row,beforeAfter:row.before_after,checkMetric:row.check_metric}])
  await state(tx,actor,row,'approved',reason)
  const effects={ranking:applyRanking,direction:applyDirection,recommend:applyPreference,revert:revertProposal}
  const applied=effects[row.kind]?await effects[row.kind](tx,actor,row):{}
  return view(await state(tx,actor,row,'applied',reason,applied))
}

async function draftCandidate(pool,req) {
  let claim
  return startOperation(pool,req,'proposal-task-card',{kind:'proposal',id:req.params.id},2,async context=>{
    const {row,actor,active}=claim
    await publicProposalSources(pool,actor,row)
    const quotes=row.quotes.map(({text})=>text)
    const {value}=await runTask(pool,actor,'T16','main',{
      operationId:context.operationId,signal:context.signal,subject:{kind:'proposal',id:row.id},
      evidence:[{id:'E1',label:'生效指令',text:active.instructions},{id:'E2',label:'禁止事项',text:active.prohibitions},
        {id:'E3',label:'提案与公开原话',text:JSON.stringify({problem:row.problem,beforeAfter:row.before_after,quotes})}],
      payload:{cardId:row.target.cardId,version:active.version},
      async onInvoke() {
        if (await lockedMemberRole(pool,actor)!=='admin') throw failure(403,'管理员权限已经变更')
        await publicProposalSources(pool,actor,row)
      },
      validate(output){
        const valid=exactKeys(output,['instructions','prohibitions','changes'])&&nonblank(output.instructions,8000)&&
          nonblank(output.prohibitions,8000)&&Array.isArray(output.changes)&&output.changes.length>0&&
          output.changes.every(item=>exactKeys(item,['before','after','reason'])&&nonblank(item.before,2000)&&
            nonblank(item.after,2000)&&nonblank(item.reason,1000))
        return {ok:Boolean(valid),value:output}
      }
    })
    context.commit(async(tx,current)=>{
      adminOnly(current)
      await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE',[current.teamId])
      const latest=await proposalRow(tx,current.teamId,row.id,true)
      const card=await ensureCardInitialized(tx,current.teamId,row.target.cardId,true)
      if (latest.status!=='approved'||latest.version!==row.version||card.revision!==active.revision) throw conflict()
      await publicProposalSources(tx,current,row)
      const {version}=await createCardVersion(tx,current,row.target.cardId,{
        instructions:value.instructions,prohibitions:value.prohibitions,reason:row.problem.slice(0,2000)},row.id)
      return view(await state(tx,current,latest,'candidate-ready',row.reason,
        {candidateVersion:version,baseRevision:card.revision,changes:value.changes}))
    })
  },tiers.medium,async(tx,actor)=>{
    adminOnly(actor)
    await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE',[actor.teamId])
    const row=await proposalRow(tx,actor.teamId,req.params.id,true)
    validateDecision(row,req.body)
    if (row.kind!=='task-card'||!['pending','failed'].includes(proposalStatusOf(row))) throw failure(409,'提案当前状态不可起草')
    await publicProposalSources(tx,actor,row)
    const active=await ensureCardInitialized(tx,actor.teamId,row.target.cardId,true)
    if (active.version!==row.target.version) throw conflict()
    claim={row:await state(tx,actor,row,'approved',req.body.reason?.trim()??''),actor,active}
  },{onFailure:async()=>{
    if (!claim) return
    await pool.query("UPDATE desk_proposals SET status='failed',reason='候选版本未完成，可重新批准',version=version+1 "+
      "WHERE team_id=$1 AND id=$2 AND status='approved' AND version=$3",
    [claim.actor.teamId,claim.row.id,claim.row.version])
  }})
}

export function registerReviewProposals(app,pool) {
  app.get(endpoint,req=>transaction(pool,req,false,async(tx,actor)=>{
    adminOnly(actor)
    const status=req.query?.status||null
    if (status&&!proposalStatus.has(status)) throw failure(422,'提案状态无效')
    return {items:await proposalsFor(tx,actor,{status})}
  }))
  app.post(endpoint+'/:id/decide',async(req,reply)=>{
    const prior=await storedWrite(pool,req)
    if (prior) return reply.code(prior.operationId?202:200).send(prior)
    const row=await transaction(pool,req,false,async(tx,actor)=>{
      adminOnly(actor)
      return proposalRow(tx,actor.teamId,req.params.id)
    })
    if (row.kind==='task-card'&&req.body?.decision==='approve')
      return reply.code(202).send(await draftCandidate(pool,req))
    return transaction(pool,req,true,(tx,actor)=>decide(tx,actor,req))
  })
}
