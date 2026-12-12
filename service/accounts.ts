import { checkMembership } from './auth.ts'
import { randomUUID } from 'node:crypto'
import { transaction } from './jobs.ts'
import { readXSample, withTelegramReadGate } from './monitoring.ts'
import { httpError } from './jobs-feed.ts'
import { seal, unseal, telegramCheck, xUser } from './jobs-platform.ts'
import { credentials } from './worker.ts'
import { checkTeamTelegramBeforeSend } from './team-publish-telegram.ts'
import {
  officialMetrics,
  readXPosts,
  readTelegramPosts,
  telegramClient,
  startTelegram,
  finishTelegram
} from './official-reads.ts'

function configuredRedirect() {
  const uri = process.env.X_REDIRECT_URI
  if (!uri || !URL.canParse(uri)) return null
  const url = new URL(uri)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !url.pathname.endsWith('/v1/oauth/x/callback')) return null
  return uri
}
export function xRedirect() {
  const uri = configuredRedirect()
  if (!uri) throw httpError(503, '请管理员配置可公开访问的 HTTPS X 授权返回地址')
  return uri
}
export function waitingAuth() {
  return Object.assign(httpError(403, 'X 发布连接已变更，请重新授权原账号'), { waitingAuth: true })
}
export async function getXApp(db, actor, scope, revision?: string, lock = false) {
  const team = scope === 'team'
  const query = team
    ? 'SELECT * FROM desk_team_x_apps WHERE team_id=$1'
    : 'SELECT * FROM desk_x_apps WHERE team_id=$1 AND owner_id=$2'
  const {
    rows: [row]
  } = await db.query(query + (lock ? ' FOR SHARE' : ''), team ? [actor.teamId] : [actor.teamId, actor.id])
  if (!row && team && revision === undefined) throw httpError(409, '请先由管理员配置团队 X 发布应用')
  if (!row || (revision !== undefined && row.revision !== revision)) throw waitingAuth()
  return { clientId: row.client_id, clientSecret: unseal(row.secret), revision: row.revision }
}

