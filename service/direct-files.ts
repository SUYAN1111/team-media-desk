import { randomUUID } from 'node:crypto'
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CopyObjectCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListMultipartUploadsCommand, PutObjectCommand, UploadPartCommand
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { failure } from './auth.ts'
import { transaction } from './core.ts'
import { transaction as inTransaction } from './jobs.ts'
import { objectClient } from './object-store.ts'
import { downloadDisposition, downloadType, fileHeaderMatches, fileLimit, safeType, typeFor } from './file-types.ts'

const minute=60
const lifetime=24*60*minute
const signatureSeconds=5*minute
const partSize=16*1024*1024
const multipartThreshold=50*1024*1024
const root='/v1/teams/:teamId/files/uploads'
const temporaryKey=(id: string)=>'uploads/'+id
const status=(error: any)=>error?.$metadata?.httpStatusCode
const descriptor=row=>({id:row.id,name:row.name,type:row.mime,size:Number(row.size)})
const privateCache='private, no-store'

export const usesDirectStorage=()=>!process.env.TEAM_LOCAL_FILES&&Boolean(process.env.S3_BUCKET)
export function directStorage() {
  if (!usesDirectStorage()) return null
  return {s3:objectClient(process.env,true),bucket:process.env.S3_BUCKET}
}

