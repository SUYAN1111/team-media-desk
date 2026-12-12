import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeApp } from '../service/app.ts'
import { bootstrapTeam } from '../service/bootstrap-team.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { fullCard } from './material-fixtures.mjs'

const directory = await mkdtemp(join(tmpdir(), 'desk-material-card-'))
const previous = process.env.TEAM_LOCAL_FILES
process.env.TEAM_LOCAL_FILES = directory
const pool = await embeddedPool()
const root = '/v1/teams/demo'
let app
let counter = 0
async function api(person, method, path, payload, code = 200) {
  const response = await app.inject({ method, url: root + path, payload, headers: {
    authorization: 'Bearer ' + person, ...(method !== 'GET' && { 'idempotency-key': 'material-test-' + ++counter }),
    ...(Buffer.isBuffer(payload) && { 'content-type':'application/octet-stream' })
  } })
  assert.equal(response.statusCode, code, method + ' ' + path + ' ' + response.body)
  return response.headers['content-type']?.includes('json') ? response.json() : response.rawPayload
}
const owner = (method, path, payload, code) => api('author', method, path, payload, code)
const member = (method, path, payload, code) => api('reader', method, path, payload, code)
const publish = (record, extra = {}, code) => owner('POST', '/materials/' + record.id + '/publish',
  { version:record.version, ...extra }, code)
const getMaterial = (request, record) => request('GET','/materials/' + record.id)
const saveDraft = (kind, fields = {}) => owner('POST','/materials/drafts',fullCard(kind,fields))
const activity = async id => (await pool.query("SELECT happened_at FROM desk_activity WHERE team_id='demo' AND metric='materials' AND source_id=$1",
  [id])).rows
const mandatory = { file:'description', template:'structure', prompt:'variables', skill:'runtime',
  plugin:'start', workflow:'steps', experience:'why' }

