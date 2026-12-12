import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../service/demo.ts'
import { oldMaterialFeedback } from '../service/evaluations.ts'
import { materialStats } from '../service/rankings.ts'
import { fullCard } from './material-fixtures.mjs'
import { makingApi } from './team-making-fixture.mjs'

const directory=await mkdtemp(join(tmpdir(),'desk-evaluations-'))
let demo
const roster=['评分甲','评分乙','评分丙','评分丁','评分戊','素材甲','素材乙','旁观','管理员']
try {
  demo=await startDemo(directory,0,{members:roster,pollHotspots:false})
  const {pool}=demo
  const as=actor=>makingApi(demo,actor)
  const writer=as('评分甲'), ownerA=as('素材甲'), ownerB=as('素材乙'), admin=as('管理员'), observer=as('旁观')
  const publish=(user,title)=>user.call('POST','/materials',fullCard('experience',{
    title,data:{card:{formats:['copy'],defaultUsage:'instruction'}}
  }))
  const a=await publish(ownerA,'检查重点 A')
  const b=await publish(ownerB,'检查重点 B')
  const use=(material)=>({id:material.id,version:material.version,usage:'instruction'})
  const item=(material,rating,reasons=[])=>({materialId:material.id,materialVersion:material.version,rating,reasons})
  const evaluationPath=id=>'/artifacts/'+id+'/evaluation'
  const reviewPath=id=>'/materials/'+id+'/reviews'
  const rankings='/materials/rankings'
  const works=[]
  for (const actor of roster.slice(0,5)) works.push(await as(actor).create('copy',{title:'同一份制作类型 '+actor,materials:[use(a),use(b)]}))
  const firstPath=evaluationPath(works[0].id)
  await observer.call('GET',firstPath,undefined,403)
  await admin.call('GET',firstPath,undefined,403)
  await ownerA.call('PUT',firstPath,{items:[],recommendation:'fit'},403)
  assert.equal((await writer.call('GET',firstPath)).evaluation,null)
  const base={items:[item(a,'up'),item(b,'up')],recommendation:'fit',body:'只让 A 作者见到这段改进意见。',
    restricted:true,targetMaterialIds:[a.id]}
  await writer.call('PUT',firstPath,{...base,recommendation:undefined},422)
  await writer.call('PUT',firstPath,{...base,items:[item(a,'up')]},422)
  await writer.call('PUT',firstPath,{...base,items:[item(a,'up'),item(a,'up')]},422)
  await writer.call('PUT',firstPath,{...base,items:[item(a,'up'),item(b,'up'),{materialId:'额外',rating:'mid'}]},422)
  await writer.call('PUT',firstPath,{...base,targetMaterialIds:[]},422)
  await writer.call('PUT',firstPath,{...base,targetMaterialIds:['不在选材']},422)
  const first=await writer.call('PUT',firstPath,base,200,'rating-first')
  assert.deepEqual(await writer.call('PUT',firstPath,base,200,'rating-first'),first)
  assert.deepEqual((await observer.call('GET',reviewPath(a.id))).counts,{insufficient:true,total:1})
  assert.ok((await ownerA.call('GET',reviewPath(a.id))).items.some(row=>row.body===base.body))
  assert.ok((await writer.call('GET',reviewPath(a.id))).items.some(row=>row.body===base.body))
  assert.ok((await admin.call('GET',reviewPath(a.id))).items.some(row=>row.body===base.body))
  assert.ok(!(await ownerB.call('GET',reviewPath(a.id))).items.some(row=>row.body===base.body))
  assert.ok(!(await ownerB.call('GET',reviewPath(b.id))).items.some(row=>row.body===base.body))
  assert.ok(!(await observer.call('GET',reviewPath(a.id))).items.some(row=>row.body===base.body))

  const sample=[['up',[]],['mid',['不相关']],['down',['不相关']],['down',['质量不够']]]
  const otherEvaluations=[]
  for(const [index,[score,reasons]] of sample.entries()) {
    const reviewer=as(roster[index+1])
    otherEvaluations.push(await reviewer.call('PUT',evaluationPath(works[index+1].id),{
      items:[item(a,score,reasons),item(b,'mid')],recommendation:'partial',body:index===0?'公开原话带署名。':''
    }))
  }
  const metrics=()=>materialStats(pool,'demo')
  const current=(await metrics()).get(a.id)
  assert.deepEqual({up:current.up,share:current.share,irrelevant:current.irrelevant},{up:2,share:0.5,irrelevant:2})
  const top=await observer.call('GET',rankings+'?kind=experience&window=90')
  assert.deepEqual(top.top.map(row=>row.id),[a.id])
  assert.deepEqual([top.top[0].up,top.top[0].share,top.top[0].uses,top.top[0].users],[2,0.5,5,5])
  assert.ok(top.trials.some(row=>row.id===b.id))
  const small=await publish(ownerB,'只收到一份评价的素材')
  const smallWork=await writer.create('copy',{entry:'blank',materials:[use(small)]})
  await writer.call('PUT',evaluationPath(smallWork.id),{items:[item(small,'up')]})
  const trial=(await observer.call('GET',rankings)).trials.find(row=>row.id===small.id)
  assert.ok(trial)
  assert.equal(trial.insufficient,true)
  assert.ok(!Object.hasOwn(trial,'up') && !Object.hasOwn(trial,'share'))
  const reviews=await observer.call('GET',reviewPath(a.id))
  assert.deepEqual(reviews.counts,{total:5,up:2,mid:1,down:2,reasons:{'不相关':2,'质量不够':1}})
  assert.equal(reviews.items.find(row=>row.body==='公开原话带署名。').authorId,'评分乙')

  // Time-stamp assertions use fixed different days and prove that text edits do not move scores.
  await pool.query("UPDATE desk_evaluations SET scores_updated_at='2026-02-15T00:00Z' WHERE id=$1",[first.id])
  await pool.query("UPDATE desk_evaluation_items SET updated_at='2026-02-15T00:00Z' WHERE evaluation_id=$1",[first.id])
  const before=await materialStats(pool,'demo',{from:'2026-02-01',to:'2026-02-28'})
  assert.equal(before.get(a.id).up,1)
  assert.equal(before.get(b.id).up,1)
  const changedText=await writer.call('PUT',firstPath,{...base,version:first.version,body:base.body+' 第二句。'})
  assert.equal(changedText.scoresUpdatedAt,'2026-02-15T00:00:00.000Z')
  const afterText=await materialStats(pool,'demo',{from:'2026-02-01',to:'2026-02-28'})
  assert.equal(afterText.get(a.id).up,1)
  assert.equal(afterText.get(b.id).up,1)
  const changedScore=await writer.call('PUT',firstPath,{...base,version:changedText.version,body:changedText.body,
    items:[item(a,'mid'),item(b,'up')]})
  assert.equal((await metrics()).get(a.id).up,1)
  assert.ok(!(await observer.call('GET',rankings+'?window=all')).top.some(row=>row.id===a.id))
  assert.deepEqual((await pool.query('SELECT changed FROM desk_evaluation_history WHERE evaluation_id=$1 ORDER BY version',[first.id]))
    .rows.map(row=>row.changed),[['text'],['scores']])
  const itemTimes=(await pool.query("SELECT material_id,updated_at FROM desk_evaluation_items WHERE evaluation_id=$1",[first.id])).rows
  assert.equal(itemTimes.find(row=>row.material_id===b.id).updated_at.toISOString(),'2026-02-15T00:00:00.000Z')
  assert.notEqual(itemTimes.find(row=>row.material_id===a.id).updated_at.toISOString(),'2026-02-15T00:00:00.000Z')
  await writer.call('PUT',firstPath,{...base,version:1},409)

  const feedback=await as('评分乙').call('POST','/materials/'+a.id+'/feedback',{
    version:a.version,body:'这份署名心得也受限。',restricted:true
  })
  assert.ok((await ownerA.call('GET',reviewPath(a.id))).items.some(row=>row.source.id===feedback.id))
  assert.ok((await admin.call('GET','/materials/'+a.id+'/feedback')).items.some(row=>row.id===feedback.id))
  assert.ok(!(await ownerB.call('GET',reviewPath(a.id))).items.some(row=>row.source.id===feedback.id))
  const artifact='/artifacts/'+works[0].id, comment=await observer.call('POST',artifact+'/comments',{
    body:'只给成品作者的评论。',restricted:true
  })
  for (const account of [writer,observer,admin]) assert.ok((await account.call('GET',artifact+'/comments')).items.some(row=>row.id===comment.id))
  assert.ok(!(await ownerA.call('GET',artifact+'/comments')).items.some(row=>row.id===comment.id))

  const beforeLike=await observer.call('GET',rankings+'?window=all')
  await writer.call('POST',artifact+'/like',{},422)
  assert.equal((await observer.call('POST',artifact+'/like',{})).likeCount,1)
  assert.equal((await observer.call('POST',artifact+'/like',{})).likeCount,1)
  assert.deepEqual((await admin.call('GET',artifact)).likers,[{id:'旁观',name:'旁观'}])
  assert.deepEqual(await observer.call('GET',rankings+'?window=all'),beforeLike)
  assert.equal((await observer.call('DELETE',artifact+'/like')).likeCount,0)

  await writer.call('PUT',firstPath,{...base,version:changedScore.version,body:changedScore.body,
    items:[item(a,'down',['用不了']),item(b,'mid',['说明看不懂'])]})
  const flags=async material=>(await pool.query("SELECT flag,cleared_at,clear_reason FROM desk_material_flags WHERE material_id=$1 ORDER BY raised_at",[material.id])).rows
  assert.equal((await flags(a))[0].flag,'broken')
  assert.equal((await flags(b))[0].flag,'stale')
  await as('评分乙').call('PUT',evaluationPath(works[1].id),{version:otherEvaluations[0].version,recommendation:'partial',
    items:[item(a,'down',['用不了']),item(b,'mid')]})
  assert.equal((await flags(a)).length,1)
  assert.ok(!(await observer.call('GET',rankings+'?window=all')).trials.some(row=>row.id===a.id))
  await ownerA.call('POST','/materials/'+a.id+'/flags/clear',{version:a.version,flag:'broken'})
  assert.equal((await flags(a))[0].clear_reason,'author-confirmed')
  const revision=await ownerB.call('PATCH','/materials/'+b.id,{version:b.version,body:'更新后说明清楚。'})
  const b2=await ownerB.call('POST','/materials/'+b.id+'/publish',{version:revision.version})
  assert.equal((await flags(b))[0].clear_reason,'new-version')
  assert.deepEqual(await oldMaterialFeedback(pool,{teamId:'demo',id:'素材乙'}),[])
  const blank=await writer.create('copy',{entry:'blank',materials:[use(b)]})
  const blankPath=evaluationPath(blank.id)
  await writer.call('PUT',blankPath,{items:[item(b,'down',['用不了'])],recommendation:'fit'},422)
  await writer.call('PUT',blankPath,{items:[item(b,'down',['用不了'])]})
  assert.equal((await flags(b)).length,1)
  assert.deepEqual((await oldMaterialFeedback(pool,{teamId:'demo',id:'素材乙'})).map(row=>row.materialVersion),[b.version])
  assert.equal(b2.version,b.version+2)

  for(const account of [observer,ownerA,admin]) {
    for(const path of [reviewPath(a.id),rankings,artifact,artifact+'/comments','/materials/'+a.id+'/feedback']) {
      const value=await account.call('GET',path)
      assertNoIdentifiedScore(value)
    }
  }
  console.log('评价：逐项时钟、手算好评率、匿名、受限读者、旧版提醒、标记、成品点赞和空白入口通过')
} finally {
  await demo?.stop()
  await rm(directory,{recursive:true,force:true,maxRetries:3})
}

function assertNoIdentifiedScore(value) {
  if (Array.isArray(value)) {
    for (const item of value) assertNoIdentifiedScore(item)
  } else if (value && typeof value==='object') {
    assert.ok(!Object.hasOwn(value,'rating') && !Object.hasOwn(value,'upvoters') && !Object.hasOwn(value,'evaluationId'))
    for (const child of Object.values(value)) assertNoIdentifiedScore(child)
  }
}
