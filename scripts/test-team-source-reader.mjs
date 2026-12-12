import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { setTimeout as wait } from 'node:timers/promises'
import { makeApp } from '../service/app.ts'
import { demoVerifier } from '../service/auth.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { fetchPlainText, readSource } from '../service/source-reader.ts'
import { pinnedRequest } from '../src/harvest.js'
import { workModelRuntime } from '../src/work-model-node.js'

const url = 'https://source.example.test/article'
const resolver = async () => [{ address: '8.8.8.8', family: 4 }]
const publicPage = '<html><head><title>测试网页标题</title></head><body><p>这是给团队创作者使用的完整短文，虽然只有一句也保留。</p></body></html>'
const titleOnly = '<html><head><title>测试网页标题</title></head><body><p>测试网页标题</p></body></html>'
const html = body => new Response(body, { headers: { 'content-type': 'text/html' } })
const actor = { teamId: 'demo', id: '测试成员乙' }
let nodeCalls = 0
const options = {
  signal: new AbortController().signal,
  resolver,
  memberFetch: async () => true,
  findNode: async () => ({ capabilities: { fetch: true }, call: async (kind, payload, signal) => {
    nodeCalls++
    assert.equal(kind, 'fetch')
    assert.equal(payload.url, url)
    assert.equal(signal, options.signal)
    return { title: '本地原文', url, text: '这是一段从成员节点读取的正文。' }
  } })
}
const read = (readUrl, fetchImpl, overrides) => readSource(null, actor, readUrl, { ...options, fetchImpl, ...overrides })

const server = await read(url, async () => html(publicPage))
assert.equal(server.readBy, 'member')
assert.equal(server.readByMemberId,actor.id)
assert.equal(server.text, '这是一段从成员节点读取的正文。')
assert.equal(nodeCalls, 1)
for (const fixture of [async () => new Response(null, { status: 403 }), async () => html(titleOnly)]) {
  assert.equal((await read(url, fixture)).readBy, 'member')
  const before = nodeCalls
  assert.equal((await read(url, fixture, { memberFetch: async () => false })).readBy, '')
  assert.equal(nodeCalls, before)
}
assert.equal(nodeCalls, 3)
const neverFetch = async () => { throw Error('安全拒绝后不应连接') }
assert.equal((await read('http://127.0.0.1/', neverFetch)).refused, true)
assert.equal((await read(url, async () => new Response(null, {
  status: 302, headers: { location: 'https://private.example.test/' }
}), { memberFetch: async () => false, resolver: async host => host.startsWith('private.') ? [{ address: '10.0.0.1', family: 4 }] : resolver() })).refused, true)
assert.equal(nodeCalls, 3)
assert.equal((await read(url, async () => new Response(null, { status: 403 }), {
  findNode: async () => { throw Object.assign(new Error('离线'), { code: 'MODEL_OFFLINE' }) }
})).readBy, '')
const cancelled = new AbortController()
cancelled.abort()
await assert.rejects(read(url, neverFetch, { signal: cancelled.signal }), { name: 'AbortError' })
const plain = await fetchPlainText(url, {
  maxBytes: 4, resolver, fetchImpl: async () => new Response('abcde', { headers: { 'content-type': 'text/plain' } })
})
assert.deepEqual(plain, { text: 'abcd', url, truncated: true })

// Check the socket's actual lookup callback, with no outward connection.
let requested = 0
const transport = (finalUrl, connection, response) => {
  requested++
  assert.equal(finalUrl.hostname, 'source.example.test')
  assert.equal(connection.agent, false)
  assert.equal(connection.autoSelectFamily, false)
  connection.lookup(finalUrl.hostname, {}, (error, address, family) => {
    assert.equal(error, null); assert.equal(address, '8.8.8.8'); assert.equal(family, 4)
  })
  const request = new EventEmitter()
  request.end = () => {
    const message = Readable.from([Buffer.from(publicPage)])
    message.statusCode = 200
    message.headers = { 'content-type': 'text/html' }
    response(message)
  }
  return request
}
assert.equal((await pinnedRequest(url, { resolver, transport })).status, 200)
await assert.rejects(pinnedRequest(url, {
  resolver: async () => [{ address: '192.168.0.1', family: 4 }], transport
}), { statusCode: 400 })
assert.equal(requested, 1)
const work = workModelRuntime({ get: () => undefined })
assert.equal((await work.capabilities()).fetch, true)
assert.deepEqual(await work.run({ kind: 'fetch', payload: { url: 'http://127.0.0.1/', maxChars: 16000 } }, 'test', options.signal),
  { refused: true, model: '宿主公网直连' })

const pool = await embeddedPool()
let app
try {
  await migrate(pool)
  const auth = demoVerifier(['测试成员乙'], 'demo')
  await pool.query("INSERT INTO teams(id,name) VALUES('demo','本机测试')")
  await pool.query("INSERT INTO team_members(team_id,user_id,role) VALUES('demo','测试成员乙','admin')")
  app = await makeApp(pool, auth.verify, { refreshHotspotsOnRead: false })
  const instance = randomUUID()
  async function api(path, method, payload) {
    const response = await app.inject({
      url: '/v1/teams/demo' + path, method, payload,
      headers: { authorization: 'Bearer ' + auth.tokens[0].token }
    })
    assert.equal(response.statusCode, 200, response.body)
    return response.json()
  }
  const caps = { fetch: true }
  await api('/personal-ai/claim', 'POST', { instance, caps })
  const configured = await api('/settings/capability', 'GET')
  assert.equal(configured.memberFetch.enabled, true)
  assert.equal(configured.memberFetchAvailable, true)
  await api('/settings/capability/memberFetch', 'PUT', { version: configured.versions.memberFetch, enabled: true })
  // Exercise the real queue before a server retrieval would run.
  const response = readSource(pool, actor, url, {
    signal: AbortSignal.timeout(8000), resolver,
    fetchImpl: async () => new Response(null, { status: 503 })
  })
  let task
  for (let index = 0; index < 50 && !task; index++) {
    task = (await api('/personal-ai/claim', 'POST', { instance, caps })).task
    if (!task) await wait(20)
  }
  assert.equal(task?.kind, 'fetch')
  assert.deepEqual(task.payload, { url, maxChars: 16000 })
  await api('/personal-ai/result', 'POST', { instance, id: task.id, lease: task.lease,
    result: { title: '成员读取标题', text: '成员节点在队列中送回的正文。', url, model: '宿主公网直连' } })
  assert.deepEqual(await response, { text: '成员节点在队列中送回的正文。', title: '成员读取标题', url, readBy: 'member', readByMemberId:actor.id })
  assert.equal((await pool.query('SELECT count(*)::integer AS count FROM desk_model_calls')).rows[0].count, 0)
} finally {
  await app?.close()
  await pool.end()
}
console.log('读原文：成员优先、服务器备用、关停、取消、离线、逐跳地址检查和连接绑定通过。')
