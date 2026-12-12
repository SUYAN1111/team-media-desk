import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { embeddedPool, migrate } from '../service/db.ts'
import { makeApp } from '../service/app.ts'
import { bootstrapTeam } from '../service/bootstrap-team.ts'
import { registerExtras } from '../service/extras.ts'
import { normalizePosts } from '../src/monid.js'
import { runTeamNativeAction } from '../src/team-native-actions.js'
import { fullCard } from '../scripts/material-fixtures.mjs'

let db, app, directory
const previousFiles = process.env.TEAM_LOCAL_FILES
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'desk-baseline-'))
  process.env.TEAM_LOCAL_FILES = directory
  db = await embeddedPool()
  await migrate(db)
  await bootstrapTeam(db, 'demo', 'author', 'Demo', 'UTC')
  app = await makeApp(db, async () => ({ id:'author', teamIds:['demo'] }))
})
after(async () => {
  await app?.close()
  await db?.end()
  if (previousFiles === undefined) delete process.env.TEAM_LOCAL_FILES
  else process.env.TEAM_LOCAL_FILES = previousFiles
  if (directory) await rm(directory, {recursive:true, force:true})
})
function post(path, payload, headers = {}) {
  return app.inject({method:'POST', url:'/v1/teams/demo'+path, payload,
    headers:{authorization:'Bearer fixture', ...headers}})
}

test('D15 validates new cards without client flags', async () => {
  const missing = await post('/materials', fullCard('prompt', { title:'Empty', body:'' }))
  assert.equal(missing.statusCode, 422)
  assert.equal(missing.json().field,'body')
  const result = await post('/materials', fullCard('prompt', { title:'Ready', body:'Use this prompt' }))
  assert.equal(result.statusCode, 200)
  assert.equal(result.json().data.materialTemplate, true)
})

test('D15 Work collects the proposed material as an idea', async () => {
  const record = await runTeamNativeAction({action:'create_material', input:{kind:'prompt',title:'Chat capture'},
    request:async (path, options) => {
      const r = await post(path, options.body, options.headers)
      return new Response(r.body, {status:r.statusCode})
    }})
  assert.deepEqual((await db.query('SELECT kind,title FROM desk_records WHERE id=$1',[record.id])).rows,
    [{kind:'idea',title:'Chat capture'}])
})

test('D16 retired capture cannot create a material', async () => {
  const res = await post('/materials/capture', fullCard('prompt', { title:'Retired capture', body:'Text',
    source:{type:'hot',title:'Story',provider:'fixture',id:'story'} }))
  assert.ok([404,410].includes(res.statusCode), String(res.statusCode))
  assert.equal((await db.query("SELECT id FROM desk_records WHERE title='Retired capture'")).rowCount,0)
})

test('D01 imported observations preserve unknown, zero and dates across imports', async () => {
  const api = Fastify()
  let input
  api.addHook('preHandler', async req => {req.actor={id:'author',teamId:'demo'}})
  await registerExtras(api, db, {account:async () => ({account:{platform:'X',id:'sample'},
    profile:{},posts:normalizePosts('X',{timeline:[{tweet_id:'123',...input}]}),cost:0})})
  try {
    for (input of [{}, {views:'23',created_at:'2023-01-04T12:00:00Z'}, {views:'0',created_at:'0'}, {created_at:'2023-02-30T00:00:00Z'}]) {
      const r=await api.inject({method:'POST',url:'/v1/teams/demo/imports/accounts',payload:{url:'fixture'}})
      assert.equal(r.statusCode,200,r.body)
      if (!Object.keys(input).length && r.json().added)
        assert.equal((await db.query('SELECT published_at FROM desk_import_posts')).rows[0].published_at,null)
    }
    const posts=(await db.query('SELECT published_at,observed_at FROM desk_import_posts')).rows
    assert.equal(posts.length,1)
    assert.equal(new Date(posts[0].published_at).toISOString(),'2023-01-04T12:00:00.000Z')
    assert.ok(posts[0].observed_at)
    const reads=(await db.query('SELECT counts,observed_at FROM desk_import_reads ORDER BY observed_at')).rows
    assert.deepEqual(reads.map(r=>r.counts.views),[null,23,0,null])
    assert.ok(reads.every(r=>r.observed_at && r.counts.likes===null))
  } finally {await api.close()}
})

test('D07 failed file registration cleans bytes and retry publishes one file', async () => {
  const bytes=Buffer.from('retry fixture')
  const digest=createHash('sha256').update(bytes).digest('hex')
  const upload=()=>post('/files/import/'+digest+'?name=retry.txt',bytes,{'content-type':'application/octet-stream'})
  await db.query("ALTER TABLE desk_migration_files ADD CONSTRAINT fail_fixture CHECK (name <> 'retry.txt')")
  const baseline=await readdir(directory)
  try {
    assert.equal((await upload()).statusCode,500)
    assert.deepEqual(await readdir(directory),baseline)
  } finally {await db.query('ALTER TABLE desk_migration_files DROP CONSTRAINT fail_fixture')}
  // Simulate interruption after the object was written but before its SQL transaction committed.
  await migrate(db)
  await migrate(db)
  const pending = await db.query('SELECT file_id FROM desk_import_staging WHERE digest=$1',[digest])
  assert.equal(pending.rowCount,1)
  await writeFile(join(directory,'stage-'+pending.rows[0].file_id),'interrupted bytes')
  const saved=await upload()
  assert.equal(saved.statusCode,200,saved.body)
  assert.deepEqual((await upload()).json(),saved.json())
  assert.equal((await db.query('SELECT 1 FROM desk_import_staging WHERE digest=$1',[digest])).rowCount,0)
  const {rows}=await db.query("SELECT object_key FROM desk_files WHERE name='retry.txt'")
  assert.equal(rows.length,1)
  assert.deepEqual(await readFile(join(directory,rows[0].object_key)),bytes)
  assert.equal((await readdir(directory)).length,baseline.length+1)
})
