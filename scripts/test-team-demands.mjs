import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../service/demo.ts'
import { upsertMissingDemand } from '../service/demands.ts'
import { makingApi } from './team-making-fixture.mjs'
import { fullCard } from './material-fixtures.mjs'

const directory=await mkdtemp(join(tmpdir(),'desk-demands-'))
let demo
try {
  demo=await startDemo(directory,0,{members:['甲','乙','管理员'],pollHotspots:false})
  const {pool}=demo
  const member=makingApi(demo,'甲'),other=makingApi(demo,'乙'),admin=makingApi(demo,'管理员')
  const root='/demands'
  const first=await member.call('POST',root,{body:'缺少 PPT 模板'},200,'first-demand')
  const replay=await member.call('POST',root,{body:'缺少 PPT 模板'},200,'first-demand')
  assert.deepEqual(replay,first)
  const duplicate=await other.call('POST',root,{body:'缺少ＰＰＴ模板。'},200,'same-demand')
  assert.equal(duplicate.id,first.id)
  assert.equal(duplicate.voteCount,1)
  assert.deepEqual(duplicate.votes.map(vote=>vote.userId),['乙'])
  const path=root+'/'+first.id
  await other.call('POST',path+'/vote',{note:'最好可以统一修改母版'},200,'demand-note')
  assert.equal((await other.call('POST',root,{body:'缺少PPT模板。'},200,'duplicate-keeps-note')).votes[0].note,'最好可以统一修改母版')
  await admin.call('POST',path+'/vote',{note:'也需要示例'},200,'another-vote')
  await other.call('DELETE',path+'/vote',undefined,200,'remove-own-vote')
  for (const body of ['缺少PPT 模板','缺少ppt模板！']) {
    assert.equal(await upsertMissingDemand(pool,'demo',body),first.id)
  }
  const [current]=(await member.call('GET',root+'?status=open')).items
  assert.deepEqual([current.voteCount,current.reviewMentions],[1,2])
  assert.equal(current.votes[0].userId,'管理员')
  assert.equal((await pool.query('SELECT id FROM desk_demands WHERE team_id=$1',['demo'])).rowCount,1)

  await member.call('POST',path+'/to-direction',{version:1},403)
  const direction=await admin.call('POST',path+'/to-direction',{version:1},200,'to-team-direction')
  assert.equal(direction.status,'direction')
  const directions=await member.call('GET','/hotspots/directions/topics')
  assert.ok(directions.team.some(topic=>topic.id===direction.direction.id && topic.active))
  await admin.call('POST',path+'/to-direction',{version:1},409)
  const draft=await other.call('POST','/materials/drafts',fullCard('experience',{title:'PPT 模板核对表'}))
  await member.call('POST',path+'/met',{version:direction.version,materialId:draft.id},422)
  await other.call('POST',path+'/met',{version:direction.version,materialId:draft.id},403)
  const published=await other.call('POST','/materials/'+draft.id+'/publish',{version:draft.version})
  const met=await member.call('POST',path+'/met',{version:direction.version,materialId:published.id},200,'demand-met')
  assert.equal(met.material.id,published.id)
  assert.ok(met.metAt)
  const metrics=await member.call('GET','/metrics?person=me&ids=demandsRaised,demandsMet')
  assert.deepEqual(metrics.items.map(row=>row.value),[1,1])
  const imported=await upsertMissingDemand(pool,'demo','需要短视频模板')
  assert.equal((await member.call('GET',root+'?status=open')).items.find(row=>row.id===imported).reviewMentions,1)
  assert.deepEqual((await member.call('GET',root+'?status=open')).items.map(row=>row.voteCount),[0])
  await member.call('POST',root,{body:'！？ '},422)
  await member.call('POST',root,{body:'字'.repeat(501)},422)

  const pair=await Promise.all([
    member.call('POST',root,{body:'需要 配音示例'},200,'duplicate-concurrent-one'),
    other.call('POST',root,{body:'需要配音示例。'},200,'duplicate-concurrent-two')
  ])
  assert.equal(pair[0].id,pair[1].id)
  const rows=await pool.query("SELECT d.id, count(v.user_id)::int AS votes FROM desk_demands d "+
    "LEFT JOIN desk_demand_votes v ON v.team_id=d.team_id AND v.demand_id=d.id "+
    "WHERE d.team_id='demo' AND d.norm_key='需要配音示例' GROUP BY d.id")
  assert.deepEqual(rows.rows,[{id:pair[0].id,votes:1}])
  console.log('需求池：归一合并、重复重放、+1、复盘计数、转向、发布约束、指标非零和并发最终状态通过')
} finally {
  await demo?.stop()
  await rm(directory,{recursive:true,force:true,maxRetries:3})
}
