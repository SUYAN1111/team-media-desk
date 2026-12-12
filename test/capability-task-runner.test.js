import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { makeApp } from '../service/app.ts'
import { demoVerifier } from '../service/auth.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { runTask } from '../service/task-runner.ts'

test('任务卡版本、实际档位、节点回执、重试、取消和证据留存', async t => {
  const db = await embeddedPool()
  let app
  t.after(async () => { await app?.close(); await db.end() })
  await migrate(db)
  const auth = demoVerifier(['owner', 'writer'], 'test')
  await db.query("INSERT INTO teams(id,name) VALUES('test','测试')")
  await db.query("INSERT INTO team_members(team_id,user_id,role) VALUES('test','owner','admin'),('test','writer','member')")
  app = await makeApp(db, auth.verify, { refreshHotspotsOnRead: false })
  const api = async (person, method, path, payload, status = 200) => {
    const response = await app.inject({ method, url: '/v1/teams/test' + path, payload,
      headers: { authorization: 'Bearer ' + auth.tokens.find(p => p.id === person).token, 'idempotency-key': randomUUID() } })
    assert.equal(response.statusCode, status, response.body)
    return response.json()
  }
  const signals = new AbortController()
  const secretMarker = '这是保存在运行载荷里的唯一资料标记'
  const evidence = [{ id: 'E1', label: '原文', text: secretMarker, source: { kind: 'test', id: 'row', field: 'body' } }]
  const instance = { owner: randomUUID(), writer: randomUUID() }
  const caps = { text: true, maxOutput: 8000 }
  for (const person of Object.keys(instance))
    await api(person, 'POST', '/personal-ai/claim', { caps, instance: instance[person] })
  async function take(person) {
    for (let index = 0; index < 80; index++) {
      const { task } = await api(person, 'POST', '/personal-ai/claim', { caps, instance: instance[person] })
      if (task) return task
      await wait(30)
    }
    assert.fail('未领取到所需任务')
  }
  async function answer(person, task, result) {
    return api(person, 'POST', '/personal-ai/result', { id: task.id, lease: task.lease, instance: instance[person],
      result: { ...result, model: '真实回执/' + person } })
  }
  const invoke = (person, card = 'T13', changes = {}) => runTask(db, { teamId: 'test', id: person },
    card, card === 'T13' ? 'sentence' : 'main', { evidence, signal: signals.signal, ...changes })
  const ok = { text: JSON.stringify({ sentence: '摘要', evidence: 'E1' }) }
  const expectLimits = (job, maxTokens, timeoutMs) =>
    assert.deepEqual(job.payload.prompts.limits, { maxTokens, timeoutMs })

  const logs = []
  for (const method of ['log', 'warn', 'error']) {
    const previous = console[method]
    console[method] = (...args) => logs.push(JSON.stringify(args))
    t.after(() => { console[method] = previous })
  }
  const first = invoke('owner'), parallel = invoke('writer', 'T8')
  const [forOwner, forWriter] = await Promise.all([take('owner'), take('writer')])
  expectLimits(forOwner, 2000, 60000)
  expectLimits(forWriter, 8000, 180000)
  await Promise.all([answer('owner', forOwner, ok), answer('writer', forWriter, { text: '{"shots":[],"totalSeconds":0}' })])
  assert.equal((await first).run.model, '真实回执/owner')
  assert.equal((await parallel).run.model, '真实回执/writer')
  const versionPath = '/task-cards/T13'
  const v2 = await api('owner', 'POST', versionPath + '/versions', { instructions: '版本二', prohibitions: '不得推测', reason: '验证' })
  assert.equal(v2.version, 2)
  await api('owner', 'POST', versionPath + '/activate', { version: 2, expectedRevision: 1 })
  const retrying = invoke('owner')
  await answer('owner', await take('owner'), { text: '结果如下：' + ok.text })
  const retried = await take('owner')
  assert.match(retried.payload.prompts.system, /版本二/)
  assert.match(retried.payload.prompts.user, /不是合法 JSON/)
  await answer('owner', retried, ok)
  assert.equal((await retrying).run.cardVersion, 2)
  const fence = String.fromCharCode(96).repeat(3)
  const fenced = invoke('owner')
  await answer('owner', await take('owner'), { text: fence + 'json\n' + ok.text + '\n' + fence })
  assert.equal((await fenced).value.sentence, '摘要')

  await api('owner', 'POST', versionPath + '/activate', { version: 1, expectedRevision: 2 })
  const truncated = invoke('owner')
  await answer('owner', await take('owner'), { ...ok, finish: 'length' })
  const enlarged = await take('owner')
  expectLimits(enlarged, 8000, 180000)
  assert.match(enlarged.payload.prompts.user, /被截断/)
  await answer('owner', enlarged, ok)
  assert.equal((await truncated).run.cardVersion, 1)

  const invalidResult = invoke('owner', 'T13', { validate: () => ({ ok: false }) })
  const rejected = assert.rejects(invalidResult, { code: 'MODEL_INVALID_RESULT' })
  await answer('owner', await take('owner'), ok)
  const recheck = await take('owner')
  assert.match(recheck.payload.prompts.user, /没有通过检查/)
  await answer('owner', recheck, ok)
  await rejected

  const cancel = new AbortController()
  const cancelled = assert.rejects(invoke('owner', 'T13', { signal: cancel.signal }), { code: 'MODEL_CANCELLED' })
  await take('owner')
  cancel.abort()
  await cancelled
  assert.equal((await db.query('SELECT count(*)::integer AS count FROM desk_model_calls')).rows[0].count, 0)
  const { rows } = await db.query('SELECT * FROM desk_ai_runs ORDER BY created_at,id')
  assert.equal(rows.length, 7)
  assert.deepEqual(rows.filter(row => row.actor_id === 'owner' && row.status === 'ok').map(row => row.card_version), [1, 2, 2, 1])
  const expectedCodeRevisions={T8:3,T13:3}
  assert.equal(rows.every(row => row.code_revision === expectedCodeRevisions[row.card_id] &&
    !JSON.stringify(row.evidence).includes(secretMarker)), true)
  assert.equal(rows.filter(row => row.retried).length, 3)
  assert.equal(rows.filter(row => row.truncated).length, 1)
  assert.equal(rows.filter(row => ['invalid', 'cancelled'].includes(row.status) && !row.retried).length, 1)
  assert.equal(logs.every(line => !line.includes(secretMarker)), true)
})
