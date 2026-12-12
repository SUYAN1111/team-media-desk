import { archiveHotBoard } from './hotspot-search.ts'
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeGateway } from '../src/team-host.js'
import { makeApp } from './app.ts'
import { demoVerifier } from './auth.ts'
import { embeddedPool, migrate } from './db.ts'
import { syncDueWecomForms } from './wecom-forms.ts'
import { formWorkerSite } from './wecom-worker-sites.ts'
import { delegatedVerifier } from './delegation.ts'

export async function startDemo(directory: string, port = 4828, options: {
  accounts?: any, gateway?: any, verify?: any, pollHotspots?: boolean, wecomForms?: any,
  members?: string[], seedHotspots?: boolean, hotCapture?: any, materialAi?: any, reviewClock?: any, todoCapacity?: any,
  hotBoards?: any, daily?: any, directionSearch?: any
} = {}) {
  const root = resolve(directory)
  await mkdir(root, { recursive: true })
  if (!process.env.TEAM_MEDIA_SECRET_KEY) {
    const keyFile = join(root, 'connection.key')
    try {
      await writeFile(keyFile, randomBytes(32).toString('base64'), { flag:'wx', mode:0o600 })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    process.env.TEAM_MEDIA_SECRET_KEY = (await readFile(keyFile,'utf8')).trim()
  }
  process.env.TEAM_LOCAL_FILES = join(root, 'files')
  const pool = await embeddedPool(join(root, 'postgres'))
  await migrate(pool)
  const auth = demoVerifier(options.members?.length ? options.members : ['测试成员甲', '测试成员乙', '管理员'], 'demo')
  await pool.query("INSERT INTO teams(id,name) VALUES ('demo','演示团队') ON CONFLICT DO NOTHING")
  for (const { id } of auth.tokens)
    await pool.query(
      "INSERT INTO team_members(team_id,user_id,role) VALUES ('demo',$1,$2) ON CONFLICT DO NOTHING",
      [id, id === '管理员' ? 'admin' : 'member']
    )
  if (options.seedHotspots) {
    await pool.query("INSERT INTO desk_hot_directions(team_id,owner_id,id,key,label) VALUES ('demo','','demo-ppt','中文 ppt 排版','中文 PPT 排版') ON CONFLICT DO NOTHING")
    await archiveHotBoard(pool, 'github-day', [{
      id: 'discovery-demo-slides', provider: '本地演示', source: '本地演示',
      title: '本地演示｜中文 PPT 排版案例',
      summary: '一份用于离线试用的样例。封面标题先给结论，下一页再解释依据。可从灵感把这条做法整理成经验素材。'
    }], new Date())
  }
  const verify = options.verify ? options.verify(auth.verify) : auth.verify
  const daily=options.pollHotspots===true||options.hotBoards?.fetchBoard?options.daily:{
    refreshBoards:async keys=>Object.fromEntries(keys.map(key=>[key,'not-due'])),...options.daily
  }
  const app = await makeApp(pool, verify, { accounts: options.accounts, wecomForms: options.wecomForms,
    hotCapture: options.hotCapture, materialAi: options.materialAi, reviewClock:options.reviewClock,
    todoCapacity:options.todoCapacity, hotBoards:options.hotBoards, daily, directionSearch:options.directionSearch })
  const serviceUrl = await app.listen({ port: 0, host: '127.0.0.1' })
  let origin = 'http://127.0.0.1:' + port
  const bridge = makeGateway({ ...options.gateway, serviceUrl, admit: () => 'demo', origin: () => origin })
  const html =
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>团队社媒工作台</title><body style="margin:0"><div id="app"></div><script src="/demo.js"></script></body></html>'
  const server = http.createServer(async (req, res) => {
    if (req.headers.host !== new URL(origin).host) {
      res.writeHead(403).end()
      return
    }
    if (req.url?.startsWith('/team-media-desk/')) return bridge.handler(req, res)
    if (req.url === '/' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html)
      return
    }
    if (req.url === '/demo.js' && req.method === 'GET') {
      try {
        const js = await readFile(new URL('../dist/demo.js', import.meta.url))
        res.writeHead(200, { 'content-type': 'application/javascript' }).end(js)
      } catch {
        res.writeHead(503).end('npm run build')
      }
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((ok, fail) => {
    server.once('error', fail)
    server.listen(port, '127.0.0.1', ok)
  })
  origin = 'http://127.0.0.1:' + server.address().port
  let closing = false
  const local = formWorkerSite(pool)
  const verifyActor = delegatedVerifier(pool,verify)
  let formTask: Promise<unknown> | undefined
  function pullForms() {
    if (closing || formTask) return
    formTask = syncDueWecomForms(pool,{verifyActor,canRunTeam:local.canRunTeam,...options.wecomForms})
      .catch(() => console.error('企微表单同步暂未完成'))
      .finally(() => { formTask = undefined })
  }
  pullForms()
  const formTimer = setInterval(pullForms, 30000)
  return {
    origin,
    tokens: auth.tokens,
    app,
    pool,
    async stop() {
      closing = true
      clearInterval(formTimer)
      await formTask
      bridge.close()
      await new Promise<void>((ok) => server.close(() => ok()))
      await app.close()
      await pool.end()
    }
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const instance = await startDemo(
    process.env.TEAM_DEMO_DIR || '.team-demo',
    Number(process.env.DEMO_PORT || 4828), {
      pollHotspots: process.env.TEAM_DEMO_HOTSPOTS !== '0',
      seedHotspots: process.env.TEAM_DEMO_SEED === '1',
      members: process.env.TEAM_DEMO_MEMBERS?.split(',').map(value => value.trim()).filter(Boolean)
    }
  )
  console.log('仅本机演示，操作留在本地。打开 ' + instance.origin + ' 后，使用对应成员的临时登录码。')
  for (const { id, token } of instance.tokens) console.log(id + '  ' + token)
  const stop = async () => {
    await instance.stop()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}
