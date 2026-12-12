import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32 } from 'node:zlib'
import { createServer } from 'node:http'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { makeGateway } from '../src/team-host.js'
import {
  HeadObjectCommand, ListMultipartUploadsCommand, PutObjectCommand, PutBucketCorsCommand
} from '@aws-sdk/client-s3'
import { signedDownload } from '../service/direct-files.ts'
import { collectOrphanFiles } from '../service/file-retention.ts'

const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const notFound=error=>error.$metadata?.httpStatusCode===404
const MB=1024*1024

function unpack(bytes) {
  const entries=new Map()
  let offset=0
  while (bytes.readUInt32LE(offset)===0x04034b50) {
    const nameLength=bytes.readUInt16LE(offset+26), length=bytes.readUInt32LE(offset+18)
    const start=offset+30+nameLength+bytes.readUInt16LE(offset+28)
    const name=bytes.toString('utf8',offset+30,offset+30+nameLength)
    assert.equal(bytes.readUInt16LE(offset+8),0)
    const entry=bytes.subarray(start,start+length)
    assert.equal(crc32(entry),bytes.readUInt32LE(offset+14))
    assert.ok(!entries.has(name))
    entries.set(name,entry)
    offset=start+length
  }
  assert.equal(bytes.readUInt32LE(offset),0x02014b50)
  assert.equal(bytes.readUInt16LE(bytes.length-12),entries.size)
  return entries
}

