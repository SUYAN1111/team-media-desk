import assert from 'node:assert/strict'
import { embeddedPool, migrate } from '../service/db.ts'
import { makeApp } from '../service/app.ts'
import { demoVerifier } from '../service/auth.ts'

const pool = await embeddedPool()
const auth = demoVerifier(['测试成员丙', '测试成员丁'], 'demo')
let app
const root = '/v1/teams/demo'
async function request(member, method, path, payload, expected = 200, key) {
  const token = auth.tokens.find(item => item.id === member).token
  const response = await app.inject({ method, url: root + path, payload, headers: {
    authorization: 'Bearer ' + token, ...(key ? { 'idempotency-key': key } : {})
  } })
  assert.equal(response.statusCode, expected, response.body)
  return response.json()
}

try {
  await migrate(pool)
  await pool.query("INSERT INTO teams(id,name) VALUES('demo','隔离验收')")
  for (const member of ['测试成员丙', '测试成员丁'])
    await pool.query("INSERT INTO team_members(team_id,user_id,role) VALUES('demo',$1,'member')", [member])
  app = await makeApp(pool, auth.verify, { hotCapture: { readSource: async () => ({ text: '', readBy: '' }) } })
  const idea = { title: '排版热点', summary: '公开的来源摘要',
    id: 'source-1', provider: '测试来源', url: 'https://example.test/layout' }
  const seed = item => pool.query(
    "UPDATE desk_hot_edition SET items=$1::jsonb,as_of=now() WHERE singleton",
    [JSON.stringify([item])])
  await seed(idea)
  const ref = { provider: idea.provider, id: idea.id, url: idea.url }
  const draft = { ref, draft: '这是还没有完成的草稿' }
  const start = await request('测试成员丙', 'POST', '/hotspots/idea-notes', draft, 200, 'first-note')
  assert.deepEqual(await request('测试成员丙', 'POST', '/hotspots/idea-notes', draft, 200, 'first-note'), start)
  await seed({ ...idea, title: '次日刷新后的标题' })
  assert.equal((await request('测试成员丙', 'POST', '/hotspots/capture', {ref}, 200, 'same-owner')).idea.id, start.ideaId)
  assert.notEqual((await request('测试成员丁', 'POST', '/hotspots/capture', {ref}, 200, 'other-owner')).idea.id, start.ideaId)

  const notesPath = '/ideas/' + start.ideaId + '/hot-notes'
  const notePath = notesPath + '/' + start.id
  const notes = member => request(member, 'GET', notesPath)
  assert.deepEqual((await notes('测试成员丁')).items, [])
  assert.equal((await notes('测试成员丙')).items[0].draft, draft.draft)
  const saved = await request('测试成员丙', 'PATCH', notePath, { version: start.version, finish: true })
  assert.equal(saved.visibility, 'public')
  const firstPublic = (await pool.query('SELECT first_public_at FROM desk_hot_idea_notes WHERE id=$1', [start.id])).rows[0].first_public_at
  assert.ok(firstPublic)
  assert.equal((await notes('测试成员丁')).items[0].body, draft.draft)
  await request('测试成员丁', 'PATCH', notePath, { version: saved.version, visibility: 'private' }, 403)
  const inProgress = await request('测试成员丙', 'PATCH', notePath, { version: saved.version, draft: '新版本的秘密草稿' })
  const visible = (await notes('测试成员丁')).items[0]
  assert.equal(visible.body, draft.draft)
  assert.equal(visible.draft, null)
  const hidden = await request('测试成员丙', 'PATCH', notePath, { version: inProgress.version, visibility: 'private' })
  assert.deepEqual((await notes('测试成员丁')).items, [])
  await request('测试成员丙', 'PATCH', notePath, { version: hidden.version, finish: true, visibility: 'public' })
  assert.equal((await notes('测试成员丁')).items[0].body, '新版本的秘密草稿')
  assert.deepEqual((await pool.query('SELECT first_public_at FROM desk_hot_idea_notes WHERE id=$1', [start.id])).rows[0].first_public_at, firstPublic)
  const ownIdeas = (await request('测试成员丙', 'GET', '/ideas?authorId=' + encodeURIComponent('测试成员丙'))).items
  assert.equal(ownIdeas.length, 1)
  assert.equal(ownIdeas[0].body, idea.summary)
  console.log('热点笔记服务：草稿、公开、改私人、再次公开、丢回执重试和同源灵感复用通过。')
} finally {
  await app?.close()
  await pool.end()
}
