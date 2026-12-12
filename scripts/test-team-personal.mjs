import { strict as assert } from 'node:assert'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openPersonal } from '../src/personal-space.js'

const root = await mkdtemp(join(tmpdir(),'desk-personal-'))
let space
async function call(path, options={}) {
  return fetch(space.origin+'/v1/teams/personal'+path,{
    ...options, headers:{authorization:'Bearer '+space.token,...options.headers}
  })
}
try {
  space = await openPersonal(root)
  await assert.rejects(openPersonal(root),/占用/)
  assert.equal((await fetch(space.origin+'/v1/me')).status,403)
  assert.equal((await call('/ideas',{headers:{origin:'https://example.invalid'}})).status,403)
  const title = '只保存在个人库'
  const created = await call('/ideas',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title})})
  assert.equal(created.status,200)
  const oldToken = space.token
  const first = await space.backup()
  await space.close()
  space = await openPersonal(root)
  assert.notEqual(oldToken,space.token)
  assert.equal((await call('/ideas',{headers:{authorization:'Bearer '+oldToken}})).status,403)
  assert.ok((await (await call('/ideas')).json()).items.some(item=>item.title===title))
  await writeFile(join(root,'backups',first,'data','connection.key'),'corrupt')
  await assert.rejects(space.restore(first),/备份不完整/)
  await space.close()
  space = await openPersonal(root)
  assert.ok((await (await call('/ideas')).json()).items.some(item=>item.title===title))
  console.log('个人库：独占、来源、临时令牌、持久化与损坏备份保护通过')
} finally {
  await space?.close()
  await rm(root,{recursive:true,force:true,maxRetries:3})
}