export async function checkDirectFiles({req,s3,db,Bucket,endpoint,auth,app}) {
  async function call(user,method,path,payload,wanted=200,headers={}) {
    const result=await req(user,method,path,payload,headers)
    assert.equal(result.statusCode,wanted,result.headers.location ? '(redirect)' : result.body)
    return result
  }
  const uploads='/files/uploads'
  const start=(name,size,key,type='application/octet-stream',wanted=200,user='memberA')=>
    call(user,'POST',uploads,{name,size,type},wanted,{'idempotency-key':key}).then(result=>result.json())
  const row=async id=>(await db.query('SELECT * FROM desk_files WHERE id=$1',[id])).rows[0]
  const complete=(id,parts=[],wanted=200,user='memberA')=>call(user,'POST',uploads+'/'+id+'/complete',{parts},wanted)
  const abort=(id,wanted=204,user='memberA')=>call(user,'POST',uploads+'/'+id+'/abort',{},wanted)
  const send=(url,bytes,headers)=>fetch(url,{method:'PUT',body:bytes,headers})
  const get=async path=>call('memberA','GET',path,undefined,302)
  const contents=async res=>Buffer.from(await res.arrayBuffer())
  const small=Buffer.from('Work team test direct upload')
  const size=small.length
  await call('memberA','POST',uploads,{name:'missing.txt',size,type:'text/plain'},422)
  await start('oversized.mp4',513*MB,'too-big','video/mp4',413)
  await start('../not-a-name',size,'bad-name','text/plain',422)
  await start('different.png',size,'bad-mime','text/plain',422)
  await call('memberA','POST','/files?name=old.txt',small,409,{'content-type':'application/octet-stream'})

  const [registration,same]=await Promise.all([
    start('中文附件.txt',size,'small','text/plain'),start('中文附件.txt',size,'small','text/plain')
  ])
  const smallId=registration.id, stagedKey='uploads/'+smallId
  assert.equal(registration.mode,'put')
  assert.equal(same.id,smallId)
  assert.equal((await row(smallId)).state,'uploading')
  assert.match(new URL(registration.url).searchParams.get('X-Amz-SignedHeaders'),/content-length/)
  assert.equal(new URL(registration.url).searchParams.get('X-Amz-Expires'),'300')
  await start('changed.txt',size,'small','text/plain',409)
  await call('memberA','GET','/files/'+smallId,undefined,404)
  await complete(smallId,[],404,'memberB')
  await abort(smallId,404,'memberB')
  assert.equal((await send(registration.url,small,registration.headers)).status,200)
  const finished=(await complete(smallId)).json()
  assert.deepEqual(finished,{id:smallId,name:'中文附件.txt',type:'text/plain',size})
  assert.deepEqual((await complete(smallId)).json(),finished)
  assert.deepEqual(await start('中文附件.txt',size,'small','text/plain'),{mode:'ready',file:finished})
  assert.equal((await row(smallId)).state,'ready')
  assert.equal((await send(registration.url,Buffer.alloc(size,0x78),registration.headers)).status,200)
  const redirect=await get('/files/'+smallId+'?download=1')
  assert.equal(redirect.rawPayload.length,0)
  assert.equal(redirect.headers['referrer-policy'],'no-referrer')
  const downloaded=await fetch(redirect.headers.location)
  assert.deepEqual(await contents(downloaded),small,'旧写签名只能改临时键')
  assert.match(downloaded.headers.get('content-disposition'),/^attachment;.*filename\*=UTF-8''%E4%B8%AD/)
  assert.equal(downloaded.headers.get('content-type'),'text/plain')
  const signedHead=await call('memberA','HEAD','/files/'+smallId,undefined,302)
  const metadata=await fetch(signedHead.headers.location,{method:'HEAD'})
  assert.equal(metadata.status,200)
  assert.equal(Number(metadata.headers.get('content-length')),size)
  assert.equal((await fetch(endpoint+'/'+Bucket+'/'+(await row(smallId)).object_key)).status,403)
  await call('memberB','GET','/files/'+smallId,undefined,404)
  await call('memberA','POST','/ideas',{title:'共享文件',data:{attachments:[smallId]}})
  const range='bytes=3-6'
  const shared=await call('memberB','GET','/files/'+smallId,undefined,302,{range})
  const sharedPart=await fetch(shared.headers.location,{headers:{range}})
  assert.equal(sharedPart.status,206)
  assert.equal(sharedPart.headers.get('content-range'),'bytes 3-6/'+size)
  assert.deepEqual(await contents(sharedPart),small.subarray(3,7))
  await call('memberA','GET','/files/'+smallId,undefined,416,{range:'bytes='+size+'-'})
  auth.grants.set('memberB',[])
  await call('memberB','GET','/files/'+smallId,undefined,403)
  auth.grants.set('memberB',['T'])
  const expired=await signedDownload({s3,bucket:Bucket},(await row(smallId)).object_key,
    'test.txt','text/plain','test.txt',{signingDate:new Date(Date.now()-10*60*1000)})
  assert.equal((await fetch(expired)).status,403)

  const mismatch=await start('size.txt',size,'mismatch','text/plain')
  assert.ok(!(await send(mismatch.url,Buffer.alloc(size-1),mismatch.headers)).ok)
  // Inject a wrong-sized object using the store fixture to independently exercise server verification.
  await s3.send(new PutObjectCommand({Bucket,Key:'uploads/'+mismatch.id,Body:Buffer.alloc(size-1)}))
  await complete(mismatch.id,[],422)
  assert.equal((await row(mismatch.id)).state,'upload-aborted')
  await assert.rejects(s3.send(new HeadObjectCommand({Bucket,Key:'uploads/'+mismatch.id})),notFound)
  const invalid=await start('fake.png',size,'invalid','image/png')
  assert.equal((await send(invalid.url,small,invalid.headers)).status,200)
  assert.match((await complete(invalid.id,[],422)).json().error,/类型/)
  await assert.rejects(s3.send(new HeadObjectCommand({Bucket,Key:'uploads/'+invalid.id})),notFound)

  const archive=Buffer.alloc(22)
  archive.writeUInt32LE(0x06054b50)
  const zipped=await start('材料.zip',archive.length,'zip-attachment','application/zip')
  assert.ok((await send(zipped.url,archive,zipped.headers)).ok)
  await complete(zipped.id)
  const archiveGet=await fetch((await get('/files/'+zipped.id)).headers.location)
  assert.equal(archiveGet.headers.get('content-type'),'application/zip')
  assert.deepEqual(await contents(archiveGet),archive)
  assert.ok((await send(zipped.url,archive,zipped.headers)).ok)

  const video=Buffer.alloc(53*MB+123,0x37)
  Buffer.from('000000186674797069736f6d0000000069736f6d6d703431','hex').copy(video)
  const large=await start('大视频.mp4',video.length,'video','video/mp4')
  assert.equal(large.mode,'multipart')
  assert.equal(large.parts.length,4)
  assert.equal(new URL((await start('大视频.mp4',video.length,'video','video/mp4')).parts[0].url).searchParams.get('uploadId'),
    new URL(large.parts[0].url).searchParams.get('uploadId'))
  const parts=await Promise.all(large.parts.map(async({number,start,end,url})=>{
    const uploaded=await send(url,video.subarray(start,end),large.headers)
    if (!uploaded.ok) {
      const body=await uploaded.text()
      const code=/<Code>([^<]+)</.exec(body)?.[1]
      const message=/<Message>([^<]+)</.exec(body)?.[1]
      assert.fail('分片 '+number+' HTTP '+uploaded.status+' '+(code??'')+' '+(message??''))
    }
    return {number,etag:uploaded.headers.get('etag')}
  }))
  const [one,two]=await Promise.all([complete(large.id,parts),complete(large.id,parts)])
  assert.deepEqual(one.json(),two.json())
  const [videoRow,videoSigned]=await Promise.all([row(large.id),get('/files/'+large.id)])
  assert.equal(videoRow.state,'ready')
  const whole=await fetch(videoSigned.headers.location)
  assert.equal(whole.status,200)
  assert.equal(whole.headers.get('content-type'),'video/mp4')
  assert.equal(hash(await contents(whole)),hash(video))

  const waiting=await start('取消.mp4',video.length,'cancel','video/mp4')
  const abandoned=await start('过期.mp4',video.length,'abandoned','video/mp4')
  const alone=await start('过期文本.txt',small.length,'abandoned-put','text/plain')
  await send(alone.url,small,alone.headers)
  for (const {parts:[part],headers} of [waiting,abandoned]) assert.ok((await send(part.url,video.subarray(part.start,part.end),headers)).ok)
  await abort(waiting.id)
  await abort(waiting.id)
  await complete(waiting.id,[],410)
  assert.ok(!(await send(waiting.parts[0].url,video.subarray(0,16*MB),waiting.headers)).ok)
  assert.ok((await s3.send(new ListMultipartUploadsCommand({Bucket,Prefix:'uploads/'+abandoned.id}))).Uploads?.length)

  const make=(await call('memberA','POST','/makings',{entry:'blank',title:'大接管包',brief:'检查文件原样入包',
    format:'slides',files:[large.id]},200,{'idempotency-key':'pack-making'})).json()
  const path='/makings/'+make.id
  const ready=(await call('memberA','PUT',path+'/materials',{version:make.version,materials:[]})).json()
  assert.equal(ready.stage,'package')
  const preparedRequest=(await call('memberA','POST',path+'/package-prepare',{mode:'external'},202,
    {'idempotency-key':'pack-prepare'})).json()
  let operation
  for (let i=0;i<160;i++) {
    operation=(await call('memberA','GET','/operations/'+preparedRequest.operationId)).json()
    if (operation.status!=='running') break
    await delay(200)
  }
  assert.equal(operation.status,'done',operation.problem)
  const prepared=operation.result.prepared
  const href=path+'/package?prepared='+prepared
  const packageRedirect=await get(href)
  assert.equal(packageRedirect.rawPayload.length,0)
  await call('memberB','GET',href,undefined,403)
  const fromCos=await fetch(packageRedirect.headers.location)
  assert.equal(fromCos.status,200)
  assert.equal(fromCos.headers.get('content-type'),'application/zip')
  const zip=await contents(fromCos)
  assert.ok(zip.length>20*MB)
  const entries=unpack(zip)
  const manifest=JSON.parse(entries.get('manifest.json'))
  assert.match(entries.get('02-任务说明.md').toString(),/检查文件原样入包/)
  const named=manifest.files.find(entry=>entry.path.endsWith('大视频.mp4'))
  assert.equal(named.bytes,video.length)
  assert.equal(named.sha256,hash(video))
  assert.equal(hash(entries.get(named.path)),named.sha256)
  const received=(await call('memberA','POST',path+'/package-received',{version:ready.version})).json()
  assert.ok(received.packageReceivedAt)
  const {rows:[packageRow]}=await db.query('SELECT object_key FROM desk_package_downloads WHERE id=$1',[prepared])
  assert.match(packageRow.object_key,/^packages\//)
  await db.query("UPDATE desk_package_downloads SET expires_at=now()-interval '1 second' WHERE id=$1",[prepared])
  await db.query("UPDATE desk_files SET upload_cleanup_at=now()-interval '1 second' WHERE id=ANY($1::text[])",
    [[smallId,waiting.id,abandoned.id,alone.id,mismatch.id,invalid.id]])
  const zippedObject=(await row(zipped.id)).object_key
  await db.query("UPDATE desk_files SET created_at=now()-interval '8 days',upload_cleanup_at=now()-interval '6 days' WHERE id=$1",
    [zipped.id])
  await call('memberA','GET',href,undefined,404)
  await start('过期文本.txt',small.length,'abandoned-put','text/plain',410)
  const cleaned=await collectOrphanFiles(db,'T',new Date())
  assert.deepEqual([cleaned.temporaryUploads,cleaned.temporaryPackages,cleaned.failed],[7,1,0])
  assert.equal(cleaned.deleted,1)
  assert.equal((await row(smallId)).state,'ready')
  assert.equal((await row(smallId)).upload_cleanup_at,null)
  for (const id of [waiting.id,abandoned.id,alone.id,mismatch.id,invalid.id,zipped.id]) assert.equal(await row(id),undefined)
  for (const key of [stagedKey,'uploads/'+alone.id,packageRow.object_key,'uploads/'+zipped.id,zippedObject])
    await assert.rejects(s3.send(new HeadObjectCommand({Bucket,Key:key})),notFound)
  assert.ok(!(await s3.send(new ListMultipartUploadsCommand({Bucket}))).Uploads?.length)
  console.log('M5 SeaweedFS：小文件和 53 MiB 分片直传、签名过期、权限与范围、并发重放、大小／类型拒绝、中止与清理、53 MiB ZIP 跳转下载和 SHA-256 通过。')
  await checkBrowserTransfer({app,auth,endpoint,s3,Bucket})
}

async function checkBrowserTransfer({app,auth,endpoint,s3,Bucket}) {
  const serviceUrl=await app.listen({port:0,host:'127.0.0.1'})
  const {outputFiles:[script]}=await build({bundle:true,write:false,platform:'browser',stdin:{
    resolveDir:process.cwd(),contents:"import React from 'react'; import { createRoot } from 'react-dom/client'; import { uploadFile, UploadProgress } from './client/teamApi.js'; window.qaUpload=uploadFile; createRoot(document.getElementById('progress')).render(React.createElement(UploadProgress))"
  }})
  let origin
  const gateway=makeGateway({serviceUrl,admit:()=> 'demo',origin:()=>origin})
  const server=createServer((req,res)=>{
    if (req.url.startsWith('/team-media-desk/')) return gateway.handler(req,res)
    if (req.url==='/harness.js') return res.writeHead(200,{'Content-Type':'text/javascript'}).end(script.contents)
    return res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><div id="progress"></div><script src="/harness.js"></script>')
  })
  await new Promise((done,fail)=>server.listen(0,'127.0.0.1',done).once('error',fail))
  origin='http://127.0.0.1:'+server.address().port
  let browser
  try {
    await s3.send(new PutBucketCorsCommand({Bucket,CORSConfiguration:{CORSRules:[{
      AllowedOrigins:[origin],AllowedMethods:['PUT','GET','HEAD'],AllowedHeaders:['Content-Type','Range'],
      ExposeHeaders:['ETag','Content-Disposition','Content-Length','Content-Range']
    }]}}))
    browser=await chromium.launch(process.env.BROWSER_PATH
      ? {executablePath:process.env.BROWSER_PATH,headless:true}
      : {channel:process.env.BROWSER_CHANNEL||'msedge',headless:true})
    const page=await browser.newPage()
    const counts=new Map()
    await page.route(endpoint+'/**',async route=>{
      if (route.request().method()!=='PUT') return route.continue()
      const number=new URL(route.request().url()).searchParams.get('partNumber')
      counts.set(number,(counts.get(number)??0)+1)
      if (number==='1') await page.getByRole('progressbar',{name:'上传进度'}).waitFor({timeout:5000})
      if (number==='2'&&counts.get(number)===1) return route.abort()
      return route.continue()
    })
    await page.goto(origin)
    const token=auth.tokens.find(actor=>actor.id==='memberA').token
    const received=await page.evaluate(async({token})=>{
      const root='/team-media-desk'
      const auth=await fetch(root+'/connect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token})})
      if (!auth.ok) throw Error('Work 网关测试会话连接失败')
      const base=root+'/api/v1/teams/T'
      const events=[]
      addEventListener('team-media-upload-progress',event=>events.push(event.detail))
      const sample=new Uint8Array(51*1024*1024+31).fill(7)
      sample.set([0,0,0,24,102,116,121,112,105,115,111,109])
      sample[sample.length-1]=241
      const file=await window.qaUpload(base,new File([sample],'浏览器分片.mp4',{type:'video/mp4'}))
      const response=await fetch(base+'/files/'+file.id+'?download=1')
      if (!response.ok) throw Error('经 Work 网关下载失败 '+response.status)
      const body=new Uint8Array(await response.arrayBuffer())
      const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',body))
      const expected=new Uint8Array(await crypto.subtle.digest('SHA-256',sample))
      return {bytes:body.length,equal:hash.every((byte,i)=>byte===expected[i]),redirected:response.redirected,
        host:new URL(response.url).origin,name:response.headers.get('content-disposition'),events}
    },{token})
    assert.deepEqual([...counts.entries()].sort(),[['1',1],['2',2],['3',1],['4',1]])
    assert.deepEqual([received.host,received.redirected,received.equal,received.bytes],[endpoint,true,true,51*MB+31])
    assert.match(received.name,/^attachment;.*filename\*=/)
    assert.ok(received.events.some(event=>event.loaded>0&&event.loaded<event.total))
    assert.ok(received.events.some(event=>event.checking&&event.loaded===event.total))
    assert.equal(received.events.at(-1).done,true)
    console.log('M5 Edge + Work 网关：51 MiB 直传，拦断第 2 片后只重试该片，进度、ETag、跨域 302 和完整下载均通过。')
  } finally {
    await browser?.close()
    await new Promise(done=>server.close(done))
  }
}