export function signedDownload(store, key: string, name: string, type: string, fallback: string,
  {inline=false,method='GET',signingDate=undefined}={}) {
  const Command=method==='HEAD'?HeadObjectCommand:GetObjectCommand
  const command=new Command({Bucket:store.bucket,Key:key,
    ResponseContentType:type,ResponseCacheControl:privateCache,
    ResponseContentDisposition:downloadDisposition(name,fallback,inline?'inline':'attachment')})
  return getSignedUrl(store.s3,command,{expiresIn:signatureSeconds,signingDate})
}
export async function redirectObject(reply,store,key,name,type,fallback,options={}) {
  const url=await signedDownload(store,key,name,type,fallback,options)
  return reply.header('cache-control',privateCache).header('referrer-policy','no-referrer').code(302).header('location',url).send()
}
export async function fileRedirect(reply,row,method,download=false) {
  const store=directStorage()
  if (!store) return false
  try {
    const type=downloadType(row.name,row.mime)
    await redirectObject(reply,store,row.object_key,row.name,type,'attachment',{method,inline:!download&&/^(image|video)\//.test(type)})
    return true
  } finally {store.s3.destroy()}
}

function declaration(body) {
  const {name,size,type}=body??{}
  if (typeof name!=='string'||!name.trim()||name.length>200||/[\\/\x00-\x1f\x7f]/.test(name)||name==='.'||name==='..')
    throw failure(422,'文件名无效')
  if (!Number.isSafeInteger(size)||size<0) throw failure(422,'声明的文件大小无效')
  if (size>fileLimit) throw failure(413,'文件超过 512 MB')
  const mime=typeFor(name)
  if (typeof type!=='string'||type.length>100||!/^[-\w.+]+\/[-\w.+]+$/i.test(type)||
      mime!=='application/octet-stream'&&type!=='application/octet-stream'&&type!==mime&&
      !(mime==='text/plain'&&(type==='text/markdown'||type==='text/x-markdown')))
    throw failure(422,'声明的文件类型与文件名不一致')
  return {name,size,mime}
}

function storeRequired() {
  const store=directStorage()
  if (!store) throw failure(503,'请先配置私有对象存储')
  return store
}

async function ownedUpload(tx,actor,id) {
  const {rows:[row]}=await tx.query('SELECT *,upload_cleanup_at>clock_timestamp() AS active '+
    'FROM desk_files WHERE team_id=$1 AND owner_id=$2 AND id=$3 FOR UPDATE',[actor.teamId,actor.id,id])
  if (!row || (!row.upload_cleanup_at && !row.object_key.startsWith('file-'))) throw failure(404,'上传登记不存在')
  return row
}
function mayUpload(row) {
  if (row.state!=='uploading'||!row.active) throw failure(410,'上传登记已中止或过期，请重新上传')
}

async function makeMultipart(store,id,signal) {
  const out=await store.s3.send(new CreateMultipartUploadCommand({Bucket:store.bucket,Key:temporaryKey(id),
    ContentType:'application/octet-stream',CacheControl:privateCache}),{abortSignal:signal})
  if (!out.UploadId) throw failure(502,'对象存储未返回分片标识')
  return out.UploadId
}

async function uploadInstructions(pool,req,id,store) {
  return transaction(pool,req,false,async(tx,actor)=>{
    const row=await ownedUpload(tx,actor,id)
    if (row.state==='ready') return {mode:'ready',file:descriptor(row)}
    mayUpload(row)
    const size=Number(row.size), key=temporaryKey(id)
    const seconds=Math.min(signatureSeconds,Math.floor((Date.parse(row.upload_cleanup_at)-Date.now())/1000))
    if (seconds<1) throw failure(410,'上传登记已过期，请重新上传')
    const sign=command=>getSignedUrl(store.s3,command,{expiresIn:seconds,signableHeaders:new Set(['content-length','content-type'])})
    const type='application/octet-stream', headers={'Content-Type':type}
    if (size<=multipartThreshold) {
      const url=await sign(new PutObjectCommand({Bucket:store.bucket,Key:key,ContentLength:size,ContentType:type}))
      return {id,mode:'put',url,headers}
    }
    const uploadId=row.upload_id||await makeMultipart(store,id,AbortSignal.timeout(15000))
    if (!row.upload_id) await tx.query('UPDATE desk_files SET upload_id=$2 WHERE id=$1',[id,uploadId])
    const parts=await Promise.all(Array.from({length:Math.ceil(size/partSize)},async(_,index)=>{
      const start=index*partSize, end=Math.min(start+partSize,size), number=index+1
      const url=await sign(new UploadPartCommand({Bucket:store.bucket,Key:key,UploadId:uploadId,PartNumber:number,ContentLength:end-start}))
      return {number,start,end,url}
    }))
    return {id,mode:'multipart',parts,headers}
  })
}

function completedParts(parts, count) {
  if (!Array.isArray(parts)||parts.length!==count||parts.some((part,i)=>part?.number!==i+1||
      typeof part.etag!=='string'||!/^"?[a-z\d-]{1,128}"?$/i.test(part.etag)))
    throw failure(422,'上传分片清单不完整')
  return parts.map(part=>({PartNumber:part.number,ETag:part.etag}))
}
async function head(store,key,signal) {
  try {
    return await store.s3.send(new HeadObjectCommand({Bucket:store.bucket,Key:key}),{abortSignal:signal})
  } catch (error) {
    if (status(error)!==404) throw error
    return null
  }
}

async function stagedMatches(store,row,key,object,signal) {
  const size=Number(row.size)
  if (!object || object.ContentLength!==size || !object.ETag) return false
  if (!size) return fileHeaderMatches(row.name,Buffer.alloc(0))
  const length=Math.min(4096,size)
  const data=await store.s3.send(new GetObjectCommand({Bucket:store.bucket,Key:key,IfMatch:object.ETag,
    Range:'bytes=0-'+(length-1)}),{abortSignal:signal})
  if (!data.Body || data.ContentLength!==length) {
    data.Body?.destroy?.()
    return false
  }
  return fileHeaderMatches(row.name,Buffer.from(await data.Body.transformToByteArray()))
}

async function removeObject(store,key,signal) {
  await store.s3.send(new DeleteObjectCommand({Bucket:store.bucket,Key:key}),{abortSignal:signal})
}
async function abortMultipart(store,key,id,signal) {
  try {await store.s3.send(new AbortMultipartUploadCommand({Bucket:store.bucket,Key:key,UploadId:id}),{abortSignal:signal})}
  catch (error) {if (status(error)!==404) throw error}
}
async function removeStaging(store,row,signal,all=false) {
  const key=temporaryKey(row.id)
  if (row.upload_id) await abortMultipart(store,key,row.upload_id,signal)
  if (all && Number(row.size)>multipartThreshold) {
    // Creation can finish remotely while its database transaction is interrupted.
    const uploads=await store.s3.send(new ListMultipartUploadsCommand({Bucket:store.bucket,Prefix:key,MaxUploads:100}),{abortSignal:signal})
    for (const upload of uploads.Uploads??[])
      if (upload.Key===key && upload.UploadId) await abortMultipart(store,key,upload.UploadId,signal)
    if (uploads.IsTruncated) throw Error('仍有未清理的分片会话')
  }
  await removeObject(store,key,signal)
}
async function complete(pool,req,store) {
  const signal=AbortSignal.timeout(40000)
  const result=await transaction(pool,req,false,async(tx,actor)=>{
    const row=await ownedUpload(tx,actor,req.params.id)
    if (row.state==='ready') return descriptor(row)
    mayUpload(row)
    const key=temporaryKey(row.id)
    // An earlier attempt can lose its DB acknowledgement after publishing the immutable object.
    let final=await head(store,row.object_key,signal)
    if (!final) {
      let staged=await head(store,key,signal)
      if (!staged && row.upload_id) {
        const Parts=completedParts(req.body?.parts,Math.ceil(Number(row.size)/partSize))
        try {
          await store.s3.send(new CompleteMultipartUploadCommand({Bucket:store.bucket,Key:key,UploadId:row.upload_id,
            MultipartUpload:{Parts}}),{abortSignal:signal})
        } catch (error) {
          if (['EntityTooSmall','InvalidPart','InvalidPartOrder'].includes(error?.name))
            throw failure(422,'上传分片缺失或与清单不符')
          throw error
        }
        staged=await head(store,key,signal)
      }
      if (!staged) throw failure(422,'尚未收到上传文件')
      if (!await stagedMatches(store,row,key,staged,signal)) {
        await removeStaging(store,row,signal)
        await tx.query("UPDATE desk_files SET state='upload-aborted' WHERE id=$1",[row.id])
        return null
      }
      await store.s3.send(new CopyObjectCommand({Bucket:store.bucket,Key:row.object_key,
        CopySource:store.bucket+'/'+key,CopySourceIfMatch:staged.ETag,
        MetadataDirective:'REPLACE',ContentType:safeType(row.mime),CacheControl:privateCache}),{abortSignal:signal})
      final=await head(store,row.object_key,signal)
    }
    if (!await stagedMatches(store,row,row.object_key,final,signal)) {
      await removeObject(store,row.object_key,signal)
      await removeStaging(store,row,signal)
      await tx.query("UPDATE desk_files SET state='upload-aborted' WHERE id=$1",[row.id])
      return null
    }
    await removeStaging(store,row,signal)
    await tx.query("UPDATE desk_files SET state='ready' WHERE id=$1",[row.id])
    return descriptor(row)
  })
  if (!result) throw failure(422,'实际文件大小或类型与声明不一致，已清理')
  return result
}

export function registerDirectFiles(app,pool) {
  app.post(root,async(req,reply)=>{
    reply.header('cache-control',privateCache)
    const key=req.headers['idempotency-key']
    if (typeof key!=='string'||!key.length) throw failure(422,'缺少本次上传标识')
    const id=await transaction(pool,req,true,async(tx,actor)=>{
      // Local clients continue to submit the original streaming request.
      if (process.env.TEAM_LOCAL_FILES) return 'local'
      const {name,mime,size}=declaration(req.body), id=randomUUID()
      if (!process.env.S3_BUCKET) throw failure(503,'请先配置私有对象存储')
      await tx.query("INSERT INTO desk_files(id,team_id,owner_id,name,mime,size,object_key,state,upload_cleanup_at) "+
        "VALUES($1,$2,$3,$4,$5,$6,$7,'uploading',now()+$8::int*interval '1 second')",
        [id,actor.teamId,actor.id,name,mime,size,'file-'+id,lifetime])
      return id
    })
    if (id==='local') return {mode:'local'}
    const store=storeRequired()
    try {return await uploadInstructions(pool,req,id,store)}
    finally {store.s3.destroy()}
  })
  app.post(root+'/:id/complete',async(req,reply)=>{
    reply.header('cache-control',privateCache)
    const store=storeRequired()
    try {return await complete(pool,req,store)}
    finally {store.s3.destroy()}
  })
  app.post(root+'/:id/abort',async(req,reply)=>{
    const store=storeRequired()
    try {
      await transaction(pool,req,false,async(tx,actor)=>{
        const row=await ownedUpload(tx,actor,req.params.id)
        if (row.state==='ready') throw failure(409,'文件已经登记完成')
        if (row.state==='upload-aborted') return
        await removeStaging(store,row,AbortSignal.timeout(25000),true)
        await tx.query("UPDATE desk_files SET state='upload-aborted' WHERE id=$1",[row.id])
      })
      return reply.code(204).send()
    } finally {store.s3.destroy()}
  })
}

export async function collectDirectFiles(pool,teamId,now,guard,batch) {
  if (!usesDirectStorage()) return {uploads:0,packages:0,failed:0}
  const store=storeRequired(), detail={uploads:0,packages:0,failed:0}
  try {
    const {rows}=await pool.query('SELECT id FROM desk_files WHERE team_id=$1 AND upload_cleanup_at<=$2 ORDER BY upload_cleanup_at,id LIMIT $3',
      [teamId,now,batch])
    for (const {id} of rows) {
      await inTransaction(pool,async tx=>{
        await guard(tx)
        const {rows:[row]}=await tx.query('SELECT * FROM desk_files WHERE team_id=$1 AND id=$2 AND upload_cleanup_at<=$3 FOR UPDATE',
          [teamId,id,now])
        if (!row) return
        try {
          const signal=AbortSignal.timeout(15000)
          await removeStaging(store,row,signal,true)
          if (row.state!=='ready') await removeObject(store,row.object_key,signal)
        } catch {detail.failed++;return}
        await guard(tx)
        if (row.state==='ready') await tx.query('UPDATE desk_files SET upload_cleanup_at=NULL,upload_id=NULL WHERE id=$1',[id])
        else await tx.query('DELETE FROM desk_files WHERE id=$1',[id])
        detail.uploads++
      })
    }
    const {rows:packages}=await pool.query('SELECT id,object_key FROM desk_package_downloads WHERE team_id=$1 AND expires_at<=$2 '+
      'ORDER BY expires_at,id LIMIT $3',[teamId,now,batch])
    for (const {id,object_key} of packages) {
      await guard(pool)
      try {await removeObject(store,object_key,AbortSignal.timeout(15000))}
      catch {detail.failed++;continue}
      detail.packages+=await inTransaction(pool,async tx=>{
        await guard(tx)
        return (await tx.query('DELETE FROM desk_package_downloads WHERE team_id=$1 AND id=$2 AND expires_at<=$3',[teamId,id,now])).rowCount
      })
    }
    return detail
  } finally {store.s3.destroy()}
}

export async function storeTemporaryPackage(pool,actor,makingId,mode,value,signal) {
  const id=randomUUID(), key='packages/'+id, store=storeRequired()
  try {
    await pool.query('INSERT INTO desk_package_downloads(id,team_id,owner_id,making_id,mode,object_key,name,expires_at) '+
      "VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '24 hours')",[id,actor.teamId,actor.id,makingId,mode,key,value.filename])
    await store.s3.send(new PutObjectCommand({Bucket:store.bucket,Key:key,Body:value.zip,ContentType:'application/zip',
      CacheControl:privateCache}),{abortSignal:signal})
    await pool.query('UPDATE desk_package_downloads SET ready=true WHERE id=$1',[id])
    return id
  } finally {store.s3.destroy()}
}
