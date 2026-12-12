// 删除素材草稿、下架／重新上架素材、移除／恢复灵感、隐藏／恢复成品：权限、列表、选用和恢复。
import assert from 'node:assert/strict'
import { embeddedPool, migrate } from '../service/db.ts'
import { bootstrapTeam } from '../service/bootstrap-team.ts'
import { makeApp } from '../service/app.ts'
import { fullCard } from './material-fixtures.mjs'

const pool = await embeddedPool()
let app
try {
  await migrate(pool)
  await bootstrapTeam(pool, 'demo', 'admin', '下架与隐藏', 'UTC')
  app = await makeApp(pool, async id => ({ id, teamIds: ['demo'] }))
  let n = 0
  async function call(who, method, path, payload, status = 200) {
    const response = await app.inject({ method, url: '/v1/teams/demo' + path, payload,
      headers: { authorization: 'Bearer ' + who, ...(method !== 'GET' && { 'idempotency-key': 'set-aside-' + ++n }) } })
    assert.equal(response.statusCode, status, method + ' ' + path + ' ' + response.body)
    return response.json()
  }
  const library = async (who, scope = '') => (await call(who, 'GET', '/materials?library=1' + (scope && '&scope=' + scope))).items.map(row => row.id)

  // 草稿：作者可删，删后连本人也读不到；发布过的不能删；被引用的草稿不能删。
  const draft = await call('writer', 'POST', '/materials/drafts', fullCard('experience', { title: '用不上的候选' }))
  await call('admin', 'POST', '/materials/' + draft.id + '/discard', { version: draft.version }, 404)
  await call('writer', 'POST', '/materials/' + draft.id + '/archive', { version: draft.version, archived: true }, 409)
  assert.deepEqual(await call('writer', 'POST', '/materials/' + draft.id + '/discard', { version: draft.version }),
    { id: draft.id, deleted: true })
  await call('writer', 'GET', '/materials/' + draft.id, undefined, 404)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM desk_versions WHERE id=$1', [draft.id])).rows[0].n, 0)

  const kept = await call('writer', 'POST', '/materials/drafts', fullCard('experience', { title: '被引用的候选' }))
  // Any other record whose data names the draft counts as a reference (same check as the retention job).
  const holder = await call('writer', 'POST', '/ideas', { title: '记着这张草稿', body: '引用' })
  await pool.query("UPDATE desk_records SET data=data||jsonb_build_object('materials',jsonb_build_array(jsonb_build_object('id',$2::text))) WHERE id=$1",
    [holder.id, kept.id])
  await call('writer', 'POST', '/materials/' + kept.id + '/discard', { version: kept.version }, 409)

  // 发布过的素材：作者或管理员可下架；其他成员不能；下架后离开素材库和选用，作者与管理员可在「已下架」看到并重新上架。
  const own = await call('writer', 'POST', '/materials', fullCard('prompt', { title: '同事的提示词', body: '写一句结论。' }))
  const other = await call('admin', 'POST', '/materials', fullCard('experience', { title: '管理员的经验', body: '标题先给结论。' }))
  await call('writer', 'POST', '/materials/' + own.id + '/discard', { version: own.version }, 409)
  await call('writer', 'POST', '/materials/' + other.id + '/archive', { version: other.version, archived: true }, 404)
  const delisted = await call('admin', 'POST', '/materials/' + own.id + '/archive', { version: own.version, archived: true })
  assert.ok(delisted.archivedAt)
  assert.equal(delisted.version, own.version)
  assert.ok(!(await library('reader')).includes(own.id))
  assert.ok(!(await library('writer')).includes(own.id))
  assert.deepEqual(await library('writer', 'archived'), [own.id])
  assert.deepEqual(await library('reader', 'archived'), [])
  assert.ok((await library('admin', 'archived')).includes(own.id))
  assert.ok(!(await call('writer', 'GET', '/materials')).items.some(row => row.id === own.id))
  await call('reader', 'GET', '/materials/' + own.id, undefined, 404)
  assert.ok((await call('writer', 'GET', '/materials/' + own.id)).archivedAt)
  const making = await call('writer', 'POST', '/makings', { format: 'copy', entry: 'blank', title: '下架后选用', brief: '写一条短文案' })
  await call('writer', 'POST', '/makings', { format: 'copy', entry: 'blank', title: '选用已下架素材', brief: '写一条短文案',
    materials: [{ id: own.id, version: own.version, usage: 'instruction' }] }, 404)
  assert.ok(making.id)
  const relisted = await call('writer', 'POST', '/materials/' + own.id + '/archive', { version: own.version, archived: false })
  assert.equal(relisted.archivedAt, undefined)
  assert.ok((await library('reader')).includes(own.id))

  // 灵感：作者移除后只在本人「已移除」里，可恢复。
  const idea = await call('writer', 'POST', '/ideas', { title: '暂时不要的灵感', body: '以后再看。' })
  const removed = await call('writer', 'POST', '/ideas/' + idea.id + '/archive', { version: idea.version, archived: true })
  assert.deepEqual((await call('writer', 'GET', '/ideas?scope=archived&authorId=writer')).items.map(row => row.id), [idea.id])
  assert.ok(!(await call('writer', 'GET', '/ideas?authorId=writer')).items.some(row => row.id === idea.id))
  await call('writer', 'POST', '/ideas/' + idea.id + '/archive', { version: removed.version, archived: false })
  assert.ok((await call('writer', 'GET', '/ideas?authorId=writer')).items.some(row => row.id === idea.id))

  // 成品：作者或管理员可隐藏；隐藏只离开列表，详情照常可读，可恢复，不产生新版本。
  const artifact = await call('writer', 'POST', '/artifacts', { kind: 'article', title: '一篇成品', body: '正文', data: {} })
  await call('reader', 'POST', '/artifacts/' + artifact.id + '/hide', { version: artifact.version, hidden: true }, 403)
  const hidden = await call('writer', 'POST', '/artifacts/' + artifact.id + '/hide', { version: artifact.version, hidden: true })
  assert.equal(hidden.version, artifact.version)
  assert.ok(!(await call('reader', 'GET', '/artifacts')).items.some(row => row.id === artifact.id))
  assert.deepEqual((await call('writer', 'GET', '/artifacts?scope=hidden')).items.map(row => row.id), [artifact.id])
  assert.deepEqual((await call('reader', 'GET', '/artifacts?scope=hidden')).items, [])
  assert.equal((await call('reader', 'GET', '/artifacts/' + artifact.id)).id, artifact.id)
  await call('admin', 'POST', '/artifacts/' + artifact.id + '/hide', { version: artifact.version, hidden: false })
  assert.ok((await call('reader', 'GET', '/artifacts')).items.some(row => row.id === artifact.id))
  console.log('删除与下架：草稿删除及引用保护、素材下架与重新上架、灵感移除与恢复、成品隐藏与恢复通过。')
} finally {
  await app?.close()
  await pool.end()
}
