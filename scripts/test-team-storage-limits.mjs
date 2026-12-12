import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../service/demo.ts'
import { saveFile } from '../service/files.ts'

const root=await mkdtemp(join(tmpdir(),'desk-limit-'))
let instance
try {
  instance=await startDemo(root,0)
  const member=instance.tokens[0], peer=instance.tokens[1]
  const url=instance.app.listeningOrigin+'/v1/teams/demo/files'
  const block=Buffer.alloc(1024*1024,0x41)
  async function* blocks(extra) {
    for(let i=0;i<512;i++) yield block
    if(extra) yield Buffer.from([0x42])
  }
  function upload(extra) {
    return fetch(url+'?name=large.mp4',{method:'POST',headers:{authorization:'Bearer '+member.token,'content-type':'application/octet-stream'},body:Readable.from(blocks(extra)),duplex:'half'})
  }
  const large=await upload(false)
  const result=await large.json()
  assert.equal(large.status,200,JSON.stringify(result))
  assert.equal(result.size,512*1024*1024)
  const get=(actor,range)=>fetch(url+'/'+result.id,{headers:{authorization:'Bearer '+actor.token,range}})
  const last=await get(member,'bytes=-1')
  assert.equal(last.status,206)
  assert.equal(await last.text(),'A')
  assert.equal(last.headers.get('content-range'),'bytes 536870911-536870911/536870912')
  assert.equal((await get(peer,'bytes=0-1')).status,404)
  assert.equal((await get(member,'bytes=536870912-')).status,416)
  const rejected=await upload(true)
  assert.equal(rejected.status,413,await rejected.text())
  async function* broken(){ yield block; throw Error('test upload interrupted') }
  await assert.rejects(saveFile(instance.pool,'demo',member.id,'partial.mp4',Readable.from(broken())),/interrupted/)
  assert.equal((await instance.pool.query('SELECT count(*)::int n FROM desk_files')).rows[0].n,1)
  assert.equal((await readdir(join(root,'files'))).length,1)
  console.log('PASS HTTP: 512 MiB streamed to private disk, byte 536870912 retrieved, member isolation, range 416, 512 MiB + 1 rejected, interrupted object cleaned')
} finally {
  await instance?.stop()
  await rm(root,{recursive:true,force:true,maxRetries:3})
}
