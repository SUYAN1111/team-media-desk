import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { makeGateway } from '../src/team-host.js'
import { workIdentity } from '../src/team-work-identity.js'

// Work desktop forwards plugin pages through dsh-app://app. Its proxy replaces the request
// cookie with its own host credential and withholds set-cookie, so the desk never sees its cookie.
test('Work desktop proxy without desk cookies keeps the connected member signed in', async () => {
  const records = new Map(), upstream = []
  const people = {person:{id:'person'}, other:{id:'other'}}
  const services = {account:{user:async () => people.person}}
  const ctx = {get(name) {
    if (name === 'credentials') return {
      readRecord:async key => records.get(key),
      modifyRecord:async (key,update) => records.set(key,await update(records.get(key)))
    }
    if (name === 'ipolloServices') return services
  }}
  const fetchLocal = globalThis.fetch
  globalThis.fetch = async (input, options) => {
    const url = new URL(input)
    if (url.hostname === '127.0.0.1') return fetchLocal(input, options)
    const token = new Headers(options.headers).get('authorization')
    upstream.push(url.pathname)
    if (token !== 'Bearer ticket-person') return Response.json({error:'未授权'},{status:401})
    if (url.pathname === '/v1/me') return Response.json({id:'person',teams:[{id:'team',name:'媒体组'}]})
    return Response.json({items:[{id:'idea-1'}]})
  }
  let origin, gateway
  const open = () => makeGateway({
    serviceUrl:'https://desk.test', admit:() => 'owner:desktop-peer', origin:() => origin,
    nativeAuth:workIdentity(ctx,'https://desk.test',null)
  })
  gateway = open()
  const server = createServer((req,res) => void gateway.handler(req,res))
  // Like the desktop proxy: never send a desk cookie and never keep one.
  const desktop = (path, options = {}) => fetchLocal(origin + '/team-media-desk' + path, {
    ...options, headers:{...options.headers, cookie:'dsh_host=host-credential'}
  })
  const meCalls = () => upstream.filter(path => path === '/v1/me').length
  try {
    await new Promise((resolve,reject) => server.listen(0,'127.0.0.1',resolve).once('error',reject))
    origin = 'http://127.0.0.1:' + server.address().port
    assert.equal((await desktop('/api/v1/teams/team/ideas')).status,401,'未连接时仍然拒绝')

    const connected = await desktop('/connect',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({token:'ticket-person'})})
    assert.equal(connected.status,200)
    const verified = meCalls()
    const list = await desktop('/api/v1/teams/team/ideas')
    assert.equal(list.status,200,'连接后读取列表不依赖工作台 cookie')
    assert.deepEqual((await list.json()).items,[{id:'idea-1'}])
    assert.equal((await desktop('/api/v1/teams/team/ideas')).status,200)
    assert.equal(meCalls(),verified,'沿用已连接会话，不必每次重新核验')

    // Work restarted: the gateway is new, the member's saved ticket resumes the session.
    gateway = open()
    assert.equal((await desktop('/api/v1/teams/team/ideas')).status,200,'重开 Work 后用已保存票据恢复')

    // Another Work account signs in on this computer: the earlier member's session is not reused.
    services.account = {user:async () => people.other}
    assert.equal((await desktop('/api/v1/teams/team/ideas')).status,401,'换账号后不沿用他人会话')
    services.account = {user:async () => people.person}

    assert.equal((await desktop('/api/v1/teams/team/ideas')).status,200)
    assert.equal((await desktop('/disconnect',{method:'POST'})).status,200)
    assert.equal((await desktop('/api/v1/teams/team/ideas')).status,401,'断开后立即失去访问')
  } finally {
    gateway.close?.()
    await new Promise(resolve => server.close(resolve))
    globalThis.fetch = fetchLocal
  }
})
