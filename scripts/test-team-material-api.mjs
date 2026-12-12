import assert from 'node:assert/strict'
import { embeddedPool, migrate } from '../service/db.ts'
import { bootstrapTeam } from '../service/bootstrap-team.ts'
import { makeApp } from '../service/app.ts'
import { fullCard } from './material-fixtures.mjs'

const pool = await embeddedPool()
let app
try {
  await migrate(pool)
  await bootstrapTeam(pool, 'demo', 'author', '素材库回归', 'UTC')
  app = await makeApp(pool, async id => ({ id, teamIds: ['demo'] }))
  async function request(id, method, path, payload) {
    const response = await app.inject({method, url:'/v1/teams/demo/materials' + path,
      headers:{authorization:'Bearer ' + id}, payload})
    assert.equal(response.statusCode, 200, response.body)
    return response.json()
  }
  const body = '请保留 {{标题}}。\n正文另起一行。'
  const card = await request('author','POST','',fullCard('prompt',{title:'标题练习',body}))
  const library = await request('reader','GET','?library=1')
  assert.equal(library.items.find(item => item.id === card.id).body, body)
  const copy = await request('reader','POST','/' + card.id + '/copy',{})
  await request('author','PATCH','/' + card.id,{version:card.version,body:'作者新版'})
  assert.equal((await request('reader','GET','/' + copy.id)).body, body)
  assert.deepEqual(copy.data.origin, {id:card.id,version:card.version,authorId:'author'})
  console.log('素材库 API：创建、跨成员发现、复制署名和版本独立通过。')
} finally {
  await app?.close()
  await pool.end()
}
