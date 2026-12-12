// Exercise the installed Work session UI, production tool registry and team backend.
// The installed Work account service uses a loopback issuer and model. Pass
// --panel-first to verify first connection through the panel in a fresh profile.
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { verifyWorkUser } from '../service/work.ts'
import { startTestIssuer } from './test-team-work-issuer-fixture.mjs'
import { fullCard } from './material-fixtures.mjs'
import { dismissInitialTodos } from './team-browser-fixture.mjs'

const exe = process.env.TEAM_TEST_WORK_EXE || ''
const qa = resolve('.qa')
await mkdir(qa, { recursive: true })
const root = await mkdtemp(join(qa, 'native-chat-'))
const home = join(root, 'home'), profile = join(home, 'profiles', 'desk-web')
const installation = join(profile, 'node_modules', 'team-media-desk')
const user = '测试成员甲', idea = '周五采访夜班司机'
const photoIdea = '夜班采访海报'
const modelName = 'desk-chat-qa'
const idleBenchmark=process.argv.includes('--idle-benchmark')
const idleSmoke=process.argv.includes('--idle-wake')
const panelFirst = idleBenchmark || idleSmoke || process.argv.includes('--panel-first')
let idleTaskCalls=0, returnFromIdle=false
let backend, proc, browser, mock, issuer, hostLog = '', page, phase = 'Preparing Work'
let presentedTool = false, requestedAction = false, receivedResult = false
let creationTarget, creationReady = false
let photoRound = false, listedPhoto, photoSaved = false
let signingIn = false
let skillName, skillAdvertised=false, skillLoaded=false
const skillText='团队 Skill 验收原文盖章'
const listen = server => new Promise((ok, fail) => {
  server.once('error', fail)
  server.listen(0, '127.0.0.1', () => ok(server.address().port))
})
async function until(check, message, limit = 45000) {
  const end = Date.now() + limit
  do {
    if (await check()) return
    if (proc && proc.exitCode !== null) throw Error('Work exited with code ' + proc.exitCode)
    await delay(250)
  } while (Date.now() < end)
  throw Error(message)
}
function reply(req, res) {
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: modelName }] }))
      return
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    const tool = payload.tools?.find(item => item.function?.name === 'team_media_action')
    const messages = payload.messages || []
    const last = messages.findLast(message => message.role === 'tool' || message.role === 'user')
    presentedTool ||= Boolean(tool)
    const userText = messages.filter(message => message.role === 'user').map(message => JSON.stringify(message.content)).join('\n')
    const recentUser=messages.findLast(message=>message.role==='user')
    if (skillName && JSON.stringify(recentUser?.content??'').includes('验证团队 Skill')) {
      const serialized=JSON.stringify(messages)
      skillAdvertised ||= serialized.includes(skillName)
      skillLoaded ||= serialized.includes(skillText)
      const loader=payload.tools?.find(item=>item.function?.name==='skill')
      res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'})
      const send=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({
        id:'qa-skill',object:'chat.completion.chunk',model:modelName,choices:[{index:0,delta,finish_reason}]
      })+'\n\n')
      send({role:'assistant'})
      if (skillAdvertised && loader && !skillLoaded) {
        send({tool_calls:[{index:0,id:'call_team_skill',type:'function',function:{
          name:loader.function.name,arguments:JSON.stringify({name:skillName})
        }}]})
        send({},'tool_calls')
      } else {
        send({content:skillLoaded?'已读取团队 Skill。':'暂未看到团队 Skill。'})
        send({},'stop')
      }
      res.end('data: [DONE]\n\n')
      return
    }
    const prefill = Boolean(creationTarget && userText.includes('预填创作需求'))
    const context = userText.match(/上下文编号 ([A-Za-z0-9_-]+)/)?.[1]
    const photo = photoRound && userText.includes(photoIdea)
    const listed = photo && messages.find(message => message.role === 'tool' && message.tool_call_id === 'call_photo_list')
    if (listed) listedPhoto = JSON.stringify(listed.content).match(/\bimage-\d+-\d+\b/)?.[0]
    const callId = signingIn ? 'call_connect' : photo ? (listed ? 'call_photo_card' : 'call_photo_list') : prefill ? 'call_prefill' : context ? 'call_passage' : 'call_desk'
    const result = (!photo && last?.role === 'tool') || messages.some(message => message.role === 'tool' && message.tool_call_id === callId)
    const makeCall = tool && !result && (signingIn || (photo ? (!listed || listedPhoto) : (prefill || context || userText.includes(idea))))
    if (photo && messages.some(message => message.tool_call_id === 'call_photo_card' && JSON.stringify(message.content).includes(photoIdea))) photoSaved = true
    if (makeCall) requestedAction = true
    if (result && messages.some(message => message.role === 'tool' && JSON.stringify(message.content).includes(idea))) receivedResult = true
    if (prefill && messages.some(message => message.tool_call_id === 'call_prefill' && JSON.stringify(message.content).includes('已为你填好'))) creationReady = true
    const isT3=panelFirst && (idleBenchmark||idleSmoke) &&
      messages.some(message=>message.role==='system' && JSON.stringify(message.content).includes('{format,alternatives[],known:'))
    if (isT3) idleTaskCalls++
    const content = isT3 ? JSON.stringify({format:'copy',alternatives:[],known:{},missing:[]}) : signingIn && result ? '已完成工作台连接。' : prefill && result ? '已准备创作入口。' : result ? '已保存采访灵感。' : '采访灵感'
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'qa-' + modelName, object: 'chat.completion.chunk', created: 1, model: modelName,
      choices: [{ index: 0, delta, finish_reason }]
    }) + '\n\n')
    send({ role: 'assistant' })
    if (makeCall) {
      const action = signingIn ? {action:'connect_work'} : photo && !listed ? { action:'list_chat_attachments' }
        : photo ? { action:'create_idea',input:{title:photoIdea,body:'留存同事上传的海报',chatAttachmentIds:[listedPhoto]} }
        : prefill ? { action:'open_creation', input:creationTarget }
        : context ? { contextId:context, action:'replace_selection', input:{ replacement:'车站' } }
        : { action:'create_idea', input:{ title:idea, body:'记录采访安排' } }
      send({ tool_calls: [{ index: 0, id: callId, type: 'function', function: {
        name: tool.function.name, arguments: JSON.stringify(action)
      } }] })
      send({}, 'tool_calls')
    } else {
      send({ content })
      send({}, 'stop')
    }
    res.end('data: [DONE]\n\n')
  })
}
try {
  const project = join(root, 'work')
  await Promise.all([installation, project, join(home, 'storages')].map(path => mkdir(path, { recursive: true })))
  const npm = process.env.npm_execpath || join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  let archive = process.env.TEAM_TEST_PLUGIN_TGZ
  if (!archive) {
    const packed = JSON.parse(execFileSync(process.execPath, [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', root], {
      encoding:'utf8',env:{...process.env,npm_config_cache:join(root,'pack-cache')}
    }))
    archive = join(root, packed[0].filename)
  }
  execFileSync('tar', ['-xf', archive, '-C', installation, '--strip-components=1'])
  const installed=JSON.parse(await readFile(join(installation,'package.json'),'utf8'))
  const expected=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'))
  assert.deepEqual([installed.name,installed.version],['team-media-desk',expected.version])
  const { startDemo } = await import('../dist/demo-server.mjs')
  issuer = await startTestIssuer(profile, user)
  const verify = verifyWorkUser()
  backend = await startDemo(join(root, 'data'), 0, { verify: demo => candidate => candidate.startsWith('ipd_') ? verify(candidate) : demo(candidate) })
  const token = backend.tokens.find(person => person.id === user).token
  mock = createServer(reply)
  const modelPort = await listen(mock)
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'desk-native-chat-qa', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'team-media-desk'] } }
  }))
  await writeFile(join(profile, 'cordis.yml'), '[]\n')
  const probePlugin = join(profile, 'qa-services.mjs')
  await writeFile(probePlugin, `export function apply(ctx) {
    const names = ['webServer','connection','connection.authentication','credentials','pluginManager','profileContext','workspaceRegistry','sessionQuery','sessionPersistence','systemPrompt','tools','fs','ipolloServices']
    const timer = setTimeout(() => console.log('QA-MISSING=' + names.filter(name => !ctx.get(name)).join(',')), 4000)
    ctx.effect(() => () => clearTimeout(timer))
  }`)
  const overlay = [
    { id: 'ipollowork-suite', disabled:true },
    { insert:[{id:'qa-official-account', name:join(dirname(exe),'resources','app.asar','dsh','node_modules','@ipollo','dsh-suite','lib','host','index.js').replaceAll('\\','/'), config:{
      account:true, accountOrigin:issuer.issuer, cloudRuntimeTokenEnv:'QA_WORK_LOGIN', enterpriseUsageReporting:false
    }}, {id:'qa-service-check',name:probePlugin.replaceAll('\\','/')}] },
    { id: 'ui-settings-general', config: { welcomeNoticeVersion: '2026-09-28.1' } },
    { id: 'agent-default-model', config: { provider: 'desk-qa', model: modelName } },
    { id: 'llm-pi-ai', config: { providers: { 'desk-qa': {
      api: 'openai-completions', baseURL: 'http://127.0.0.1:' + modelPort + '/v1', apiKeyEnv: 'TEAM_TEST_MODEL_KEY', models: [{ id: modelName, input:['text','image'] }]
    } } } }
  ]
  await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify(overlay))
  const workspaceId = randomUUID(), now = new Date().toISOString()
  await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [workspaceId], defaultWorkspaceId: workspaceId, archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { [workspaceId]: { path: project, title: 'Desk QA', sessionIds: [], createdAt: now, updatedAt: now } } }
  }))
  const probe = createServer(), port = await listen(probe)
  await new Promise(ok => probe.close(ok))
  const cli = join(dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@ipollo', 'desktop-host', 'lib', 'cli.js')
  const childEnv = { ...process.env, ELECTRON_RUN_AS_NODE:'1', DSH_HOME:home, DSH_DESKTOP_USER_DATA_DIR:join(root,'desktop'),
    TEAM_MEDIA_SERVICE_URL:'http://127.0.0.1:' + backend.app.server.address().port, TEAM_TEST_MODEL_KEY:'local-only', QA_WORK_LOGIN:issuer.login }
  for (const name of ['TEAM_MEDIA_WORK_TOKEN','WORK_TEST_ACL_TOKEN','WORK_VISITOR_ORG_VERIFIERS','WORK_VERIFY_URL']) delete childEnv[name]
  proc = spawn(exe, ['--expose-internals', '--require', issuer.preload, cli, '--profile', 'desk-web', '--no-open', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: project, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv
  })
  for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { hostLog = (hostLog + chunk).slice(-160000) })
  const origin = 'http://127.0.0.1:' + port
  let launch
  await until(() => {
    launch = hostLog.match(/https?:\/\/[^\s\x1b\]"']+/g)?.find(raw => raw.startsWith(origin + '/') && /[?&]token=/.test(raw))
    return launch
  }, 'Official host did not offer its local browser entry')
  browser = await chromium.launch(process.env.BROWSER_PATH ? { executablePath: process.env.BROWSER_PATH, headless:true } : { channel:'msedge', headless:true })
  page = await browser.newPage({ locale: 'zh-CN', serviceWorkers:'block' })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    return ['http:','https:'].includes(url.protocol) && !['127.0.0.1','localhost','[::1]'].includes(url.hostname)
      ? route.abort() : route.continue()
  })
  page.on('pageerror', error => console.error('Test browser error:', error.message.replace(/https?:\/\/\S+/g,'[address]').slice(0,260)))
  page.on('console', message => {
    if (message.type() === 'error') console.error('Browser diagnostic:', message.text().replace(/https?:\/\/\S+|[A-Za-z\d_-]{32,}/g, '[redacted]').slice(0,220))
  })
  await page.goto(launch, { waitUntil: 'domcontentloaded' })
  page.setDefaultTimeout(12000)
  phase = 'Opening a new native conversation'
  // This empty, fresh profile opens on an ordinary, newly created Work session.
  const composer = page.locator('textarea:visible, [contenteditable="true"]:visible').last()
  await composer.waitFor()
  phase = 'First sign-in using the current Work account'
  if (panelFirst) {
    await page.getByRole('button',{name:'团队社媒工作台',exact:true}).first().click()
    const button = page.getByRole('button',{name:'用当前 Work 账号连接',exact:true})
    await button.waitFor()
    assert.equal(issuer.issued,0)
    const [connection] = await Promise.all([
      page.waitForResponse(r=>r.request().method()==='POST' && new URL(r.url()).pathname==='/team-media-desk/work-signin'),
      dismissInitialTodos(page,()=>button.click())
    ])
    assert.equal(connection.status(),200)
    const me = await connection.json()
    assert.equal(me.id,user)
    assert.doesNotMatch(JSON.stringify(me),/ipd_/)
    await page.getByRole('navigation',{name:'工作台导航'}).waitFor()
    if (idleBenchmark || idleSmoke) {
      phase='Counting actual team HTTP requests while Work and its panel stay open'
      const nav=page.getByRole('navigation',{name:'工作台导航'})
      await nav.getByRole('button',{name:'素材',exact:true}).click()
      const menu=page.locator('.tm-context summary')
      await menu.click()
      await page.locator('.tm-personal-node').getByText(new RegExp(modelName)).first().waitFor()
      await menu.click()
      const history=[]
      const onRequest=req=>history.push({time:performance.now(),path:req.url?.split('?')[0]??''})
      backend.app.server.prependListener('request',onRequest)
      const started=performance.now()
      const count=(from,to,claim)=>history.filter(item=>item.time>=started+from && item.time<started+to &&
        (!claim || item.path.endsWith('/personal-ai/claim'))).length
      const duration=idleBenchmark?1800000:195000, actionAt=idleBenchmark?900000:185000
      console.log('Work idle measurement started',JSON.stringify({variant:process.env.TEAM_IDLE_VARIANT||'candidate',duration,actionAt}))
      await delay(Math.max(0,actionAt-(performance.now()-started)))
      const quietClaims=count(actionAt-5000,actionAt,true)
      if (!process.env.TEAM_IDLE_VARIANT || process.env.TEAM_IDLE_VARIANT==='candidate')
        assert.equal(quietClaims,0,'空闲末尾五秒内没有 claim')
      await nav.getByRole('button',{name:'一键创作',exact:true}).click()
      await page.locator('.tm-library').getByRole('button',{name:'AI 帮我做',exact:true}).click()
      const form=page.getByRole('dialog',{name:'一键创作',exact:true})
      await form.getByLabel('成品名称').fill('L12 休眠唤醒验收')
      await form.getByLabel('创作需求').fill('写一篇文案，介绍团队书会今天的讨论')
      await form.getByRole('button',{name:'分析创作需求',exact:true}).click()
      await form.getByRole('group',{name:'需求卡'}).waitFor({timeout:25000})
      assert.equal(await form.getByLabel('创作类型').inputValue(),'copy')
      assert.equal(idleTaskCalls,1)
      await delay(Math.max(0,duration-(performance.now()-started)))
      const result={variant:process.env.TEAM_IDLE_VARIANT||'candidate',durationSeconds:duration/1000,
        requests:count(0,duration),claims:count(0,duration,true),beforeAction:count(0,actionAt),
        afterAction:count(actionAt,duration),quietClaims,tailRequests:count(duration-5000,duration),t3:idleTaskCalls}
      if (idleBenchmark && result.variant==='candidate') assert.equal(result.tailRequests,0)
      console.log('L12_WORK_COUNTS '+JSON.stringify(result))
      backend.app.server.removeListener('request',onRequest)
      returnFromIdle=true
    }
    if (!returnFromIdle) {
      phase = 'Returning from the connected panel to its Work conversation'
    await page.getByText('新会话',{exact:true}).last().click()
      await composer.waitFor()
    }
  } else {
    signingIn = true
    await composer.fill('用当前 Work 账号连接社媒工作台')
    await composer.press('Enter')
    await page.getByText('已完成工作台连接。', {exact:true}).first().waitFor()
    signingIn = false
  }
  if (!returnFromIdle) {
  assert.equal(issuer.issued, 1)
  assert.ok(issuer.checked > 0)
  console.log('PASS First-use ' + (panelFirst ? 'panel connection button' : 'native Work chat consent') +
    ' obtained an app-specific credential and verified the member and published plugin')
  phase = 'Sending a Work message'
  await composer.fill('请在团队社媒工作台记一条灵感：' + idea)
  await composer.press('Enter')
  const listIdeas = async () => {
    const response = await backend.app.inject({ url:'/v1/teams/demo/ideas', headers:{ authorization:'Bearer ' + token } })
    return response.json().items || []
  }
  phase = 'Waiting for a saved idea'
  await until(async () => (await listIdeas()).some(row => row.title === idea && row.authorId === user), 'Native chat did not persist the idea')
  await until(() => receivedResult, 'The native model did not receive the saved idea')
  assert.ok(presentedTool && requestedAction)
  phase = 'Uploading an image using the real Work chat composer'
  await page.getByText('已保存采访灵感。',{exact:true}).first().waitFor()
  photoRound = true
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 32
    const drawing = canvas.getContext('2d')
    drawing.fillStyle = '#146db8'
    drawing.fillRect(0,0,32,32)
    return canvas.toDataURL('image/png').split(',')[1]
  })
  const filePicker = page.locator('input[type=file][multiple]').first()
  await filePicker.setInputFiles({name:'采访海报.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')})
  await composer.fill('请把刚上传的这张图存到团队灵感板，标题为' + photoIdea)
  await page.getByRole('button',{name:/^发送(消息)?$/}).click()
  await until(() => photoSaved, 'Work did not list the real chat image and return the saved team card')
  photoRound = false
  assert.ok(listedPhoto)
  const photoCard = (await listIdeas()).find(row=>row.title===photoIdea && row.authorId===user)
  assert.ok(photoCard)
  const headers = {authorization:'Bearer '+token}
  const photoDetail = (await backend.app.inject({url:'/v1/teams/demo/ideas/'+photoCard.id,headers})).json()
  const [file] = photoDetail.data.attachments
  const uploaded = await backend.app.inject({url:'/v1/teams/demo/files/' + encodeURIComponent(file.id || file),headers})
  assert.equal(uploaded.statusCode,200)
  assert.match(uploaded.headers['content-type'],/^image\//)
  const digest = createHash('sha256').update(uploaded.rawPayload).digest('hex')
  const canonical = await readFile(join(home,'attachments','v1','objects',digest.slice(0,2),digest))
  assert.deepEqual(uploaded.rawPayload,canonical)
  console.log('PASS Real Work image upload → list_chat_attachments → native create_idea → team attachment matches Work bytes')
  await dismissInitialTodos(page,()=>page.getByRole('button',{name:'团队社媒工作台',exact:true}).first().click())
  await page.getByText(idea, { exact:true }).first().waitFor()
  assert.equal(await page.locator('.tm-desk .md-chat, .tm-desk .md-composer, .tm-desk .md-dock').count(), 0)
  assert.equal((await listIdeas()).filter(row => row.title === idea).length, 1)
  console.log('PASS Official Work new chat → plugin tool → own team idea → rendered card' +
    (panelFirst ? ', reusing the connection established in the panel' : ', without opening the desk beforehand'))
  phase = 'Discussing a selected passage in the same Work session'
  const auth = { authorization:'Bearer ' + token }, title = '采访口播待改稿', original = '路口，路口。'
  async function author(method,path,payload) {
    const response=await backend.app.inject({method,url:'/v1/teams/demo'+path,payload,
      headers:{...auth,'idempotency-key':randomUUID()}})
    assert.equal(response.statusCode,200,response.body)
    return response.json()
  }
  const card=await author('POST','/materials',fullCard('skill',{title:'native-check',data:{card:{fields:{
    callable:'work',skillBody:'---\nname: native-check\ndescription: 团队原文检查\n---\n'+skillText
  }}}}))
  skillName='desk-native-check-'+card.id.replaceAll('-','')
  const creation=await author('POST','/makings',{title,brief:'编辑现有采访稿',format:'copy',entry:'blank'})
  const makingPath='/makings/'+creation.id
  const picked=await author('PUT',makingPath+'/materials',{version:creation.version,materials:[]})
  const draftPath='/drafts/'+creation.draftId
  await author('PATCH',draftPath,{version:picked.draftVersion,body:original})
  await page.getByRole('navigation',{name:'工作台导航'}).getByRole('button',{name:'一键创作',exact:true}).click()
  const teamMenu=page.locator('.tm-context summary')
  await teamMenu.click()
  await page.locator('.tm-personal-node').getByText(new RegExp(modelName)).first().waitFor()
  await teamMenu.click()
  await page.getByText(title, { exact:true }).first().click()
  const editor = page.getByRole('dialog', { name:'工作稿详情' })
  const body = editor.getByLabel('正文', { exact:true })
  phase = 'Selecting the second occurrence in an existing draft'
  await body.evaluate(el => { el.focus(); el.setSelectionRange(3, 5) })
  await editor.getByRole('button', { name:'在对话中讨论这篇稿' }).click()
  phase = 'Checking the contextual Work composer'
  await until(async () => {
    const current = await composer.evaluate(el => el.value ?? el.textContent).catch(()=>'')
    return current?.includes('改写当前选段')
  }, 'The selected passage did not reach the native Work composer', 15000)
  await composer.press('Enter')
  await until(async () => {
    const read = await backend.app.inject({ url:'/v1/teams/demo'+draftPath, headers:auth })
    return read.json().body === '路口，车站。'
  }, 'Work did not change only the selected occurrence')
  console.log('PASS Official Work selected the second identical passage, opened its native composer and wrote the edit to the original draft')
  phase = 'Waiting for the selected-passage response'
  await page.getByText('已保存采访灵感。',{exact:true}).last().waitFor()
  phase='Loading the new team Skill from the real Work chat'
  await composer.fill('验证团队 Skill')
  await composer.press('Enter')
  await until(()=>skillLoaded,'Real Work chat did not deliver the team Skill contents to its model')
  assert.ok(skillAdvertised)
  console.log('PASS Official Work chat advertised and loaded the versioned team Skill from its provider')
  await page.getByText('已读取团队 Skill。',{exact:true}).first().waitFor()
  phase='Opening the creation form from the real chat'
  const savedIdea=(await listIdeas()).find(row=>row.title===idea)
  creationTarget={brief:'为夜班采访写一篇简短图文',format:'post',ideaId:savedIdea.id}
  const before=(await author('GET','/makings/mine')).items.map(row=>row.id)
  await until(async () => await composer.isEditable(), 'Work composer did not become available')
  await composer.fill('请预填创作需求：'+creationTarget.brief)
  await composer.press('Enter')
  const seen=await page.waitForResponse(async res=>{
    if (!res.url().includes('/navigation?')||!res.url().includes('offer=1')||!res.ok()) return false
    return (await res.json()).teamId==='demo'
  })
  await until(()=>creationReady,'Work did not return the authorized creation offer')
  assert.equal(await page.getByRole('navigation',{name:'工作台导航'}).count(),0)
  const params=Object.fromEntries(new URL(seen.url()).searchParams)
  const consume=(teamId,sessionId,workspace=params.workspaceId)=>page.evaluate(async args=>{
    const res=await fetch('/team-media-desk/navigation?'+new URLSearchParams(args))
    return {status:res.status,value:await res.json()}
  },{teamId,sessionId,workspaceId:workspace})
  for (const [teamId,sessionId,workspace] of [
    ['different-team',params.sessionId,params.workspaceId],
    ['demo',randomUUID(),params.workspaceId],
    ['demo',params.sessionId,randomUUID()]
  ]) assert.deepEqual(await consume(teamId,sessionId,workspace),{status:200,value:{navigation:null}})
  await page.getByRole('button',{name:'已为你填好，点此打开团队社媒工作台',exact:true}).click()
  const studio=page.getByRole('dialog',{name:'一键创作',exact:true})
  await studio.waitFor()
  assert.equal(await studio.getByRole('heading').innerText(),'AI 帮我做')
  assert.equal(await studio.getByLabel('创作需求').inputValue(),creationTarget.brief)
  assert.equal(await studio.getByLabel('成品名称').inputValue(),savedIdea.title)
  assert.equal(await studio.getByLabel('创作类型').inputValue(),'post')
  assert.deepEqual(await consume('demo',params.sessionId),{status:200,value:{navigation:null}})
  assert.deepEqual((await author('GET','/makings/mine')).items.map(row=>row.id),before)
  page.once('dialog',dialog=>dialog.accept())
  await studio.getByRole('button',{name:'关闭',exact:true}).click()
  await studio.waitFor({state:'hidden'})
  console.log('PASS Work 聊天点击真实预填按钮，团队、工作区和会话隔离，需求、成品类型及灵感正确，预填只消费一次且未创建成品')
  phase = 'Checking plugin access withdrawn while organization membership stays active'
  const fileId = file.id || file
  const readExisting = () => page.evaluate(async id => {
    const root = '/team-media-desk/api/v1/teams/demo'
    const list = await fetch(root+'/ideas')
    const attachment = await fetch(root+'/files/'+encodeURIComponent(id),{headers:{range:'bytes=0-2'}})
    await attachment.arrayBuffer()
    return {list:list.status, attachment:attachment.status}
  },fileId)
  assert.deepEqual(await readExisting(),{list:200,attachment:206})
  issuer.revokePlugin()
  assert.deepEqual(await readExisting(),{list:403,attachment:403})
  console.log('PASS Withdrawing only the plugin grant blocks the next list and private file range in the existing Work window')
  issuer.restorePlugin()
  assert.deepEqual(await readExisting(),{list:200,attachment:206})
  phase = 'Checking organization membership removal'
  issuer.revoke()
  const revoked = await page.evaluate(async () => {
    const ideas = '/team-media-desk/api/v1/teams/demo/ideas'
    const read = await fetch(ideas)
    const write = await fetch(ideas,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:'已移出成员的测试'})})
    return {read:read.status,write:write.status}
  })
  assert.deepEqual(revoked,{read:403,write:403})
  assert.ok(!(await listIdeas()).some(row=>row.title==='已移出成员的测试'))
  console.log('PASS Removing organization membership blocks the next read and write in the already connected official Work window')
  }
} catch (error) {
  // Official launch URLs contain an admission secret. Report diagnostics without URLs or host logs.
  console.error('Native chat QA', { phase, presentedTool, requestedAction, receivedResult, listedPhoto, photoSaved, accountTraffic:issuer?.observed(),
    diagnostics: ['MODULE_NOT_FOUND','ERR_MODULE_NOT_FOUND','ENOENT','invalid config','SchemaError','not registered'].filter(tag => hostLog.includes(tag)),
    services:hostLog.match(/QA-MISSING=[\w.,-]*/)?.[0],
    suite:hostLog.split('\n').filter(l => /qa-official-account|ipollowork-suite|IPW_|dsh-suite|invalid.*config|cannot resolve|failed to resolve/i.test(l)).slice(-5).map(l=>l.replace(/https?:\/\/\S+|[A-Za-z\d_-]{32,}/g,'[redacted]').slice(-200)) })
  if (page) console.error('Work UI:', await page.locator('body').innerText().then(s => s.replace(/https?:\/\/\S+|[A-Za-z\d_-]{32,}/g,'[redacted]').trim().slice(-800)).catch(()=>''), await page.locator('textarea,[contenteditable=true]').count())
  throw Error(String(error.message || error).split('\n')[0].replace(/https?:\/\/\S+/g, '[local address]'))
} finally {
  await browser?.close()
  if (proc?.pid && proc.exitCode === null) {
    const finished=once(proc,'exit')
    if (process.platform === 'win32') {
      const killed=spawnSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio:'ignore' })
      if(killed.status!==0 && proc.exitCode===null)proc.kill()
    } else proc.kill('SIGTERM')
    await finished
  }
  if (mock) await new Promise(ok => mock.close(ok))
  await backend?.stop()
  await issuer?.close()
  await rm(root, { recursive:true, force:true, maxRetries:4 })
}
