// Opt in with TEAM_SEAWEED_BIN pointing at the official SeaweedFS 4.55 executable.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import { S3Client, GetObjectCommand, HeadObjectCommand, ListBucketsCommand, HeadBucketCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { embeddedPool, migrate } from '../service/db.ts'
import { demoVerifier } from '../service/auth.ts'
import { makeApp } from '../service/app.ts'
import { refreshDashboard } from '../service/dashboard-maintenance.ts'
import { checkDirectFiles } from './team-direct-files-fixture.mjs'

const exe=process.env.TEAM_SEAWEED_BIN
if(!exe)throw Error('请先设置 TEAM_SEAWEED_BIN 为 SeaweedFS 4.55 的本机可执行文件，然后用 node --import tsx scripts/test-team-s3.mjs 运行。')
const bin=resolve(exe), root=fileURLToPath(new URL('../.qa/',import.meta.url))
await mkdir(root,{recursive:true})
const folder=await mkdtemp(join(root,'s3-')), Bucket='team-s3-qa'
const ip='127.0.0.1'
let app, db, child, s3, exited, startupError, logs=''
async function allocatePorts() {
  const keys=['master.port','master.port.grpc','filer.port','filer.port.grpc','volume.port','volume.port.grpc','s3.port','s3.port.grpc']
  const held=[]
  try {
    for(const key of keys) {
      const srv=createServer()
      srv.listen(0,ip)
      await once(srv,'listening')
      held.push([key,srv])
    }
    return Object.fromEntries(held.map(([key,srv])=>[key,srv.address().port]))
  } finally {await Promise.all(held.map(([,srv])=>new Promise(resolve=>srv.close(resolve))))}
}
try {
  const ports=await allocatePorts(), endpoint='http://'+ip+':'+ports['s3.port']
  const credentials={accessKeyId:randomBytes(16).toString('hex'),secretAccessKey:randomBytes(30).toString('hex')}
  const localEnv={AWS_ACCESS_KEY_ID:credentials.accessKeyId,AWS_SECRET_ACCESS_KEY:credentials.secretAccessKey,
    AWS_REGION:'us-east-1',AWS_EC2_METADATA_DISABLED:'true',AWS_MAX_ATTEMPTS:'1',S3_BUCKET:Bucket,S3_ENDPOINT:endpoint,TEAM_LOCAL_FILES:''}
  for (const key of ['AWS_PROFILE','AWS_DEFAULT_PROFILE','AWS_SESSION_TOKEN','AWS_SECURITY_TOKEN']) delete process.env[key]
  Object.assign(process.env,localEnv)
  const args=['mini','-dir='+folder,'-ip='+ip,'-ip.bind='+ip,'-webdav=false','-admin.ui=false',
    '-s3.port.lance=0','-s3.port.iceberg=0','-master.volumeSizeLimitMB=64',
    ...Object.entries(ports).map(([name,value])=>'-'+name+'='+value)]
  child=spawn(bin,args,{cwd:folder,windowsHide:true,env:{
    PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:folder,TMP:folder,HOME:folder,USERPROFILE:folder,
    APPDATA:folder,LOCALAPPDATA:folder,...localEnv
  },stdio:['ignore','pipe','pipe']})
  exited=new Promise(done=>{child.once('close',done);child.once('error',e=>{startupError=e;done()})})
  for(const stream of [child.stdout,child.stderr])stream.on('data',b=>{logs=(logs+b).slice(-3000)})
  s3=new S3Client({endpoint,region:'us-east-1',credentials,forcePathStyle:true,maxAttempts:1})
  let ready=false, last
  for(let i=0;i<100;i++){
    if(startupError||child.exitCode!==null)break
    try {
      await s3.send(new ListBucketsCommand({}),{abortSignal:AbortSignal.timeout(1500)})
      await s3.send(new HeadBucketCommand({Bucket}),{abortSignal:AbortSignal.timeout(1500)})
      ready=true;break
    }catch(e){last=e}
    await delay(350)
  }
  if(!ready) throw Error('临时 SeaweedFS 启动失败：'+(startupError?.message||last?.message||'进程已退出')+'\n'+
    logs.replaceAll(credentials.secretAccessKey,'[redacted]').replaceAll(credentials.accessKeyId,'[redacted]'))
  db=await embeddedPool();await migrate(db)
  const auth=demoVerifier(['memberA','memberB','admin'],'T')
  await db.query("INSERT INTO teams(id,name) VALUES('T','团队')")
  await db.query("INSERT INTO team_members(team_id,user_id,role) VALUES('T','memberA','member'),('T','memberB','member'),('T','admin','admin')")
  app=await makeApp(db,auth.verify)
  const req=(user,method,path,payload,headers={})=>app.inject({url:'/v1/teams/T'+path,method,payload,headers:{
    authorization:'Bearer '+auth.tokens.find(m=>m.id===user).token,...headers}})
  await checkDirectFiles({req,s3,db,Bucket,endpoint,auth,app})

  const {rows:[dates]}=await db.query(`SELECT (date_trunc('month',now() AT TIME ZONE 'Asia/Shanghai')-interval '24 months')::date::text AS online,
    (date_trunc('month',now() AT TIME ZONE 'Asia/Shanghai')-interval '24 months 1 day')::date::text AS cold`)
  await db.query("INSERT INTO desk_connections(id,team_id,owner_id,platform,label,target_id,secret) VALUES('c','T','memberA','x','历史示例','123','fixture')")
  await db.query(`INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,scheduled_at,status,actual_at)
    VALUES('post','T','memberA','a',1,'c','测试','r',$1,'sent',$1)`,[dates.cold+'T00:00:00+08:00'])
  const obs=(d,n)=>db.query(`INSERT INTO desk_observations(delivery_id,metric,source,boundary,observed_at,value)
    VALUES('post','impression_count','x',$1,$1,$2) ON CONFLICT(delivery_id,metric,source,boundary) DO UPDATE SET value=EXCLUDED.value`,[d+'T00:00:00+08:00',n])
  await obs(dates.cold,12);await obs(dates.online,20);await refreshDashboard(db)
  const {rows:[a]}=await db.query('SELECT object_key,checksum FROM desk_observation_archives')
  const archived=await s3.send(new GetObjectCommand({Bucket,Key:a.object_key}))
  const gz=Buffer.from(await archived.Body.transformToByteArray())
  assert.equal(createHash('sha256').update(gz).digest('hex'),a.checksum)
  assert.equal(Number(JSON.parse(gunzipSync(gz))[0].value),12)
  await s3.send(new PutObjectCommand({Bucket,Key:a.object_key,Body:Buffer.from('deliberately invalid test bytes')}))
  await obs(dates.cold,15)
  await assert.rejects(refreshDashboard(db),/校验失败/)
  assert.equal((await db.query("SELECT count(*)::int n FROM desk_observations WHERE delivery_id='post'")).rows[0].n,2)
  await s3.send(new PutObjectCommand({Bucket,Key:a.object_key,Body:gz}))
  await refreshDashboard(db)
  const {rows:[point]}=await db.query("SELECT change::int AS delta FROM desk_dashboard_period WHERE unit='day' AND day=$1 AND metric='x.impression_count'",[dates.online])
  assert.equal(point.delta,5)
  const {rows:[fixed]}=await db.query('SELECT object_key FROM desk_observation_archives')
  const corrected=await s3.send(new GetObjectCommand({Bucket,Key:fixed.object_key}))
  assert.equal(Number(JSON.parse(gunzipSync(await corrected.Body.transformToByteArray()))[0].value),15)
  await refreshDashboard(db)
  await assert.rejects(s3.send(new HeadObjectCommand({Bucket,Key:a.object_key})),e=>e.$metadata?.httpStatusCode===404)
  console.log('SeaweedFS archive: checksum verified; corrupt archive stops refresh and preserves both inputs; restored bytes allow 20−15=5 across month; obsolete key returns 404.')
} finally {
  try {await app?.close();await db?.end();s3?.destroy()}
  finally {
    if(child && child.exitCode===null)child.kill()
    if(exited)await exited
    if(dirname(resolve(folder))+sep!==resolve(root)+sep)throw Error('临时对象目录位置异常')
    await rm(folder,{recursive:true,force:true,maxRetries:5})
  }
}
