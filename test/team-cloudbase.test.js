import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { makeApp } from '../service/app.ts'
import { bootstrapTeam } from '../service/bootstrap-team.ts'
import { checkCloudStorage, cloudbaseConfig } from '../service/cloudbase.ts'
import { embeddedPool, migrate, productionPool } from '../service/db.ts'
import { objectClient } from '../service/object-store.ts'
import { makeGateway } from '../src/team-host.js'
import { teamServiceAddress } from '../src/team-service-address.js'
import { workIdentity } from '../src/team-work-identity.js'

test('CloudBase requires a private bucket and organization-scoped login setup', () => {
  const env = {
    TEAM_MEDIA_CLOUDBASE:'1', DATABASE_URL:'postgres://test:fake@db.example.invalid/desk',
    S3_BUCKET:'desk-123456789', AWS_REGION:'ap-shanghai', S3_ENDPOINT:'https://cos.ap-shanghai.myqcloud.com',
    S3_ADDRESSING_STYLE:'virtual', AWS_ACCESS_KEY_ID:'fake', AWS_SECRET_ACCESS_KEY:'fake',
    TEAM_MEDIA_SECRET_KEY:Buffer.alloc(32, 1).toString('base64'),
    TEAM_BOOTSTRAP_ORG_ID:'org-test', TEAM_BOOTSTRAP_ADMIN_ID:'initial', TEAM_BOOTSTRAP_NAME:'Test team',
    WORK_ACCOUNT_ORIGIN:'https://accounts.example.invalid', WORK_VISITOR_APP_ID:'test-app', WORK_VISITOR_PUBLIC_KEY:'public-test',
    WORK_PUBLICATIONS:'{"org-test":{"id":"publication","version":"0.3.0"}}',
    WORK_VISITOR_ORG_VERIFIERS:'{"org-test":"TEST_ORG_KEY"}', TEST_ORG_KEY:'private-verifier'
  }
  assert.equal(cloudbaseConfig(env).team,'org-test')
  assert.throws(() => cloudbaseConfig({...env,TEAM_LOCAL_FILES:'/tmp'}), /私有对象存储/)
  assert.throws(() => cloudbaseConfig({...env,S3_ADDRESSING_STYLE:'path'}), /virtual/)
  assert.throws(() => cloudbaseConfig({...env,TEAM_BOOTSTRAP_ORG_ID:'elsewhere'}), /Work/)
})

