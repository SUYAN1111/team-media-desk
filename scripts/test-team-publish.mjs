import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { withTeamBrowser } from './team-browser-fixture.mjs'
import { openLegacy } from './team-legacy-browser.mjs'
import { dispatchOne } from '../service/worker.ts'
import { delegatedVerifier } from '../service/delegation.ts'
import { collectReadings } from '../service/official-collector.ts'
import { officialMetrics, readXPosts, readTelegramPosts } from '../service/official-reads.ts'
import { Api } from 'teleproto'

const realFetch = globalThis.fetch
const oldRedirect = process.env.X_REDIRECT_URI
const publicKey = 'local-team-read'
const personal = 'local-personal-publish'
const channel = {id:'-1007000777', label:'测试频道', hash:'456'}
const author = '7009'
const post = '1000777'
const image1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jpKkAAAAASUVORK5CYII=', 'base64')
const image2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const channelCalls = []
const telegramUpdates = []
const memberTelegramId = 7521
let pairingCode
let botAllowed = false, observation = 0, sentX = '', albumText = '', uploaded = 0, xTime, loseX = false, loseAlbum = false
let rejectText = true, textCalls = 0, clipBytes, sendingVideo = false, xVideoStage = '', tgVideoSent = false
const activeKeys = []
const messages = new Map([[5,{id:5}]])