const clean = (v, max = 4096) => (typeof v === 'string' && v.trim().length <= max ? v.trim() : '')
const publicChannels = (channels) => channels.map(({ id, label }) => ({ id, label }))
function requireAdmin(actor) {
  if (actor.role !== 'admin') throw httpError(403, '需由团队管理员配置采集账号')
}
async function saveCollector(db, actor, platform, secret, targets, fields) {
  const revision=randomUUID()
  await db.query('INSERT INTO desk_collector_sources(revision,team_id,platform,configured_by) VALUES($1,$2,$3,$4)',
    [revision,actor.teamId,platform,actor.id])
  await db.query(
    `INSERT INTO desk_collectors(team_id,platform,secret,revision,targets,sample_fields,last_success)
    VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,now()) ON CONFLICT(team_id,platform) DO UPDATE
    SET secret=excluded.secret,revision=excluded.revision,targets=excluded.targets,sample_fields=excluded.sample_fields,
    checked_at=now(),last_success=now(),last_error=NULL`,
    [actor.teamId, platform, seal(secret), revision, JSON.stringify(targets), JSON.stringify(fields)]
  )
}
export async function collector(db, teamId, platform) {
  const {
    rows: [r]
  } = await db.query('SELECT * FROM desk_collectors WHERE team_id=$1 AND platform=$2', [teamId, platform])
  if (!r) throw httpError(503, '管理员尚未配置此平台的数据采集连接')
  return { ...r, config: unseal(r.secret) }
}
export function registerAccounts(
  app,
  pool,
  base,
  provider = {
    readXPosts,
    telegramClient,
    readTelegramPosts,
    startTelegram,
    finishTelegram
  }
) {
  app.get(base + '/accounts', async (req) => {
    const { actor: a } = req
    const {
      rows: [x]
    } = await pool.query('SELECT client_id FROM desk_x_apps WHERE team_id=$1 AND owner_id=$2', [
      a.teamId,
      a.id
    ])
    const { rows: [teamApp] } = await pool.query('SELECT client_id FROM desk_team_x_apps WHERE team_id=$1', [a.teamId])
    const redirectUri = configuredRedirect()
    const result: any = {
      clientId: x?.client_id || '', redirectUri,
      teamX: {
        configured: !!teamApp, ready: !!teamApp && !!redirectUri,
        ...(a.role === 'admin' ? { clientId: teamApp?.client_id || '', redirectUri } : {})
      }
    }
    if (a.role === 'admin')
      result.collectors = (
        await pool.query(
          `SELECT platform,targets,sample_fields AS "sampleFields",
        checked_at AS "checkedAt",last_success AS "lastSuccess",last_error AS "lastError" FROM desk_collectors WHERE team_id=$1`,
          [a.teamId]
        )
      ).rows
    return result
  })
  async function updateTeamApp(req, remove = false) {
    const a = req.actor
    if (a.role !== 'admin') throw httpError(403, '只有团队管理员可以配置 X 发布应用')
    const client = clean(req.body?.clientId, 512), secret = clean(req.body?.clientSecret)
    if (!remove && (!client || (req.body?.clientSecret && !secret)))
      throw httpError(400, '请填写 X 应用的有效 Client ID 和对应的应用密钥')
    return transaction(pool, async (db) => {
      await checkMembership(db, a, true)
      await db.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE', [a.teamId])
      const { rows: [old] } = await db.query('SELECT * FROM desk_team_x_apps WHERE team_id=$1 FOR UPDATE', [a.teamId])
      if (remove) {
        if (!old) return { revoked: true }
        await db.query('DELETE FROM desk_team_x_apps WHERE team_id=$1', [a.teamId])
      } else {
        if (old && old.client_id === client && unseal(old.secret) === secret) return { saved: true }
        await db.query(
          `INSERT INTO desk_team_x_apps(team_id,client_id,secret,revision) VALUES($1,$2,$3,$4)
           ON CONFLICT(team_id) DO UPDATE SET client_id=excluded.client_id,secret=excluded.secret,revision=excluded.revision`,
          [a.teamId, client, seal(secret), randomUUID()]
        )
      }
      // Discard grants only for the shared app. Legacy members keep their own app and billing.
      await db.query(
        `UPDATE desk_connections SET app_revision=NULL,secret='',last_error=$2
         WHERE team_id=$1 AND platform='x' AND x_app_scope='team'`,
        [a.teamId, remove ? '管理员已解除团队 X 应用' : '团队应用已更换，请重新授权原账号']
      )
      await db.query("DELETE FROM desk_oauth WHERE team_id=$1 AND x_app_scope='team'", [a.teamId])
      return remove ? { revoked: true } : { saved: true }
    })
  }
  app.put(base + '/accounts/team-x-app', (req) => updateTeamApp(req))
  app.delete(base + '/accounts/team-x-app', (req) => updateTeamApp(req, true))
  app.put(base + '/accounts/x-app', async (req) => {
    const a = req.actor,
      client = clean(req.body?.clientId, 512),
      secret = clean(req.body?.clientSecret)
    if (!client || (req.body.clientSecret && !secret))
      throw httpError(400, '需要有效的 Client ID 和应用凭据')
    return transaction(pool, async (db) => {
      await checkMembership(db, a)
      await db.query(
        `INSERT INTO desk_x_apps(team_id,owner_id,client_id,secret,revision) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(team_id,owner_id) DO UPDATE SET client_id=excluded.client_id,secret=excluded.secret,revision=excluded.revision`,
        [a.teamId, a.id, client, seal(secret), randomUUID()]
      )
      await db.query(
        "UPDATE desk_connections SET app_revision=NULL,last_error='应用已更新，请重新授权原账号' WHERE team_id=$1 AND owner_id=$2 AND platform='x' AND x_app_scope='personal'",
        [a.teamId, a.id]
      )
      return { saved: true }
    })
  })
  app.delete(base + '/accounts/x-app', async (req) =>
    transaction(pool, async (db) => {
      const args = [req.actor.teamId, req.actor.id]
      await db.query('DELETE FROM desk_x_apps WHERE team_id=$1 AND owner_id=$2', args)
      await db.query(
        "UPDATE desk_connections SET app_revision=NULL,secret='',active=false,last_error='应用已解除' WHERE team_id=$1 AND owner_id=$2 AND platform='x' AND x_app_scope='personal'",
        args
      )
      return { revoked: true }
    })
  )
  app.post(base + '/connections/:id/verify', async (req) => {
    const args = [req.params.id, req.actor.teamId, req.actor.id]
    const {
      rows: [row]
    } = await pool.query(
      'SELECT * FROM desk_connections WHERE id=$1 AND team_id=$2 AND owner_id=$3 AND active',
      args
    )
    if (!row) throw httpError(404, '没有此发布目标')
    try {
      const key = await credentials(pool, row.id)
      if (key.tgUserId) await checkTeamTelegramBeforeSend(pool, row.team_id, row.target_id, key)
      const target =
        row.platform === 'x'
          ? (await xUser(key.access_token)).data?.id
          : (await telegramCheck(key.token, row.target_id)).id
      if (String(target) !== row.target_id) throw httpError(403, '连接的目标发生变化')
    } catch (err) {
      await pool.query(
        'UPDATE desk_connections SET last_error=$4,checked_at=now() WHERE id=$1 AND team_id=$2 AND owner_id=$3',
        [...args, '验证失败，请检查授权']
      )
      throw httpError(422, '发布授权验证失败，请重新连接原目标')
    }
    await pool.query(
      'UPDATE desk_connections SET last_error=NULL,checked_at=now() WHERE id=$1 AND team_id=$2 AND owner_id=$3',
      args
    )
    return { verified: true }
  })
  app.put(base + '/collectors/x', async (req) => {
    requireAdmin(req.actor)
    const bearer = clean(req.body?.bearer),
      sample = clean(req.body?.postId, 20)
    if (!bearer || !/^\d{1,20}$/.test(sample)) throw httpError(400, '请填写应用只读 Bearer 和测试帖号')
    const [post] = await readXSample(pool,req.actor.teamId,()=>provider.readXPosts(bearer,[sample]))
    const fields = officialMetrics.x.filter((k) => Number.isSafeInteger(post?.public_metrics?.[k]))
    if (String(post?.id) !== sample || !fields.length) throw httpError(422, '测试帖未返回公开指标')
    await transaction(pool, async (db) => {
      await checkMembership(db, req.actor, true)
      await saveCollector(db, req.actor, 'x', { bearer, sample }, [], fields)
    })
    return { verified: true, fields }
  })
  app.post(base + '/collectors/:platform/verify', async (req) => {
    requireAdmin(req.actor)
    const teamId = req.actor.teamId,
      platform = req.params.platform
    const read = await collector(pool, teamId, platform),
      fields = new Set<string>()
    try {
      if (platform === 'x') {
        const [post] = await readXSample(pool,teamId,()=>provider.readXPosts(read.config.bearer,[read.config.sample]))
        if (post?.id === read.config.sample)
          officialMetrics.x
            .filter((k) => Number.isSafeInteger(post.public_metrics?.[k]))
            .forEach((k) => fields.add(k))
      } else {
        await withTelegramReadGate(pool,read.config,()=>provider.telegramClient(read.config, async (client, Api) => {
          for (const channel of read.config.channels) {
            const [msg] = await provider.readTelegramPosts(client, Api, channel, [channel.sample])
            const available = officialMetrics.telegram.filter((k) => Number.isSafeInteger(msg?.[k]))
            if (String(msg?.id) !== String(channel.sample) || !available.length)
              throw httpError(422, '频道样本不可访问')
            available.forEach((k) => fields.add(k))
          }
        }))
      }
      if (!fields.size) throw httpError(422, '样本没有可验证的指标')
    } catch (error) {
      const detail = error.statusCode ? error.message : '采集连接无法访问样本'
      await transaction(pool, async db => {
        await checkMembership(db, req.actor, true)
        await db.query(
          'UPDATE desk_collectors SET checked_at=now(),last_error=$4 WHERE team_id=$1 AND platform=$2 AND revision=$3',
          [teamId, platform, read.revision, detail]
        )
      })
      throw httpError(422, detail)
    }
    await transaction(pool,async db=>{
      await checkMembership(db, req.actor, true)
      const { rowCount } = await db.query(
        'UPDATE desk_collectors SET checked_at=now(),last_success=now(),last_error=NULL,sample_fields=$4::jsonb WHERE team_id=$1 AND platform=$2 AND revision=$3',
        [teamId, platform, read.revision, JSON.stringify([...fields])]
      )
      if (!rowCount) throw httpError(409, '此采集配置已被更换')
      await db.query('DELETE FROM desk_monitor_denied WHERE team_id=$1 AND platform=$2 AND revision=$3',[teamId,platform,read.revision])
      await db.query(`UPDATE desk_monitor_schedule s SET status='planned',last_error=NULL,retry_at=NULL
        FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id WHERE d.id=s.delivery_id AND d.team_id=$1
        AND c.platform=$2 AND s.revision=$3 AND s.status='permission'`,[teamId,platform,read.revision])
    })
    return { verified: true, fields: [...fields] }
  })
  app.delete(base + '/collectors/:platform', async (req) =>
    transaction(pool, async (db) => {
      requireAdmin(req.actor)
      await checkMembership(db, req.actor, true)
      await db.query('DELETE FROM desk_collectors WHERE team_id=$1 AND platform=$2', [
        req.actor.teamId,
        req.params.platform
      ])
      if (req.params.platform === 'telegram')
        await db.query('DELETE FROM desk_tg_logins WHERE team_id=$1', [req.actor.teamId])
      return { revoked: true }
    })
  )
  app.post(base + '/collectors/telegram/login', async (req) => {
    requireAdmin(req.actor)
    const apiId = Number(req.body?.apiId),
      apiHash = clean(req.body?.apiHash),
      phone = clean(req.body?.phone, 24)
    if (!Number.isSafeInteger(apiId) || apiId <= 0 || !/^\+\d{6,16}$/.test(phone) || !apiHash)
      throw httpError(400, '请检查应用信息与带国家码的电话')
    const secret = await provider.startTelegram({ apiId, apiHash, phone }),
      id = randomUUID()
    await transaction(pool, async (db) => {
      await checkMembership(db, req.actor, true)
      await db.query(
        `INSERT INTO desk_tg_logins(id,team_id,admin_id,step,secret,expires_at)
        VALUES($1,$2,$3,'code',$4,now()+interval '10 minutes') ON CONFLICT(team_id,admin_id)
        DO UPDATE SET id=excluded.id,step=excluded.step,secret=excluded.secret,expires_at=excluded.expires_at`,
        [id, req.actor.teamId, req.actor.id, seal(secret)]
      )
    })
    return { id, step: 'code' }
  })
  app.post(base + '/collectors/telegram/login/:id', async (req) => {
    requireAdmin(req.actor)
    const args = [req.params.id, req.actor.teamId, req.actor.id]
    const {
      rows: [r]
    } = await pool.query(
      'SELECT * FROM desk_tg_logins WHERE id=$1 AND team_id=$2 AND admin_id=$3 AND expires_at>now()',
      args
    )
    if (!r || r.step !== req.body?.step) throw httpError(409, '登录流程已过期或步骤已变化，请重新登录')
    const secret = unseal(r.secret)
    let next
    if (r.step === 'channels') {
      const picks = req.body.channels
      if (!Array.isArray(picks) || !picks.length || picks.length > 200)
        throw httpError(400, '请选择要监测的频道并填写样本消息号')
      const chosen = picks.map(({ id, messageId }) => {
        const channel = secret.channels.find((c) => c.id === id)
        if (!channel || !Number.isSafeInteger(Number(messageId)) || Number(messageId) < 1)
          throw httpError(400, '频道或消息号无效')
        return { ...channel, sample: Number(messageId) }
      })
      if (new Set(chosen.map((c) => c.id)).size !== chosen.length) throw httpError(400, '频道不能重复')
      const verified = new Set<string>()
      await withTelegramReadGate(pool,secret,()=>provider.telegramClient(secret, async (client, Api) => {
        for (const c of chosen) {
          const [msg] = await provider.readTelegramPosts(client, Api, c, [c.sample])
          const fields = officialMetrics.telegram.filter((k) => Number.isSafeInteger(msg?.[k]))
          if (String(msg?.id) !== String(c.sample) || !fields.length)
            throw httpError(422, '样本消息未返回可读取的频道数据：' + c.label)
          fields.forEach((k) => verified.add(k))
        }
      }))
      next = { step: 'done', secret: { ...secret, channels: chosen }, fields: [...verified] }
    } else {
      const input = req.body?.value
      if (typeof input !== 'string' || !input || input.length > 512)
        throw httpError(400, '请输入验证码或两步验证密码')
      next = await provider.finishTelegram(secret, r.step, input)
    }
    return transaction(pool, async (db) => {
      await checkMembership(db, req.actor, true)
      const { rowCount } = await db.query(
        'UPDATE desk_tg_logins SET step=$5,secret=$6 WHERE id=$1 AND team_id=$2 AND admin_id=$3 AND step=$4 AND expires_at>now()',
        [...args, r.step, next.step, seal(next.secret)]
      )
      if (!rowCount) throw httpError(409, '登录流程已变更，请重新登录')
      if (next.step === 'done') {
        await saveCollector(
          db,
          req.actor,
          'telegram',
          next.secret,
          publicChannels(next.secret.channels),
          next.fields
        )
        await db.query('DELETE FROM desk_tg_logins WHERE id=$1', [r.id])
      }
      return {
        id: r.id,
        step: next.step,
        channels: next.step === 'channels' ? publicChannels(next.secret.channels) : undefined
      }
    })
  })
}