test('COS startup probe signs virtual-hosted writes, range reads and deletes', async () => {
  const prior = [process.env.AWS_ACCESS_KEY_ID,process.env.AWS_SECRET_ACCESS_KEY]
  process.env.AWS_ACCESS_KEY_ID = 'LOCAL_TEST_ACCESS'
  process.env.AWS_SECRET_ACCESS_KEY = 'local-test-secret'
  const client = objectClient({
    AWS_REGION:'ap-shanghai', S3_ENDPOINT:'https://cos.ap-shanghai.myqcloud.com', S3_ADDRESSING_STYLE:'virtual'
  })
  const seen = []
  client.middlewareStack.add(() => async ({request}) => {
    assert.equal(request.hostname,'desk-123456789.cos.ap-shanghai.myqcloud.com')
    assert.match(request.path,/^\/deployment-check\/[0-9a-f-]+$/)
    assert.match(request.headers.authorization,/^AWS4-HMAC-SHA256 Credential=LOCAL_TEST_ACCESS\/.+\/ap-shanghai\/s3\//)
    assert.equal(request.headers['x-amz-sdk-checksum-algorithm'],undefined)
    if (request.method === 'GET') assert.equal(request.headers.range,'bytes=0-3')
    seen.push(request.method)
    return {response:{statusCode:request.method === 'GET' ? 206 : 200,headers:{},
      body:request.method === 'GET' ? Readable.from([Buffer.from('team')]) : undefined}}
  }, {step:'deserialize',priority:'low',name:'localCosTransport'})
  try {
    await checkCloudStorage('desk-123456789',client)
    assert.deepEqual(seen,['PUT','GET','DELETE'])
  } finally {
    for (const [i,key] of ['AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY'].entries()) {
      if (prior[i] === undefined) delete process.env[key]
      else process.env[key] = prior[i]
    }
  }
})

test('team initialization on repeat preserves team settings and first admin', async () => {
  const real = !!process.env.TEAM_TEST_CLOUDBASE_DATABASE_URL
  if (real) {
    process.env.DATABASE_URL = process.env.TEAM_TEST_CLOUDBASE_DATABASE_URL
    process.env.TEAM_MEDIA_CLOUDBASE = '1'
  }
  const db = real ? productionPool() : await embeddedPool()
  try {
    if (real) {
      await Promise.all([migrate(db),migrate(db)])
      assert.equal((await db.query('SELECT current_schema() AS schema')).rows[0].schema,'team_media_desk')
      assert.equal((await db.query("SELECT to_regclass('public.teams') AS public_table")).rows[0].public_table,null)
    } else await migrate(db)
    for (let round = 0; round < 2; round++) {
      const organization = 'cloud-test-' + crypto.randomUUID()
      const verify = id => ({ id: organization + '-' + id, teamIds: [organization] })
      const newTeam = (id,name) => bootstrapTeam(db,organization,organization + '-' + id,name,'Asia/Shanghai')
      assert.equal(await newTeam('initial','created'),true)
      assert.equal(await newTeam('someone-else','overwrite'),false)
      const app = await makeApp(db,verify)
      try {
        assert.deepEqual((await app.inject({url:'/health/team-media-desk'})).json(),{service:'team-media-desk',ok:true})
        assert.equal((await app.inject({url:'/v1/me'})).statusCode,401)
        for (const [id,role] of [['initial','admin'],['invitee','member']]) {
          const res = await app.inject({url:'/v1/me',headers:{authorization:'Bearer '+id}})
          assert.deepEqual(res.json().teams,[{id:organization,name:'created',timezone:'Asia/Shanghai',role}])
        }
      } finally { await app.close() }
    }
  } finally {
    await db.end()
    if (real) { delete process.env.DATABASE_URL; delete process.env.TEAM_MEDIA_CLOUDBASE }
  }
})

test('address save is credential-free and isolates old sessions and environment tickets', async () => {
  const records = new Map(), received = []
  const ctx = {get(name) {
    if (name === 'credentials') return {
      readRecord:async key => records.get(key),
      modifyRecord:async (key,update) => records.set(key,await update(records.get(key)))
    }
    if (name === 'ipolloServices') return services
  }}
  const services = {account:{user:async () => ({id:'person'})}}
  const fetchLocal = globalThis.fetch
  globalThis.fetch = async (input, options) => {
    const url = new URL(input)
    if (url.hostname === '127.0.0.1') return fetchLocal(input, options)
    received.push({host:url.hostname,path:url.pathname,headers:new Headers(options.headers)})
    if (url.pathname === '/health/team-media-desk')
      return Response.json({ service:url.hostname === 'new.test' ? 'team-media-desk' : 'another-app',ok:true })
    return Response.json({ id:'person',teams:[{id:'team'}] })
  }
  const defaultUrl = 'https://old.test'
  let origin, desk
  const open = () => teamServiceAddress(ctx,defaultUrl,(serviceUrl,serviceSettings,allowEnv) => makeGateway({
    serviceUrl, serviceSettings, admit:() => 'local-owner', origin:() => origin,
    nativeAuth:workIdentity(ctx,serviceUrl,allowEnv ? 'old-env-token' : null)
  }), () => {})
  desk = open()
  const server = createServer((req,res) => void desk.handler(req,res))
  try {
    await new Promise((resolve,reject) => server.listen(0,'127.0.0.1',resolve).once('error',reject))
    origin = 'http://127.0.0.1:' + server.address().port
    const req = (path,opts) => fetchLocal(origin + '/team-media-desk' + path,opts)
    const set = (url,headers={}) => req('/service-address',{
      method:'POST', headers:{'content-type':'application/json',...headers},body:JSON.stringify({url})
    })
    const session = await req('/api/v1/me')
    assert.equal(session.status,200)
    const cookie = session.headers.get('set-cookie').split(';')[0]
    assert.equal((await set('https://new.test',{origin:'https://untrusted.test'})).status,403)
    assert.equal((await set('https://new.test/?token=forbidden')).status,400)
    assert.equal((await set('https://wrong.test')).status,502)
    assert.equal((await req('/api/v1/me',{headers:{cookie}})).status,200)
    assert.deepEqual(await (await set('https://new.test/')).json(),{url:'https://new.test',changed:true})
    assert.equal((await req('/api/v1/me',{headers:{cookie}})).status,401)
    desk.close()
    desk = open()
    assert.deepEqual(await (await req('/service-address')).json(),{url:'https://new.test'})
    assert.equal((await req('/api/v1/me',{headers:{cookie}})).status,401)
    const newRequests = received.filter(entry => entry.host === 'new.test')
    assert.deepEqual(newRequests.map(entry => entry.path),['/health/team-media-desk'])
    assert.equal(newRequests[0].headers.get('authorization'),null)
    assert.equal(newRequests[0].headers.get('cookie'),null)
    assert.ok(received.some(entry => entry.host === 'old.test' && entry.headers.get('authorization') === 'Bearer old-env-token'))
  } finally {
    desk.close()
    await new Promise(resolve => server.close(resolve))
    globalThis.fetch = fetchLocal
  }
})
