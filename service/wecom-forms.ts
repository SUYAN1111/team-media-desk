import { randomBytes, randomUUID } from 'node:crypto'
import { DeskFailure, failure } from './auth.ts'
import { seal, unseal } from './jobs-platform.ts'
import { transaction } from './jobs.ts'
import { wecomFormSource } from './wecom-form-source.ts'
import { digestPair, memberScope, reason, runWecomForm } from './wecom-forms-sync.ts'
export { syncDueWecomForms } from './wecom-forms-sync.ts'

const path = '/v1/teams/:teamId/wecom-form'
const defaults = { title: '标题', body: '灵感' }
const field = (value: unknown, max = 256) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value))
    throw failure(400, '请填写有效的企微连接参数')
  return value.trim()
}

function shareUrl(value: unknown) {
  try {
    const url = new URL(field(value, 2048))
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        /(^|\.)(work\.weixin\.qq\.com|doc\.weixin\.qq\.com|docs\.qq\.com|wedoc\.qq\.com)$/i.test(url.hostname))
      return url.href
  } catch {}
  throw failure(400, '请使用企业微信或腾讯文档的 HTTPS 收集表分享链接')
}

async function admin(db: any, actor: any) {
  if (actor.role !== 'admin' || !(await db.query(
    "SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active AND role='admin' FOR SHARE",
    [actor.teamId, actor.id])).rows.length) throw failure(403, '仅团队管理员可以设置收集表')
}

function settings(body: any, previous: any) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw failure(400, '请填写收集表设置')
  const input = { ...previous?.config, ...body }
  const corpId = field(input.corpId)
  const fields = { ...defaults, ...previous?.config.fields }
  for (const key of Object.keys(defaults)) {
    if (body.fields && Object.hasOwn(body.fields,key)) fields[key] = body.fields[key] ? field(body.fields[key]) : defaults[key]
  }
  const config = { corpId, docId: field(input.docId), sheetId: field(input.sheetId),
    formUrl: shareUrl(input.formUrl), fields }
  const enabled = body.enabled ?? previous?.enabled ?? true
  if (typeof enabled !== 'boolean') throw failure(400, '同步开关无效')
  const secret = body.secret ? seal({ secret: field(body.secret, 4096) }) : previous?.secret
  if (!secret || (!body.secret && previous?.config.corpId !== corpId)) throw failure(400, '请填写该企业自建应用的 Secret')
  return { config, secret, enabled }
}

async function status(db: any, actor: any, mine=false) {
  const {teamId, id} = actor
  const row = (await db.query('SELECT config,enabled,lease_until>now() AS running FROM desk_wecom_forms WHERE team_id=$1', [teamId])).rows[0]
  if (!row) return { configured: false, linked: false, enabled: false, running: false, recent:[] }
  const isAdmin = actor.role === 'admin'
  const members = (await db.query(`SELECT userid,member_id AS "memberId" FROM desk_wecom_form_members
    WHERE team_id=$1 AND corp_id=$2 AND ($3::boolean OR member_id=$4) ORDER BY member_id`,
    [teamId,row.config.corpId,isAdmin,id])).rows
  const me = members.find((item: any) => item.memberId === id)
  const last = (await db.query('SELECT last_run FROM desk_wecom_form_progress WHERE team_id=$1 AND scope=$2',
    [teamId,isAdmin && !mine ? 'team' : memberScope(id)])).rows[0]?.last_run
  const pending = (await db.query(`SELECT p.expires_at,p.claim_id,p.claimed_userid FROM desk_wecom_form_pairings p JOIN desk_wecom_forms f
    USING(team_id,revision) WHERE team_id=$1 AND member_id=$2 AND expires_at>now()`,[teamId,id])).rows[0]
  const recent = (await db.query(`SELECT record_id AS "recordId",title,attachment_count AS "attachmentCount",
    status,detail,idea_id AS "ideaId",updated_at AS "updatedAt" FROM desk_wecom_form_entries
    WHERE team_id=$1 AND corp_id=$2 AND doc_id=$3 AND sheet_id=$4 AND member_id=$5
    ORDER BY updated_at DESC,record_id LIMIT 20`,[teamId,row.config.corpId,row.config.docId,row.config.sheetId,id])).rows
  return { configured:true, formUrl:row.config.formUrl, enabled:row.enabled, running:!!row.running, recent,
    linked:!!me, userid:me?.userid, pairExpiresAt:pending?.expires_at, lastRun:last,
    ...(pending?.claim_id ? { pendingPair:{id:pending.claim_id,userid:pending.claimed_userid} } : {}),
    ...(isAdmin ? { config:{...row.config,enabled:row.enabled}, mappings:members } : {}) }
}