const tg = {
  readXPosts,
  startTelegram:async secret => ({...secret,session:'local-admin-session'}),
  finishTelegram:async (secret,step,value) => {
    assert.equal(value, step === 'code' ? '41002' : 'two-step')
    return step === 'code' ? {step:'password',secret} : {step:'channels',secret:{...secret,channels:[channel]}}
  },
  telegramClient:async (secret,run) => {
    assert.equal(secret.session,'local-admin-session')
    return run({
      getMessages:async(peer,{ids})=>{
        assert.equal(peer.channelId.toString(),channel.id.slice(4))
        channelCalls.push(ids.map(String))
        return ids.map(id=>messages.has(id)?{...messages.get(id),views:420+observation,forwards:7+observation}:null)
      },
      async *iterDownload(media){yield media.bytes}
    }, Api)
  },
  readTelegramPosts
}
const remote = async (input,opts={}) => {
  const url = new URL(input)
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input,opts)
  const auth = new Headers(opts.headers).get('authorization')
  const path = url.pathname
  if (url.hostname === 'api.x.com') {
    if (path === '/2/oauth2/token') {
      assert.equal(opts.body.get('client_id'),'team-publish-app')
      assert.equal(opts.body.get('code'),'approved-test')
      assert.ok(opts.body.get('code_verifier'))
      return Response.json({access_token:personal, refresh_token:'local-refresh', expires_in:7200})
    }
    if (path === '/2/users/me') {
      assert.equal(auth, 'Bearer '+personal)
      return Response.json({data:{id:author,username:'test_member_b'}})
    }
    if (path.startsWith('/2/media/upload/') && sendingVideo) {
      assert.equal(auth,'Bearer '+personal)
      const part = JSON.parse(opts.body)
      if(path.endsWith('/initialize')) {
        assert.equal(part.media_type,'video/mp4'); assert.equal(part.total_bytes,clipBytes.length)
        xVideoStage='initialized'
        return Response.json({data:{id:'721',media_key:'7_721'}})
      }
      if(path.endsWith('/721/append')) {
        assert.equal(xVideoStage,'initialized');assert.deepEqual(Buffer.from(part.media,'base64'),clipBytes)
        xVideoStage='appended';return Response.json({data:{}})
      }
      assert.ok(path.endsWith('/721/finalize')); assert.equal(xVideoStage,'appended')
      xVideoStage='finalized';return Response.json({data:{id:'721',processing_info:{state:'succeeded'}}})
    }
    if (path === '/2/media/upload') {
      assert.equal(auth, 'Bearer '+personal)
      const file = JSON.parse(opts.body)
      assert.equal(file.media_category, 'tweet_image')
      assert.deepEqual(Buffer.from(file.media,'base64'),image1)
      uploaded++
      const key = '3_'+(120+uploaded)
      activeKeys.push(key)
      return Response.json({data:{id:String(120+uploaded),media_key:key}})
    }
    if (path === '/2/tweets' && opts.method === 'POST') {
      assert.equal(auth,'Bearer '+personal)
      const body = JSON.parse(opts.body)
      assert.deepEqual(body.media.media_ids, [sendingVideo?'721':String(120+uploaded)])
      if(sendingVideo) assert.equal(xVideoStage,'finalized')
      sentX = body.text
      xTime = new Date().toISOString()
      if (loseX) throw new Error('simulated response loss')
      return Response.json({data:{id:sendingVideo?'1000778':post}})
    }
    if (path.startsWith('/2/tweets/')) {
      assert.equal(auth,'Bearer '+personal)
      const id = path.split('/').at(-1)
      const key = id === '910009' ? 'wrong' : activeKeys.at(-1)
      return Response.json({data:{id,author_id:author,created_at:xTime,text:sentX,attachments:{media_keys:[key]}}})
    }
    if (path === '/2/tweets' && url.searchParams.has('ids')) {
      assert.equal(auth,'Bearer '+publicKey)
      return Response.json({data:url.searchParams.get('ids').split(',').map(id=>({
        id,author_id:author,created_at:xTime || new Date().toISOString(),
        public_metrics:Object.fromEntries(officialMetrics.x.map((metric,i)=>[metric,150+i+observation]))
      }))})
    }
  }
  if (url.hostname === 'api.telegram.org') {
    assert.match(path,/^\/bot73:local-fixture\//)
    const name = path.split('/').at(-1)
    const success = result => Response.json({ok:true,result})
    if (name === 'getMe') return success({id:73,is_bot:true,username:'team_fixture_bot'})
    if (name === 'getWebhookInfo') return success({url:'',pending_update_count:0})
    if (name === 'getUpdates') {
      const {offset = 0} = JSON.parse(opts.body)
      return success(telegramUpdates.filter(update=>update.update_id>=offset))
    }
    if (name === 'getChat') {assert.ok(['@fixture',channel.id].includes(JSON.parse(opts.body).chat_id));return success({id:Number(channel.id),title:channel.label,type:'channel'})}
    if (name === 'getChatMember') {
      const {chat_id,user_id} = JSON.parse(opts.body)
      assert.equal(String(chat_id),channel.id)
      assert.ok([73,memberTelegramId].includes(Number(user_id)))
      return success({user:{id:Number(user_id),is_bot:Number(user_id)===73},status:'administrator',can_post_messages:botAllowed})
    }
    if (name === 'sendMessage') {
      if (typeof opts.body === 'string') {
        const dm = JSON.parse(opts.body)
        assert.equal(String(dm.chat_id),String(memberTelegramId))
        pairingCode = dm.text.match(/\b\d{8}\b/)?.[0]
        assert.ok(pairingCode)
        return success({message_id:901,chat:{id:memberTelegramId,type:'private'}})
      }
      textCalls++
      assert.ok(['明确失败后重试','计划到频道'].includes(opts.body.get('text')))
      if(rejectText) return Response.json({ok:false},{status:403})
      return success({chat:{id:Number(channel.id)},date:Math.floor(Date.now()/1000),message_id:801})
    }
    if (name === 'sendVideo') {
      assert.equal(opts.body.get('chat_id'),channel.id)
      assert.equal(opts.body.get('caption'),'视频发至频道')
      assert.deepEqual(Buffer.from(await opts.body.get('video').arrayBuffer()),clipBytes)
      tgVideoSent=true
      return success({chat:{id:Number(channel.id)},date:Math.floor(Date.now()/1000),message_id:851})
    }
    if (name === 'sendMediaGroup') {
      assert.equal(opts.body.get('chat_id'),channel.id)
      const items = JSON.parse(opts.body.get('media'))
      albumText = items[0].caption
      assert.deepEqual(items,[{type:'photo',media:'attach://file0',caption:albumText},{type:'photo',media:'attach://file1'}])
      for (const [i,bytes] of [image1,image2].entries())
        assert.deepEqual(Buffer.from(await opts.body.get('file'+i).arrayBuffer()),bytes)
      const ids=loseAlbum?[301,302]:[201,202]
      for (const [i,id] of ids.entries()) messages.set(id,{id,message:i?'':albumText,
        date:Math.floor(Date.now()/1000),groupedId:BigInt(ids[0]),media:{bytes:[image1,image2][i]}})
      if (loseAlbum) throw new Error('simulated album receipt loss')
      return success(ids.map(message_id=>({message_id,chat:{id:Number(channel.id)},date:Math.floor(Date.now()/1000),media_group_id:'album300'})))
    }
  }
  throw new Error('测试拒绝未知网络请求 '+url.origin+path.replace(/bot[^/]+/,'bot'))
}

