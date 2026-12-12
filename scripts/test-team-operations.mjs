import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { makeGateway } from '../src/team-host.js'
import { startWorkNode } from '../src/work-model-node.js'
import { demoVerifier } from '../service/auth.ts'
import { makeApp } from '../service/app.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { startOperation } from '../service/operations.ts'
import { runTask } from '../service/task-runner.ts'

const pool = await embeddedPool()
const roster = ['slow', 'cancel']
const auth = demoVerifier(roster, 'ops')
const token = person => auth.tokens.find(item => item.id === person).token
const prefix = '/v1/teams/ops'
const evidence = [{ id: 'E1', label: '测试', text: '模拟原文。' }]
const nodes = []
let app, bridge, gateway, startedSlow = false, startedCancel = false, cancelledNode = false
async function poll(check, ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await delay(250)
  }
  assert.fail('未等到期望的操作状态')
}

try {
  await migrate(pool)
  await pool.query("INSERT INTO teams(id,name) VALUES('ops','长操作验收')")
  await pool.query("INSERT INTO team_members(team_id,user_id,role) VALUES('ops','slow','admin'),('ops','cancel','member')")
  app = await makeApp(pool, auth.verify, { refreshHotspotsOnRead: false })
  app.post('/v1/teams/:teamId/test-operation', async (req, reply) => {
    const actor = req.actor
    const info = await startOperation(pool, req, 'test', undefined, 2, async ({ operationId, signal, commit }) => {
      if (req.body.expire) {
        await delay(500, null, { signal })
        commit(async tx => {
          await tx.query("UPDATE teams SET name='禁止写入' WHERE id='ops'")
          return {}
        })
        return {}
      }
      const { value } = await runTask(pool, actor, 'T8', 'main', { evidence, operationId, signal })
      return value
    })
    return reply.code(202).send(info)
  })
  const upstream = await app.listen({ host: '127.0.0.1', port: 0 })
  let origin
  bridge = makeGateway({ serviceUrl: upstream, admit: () => 'owner', origin: () => origin })
  gateway = createServer((req, res) => void bridge.handler(req, res))
  const listening = once(gateway, 'listening')
  gateway.listen(0, '127.0.0.1')
  await listening
  origin = 'http://127.0.0.1:' + gateway.address().port

  const sessions = {}
  for (const person of roster) {
    const connected = await fetch(origin + '/team-media-desk/connect', {
      method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ token: token(person) })
    })
    assert.equal(connected.status, 200)
    sessions[person] = connected.headers.get('set-cookie').split(';')[0]
    const node = await startWorkNode({
      teamId: 'ops', userId: person, workspaceId: 'w', sessionId: 's', active: () => true,
      request: (path, init) => app.inject({
        method: init.method, url: path, payload: init.body,
        headers: { ...init.headers, authorization: 'Bearer ' + token(person) }
      }).then(res => new Response(res.body, { status: res.statusCode })),
      runtime: {
        identity: async () => person, validSession: () => true, generation: () => 1,
        capabilities: async () => ({ text: true, maxOutput: 8000 }),
        async run(_task, _session, signal) {
          if (person === 'slow') startedSlow = true
          else startedCancel = true
          try { await delay(person === 'slow' ? 150000 : 60000, null, { signal }) }
          catch (error) { if (person === 'cancel') cancelledNode = true; throw error }
          return { text: '{"shots":[],"totalSeconds":0}', model: '长操作替身' }
        }
      }
    })
    nodes.push(node)
    await node.ready()
  }
  async function gatewayRequest(person, method, path, body, key, status = 200) {
    const response = await fetch(origin + '/team-media-desk/api' + prefix + path, {
      method, headers: { cookie: sessions[person], origin,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(key ? { 'idempotency-key': key } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    return result
  }
  const start = (person, body, key, status = 202) => gatewayRequest(person, 'POST', '/test-operation', body, key, status)
  const get = (person, id, status = 200) => gatewayRequest(person, 'GET', '/operations/' + id, undefined, undefined, status)
  const { operationId: slow } = await start('slow', {}, 'slow')
  assert.deepEqual(await start('slow', {}, 'slow'), { operationId: slow })
  await start('slow', { changed: true }, 'slow', 409)
  await get('cancel', slow, 404)
  const { operationId: cancel } = await start('cancel', {}, 'cancel')
  await poll(() => startedSlow && startedCancel, 12000)
  await gatewayRequest('cancel', 'POST', '/operations/' + cancel + '/cancel', {}, 'cancel-request')
  assert.equal((await get('cancel', cancel)).status, 'cancelled')
  await poll(() => cancelledNode, 12000)
  await poll(async () => (await pool.query(
    "SELECT 1 FROM desk_ai_runs WHERE operation_id=$1 AND status='cancelled'", [cancel])).rowCount, 12000)

  const { operationId: expire } = await start('cancel', { expire: true }, 'expire')
  await pool.query("UPDATE desk_operations SET lease_until=now()-interval '1 second' WHERE id=$1", [expire])
  const expired = await get('cancel', expire)
  assert.equal(expired.status, 'failed')
  assert.equal(expired.problem, '服务重启，请重试')
  await delay(600)
  assert.equal((await pool.query("SELECT name FROM teams WHERE id='ops'")).rows[0].name, '长操作验收')
  console.log('长操作：提前返回 202、重放、不同请求体拦截、成员隔离、取消传播和过期拦截已验证；等待 150 秒模型替身。')

  const completed = await poll(async () => {
    const state = await get('slow', slow)
    assert.notEqual(state.status, 'failed', state.problem)
    return state.status === 'done' && state
  }, 170000)
  assert.deepEqual(completed.result, { shots: [], totalSeconds: 0 })
  assert.equal((await pool.query("SELECT count(*)::integer AS n FROM desk_ai_runs WHERE operation_id=$1 AND status='ok'", [slow])).rows[0].n, 1)
  console.log('通过回环网关轮询，收到耗时 150 秒的模型操作结果。')
} finally {
  for (const node of nodes) node.stop()
  bridge?.close()
  if (gateway?.listening) await new Promise(resolve => gateway.close(resolve))
  await app?.close()
  await pool.end()
}