async function formForMember(db: any, actor: any) {
  const row = (await db.query('SELECT config,revision,enabled FROM desk_wecom_forms WHERE team_id=$1 FOR SHARE', [actor.teamId])).rows[0]
  if (!row) throw failure(409, '管理员尚未连接企微收集表')
  return row
}

export function registerWecomForms(app: any, pool: any, options: any = {}) {
  const source = options.source || wecomFormSource
  const running = new Set<Promise<void>>()
  app.addHook('onClose',async () => { await Promise.allSettled(running) })
  app.get(path, (req: any) => status(pool, req.actor))
  app.put(path + '/config', async (req: any) => {
    await transaction(pool, async db => {
      await admin(db,req.actor)
      const team = req.actor.teamId
      await db.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE',[team])
      const previous = (await db.query('SELECT * FROM desk_wecom_forms WHERE team_id=$1 FOR UPDATE',[team])).rows[0]
      const {config,secret,enabled} = settings(req.body,previous)
      await db.query(`INSERT INTO desk_wecom_forms(team_id,config,secret,enabled,revision) VALUES($1,$2::jsonb,$3,$4,$5)
        ON CONFLICT(team_id) DO UPDATE SET config=excluded.config,secret=excluded.secret,enabled=excluded.enabled,
          revision=excluded.revision,next_sync=now(),lease=NULL,lease_until=NULL`,
        [team,JSON.stringify(config),secret,enabled,randomUUID()])
      await db.query('DELETE FROM desk_wecom_form_progress WHERE team_id=$1',[team])
      await db.query('DELETE FROM desk_wecom_form_pairings WHERE team_id=$1',[team])
    })
    return status(pool, req.actor)
  })
  app.post(path + '/test', async (req: any) => {
    const setup = await transaction(pool, async db => {
      await admin(db,req.actor)
      const previous = (await db.query('SELECT * FROM desk_wecom_forms WHERE team_id=$1',[req.actor.teamId])).rows[0]
      return settings(req.body,previous)
    })
    try { await source({...setup.config,...unseal(setup.secret)}).list() }
    catch (error) { throw error instanceof DeskFailure ? error : failure(502,reason(error)) }
    return {ok:true}
  })
  app.put(path + '/mappings', async (req: any) => {
    const member = field(req.body?.memberId), userid = req.body?.userid
    if (typeof userid !== 'string') throw failure(400, '请输入企业通讯录 UserID')
    await transaction(pool, async db => {
      await admin(db,req.actor)
      const form = await formForMember(db,req.actor)
      const team = req.actor.teamId
      if (!(await db.query('SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR UPDATE',[team,member])).rows.length)
        throw failure(404, '未找到已准入的团队成员')
      await db.query('DELETE FROM desk_wecom_form_members WHERE team_id=$1 AND corp_id=$2 AND member_id=$3',[team,form.config.corpId,member])
      if (userid.trim()) {
        const inserted = await db.query(`INSERT INTO desk_wecom_form_members(team_id,corp_id,member_id,userid)
          VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING userid`,[team,form.config.corpId,member,field(userid)])
        if (!inserted.rows.length) throw failure(409, '该企微身份已关联其他成员')
      }
      await db.query('DELETE FROM desk_wecom_form_pairings WHERE team_id=$1 AND member_id=$2',[team,member])
    })
    return status(pool,req.actor)
  })
  app.post(path + '/pair', async (req: any) => transaction(pool,async db => {
    const {id,teamId} = req.actor, form = await formForMember(db,req.actor)
    if (!form.enabled) throw failure(409, '收集表同步已暂停')
    if (!(await db.query('SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR UPDATE',[teamId,id])).rows.length)
      throw failure(403, '成员准入已撤销')
    if ((await db.query('SELECT 1 FROM desk_wecom_form_members WHERE team_id=$1 AND corp_id=$2 AND member_id=$3',
      [teamId,form.config.corpId,id])).rows.length) throw failure(409, '本人企微身份已关联')
    const code = '绑定工作台 ' + randomBytes(16).toString('hex')
    const userid = req.body?.userid ? field(req.body.userid) : null
    const result = await db.query(`INSERT INTO desk_wecom_form_pairings(team_id,member_id,revision,digest,expires_at,userid)
      VALUES($1,$2,$3,$4,now()+interval '30 minutes',$5) ON CONFLICT(team_id,member_id) DO UPDATE SET
      revision=excluded.revision,digest=excluded.digest,expires_at=excluded.expires_at,userid=excluded.userid,
      claim_id=NULL,claimed_userid=NULL RETURNING expires_at`,
      [teamId,id,form.revision,digestPair(code),userid])
    return {code,expiresAt:result.rows[0].expires_at,formUrl:form.config.formUrl}
  }))
  app.post(path + '/pair/confirm', async (req: any) => {
    const claimId = field(req.body?.claimId)
    const {id,teamId} = req.actor
    await transaction(pool, async db => {
      const form = (await db.query(`SELECT config,revision,enabled,lease_until>now() AS running
        FROM desk_wecom_forms WHERE team_id=$1 FOR UPDATE`, [teamId])).rows[0]
      if (!form?.enabled) throw failure(409, '收集表未连接或同步已暂停')
      if (form.running) throw failure(409, '收集表正在同步，请稍后确认')
      const member = (await db.query('SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR UPDATE', [teamId,id])).rows[0]
      if (!member) throw failure(403, '成员准入已撤销')
      const claim = (await db.query(`DELETE FROM desk_wecom_form_pairings WHERE team_id=$1 AND member_id=$2
        AND revision=$3 AND claim_id=$4 AND expires_at>now() RETURNING claimed_userid`,
        [teamId,id,form.revision,claimId])).rows[0]
      if (!claim?.claimed_userid) throw failure(409, '绑定申请已过期或变更，请重新配对')
      const linked = await db.query(`INSERT INTO desk_wecom_form_members(team_id,corp_id,member_id,userid)
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING member_id`, [teamId,form.config.corpId,id,claim.claimed_userid])
      if (!linked.rows.length) throw failure(409, '该企微身份已有绑定，请联系管理员核对')
      // Revisit responses submitted while pairing was pending. Saved entries are deduplicated.
      await db.query(`UPDATE desk_wecom_form_progress SET cursor=NULL WHERE team_id=$1 AND scope IN('team',$2)`, [teamId,memberScope(id)])
      await db.query(`UPDATE desk_wecom_forms SET next_sync=now() WHERE team_id=$1`, [teamId])
    })
    return status(pool,req.actor,true)
  })
  app.delete(path + '/pair/pending', async (req: any) => {
    const claimId = field(req.body?.claimId)
    const {id,teamId} = req.actor
    const removed = await pool.query(`DELETE FROM desk_wecom_form_pairings
      WHERE team_id=$1 AND member_id=$2 AND claim_id=$3 RETURNING member_id`, [teamId,id,claimId])
    if (!removed.rows.length) throw failure(409, '绑定申请已处理或变更，请刷新后查看')
    return status(pool,req.actor,true)
  })
  app.delete(path + '/pair',async (req: any) => {
    await transaction(pool,async db => {
      const form = await formForMember(db,req.actor)
      const {id,teamId} = req.actor
      await db.query('SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 FOR UPDATE',[teamId,id])
      await db.query('DELETE FROM desk_wecom_form_pairings WHERE team_id=$1 AND member_id=$2',[teamId,id])
      await db.query('DELETE FROM desk_wecom_form_members WHERE team_id=$1 AND member_id=$2 AND corp_id=$3',[teamId,id,form.config.corpId])
    })
    return status(pool,req.actor)
  })
  app.post(path + '/sync',async (req: any) => {
    const mine = req.body?.scope === 'mine'
    const task = runWecomForm(pool,req.actor.teamId,{...options,source},req.actor,mine)
    running.add(task)
    task.then(() => running.delete(task), () => running.delete(task))
    // Large attachments can outlast the gateway request. The normal status poll follows the same durable run.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([task,new Promise(resolve => {timer=setTimeout(resolve,12000)})])
    } finally { clearTimeout(timer) }
    return status(pool,req.actor,mine)
  })
}