process.env.X_REDIRECT_URI = 'https://callback.invalid/v1/oauth/x/callback'
globalThis.fetch = remote
try {
  await withTeamBrowser(async ({instance,signIn,nav})=>{
    const authors = new Map(instance.tokens.map(a=>[a.id,a.token]))
    const api = async (method,path,payload,user='测试成员乙',type='application/json',expected) => {
      const res=await instance.app.inject({method,url:'/v1/teams/demo'+path,payload,headers:{
        authorization:'Bearer '+authors.get(user),...(payload?{'content-type':type}:{})
      }})
      if (expected) assert.equal(res.statusCode,expected,method+' '+path+': '+res.body)
      else assert.ok(res.statusCode<300,method+' '+path+': '+res.body)
      return res.json()
    }
    const memberB = await signIn('测试成员乙')
    const admin = await signIn('管理员')
    for (const p of [memberB,admin]) p.setDefaultTimeout(10000)
    const b=(p,name)=>p.getByRole('button',{name,exact:true})
    assert.equal(await admin.locator('nav').getByText('账号与 API',{exact:true}).count(),0)
    await openLegacy(admin,'accounts')
    await admin.getByLabel('Client ID',{exact:true}).fill('team-publish-app')
    await Promise.all([
      admin.waitForResponse(r=>r.url().endsWith('/accounts/team-x-app') && r.request().method()==='PUT' && r.ok()),
      b(admin,'保存团队 X 应用').click()
    ])
    await admin.getByLabel('团队机器人密钥').fill('73:local-fixture')
    await Promise.all([
      admin.waitForResponse(r=>r.url().endsWith('/accounts/telegram-bot') && r.request().method()==='PUT' && r.ok()),
      b(admin,'保存团队 Telegram 机器人').click()
    ])
    assert.equal(await memberB.locator('nav').getByText('账号与 API',{exact:true}).count(),0)
    await openLegacy(memberB,'accounts')
    assert.equal(await memberB.getByLabel('Client ID',{exact:true}).count(),0)
    assert.equal(await memberB.getByLabel('团队机器人密钥').count(),0)
    await memberB.context().route('https://x.com/i/oauth2/authorize**', route =>
      route.fulfill({contentType:'text/plain',body:'测试授权页'}))
    const xPage = memberB.context().waitForEvent('page')
    await b(memberB,'连接我的 X').click()
    const official = await xPage
    await official.waitForURL('https://x.com/i/oauth2/authorize**')
    const url = new URL(official.url())
    assert.equal(url.hostname,'x.com')
    assert.equal(url.searchParams.get('client_id'),'team-publish-app')
    assert.equal(url.searchParams.get('code_challenge_method'),'S256')
    const params=new URLSearchParams({state:url.searchParams.get('state'),code:'approved-test'})
    const callback=await instance.app.inject({method:'GET',url:'/v1/oauth/x/callback?'+params,headers:{accept:'text/html'}})
    assert.equal(callback.statusCode,200,callback.body)
    assert.match(callback.headers['content-type'],/text\/html/)
    await official.close()
    await b(memberB,'刷新授权状态').click()
    await memberB.getByText('X @test_member_b',{exact:true}).waitFor()
    await memberB.getByLabel('目标频道 ID 或 @频道名').fill('@fixture')
    await memberB.context().route('https://t.me/**', route =>
      route.fulfill({contentType:'text/plain',body:'测试机器人私聊'}))
    await b(memberB,'连接我的频道').click()
    await memberB.getByRole('alert').filter({hasText:'缺少频道发帖权限'}).waitFor()
    botAllowed=true
    const started=memberB.waitForResponse(r=>r.url().endsWith('/connections/telegram/start') && r.ok())
    await b(memberB,'连接我的频道').click()
    const startUrl=new URL((await (await started).json()).url)
    assert.equal(startUrl.origin,'https://t.me')
    assert.equal(startUrl.pathname,'/team_fixture_bot')
    const supplied=startUrl.searchParams.get('start')
    assert.ok(supplied)
    telegramUpdates.push({update_id:8001,message:{message_id:505,date:Math.floor(Date.now()/1000),
      text:'/start '+supplied,from:{id:memberTelegramId,is_bot:false,first_name:'测试成员乙'},
      chat:{id:memberTelegramId,type:'private'}}})
    await b(memberB,'让机器人发验证码').click()
    const codeField=memberB.getByLabel('机器人私聊的 8 位验证码')
    await codeField.waitFor()
    await codeField.fill(pairingCode)
    await b(memberB,'验证并连接').click()
    await memberB.getByText('Telegram 频道已连接',{exact:true}).waitFor()
    assert.equal(await memberB.getByRole('heading',{name:'团队数据采集'}).count(),0)
    assert.deepEqual((await api('GET','/connections',undefined,'测试成员甲')).items,[])

    await api('PUT','/dashboard/monitor-budget',{monthlyUsd:1},'管理员')
    await admin.getByLabel('应用只读 Bearer Token').fill(publicKey)
    await admin.getByLabel('真实公开样本帖号').fill('333')
    await b(admin,'验证样本并保存 X 读取连接').click()
    await admin.getByText('X 团队只读连接已验通').waitFor()
    await admin.getByLabel('Telegram 应用 api_id').fill('321')
    await admin.getByLabel('Telegram 应用 api_hash').fill('local-api-hash')
    await admin.getByLabel('专用用户手机号（含国家码）').fill('+12345678901')
    await b(admin,'发送登录验证码').click()
    await admin.getByLabel('Telegram 发来的验证码').fill('41002')
    await b(admin,'继续验证').click()
    await admin.getByLabel('Telegram 两步验证密码').fill('two-step')
    await b(admin,'继续验证').click()
    await admin.getByRole('checkbox',{name:/测试频道/}).check()
    await admin.getByLabel('该频道真实样本消息号').fill('5')
    await b(admin,'验证消息并保存监测频道').click()
    await admin.getByText('Telegram 团队采集已验通').waitFor()

    const files = []
    for(const [i,bytes] of [image1,image2].entries())
      files.push(await api('POST','/files?name=photo'+i+'.png',bytes,'测试成员乙','application/octet-stream'))
    const title='双平台实发路径测试'
    const artifact=await api('POST','/artifacts',{title,body:'成品固定文案',data:{attachments:files}})
    await admin.goto(instance.origin)
    await nav(admin,'成品')
    await admin.getByText(title,{exact:true}).first().click()
    assert.equal(await b(admin,'发布或排期').count(),0)
    await openLegacy(admin,'publish',{artifact})
    await b(admin,'发布或排期').click()
    assert.equal(await b(admin,'立即发布').isDisabled(),true)
    await b(admin,'前往账号与 API').click()
    await admin.getByRole('heading',{name:'我的 Telegram 发布连接'}).waitFor()
    const connections=(await api('GET','/connections')).items
    const verifyOnline=async token=>{
      assert.equal(token,authors.get('测试成员乙'));return {id:'测试成员乙',teamIds:['demo']}
    }
    const worker=()=>dispatchOne(instance.pool,{verifyOnline,verifyActor:delegatedVerifier(instance.pool,verifyOnline)})
    async function form(recordTitle,platform,text,indices,at,video=false) {
      const item=(await api('GET','/artifacts')).items.find(row=>row.title===recordTitle)
      await openLegacy(memberB,'publish',{artifact:await api('GET','/artifacts/'+item.id)})
      await b(memberB,'发布或排期').click()
      const f=memberB.locator('form.tm-publish')
      await f.getByLabel('发布到',{exact:true}).selectOption(connections.find(c=>c.platform===platform).id)
      await f.getByLabel('本次发送的文案').fill(text)
      for (const i of indices) await f.getByLabel('photo'+i+'.png',{exact:true}).check()
      const imgs=f.locator('figure img')
      assert.deepEqual(await imgs.evaluateAll(els=>els.map(x=>x.alt)), [...indices].sort().map(i=>'photo'+i+'.png'))
      for(const img of await imgs.all()) await img.evaluate(el=>el.decode())
      if (video) {
        await f.getByRole('checkbox').check()
        await f.locator('video').scrollIntoViewIfNeeded()
        await f.locator('video').evaluate(el=>new Promise((resolve,reject)=>{
          const timeout=setTimeout(()=>reject(new Error('未读到视频元数据 readyState='+el.readyState+' networkState='+el.networkState+' error='+el.error?.code)),8000)
          const metadata=()=>{
            clearTimeout(timeout)
            el.videoWidth===16 && el.videoHeight===16 ? resolve() : reject(new Error('视频尺寸不符'))
          }
          if(el.readyState>=1)metadata()
          else {
            el.addEventListener('loadedmetadata',metadata,{once:true})
            el.addEventListener('error',()=>reject(new Error('视频无法预览 '+el.error?.message)),{once:true})
            el.muted=true
            el.play().catch(reject)
          }
        }))
      }
      if (at) await f.locator('input[type=datetime-local]').fill(at)
      await b(f,at?'保存排期':'立即发布').click()
      await f.waitFor({state:'hidden'})
    }
    await form(title,'x','发 X 的行文',[0])
    assert.equal(await worker(),true)
    assert.equal(sentX,'发 X 的行文')
    await form(title,'telegram','发频道的行文',[1,0])
    assert.equal(await worker(),true)
    assert.equal(albumText,'发频道的行文')
    const posts=(await api('GET','/deliveries')).items
    assert.equal(posts.length,2)
    assert.ok(posts.every(d=>d.ownerId==='测试成员乙' && d.status==='sent' && d.artifactVersion===1 && d.actualAt && d.confirmedAt))
    const xp=posts.find(d=>d.platform==='x'),tp=posts.find(d=>d.platform==='telegram')
    assert.deepEqual(xp.receipt.ids,[post]);assert.deepEqual(tp.receipt.ids,[201,202])
    assert.equal(tp.receipt.mediaGroupId,'album300')
    await admin.goto(instance.origin)
    await nav(admin,'日历')
    await admin.locator('.tm-days button').filter({has:admin.locator('.tm-cal-avatars > *')}).click()
    await admin.getByText('发 X 的行文',{exact:true}).waitFor()
    await admin.getByText('发频道的行文',{exact:true}).waitFor()
    assert.equal(await admin.locator('.tm-cal-avatars > *').count(),1)
    assert.equal(await b(admin,'查看成品 v1').count(),2)

    const start=new Date(Math.max(Date.parse(xp.actualAt),Date.parse(tp.actualAt))+86400000)
    const day = d=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(d)
    const first=day(start), last=day(new Date(+start+2*86400000))
    for (const checkpoint of [start,new Date(+start+2*86400000)]) {
      observation+=10
      const now=()=>checkpoint
      assert.equal(await collectReadings(instance.pool,{now,connectTelegram:tg.telegramClient,readTelegram:tg.readTelegramPosts}),2)
      assert.equal(await collectReadings(instance.pool,{now,connectTelegram:tg.telegramClient,readTelegram:tg.readTelegramPosts}),0)
    }
    assert.deepEqual(channelCalls,[['5'],['201'],['201']])
    const daily=await instance.pool.query('SELECT delivery_id, metric,value FROM desk_observations WHERE value IS NOT NULL ORDER BY metric,boundary')
    assert.equal(daily.rows.length,16)
    assert.equal(daily.rows.filter(r=>r.delivery_id===xp.id).length,12)
    await nav(admin,'数据台')
    await admin.getByRole('heading',{name:'内部数据台',exact:true}).waitFor()
    assert.equal(await admin.getByLabel('平台数据怎么看',{exact:true}).count(),0)
    for (const [platform,id,field,value] of [['x',post,'like_count',171],['telegram','201','views',440]]) {
      const range={from:first,to:last,owner:'测试成员乙',platform,postId:id,metric:platform+'.'+field,mode:'total'}
      const found=(await api('GET','/dashboard/posts?'+new URLSearchParams(range),undefined,'管理员')).items
      assert.equal(found.length,1)
      const raw=await api('GET','/dashboard/posts/'+encodeURIComponent(found[0].id)+'?'+
        new URLSearchParams({from:first,to:last,readings:'all'}),undefined,'管理员')
      assert.equal(raw.items.find(row=>row.day===last && row.metric===field)?.value,value)
    }

    const pendingTitle='媒体回执中断路径'
    await api('POST','/artifacts',{title:pendingTitle,body:'正文',data:{attachments:files}})
    loseX=true
    await form(pendingTitle,'x','需要核对的 X 文案',[0])
    assert.equal(await worker(),true)
    loseAlbum=true
    await form(pendingTitle,'telegram','需要核对的相册',[0,1])
    assert.equal(await worker(),true)
    await memberB.goto(instance.origin)
    await nav(memberB,'日历')
    await nav(memberB,'帖子')
    assert.equal(await memberB.getByRole('button',{name:'核对线上结果',exact:true}).count(),0)
    const delivery = async text => (await api('GET','/deliveries')).items.find(row=>row.text===text)
    const xUnknown=await delivery('需要核对的 X 文案')
    const albumUnknown=await delivery('需要核对的相册')
    const reconcile=async (item,postId,expected)=>api('POST','/deliveries/'+item.id+'/reconcile',{postId},'测试成员乙','application/json',expected)
    assert.equal(xUnknown.status,'unknown')
    assert.equal(albumUnknown.status,'unknown')
    assert.match((await reconcile(xUnknown,'910009',422)).error,/媒体编号或顺序/)
    await reconcile(xUnknown,'https://x.com/test_member_b/status/910008')
    assert.match((await reconcile(albumUnknown,'301',400)).error,/完整/)
    await reconcile(albumUnknown,'https://t.me/c/70001/301,https://t.me/c/70001/302')
    const reconciled=(await api('GET','/deliveries')).items.filter(d=>d.receipt?.verifiedBy)
    assert.deepEqual(reconciled.map(d=>d.receipt.ids.join(',')).sort(),['301,302','910008'])
    assert.ok(reconciled.every(d=>d.status==='sent' && d.receipt.verifiedBy==='测试成员乙'))
    const planned='预约改期取消样本'
    await api('POST','/artifacts',{title:planned,body:'计划'})
    const future=String(new Date().getFullYear()+1)+'-07'
    await form(planned,'telegram','只预约不发',[],future+'-11T08:00')
    assert.equal(await worker(),false)
    const scheduled=await delivery('只预约不发')
    const plannedRecord=await api('PATCH','/deliveries/'+scheduled.id,{
      version:scheduled.version,scheduledAt:future+'-12T09:00:00+08:00'
    })
    assert.equal(new Date(plannedRecord.scheduledAt).getDate(),12)
    const cancelled=await api('PATCH','/deliveries/'+scheduled.id,{version:plannedRecord.version,cancel:true})
    assert.equal(cancelled.status,'cancelled')
    assert.equal(await worker(),false)
    const failTitle='失败重试样本'
    await api('POST','/artifacts',{title:failTitle,body:'重试样稿'})
    await form(failTitle,'telegram','明确失败后重试',[])
    assert.equal(await worker(),true)
    const failed=await delivery('明确失败后重试')
    assert.match(failed.detail,/平台返回 HTTP 403/)
    rejectText=false
    assert.equal((await api('PATCH','/deliveries/'+failed.id,{version:failed.version,retry:true})).status,'scheduled')
    assert.equal(await worker(),true)
    assert.equal((await api('GET','/deliveries')).items.find(d=>d.text==='明确失败后重试').status,'sent')
    assert.equal(textCalls,2)
    // Two self-generated 16×16 H.264 color frames. No platform connection or runtime encoder required.
    clipBytes=await readFile(new URL('../test/fixtures/publish-preview.mp4',import.meta.url))
    const clip=await api('POST','/files?name=clip.mp4',clipBytes,'测试成员乙','application/octet-stream')
    const videoTitle='双平台视频预览测试'
    // Older saved artifacts can reference a file by ID without a MIME type or filename.
    await api('POST','/artifacts',{title:videoTitle,body:'片段',data:{attachments:[clip.id]}})
    loseX=false;sendingVideo=true
    await form(videoTitle,'x','视频发至 X',[],undefined,true)
    assert.equal(await worker(),true)
    await form(videoTitle,'telegram','视频发至频道',[],undefined,true)
    assert.equal(await worker(),true)
    assert.ok(tgVideoSent)
    const videoDeliveries=(await api('GET','/deliveries')).items.filter(d=>d.attachmentIds.includes(clip.id))
    assert.deepEqual(videoDeliveries.map(d=>d.receipt.ids.join()).sort(),['1000778','851'])
    assert.equal(await worker(),false)
    const queuedTitle='解除目标时只取消该目标的计划'
    await api('POST','/artifacts',{title:queuedTitle,body:'等待发布'})
    await form(queuedTitle,'x','计划到 X',[],future+'-12T08:00')
    await form(queuedTitle,'telegram','计划到频道',[],future+'-12T08:00')
    await openLegacy(memberB,'accounts')
    const xTarget=memberB.locator('article').filter({hasText:'X @test_member_b'})
    memberB.once('dialog',dialog=>dialog.accept())
    await b(xTarget,'解除授权').click()
    await xTarget.waitFor({state:'hidden'})
    assert.equal(await memberB.getByRole('link',{name:'在 X 管理已授权应用'}).getAttribute('href'),'https://x.com/settings/connected_apps')
    const remaining=await api('GET','/connections')
    assert.deepEqual(remaining.items.map(c=>c.platform),['telegram'])
    const queued=(await api('GET','/deliveries')).items
    assert.equal(queued.find(d=>d.text==='计划到 X').status,'cancelled')
    assert.equal(queued.find(d=>d.text==='计划到频道').status,'scheduled')
    assert.equal((await api('GET','/accounts',undefined,'管理员')).teamX.configured,true)
    await api('POST','/delegation',{token:authors.get('测试成员乙')})
    await instance.pool.query("UPDATE desk_deliveries SET scheduled_at=now() WHERE id=$1",[queued.find(d=>d.text==='计划到频道').id])
    assert.equal(await worker(),true)
    assert.equal((await api('GET','/deliveries')).items.find(d=>d.text==='计划到频道').status,'sent')
    console.log('PASS 团队发布配置、成员授权、解除隔离、双平台图片/视频投递、排期、回执核对与采集。')
  },{accounts:tg})
} finally {
  globalThis.fetch=realFetch
  if (oldRedirect===undefined) delete process.env.X_REDIRECT_URI
  else process.env.X_REDIRECT_URI=oldRedirect
}
