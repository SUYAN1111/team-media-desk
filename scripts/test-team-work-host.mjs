// Install a candidate built from this checkout into an isolated, signed-out Work profile.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { join, dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'
import { chromium } from 'playwright-core'

const executable=process.env.TEAM_TEST_WORK_EXE || ''
const profile='desk-web'
const cli=join(dirname(executable),'resources','app.asar','dsh','node_modules','@ipollo','desktop-host','lib','cli.js')
assert.ok(existsSync(executable),'请设置 TEAM_TEST_WORK_EXE 为真实 iPolloWork 可执行文件路径')
const port=await new Promise((resolve,reject)=>{
  const server=createServer();server.on('error',reject)
  server.listen(0,'127.0.0.1',()=>{const selected=server.address().port;server.close(()=>resolve(selected))})
})
const origin='http://127.0.0.1:'+port
const teamRoot=await mkdtemp(join(tmpdir(),'work-official-plugin-test-'))
const home=join(teamRoot,'home')
const serviceAddress='https://team-media-desk.test'
const preload=join(teamRoot,'qa-service-address.cjs')
async function installCandidate() {
  const profileDir=join(home,'profiles',profile)
  const installation=join(profileDir,'node_modules','team-media-desk')
  await mkdir(installation,{recursive:true})
  const npm=process.env.npm_execpath || join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js')
  const opts={encoding:'utf8',maxBuffer:16*1024*1024,windowsHide:true,env:{...process.env,npm_config_cache:join(teamRoot,'pack-cache')}}
  let archive = process.env.TEAM_TEST_PLUGIN_TGZ
  if (!archive) {
    execFileSync(process.execPath,[npm,'run','build'],opts)
    const packed=JSON.parse(execFileSync(process.execPath,[npm,'pack','--ignore-scripts','--json','--pack-destination',teamRoot],opts))
    archive = join(teamRoot,packed[0].filename)
  }
  execFileSync('tar',['-xf',archive,'-C',installation,'--strip-components=1'],{windowsHide:true})
  const installed=JSON.parse(await readFile(join(installation,'package.json'),'utf8'))
  const expected=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'))
  assert.deepEqual([installed.name,installed.version],['team-media-desk',expected.version])
  await writeFile(join(profileDir,'package.json'),JSON.stringify({
    name:'test-team-work-install',private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','team-media-desk']}}
  }))
  await writeFile(join(profileDir,'cordis.yml'),'[]\n')
  await writeFile(join(profileDir,'cordis.patch.yml'),JSON.stringify([
    {id:'ui-settings-general',config:{welcomeNoticeVersion:'2026-09-28.1'}}
  ]))
}
let browser,backend,ctx
async function run(number) {
  const proc=spawn(executable,['--expose-internals','--require',preload,cli,'--profile',profile,'--no-open','--host','127.0.0.1','--port',String(port)],{
    cwd:home,env:{...process.env,DSH_HOME:home,DSH_DESKTOP_USER_DATA_DIR:join(home,'desktop'),ELECTRON_RUN_AS_NODE:'1',
      TEAM_MEDIA_WORK_TOKEN:'',
      TEAM_MEDIA_SERVICE_URL:'http://127.0.0.1:'+backend.app.server.address().port},
    windowsHide:true,stdio:['ignore','pipe','pipe']
  })
  let output='',exit,spawnError
  // Host boot output can contain ephemeral browser admission secrets. Keep it in memory only.
  for(const stream of [proc.stdout,proc.stderr])stream.on('data',chunk=>{output=(output+chunk).slice(-128000)})
  proc.on('error',err=>{spawnError=err});proc.on('exit',code=>{exit=code})
  let phase='宿主启动',page
  try {
    let ready=false,status=0
    for(let i=0;i<150;i++){
      if(spawnError || exit!==undefined)throw new Error('Work 宿主启动失败，退出码 '+exit)
      try {status=(await fetch(origin,{signal:AbortSignal.timeout(1500)})).status;if(status>0){ready=true;break}}catch{}
      await delay(400)
    }
    assert.ok(ready,'Work 宿主未在回环端口就绪；进程输出特征 '+['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND','EADDRINUSE','ENOENT','EPERM','failed','error','watch','fatal','listening'].filter(tag=>output.includes(tag)).join(' / ')+' 字符数 '+output.length)
    // The listener opens before all Cordis plugins finish loading. The official
    // authentication provider announces the browser launch URL only after that point.
    for(let i=0;i<(number==='首次'?150:20) && !/[?&]token=/.test(output);i++)await delay(300)
    const urls=(output.match(/https?:\/\/[^\s\x1b\]"']+/g)||[]).flatMap(s=>{
      try {const u=new URL(s);return u.origin===origin?[u.href]:[]}catch{return []}
    }).sort((a,b)=>b.length-a.length)
    console.log('Work '+number+' 已启动；宿主提供本地浏览器入口 '+urls.length+' 个，根地址状态 '+status)
    page=await ctx.newPage()
    phase='官方本机浏览器入口'
    try {await page.goto(urls[0]||origin,{waitUntil:'domcontentloaded',timeout:20000})}
    catch {throw new Error('浏览器未能打开 Work 提供的本地入口')}
    phase='官方已认证浏览器的同源网关'
    const walk=await page.evaluate(async token=>{
      const base='/team-media-desk'+(await (await fetch('/team-media-desk/workspace')).json()).scope
      const initial=await fetch(base+'/api/v1/me')
      const connection=await fetch(base+'/connect',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token})})
      const list=await fetch(base+'/api/v1/teams/demo/ideas')
      return {initial:initial.status,connected:connection.status,read:list.status}
    },backend.tokens.find(p=>p.id==='测试成员乙').token)
    console.log('Work '+number+'，未登录身份查询 '+walk.initial+'，提交有效团队票据 '+walk.connected+'，读取团队灵感 '+walk.read)
    assert.deepEqual(walk,{initial:401,connected:401,read:401})
    let tab
    phase='侧栏插件与首次引导'
    for(let i=0;i<40;i++){
      for(const locator of [page.getByRole('button',{name:'团队社媒工作台',exact:true}),page.getByText('团队社媒工作台',{exact:true}),page.locator('[title="团队社媒工作台"]')]){
        if(await locator.first().isVisible()){tab=locator.first();break}
      }
      if(tab)break
      await delay(250)
    }
    if(!tab){
      // Only report known labels, never the page, its URL parameters, or host log contents.
      const text=await page.locator('body').innerText()
      const labels=['Work','DeepSeek','Sign in','Connect','连接','连接码','Login','登录','配对','插件','工作区','连接到','配置','服务','未找到'].filter(k=>text.includes(k))
      console.log('宿主页面可见特征 '+labels.join(' / '))
      const endpoint=await page.request.get(origin+'/team-media-desk/api/v1/me')
      const message=await endpoint.json().catch(()=>({}))
      console.log('工作台网关 HTTP '+endpoint.status()+'；身份门槛 '+(['Work 连接未获准','需要先连接','请先连接工作台'].find(v=>(message.error||'').includes(v)) || '待验证'))
      throw Error('未找到可点击的团队社媒工作台面板')
    }
    const ticketInput=page.getByLabel('访问票据')
    for(let pass=0;pass<12;pass++){
      if(await ticketInput.isVisible())break
      if(await page.getByText(/你的项目和文件保存在本地/).first().isVisible()){
        const dismiss=page.getByRole('button',{name:'关闭',exact:true}).last()
        if(await dismiss.isVisible()){await dismiss.click(); await delay(250);continue}
      }
      const choice=page.getByRole('button',{name:/^(继续|下一步|跳过|暂时跳过|稍后配置|完成|开始使用)$/}).first()
      if(await choice.isVisible()){
        const ui=await page.locator('body').innerText()
        if(/用户协议|服务条款|隐私政策/.test(ui.slice(-1600)))throw Error('官方宿主要求手动处理协议')
        await choice.click()
        await delay(300)
        continue
      }
      const panelButton=page.getByRole('button',{name:'团队社媒工作台',exact:true})
      try {await (await panelButton.isVisible()?panelButton:tab).click({timeout:1200});await ticketInput.waitFor({timeout:1500})}catch{}
    }
    if(!(await page.getByLabel('访问票据').isVisible())){
      const controls=await page.getByRole('button').allTextContents()
      const current=(await page.locator('body').innerText()).slice(-370).replace(/[^\p{Script=Han}]/gu,' ')
      console.log('当前可用中文按钮 '+controls.map(v=>v.replace(/[^\p{Script=Han}]/gu,'').slice(0,18)).filter(Boolean).slice(-14).join(' / ')+'；'+current)
    }
    phase='工作台鉴权页面'
    await page.getByLabel('访问票据').waitFor({timeout:10000})
    const response=await page.evaluate(async()=>{
      const result=await fetch('/team-media-desk'+(await (await fetch('/team-media-desk/workspace')).json()).scope+'/api/v1/me',{credentials:'same-origin',cache:'no-store'})
      const body=await result.json().catch(()=>({}))
      return {status:result.status,reason:['请先连接工作台','请求来源不匹配','Work 连接未获准'].find(reason=>reason===body.error) || '其他'}
    })
    console.log('工作台网关 HTTP '+response.status+'（'+response.reason+'）')
    assert.ok(response.status===401 && response.reason==='请先连接工作台','工作台网关鉴权未按预期返回')
    phase='面板提示先登录当前成员的 Work 账号'
    try {
      phase='在当前面板填写临时个人票据'
      await page.getByLabel('访问票据').fill(backend.tokens.find(person=>person.id==='测试成员乙').token)
      phase='点击当前面板的连接按钮并收到回应'
      const submit=page.locator('form').getByRole('button',{name:'连接',exact:true})
      for(let pass=0;pass<15;pass++) {
        const welcome=page.getByRole('dialog').filter({hasText:'你的项目和文件保存在本地'})
        if(await welcome.isVisible()) {
          const dismiss=welcome.getByRole('button',{name:'关闭',exact:true})
          if(await dismiss.isVisible()){await dismiss.click();continue}
        }
        if(await submit.click({trial:true,timeout:700}).then(()=>true,()=>false))break
      }
      const [submitted]=await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST' && new URL(r.url()).pathname.endsWith('/connect')),
        submit.click({timeout:1500})
      ])
      phase='检查面板登录错误回执 HTTP '+submitted.status()
      assert.equal(submitted.status(),401)
      assert.equal((await submitted.json()).error,'请先登录 iPolloWork，再连接本人的团队工作台')
    } catch (error) {
      const diag=String(error.message || '').split('\n').filter(s=>/intercepts pointer events|not visible|not enabled|strict mode|Timeout|Expected|received|detached/.test(s)).map(s=>s.replace(/[?&]token=[^\s"']+/g,'[redacted]')).slice(-4)
      console.log('Work 面板诊断',diag)
      throw Error('无法在已安装插件中提交本地演示成员票据')
    }
    phase='等待当前面板显示登录提示'
    await page.getByText('请先登录 iPolloWork，再连接本人的团队工作台',{exact:true}).first().waitFor({timeout:8000})
    assert.equal(await page.getByText('官方宿主验收样本',{exact:true}).count(),0)
    console.log('PASS Work '+number+' 可打开本次候选包的面板，未登录 Work 的访客无法持团队票据冒认成员')
    phase='团队服务地址检查与跨重启保存'
    await page.locator('summary').filter({hasText:'团队服务地址'}).click()
    const address=page.getByLabel('团队服务 HTTPS 地址')
    if (number==='首次') {
      await address.fill(serviceAddress)
      const [saved]=await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST' && new URL(r.url()).pathname==='/team-media-desk/service-address'),
        page.getByRole('button',{name:'检查并保存',exact:true}).click()
      ])
      assert.equal(saved.status(),200)
      assert.deepEqual(await saved.json(),{url:serviceAddress,changed:true})
      await page.getByLabel('访问票据').waitFor()
    }
    const stored=await page.evaluate(async()=>await (await fetch('/team-media-desk'+(await (await fetch('/team-media-desk/workspace')).json()).scope+'/service-address')).json())
    assert.equal(stored.url,serviceAddress)
    if (number==='重开') assert.equal(await address.inputValue(),serviceAddress)
    console.log('PASS Work '+number+' 的团队服务地址在独立宿主配置保存；测试域名仅映射到回环服务')
  } catch {
    if(page) console.log('面板提示',await page.locator('[role="alert"], [role="dialog"], .tm-welcome p').allInnerTexts()
      .then(rows=>rows.map(row=>row.replace(/[^\p{Script=Han} ]/gu,'').slice(0,100))).catch(()=>[]))
    // In particular Playwright navigation errors may embed the one-time host launch URL.
    throw new Error('Work '+number+'验收失败，步骤为'+phase)
  } finally {
    await page?.close()
    if(proc.pid && proc.exitCode===null){
      const finished=once(proc,'exit')
      if(process.platform==='win32'){
        const killed=await new Promise(ok=>{const kill=spawn('taskkill.exe',['/PID',String(proc.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});kill.on('error',()=>ok(false));kill.on('exit',code=>ok(code===0))})
        if(!killed && proc.exitCode===null)proc.kill()
      }else proc.kill('SIGTERM')
      await finished
    }
    output=''
  }
}
try {
  await installCandidate()
  const { startDemo } = await import('../dist/demo-server.mjs')
  backend=await startDemo(join(teamRoot,'data'),0)
  await writeFile(preload, `const original = globalThis.fetch\nglobalThis.fetch = (input, options) => {\n  const url = new URL(input instanceof Request ? input.url : input)\n  if (url.origin === ${JSON.stringify(serviceAddress)}) return original('http://127.0.0.1:${backend.app.server.address().port}' + url.pathname + url.search, options)\n  return original(input, options)\n}\n`)
  const sample=await backend.app.inject({method:'POST',url:'/v1/teams/demo/ideas',headers:{authorization:'Bearer '+backend.tokens.find(p=>p.id==='测试成员乙').token},payload:{title:'官方宿主验收样本',body:'临时团队数据'}})
  assert.equal(sample.statusCode,200,'无法准备本机团队内容')
  browser=await chromium.launch(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH,headless:true}:{channel:process.env.BROWSER_CHANNEL||'msedge',headless:true})
  ctx=await browser.newContext({locale:'zh-CN'})
  await run('首次');await run('重开')
} finally {
  try {await browser?.close()} finally {try{await backend?.stop()} finally {await rm(teamRoot,{recursive:true,force:true,maxRetries:3})}}
}
