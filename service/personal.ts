// Worker 隔离服务端环境，宿主不继承数据库、附件目录或搜索密钥。
import { parentPort, workerData } from 'node:worker_threads'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { embeddedPool, migrate } from './db.ts'
import { makeApp } from './app.ts'
import { failure } from './auth.ts'
import { bootstrapTeam } from './bootstrap-team.ts'

const root = workerData.directory
const token = randomBytes(32).toString('base64url')
const keyFile = join(root,'connection.key')
await mkdir(root,{recursive:true,mode:0o700})
try {
  await writeFile(keyFile, randomBytes(32).toString('base64'), {flag:'wx',mode:0o600})
} catch (error) {
  if (error.code !== 'EEXIST') throw error
}
process.env.TEAM_MEDIA_SECRET_KEY = (await readFile(keyFile,'utf8')).trim()
if (Buffer.from(process.env.TEAM_MEDIA_SECRET_KEY,'base64').length !== 32) throw Error('个人密钥损坏')
process.env.TEAM_LOCAL_FILES = join(root,'files')
const pool = await embeddedPool(join(root,'postgres'))
await migrate(pool)
await bootstrapTeam(pool,'personal','self','个人工作空间','Asia/Shanghai')
await pool.query("UPDATE team_members SET display_name='我' WHERE team_id='personal' AND user_id='self' AND display_name IS NULL")
const app = await makeApp(pool, async candidate => {
  if (candidate !== token) throw failure(401,'请重新进入个人工作空间')
  return {id:'self',name:'我',teamIds:['personal'],membership:'personal'}
}, {daily:{refreshBoards:async keys=>Object.fromEntries(keys.map(key=>[key,'not-due']))}})
app.addHook('onRequest', async req => {
  if (req.headers.origin || req.headers.host !== new URL(origin).host ||
      req.headers.authorization !== 'Bearer '+token) throw failure(403,'只接受本机工作台请求')
})
const origin = await app.listen({port:0,host:'127.0.0.1'})
parentPort!.postMessage({origin,token})
parentPort!.once('message', async () => {
  await app.close()
  await pool.end()
  parentPort!.postMessage('closed')
  parentPort!.close()
})
