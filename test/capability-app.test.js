import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { makeApp } from '../service/app.ts'
import { demoVerifier } from '../service/auth.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { githubToken } from '../service/team-settings.ts'

test('M1 注册唯一、可用的路由；GitHub 令牌只有管理员能写且不会回显', async () => {
  const db = await embeddedPool()
  const old = process.env.TEAM_MEDIA_SECRET_KEY
  process.env.TEAM_MEDIA_SECRET_KEY = randomBytes(32).toString('base64')
  let app
  try {
    await migrate(db)
    const auth = demoVerifier(['owner', 'writer'], 'test')
    await db.query("INSERT INTO teams(id,name) VALUES('test','测试')")
    await db.query("INSERT INTO team_members(team_id,user_id,role) VALUES('test','owner','admin'),('test','writer','member')")
    app = await makeApp(db, auth.verify, { refreshHotspotsOnRead: false })
    await app.ready()
    for (const url of ['/operations/:id', '/task-cards', '/settings/capability'])
      assert.equal(app.hasRoute({ method: 'GET', url: '/v1/teams/:teamId' + url }), true)
    const request = (person, method, url, payload) => app.inject({
      method, url: '/v1/teams/test' + url, payload,
      headers: { authorization: 'Bearer ' + auth.tokens.find(item => item.id === person).token,
        'idempotency-key': randomUUID() }
    })
    const path = '/settings/capability'
    async function expect(result, status) {
      const response = await result
      assert.equal(response.statusCode, status, response.body)
      return response.json()
    }
    const read = () => expect(request('writer', 'GET', path), 200)
    assert.deepEqual((await read()).githubToken, { configured: false })
    assert.equal((await read()).platforms.length, 8)
    const initial = (await read()).versions.githubToken
    await expect(request('writer', 'PUT', path + '/githubToken', { version: initial, token: 'denied' }), 403)
    for (const [index, token] of ['example-token-a', 'example-token-b', ''].entries()) {
      const body = await expect(request('owner', 'PUT', path + '/githubToken', { version: initial + index, token }), 200)
      assert.deepEqual(body.value, { configured: !!token })
      assert.deepEqual((await read()).githubToken, { configured: !!token })
      assert.equal(await githubToken(db, 'test'), token || null)
      const { rows: [row] } = await db.query("SELECT value FROM desk_team_settings WHERE team_id='test' AND key='githubToken'")
      if (token) assert.ok(row.value.sealed && !JSON.stringify(row.value).includes(token))
    }
    await expect(request('owner', 'PUT', path + '/githubToken', { version: initial, token: 'stale' }), 409)
    const cards = await expect(request('writer', 'GET', '/task-cards'), 200)
    assert.equal(cards.items.length, 25)
    await expect(request('writer', 'POST', '/task-cards/T1/activate', { version: 1, expectedRevision: 1 }), 403)
  } finally {
    await app?.close()
    await db.end()
    if (old === undefined) delete process.env.TEAM_MEDIA_SECRET_KEY
    else process.env.TEAM_MEDIA_SECRET_KEY = old
  }
})
