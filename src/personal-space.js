import { Worker } from 'node:worker_threads'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createReadStream } from 'node:fs'
import { cp, mkdir, readFile, readdir, rename, writeFile, realpath } from 'node:fs/promises'

const problem = message => Object.assign(Error(message),{status:409})
const instance = /^[a-f0-9-]{36}$/
async function inventory(root, path = '') {
  const result = {}
  for (const entry of await readdir(join(root,path), {withFileTypes:true})) {
    const name = path ? path+'/'+entry.name : entry.name
    if (entry.isDirectory()) Object.assign(result,await inventory(root,name))
    else {
      if (!entry.isFile()) throw problem('备份中存在特殊文件')
      const hash = createHash('sha256')
      for await (const block of createReadStream(join(root,name))) hash.update(block)
      result[name] = hash.digest('hex')
    }
  }
  return result
}

// One OS lock per profile, released even after a host crash. No second database writer.
async function lockDirectory(root) {
  const path = await realpath(root)
  const key = createHash('sha256').update(process.platform==='win32'?path.toLowerCase():path).digest('hex').slice(0,32)
  const lock = createServer(socket => socket.destroy())
  const address = process.platform === 'win32' ? '//./pipe/team-desk-'+key :
    process.platform === 'linux' ? '\0team-desk-'+key : join(root,'.desk.sock')
  try {
    lock.listen(address.replaceAll('/',process.platform === 'win32' ? '\\' : '/'))
    await once(lock,'listening')
    return lock
  } catch { throw problem('个人库正被占用，请关闭同一配置的其他宿主后重试') }
}

export async function openPersonal(root) {
  await mkdir(root,{recursive:true,mode:0o700})
  const lock = await lockDirectory(root)
  const pointer = join(root,'current')
  const backups = join(root,'backups')
  let worker, exited, directory
  async function stop() {
    if (!worker) return
    const w = worker
    worker = null
    try {
      w.postMessage('close')
      const result = await Promise.race([once(w,'message',{signal:AbortSignal.timeout(30000)}),exited])
      if (result[0] !== 'closed') throw problem('个人库未正常关闭，未执行备份')
    } finally { await w.terminate() }
  }
  async function close() {
    try { await stop() } finally { lock.close() }
  }
  try {
    await mkdir(backups,{recursive:true,mode:0o700})
    const active = await readFile(pointer,'utf8').catch(e=>{if(e.code!=='ENOENT')throw e;return 'data'})
    if (active!=='data' && !instance.test(active)) throw problem('个人库路径损坏，请检查 current 文件')
    directory = join(root,active)
    worker = new Worker(new URL('../dist/personal.mjs',import.meta.url), {
      workerData:{directory}, execArgv:[], env:{NODE_ENV:'production',SystemRoot:process.env.SystemRoot||''}
    })
    exited = once(worker,'exit').catch(()=>[])
    worker.on('error',error=>console.error('个人库异常',error.code||error.name))
    const [ready] = await Promise.race([once(worker,'message',{signal:AbortSignal.timeout(60000)}),exited])
    if (!ready?.token) throw problem('启动失败，请检查个人数据目录和磁盘空间')
    return {
      ...ready, close, root, directory, alive:()=>Boolean(worker && worker.threadId!==-1),
      async list() { return (await readdir(backups)).filter(x=>/^\d{13}-[a-f0-9-]{36}$/.test(x)).sort().reverse() },
      async backup() {
        await stop()
        const id = Date.now()+'-'+randomUUID()
        const stage = join(backups,'.'+id)
        await cp(directory,join(stage,'data'),{recursive:true})
        await writeFile(join(stage,'manifest.json'),JSON.stringify(await inventory(directory)))
        await rename(stage,join(backups,id))
        return id
      },
      async restore(id) {
        if (!(await this.list()).includes(id)) throw problem('请选择完整的本机备份')
        await stop()
        const next = randomUUID()
        const from = join(backups,id)
        const manifest = JSON.parse(await readFile(join(from,'manifest.json'),'utf8'))
        const target = join(root,next)
        await cp(join(from,'data'),target,{recursive:true})
        const actual = await inventory(target)
        if (!manifest['connection.key'] || !manifest['postgres/PG_VERSION'] ||
            Object.keys(actual).length!==Object.keys(manifest).length ||
            Object.keys(manifest).some(name=>manifest[name]!==actual[name]))
          throw problem('备份不完整，已保留原库')
        // Switch only after checking the complete copy. The old directory is never overwritten.
        await writeFile(pointer+'.tmp',next)
        await rename(pointer+'.tmp',pointer)
      }
    }
  } catch(error) {
    if (worker) await worker.terminate()
    lock.close()
    throw error
  }
}