try {
  await migrate(pool)
  await bootstrapTeam(pool, 'demo', 'author', '素材卡验收', 'UTC')
  app = await makeApp(pool, async id => ({id,teamIds:['demo']}))
  const published = {}
  for (const [kind, field] of Object.entries(mandatory)) {
    const missing = await owner('POST','/materials',fullCard(kind,{
      data:{card:{fields:{[field]:field === 'steps' ? [] : ''}}}
    }),422)
    assert.equal(missing.field,'fields.'+field)
    const card = await saveDraft(kind)
    assert.equal(card.state,'draft')
    assert.equal((await activity(card.id)).length,0)
    const result = await publish(card)
    assert.equal(result.state,'published')
    assert.equal(result.version,card.version + 1)
    assert.ok(result.firstPublishedAt)
    assert.equal((await activity(card.id)).length,1)
    published[kind] = result
  }
  assert.equal(published.prompt.body,fullCard('prompt').body)
  assert.equal(published.template.data.card.fields.linkOnly,true)

  const pending = await saveDraft('prompt',{data:{card:{pending:['fields.variables']}}})
  assert.equal((await publish(pending,{},422)).field,'pending')
  assert.equal((await activity(pending.id)).length,0)
  const emptySkill = await saveDraft('skill',{data:{materialUrl:'https://example.org/local-skill',
    card:{fields:{callable:'work'}}}})
  assert.equal((await publish(emptySkill,{},422)).field,'fields.skillBody')
  const longValid = await owner('PATCH','/materials/'+emptySkill.id,
    {version:emptySkill.version,data:{card:{fields:{skillBody:'字'.repeat(12001)}}}})
  assert.equal(longValid.data.card.fields.skillBody.length,12001)
  const tooLong = await owner('PATCH','/materials/'+emptySkill.id,
    {version:longValid.version,data:{card:{fields:{skillBody:'字'.repeat(60001)}}}},422)
  assert.equal(tooLong.field,'fields.skillBody')
  const cited = await saveDraft('experience',{data:{card:{source:{origin:'cited',url:'https://example.org/guide',commercial:'unknown'}}}})
  assert.equal((await publish(cited,{},422)).field,'source.license')

  const bytes = Buffer.from('作者的草稿附件')
  const file = await owner('POST','/files?name=private.txt',bytes)
  const privateCard = await saveDraft('file',{data:{attachments:[file],materialUrl:''}})
  for (const path of ['/materials/'+privateCard.id,'/materials/'+privateCard.id+'/versions',
    '/materials/'+privateCard.id+'/versions/1','/files/'+file.id]) await member('GET',path,undefined,404)
  assert.deepEqual(await owner('GET','/files/'+file.id),bytes)
  assert.equal((await member('GET','/materials')).items.some(row => row.id === privateCard.id),false)
  await member('POST','/materials/drafts',fullCard('file',{data:{attachments:[file]}}),403)
  const stateHack = await owner('PATCH','/materials/'+privateCard.id,{version:1,data:{card:{state:'published'}}},400)
  assert.match(stateHack.error,/服务端/)
  await owner('PATCH','/materials/'+privateCard.id,{version:1,state:'published'},400)
  const nowPublic = await publish(privateCard)
  assert.deepEqual((await member('GET','/materials/'+privateCard.id+'/versions')).items,[nowPublic.version])
  await member('GET','/materials/'+privateCard.id+'/versions/1',undefined,404)
  assert.deepEqual(await member('GET','/files/'+file.id),bytes)
  const copy = await member('POST','/materials/'+privateCard.id+'/copy',{})
  assert.equal(copy.state,'published')
  assert.equal(copy.data.attachments[0].id,file.id)

  const dupe = await saveDraft('skill')
  const conflict = await publish(dupe,{},409)
  assert.deepEqual(conflict, {code:'DUPLICATE_ENTRY',
    duplicate:{id:published.skill.id,title:published.skill.title,authorId:'author'}})
  const related = await owner('PATCH','/materials/'+dupe.id,{version:dupe.version,kind:'experience',
    body:'以经验卡说明调用条件。',data:{relatedMaterials:[published.skill.id],
      card:{fields:{why:'减少成员重复安装。'}}}})
  const relatedPublished = await publish(related)
  assert.equal(relatedPublished.kind,'experience')
  assert.deepEqual(relatedPublished.data.relatedMaterials,[published.skill.id])
  const intentional = await saveDraft('skill')
  assert.equal((await publish(intentional,{allowDuplicate:true})).state,'published')

  const setting = await owner('GET','/settings/capability')
  const tags = { ...setting.sceneTags, scenes: setting.sceneTags.scenes.filter(label => label !== published.prompt.data.card.scenes[0]) }
  await owner('PUT','/settings/capability/sceneTags',{version:setting.versions.sceneTags,value:tags})
  assert.equal((await getMaterial(member,published.prompt)).state,'published')
  const revised = await owner('PATCH','/materials/'+published.prompt.id,{version:published.prompt.version,body:'作者更新提示词原文。'})
  assert.equal(revised.state,'published')
  assert.equal((await activity(revised.id)).length,1)
  const fallbackDraft = await saveDraft('prompt',{title:'未列入清单的草稿',
    data:{card:{scenes:['管理员未添加的场景']}}})
  assert.equal((await publish(fallbackDraft,{},422)).field,'scenes')

  const yesterday = '2026-11-30T00:00:00Z'
  await pool.query("INSERT INTO desk_records(team_id,id,kind,author_id,title,body,subtype,first_published_at) " +
    "VALUES('demo','old','material','author','旧经验','原样保留旧字','experience',$1)",[yesterday])
  await pool.query("INSERT INTO desk_activity(team_id,metric,source_id,owner_id,actor_id,origin,happened_at) " +
    "VALUES('demo','materials','old','author','author','original',$1)",[yesterday])
  assert.equal((await member('GET','/materials/old')).state,'incomplete')
  const q2 = await member('POST','/materials/old/copy',{},422)
  assert.match(q2.error,/提醒作者补全/)
  const filled = await owner('PATCH','/materials/old',{version:1,
    data:fullCard('experience',{data:{card:{scenes:[tags.scenes[0]]}}}).data})
  const republished = await publish(filled)
  assert.equal(new Date(republished.firstPublishedAt).toISOString(),'2026-11-30T00:00:00.000Z')
  assert.equal((await activity('old')).length,1)

  for (const flag of ['stale','broken']) await pool.query(
    "INSERT INTO desk_material_flags(team_id,id,material_id,flag,material_version,raised_by_kind) VALUES('demo',$1,$2,$1,$3,'evaluation')",
    [flag,revised.id,revised.version])
  assert.deepEqual((await getMaterial(member,revised)).flags.map(row=>row.flag),['broken','stale'])
  await member('POST','/materials/'+revised.id+'/flags/clear',{version:revised.version,flag:'stale'},403)
  const cleared = await owner('POST','/materials/'+revised.id+'/flags/clear',{version:revised.version,flag:'stale'})
  assert.deepEqual(cleared.flags.map(row=>row.flag),['broken'])
  const flagsCleared = await publish(cleared)
  assert.deepEqual(flagsCleared.flags,[])
  assert.deepEqual((await pool.query('SELECT flag,clear_reason FROM desk_material_flags ORDER BY flag')).rows,
    [{flag:'broken',clear_reason:'new-version'},{flag:'stale',clear_reason:'author-confirmed'}])
  assert.equal((await activity(revised.id)).length,1)
  console.log('素材卡：七类发布、必填、草稿权限、历史版本、入口重复、旧标签、补全和标记解除通过。')
} finally {
  await app?.close()
  await pool.end()
  if (previous === undefined) delete process.env.TEAM_LOCAL_FILES
  else process.env.TEAM_LOCAL_FILES = previous
  await rm(directory,{recursive:true,force:true})
}
