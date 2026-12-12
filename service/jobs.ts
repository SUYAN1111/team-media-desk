import { checkMembership } from './auth.ts'
import { registerHotDirections } from './hot-directions.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { httpError, readHotspots, teamFeed, subscriptionTerms, feedUrl } from './jobs-feed.ts'
import { checkMedia, seal, unseal, telegramCheck, tokenRequest, xUser } from './jobs-platform.ts'
import { getReport, saveManualReading, telegramGraph } from './jobs-metrics.ts'
import { addImportRoutes } from './jobs-import.ts'
import { registerAccounts, getXApp, xRedirect } from './accounts.ts'
import { reportSummary } from './jobs-summary.ts'
import { reconcile } from './jobs-reconcile.ts'
import { withTelegramReader } from './official-collector.ts'
import { registerHotBoards } from './hotspot-boards.ts'
import { registerTeamTelegram } from './team-publish-telegram.ts'
import { newDraft, transaction as coreTransaction } from './core.ts'
import { internalMetrics } from './metrics.ts'

export async function transaction(pool, run) {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const result = await run(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally {
    db.release()
  }
}

const viewConnection = (r) => ({
  id: r.id,
  platform: r.platform,
  label: r.label,
  targetId: r.target_id,
  active: r.active,
  source: r.platform === 'x' ? r.x_app_scope : r.tg_user_id ? 'team' : 'personal',
  needsAuthorization: r.platform === 'x' && !r.app_revision,
  checkedAt: r.checked_at, lastError: r.last_error
})
const xScopes = 'tweet.read tweet.write users.read media.write offline.access'

function xAuthorizationPage(ok: boolean, message: string) {
  const safe = message.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const title = ok ? '已收到 X 授权' : 'X 账号尚未连接'
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><main><h1>${title}</h1><p>${safe}</p><p>可以关闭本页，返回团队工作台。</p></main></html>`
}
export const viewDelivery = (r) => ({
  id: r.id,
  ownerId: r.owner_id,
  artifactId: r.artifact_id,
  artifactVersion: r.artifact_version,
  connectionId: r.connection_id,
  platform: r.platform,
  targetId: r.target_id,
  label: r.label,
  text: r.body,
  ...(r.redacted ? { redacted: true } : {}),
  attachmentIds: r.attachments,
  scheduledAt: r.scheduled_at,
  status: r.status,
  receipt: r.receipt,
  actualAt: r.actual_at,
  confirmedAt: r.confirmed_at,
  detail: r.detail,
  version: r.version
})
function validDate(value) {
  const date = new Date(value)
  if (!value || !Number.isFinite(date.getTime())) throw httpError(400, '无效的时间')
  return date
}

// A late executor may pick up short interruptions. Posts that missed this
// window go back to their owner rather than publishing hours later.
export async function recoverOverdueDeliveries(db, actor?: {teamId: string, id: string}) {
  const recovered = await db.query(`UPDATE desk_deliveries SET
    status=CASE WHEN status='sending' THEN 'unknown'
      WHEN scheduled_at<=now()-interval '10 minutes' THEN 'failed' ELSE 'scheduled' END,
    detail=CASE WHEN status='sending' THEN '发送时后台中断，请到平台核对结果'
      WHEN scheduled_at<=now()-interval '10 minutes' THEN '已错过发送时间，未向平台发送'
      ELSE '发送前后台中断，等待重新执行' END,
    version=version+1,lease_until=NULL
    WHERE ($1::text IS NULL OR (team_id=$1 AND owner_id=$2)) AND (
      (status IN('preparing','sending') AND lease_until<=now()) OR
      (status='scheduled' AND scheduled_at<=now()-interval '10 minutes'))
    RETURNING attempt_id,status,detail`, [actor?.teamId ?? null, actor?.id ?? null])
  for (const row of recovered.rows) {
    if (!row.attempt_id) continue
    await db.query(`UPDATE desk_delivery_attempts SET ended_at=now(),result=$2,detail=$3
      WHERE id=$1 AND ended_at IS NULL`, [row.attempt_id,row.status,row.detail])
  }
}
async function bindConnection(db, actor, platform, id, label, credentials, revision = null, xScope = 'personal') {
  const {
    rows: [row]
  } = await db.query(
    `INSERT INTO desk_connections(id,team_id,owner_id,platform,target_id,label,secret,app_revision,auth_revision,checked_at,x_app_scope)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),$10) ON CONFLICT(team_id,owner_id,platform,target_id)
    DO UPDATE SET label=excluded.label,secret=excluded.secret,active=true,auth_revision=excluded.auth_revision,app_revision=excluded.app_revision,
      x_app_scope=excluded.x_app_scope,checked_at=now(),last_error=NULL
    WHERE NOT (desk_connections.platform='x' AND desk_connections.active AND desk_connections.x_app_scope='team' AND excluded.x_app_scope='personal')
    RETURNING *`,
    [
      randomUUID(),
      actor.teamId,
      actor.id,
      platform,
      id,
      String(label || id).slice(0, 120),
      seal(credentials), revision, randomUUID(), xScope
    ]
  )
  if (!row) throw httpError(409, '该 X 账号已使用团队发布应用，请通过团队入口重新授权')
  return viewConnection(row)
}
// Call inside the version row lock. The external target can be shared by several members.
async function checkDuplicateTarget(db, team, artifact, version, connection, owner, requestId) {
  const { rows } = await db.query(
    `SELECT d.status FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
     WHERE d.team_id=$1 AND d.artifact_id=$2 AND d.artifact_version=$3
       AND c.platform=$4 AND c.target_id=$5 AND d.status NOT IN ('failed','cancelled')
       AND (d.owner_id<>$6 OR d.request_id<>$7) LIMIT 1`,
    [team,artifact,version,connection.platform,connection.target_id,owner,requestId]
  )
  if (rows.length) {
    const state = rows[0].status==='sent' ? '此版本已成功发布到该目标' :
      rows[0].status==='unknown' ? '此版本在该目标的上次结果待核对' : '此版本已有前往该目标的投递'
    throw httpError(409,state+'，请查看投递管理')
  }
}
export async function getFeedSettings(db, teamId) {
  const {
    rows: [row]
  } = await db.query(
    'SELECT f.query,t.timezone AS time_zone FROM teams t LEFT JOIN desk_feed_settings f ON f.team_id=t.id WHERE t.id=$1',
    [teamId]
  )
  return { query: row?.query || '', timeZone: row?.time_zone || 'Asia/Shanghai' }
}
export async function registerJobs(app, pool, onlineVerifier = null, accountAdapters = undefined, refreshHotspotsOnRead = false, boardOptions = {}, directions = {}) {
  const base = '/v1/teams/:teamId'
  const boards=registerHotBoards(app, pool, refreshHotspotsOnRead, boardOptions)
  registerHotDirections(app, pool, directions)
  registerTeamTelegram(app, pool, base)
  registerAccounts(app, pool, base, accountAdapters)
  const subscribe = async (teamId) => {
    await pool.query('INSERT INTO desk_feed_settings(team_id) VALUES($1) ON CONFLICT DO NOTHING', [
      teamId
    ])
    return getFeedSettings(pool, teamId)
  }
  app.get(base + '/hotspots/settings', (req) => subscribe(req.actor.teamId))
  const listFollows = async (db, teamId) => {
    const { rows } = await db.query(
      'SELECT query FROM desk_hot_follows WHERE team_id=$1 ORDER BY created_at,normalized_query', [teamId])
    return { items: rows.map(row => row.query) }
  }
  app.get(base + '/hotspots/follows', req => listFollows(pool, req.actor.teamId))
  for (const method of ['PUT', 'DELETE'] as const) {
    app.route({ method, url: base + '/hotspots/follows', async handler(req) {
      if (req.actor.role !== 'admin') throw httpError(403, '只有管理员可以更改团队长期关注')
      const input = req.body?.query
      const query = typeof input === 'string' ? input.normalize('NFKC').trim().replace(/\s+/gu, ' ') : ''
      if (!query || [...query].length > 150) throw httpError(400, '关注主题应为 1 至 150 个字')
      const key = query.toLowerCase()
      return transaction(pool, async db => {
        await checkMembership(db, req.actor, true)
        if (method === 'PUT') {
          await db.query('INSERT INTO desk_hot_follows(team_id,normalized_query,query) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
            [req.actor.teamId, key, query])
        } else {
          await db.query('DELETE FROM desk_hot_follows WHERE team_id=$1 AND normalized_query=$2', [req.actor.teamId, key])
        }
        return listFollows(db, req.actor.teamId)
      })
    } })
  }
  app.put(base + '/hotspots/settings', async (req) => {
    if (req.actor.role !== 'admin') throw httpError(403, '只有管理员可以改团队订阅')
    const { query = '', timeZone, expectedQuery } = req.body || {}
    if (typeof query !== 'string' || query.length > 150) throw httpError(400, '订阅词最多 150 字符')
    subscriptionTerms(query).forEach(feedUrl)
    const zone = timeZone ?? (await getFeedSettings(pool, req.actor.teamId)).timeZone
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone }).format()
    } catch {
      throw httpError(400, '无效团队时区')
    }
    await transaction(pool, async (tx) => {
      await checkMembership(tx, req.actor, true)
      const saved = await tx.query(
        `INSERT INTO desk_feed_settings(team_id,query) VALUES($1,$2)
        ON CONFLICT(team_id) DO UPDATE SET query=excluded.query
        WHERE $3::text IS NULL OR desk_feed_settings.query=$3 RETURNING query`,
        [req.actor.teamId, query, expectedQuery ?? null]
      )
      if (!saved.rowCount) throw httpError(409, '另一位管理员已更新关注来源，请重新打开设置后再试')
      if (timeZone !== undefined)
        await tx.query('UPDATE teams SET timezone=$2 WHERE id=$1', [req.actor.teamId, zone])
    })
    return { query, timeZone: zone }
  })
  app.get(base + '/hotspots', async (req) => {
    const settings = await subscribe(req.actor.teamId)
    if (req.query.source === 'tavily') throw httpError(410, '请在热点页按方向发起搜索')
    return req.query.query ? readHotspots(pool, String(req.query.query)) : teamFeed(pool, settings.query)
  })
  app.post(base + '/hotspots/refresh', async (req) =>
    teamFeed(pool, (await subscribe(req.actor.teamId)).query, true)
  )
  app.get(base + '/connections', async (req) => ({
    items: (
      await pool.query(
        'SELECT * FROM desk_connections WHERE team_id=$1 AND owner_id=$2 AND active ORDER BY label',
        [req.actor.teamId, req.actor.id]
      )
    ).rows.map(viewConnection),
    pendingX: Boolean((await pool.query(
      'SELECT 1 FROM desk_oauth WHERE team_id=$1 AND owner_id=$2 AND x_result IS NOT NULL AND expires_at>now() LIMIT 1',
      [req.actor.teamId, req.actor.id]
    )).rows.length)
  }))
  app.post(base + '/connections', async (req) => {
    const { platform, label, targetId, secret } = req.body || {}
    if (platform !== 'telegram' || typeof targetId !== 'string' || typeof secret !== 'string')
      throw httpError(400, '请提供频道编号及 Telegram Bot token')
    const hasTeamBot = async (db) => {
      const configured = await db.query('SELECT 1 FROM desk_team_telegram_bots WHERE team_id=$1', [req.actor.teamId])
      if (configured.rows.length) throw httpError(409, '请使用团队机器人的频道验证入口')
    }
    await hasTeamBot(pool)
    const channel = await telegramCheck(secret, targetId)
    return transaction(pool, async (db) => {
      await db.query('SELECT id FROM teams WHERE id=$1 FOR SHARE', [req.actor.teamId])
      await hasTeamBot(db)
      const connection = await bindConnection(db, req.actor, platform, channel.id, label || channel.label, { token: secret })
      await db.query('UPDATE desk_connections SET tg_bot_id=NULL,tg_user_id=NULL WHERE id=$1', [connection.id])
      return { ...connection, source: 'personal' }
    })
  })
  app.delete(base + '/connections/:id', async (req) => transaction(pool, async (db) => {
    await db.query('SELECT user_id FROM team_members WHERE team_id=$1 AND user_id=$2 FOR UPDATE', [req.actor.teamId, req.actor.id])
    const { rows: [connection] } = await db.query(
      "UPDATE desk_connections SET active=false,secret='' WHERE id=$1 AND team_id=$2 AND owner_id=$3 RETURNING platform,target_id",
      [req.params.id, req.actor.teamId, req.actor.id]
    )
    if (!connection) throw httpError(404, '找不到个人连接')
    if (connection.platform === 'x')
      await db.query('DELETE FROM desk_oauth WHERE team_id=$1 AND owner_id=$2', [req.actor.teamId, req.actor.id])
    else
      await db.query('DELETE FROM desk_team_tg_pairings WHERE team_id=$1 AND owner_id=$2 AND target_id=$3',
        [req.actor.teamId, req.actor.id, connection.target_id])
    await db.query(
      `UPDATE desk_deliveries SET status='cancelled',version=version+1,online_ticket=NULL,ticket_expires=NULL,
       detail='本人已解除发布连接' WHERE connection_id=$1 AND status IN ('scheduled','waiting_auth')`, [req.params.id])
    return { revoked: true }
  }))
  app.post(base + '/connections/x/authorize', async (req) => {
    const redirect = xRedirect()
    // Old clients registered and paid for personal apps. Only switch billing on explicit team consent.
    const scope = req.body?.scope ?? 'personal'
    if (scope !== 'team' && scope !== 'personal') throw httpError(400, '未知的 X 发布连接来源')
    const state = randomBytes(32).toString('base64url'),
      verifier = randomBytes(48).toString('base64url')
    const client = await transaction(pool, async (db) => {
      const { teamId, id } = req.actor
      const member = await db.query('SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR UPDATE', [teamId, id])
      if (!member.rows.length) throw httpError(403, '成员权限已变更')
      const application = await getXApp(db, req.actor, scope, undefined, true)
      let target = null
      if (req.body?.connectionId !== undefined) {
        const { rows: [conn] } = await db.query(
          "SELECT target_id FROM desk_connections WHERE id=$1 AND team_id=$2 AND owner_id=$3 AND active AND platform='x' AND x_app_scope=$4",
          [req.body.connectionId, teamId, id, scope])
        if (!conn) throw httpError(404, '没有可重新授权的 X 连接')
        target = conn.target_id
      }
      await db.query(
        `INSERT INTO desk_oauth(state,verifier,team_id,owner_id,expires_at,app_revision,redirect_uri,x_app_scope,x_target_id)
         VALUES($1,$2,$3,$4,now()+interval '10 minutes',$5,$6,$7,$8)`,
        [state, verifier, teamId, id, application.revision, redirect, scope, target])
      return application.clientId
    })
    const url = new URL('https://x.com/i/oauth2/authorize')
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: client,
      redirect_uri: redirect,
      state,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      scope: xScopes
    }).toString()
    return { url: url.href }
  })
  async function completeX(req) {
    const { state, code } = req.query
    if (typeof state !== 'string') throw httpError(400, '授权未完成，请从工作台重新连接')
    if (typeof code !== 'string' || !code || req.query.error) {
      await pool.query('DELETE FROM desk_oauth WHERE state=$1', [state])
      throw httpError(400, '未收到 X 授权，请返回工作台重新连接')
    }
    const {
      rows: [flow]
    } = await pool.query('UPDATE desk_oauth SET x_claimed=true WHERE state=$1 AND expires_at>now() AND NOT x_claimed RETURNING *', [
      state
    ])
    if (!flow) throw httpError(400, '授权已过期或已处理')
    const actor = { id: flow.owner_id, teamId: flow.team_id }
    const application = await getXApp(pool, actor, flow.x_app_scope, flow.app_revision)
    const tokens = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: flow.redirect_uri,
      code_verifier: flow.verifier
    }, application)
    if (!tokens?.access_token || !(Number(tokens.expires_in) > 0) ||
        (flow.x_app_scope === 'team' && (!tokens.refresh_token || (tokens.scope !== undefined &&
          !xScopes.split(' ').every(s => String(tokens.scope).split(' ').includes(s))))))
      throw httpError(422, 'X 未授予完整的账号、发帖、媒体和离线权限，请检查应用配置并重新授权')
    const account = (await xUser(tokens.access_token)).data
    if (!account?.id) throw httpError(502, '无法确认 X 账号')
    if (flow.x_target_id && flow.x_target_id !== account.id) {
      await pool.query('DELETE FROM desk_oauth WHERE state=$1', [state])
      throw httpError(409, '当前登录的 X 账号与原目标不一致，请切换到原账号后重新授权')
    }
    await transaction(pool, async (db) => {
      const active = await db.query(
        'SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR UPDATE',
        [flow.team_id, flow.owner_id]
      )
      if (!active.rows.length) throw httpError(403, '工作台权限已撤回')
      await getXApp(db, actor, flow.x_app_scope, application.revision, true)
      // Only the returned X grant is staged here. The public callback has no current Work identity.
      const result = seal({id:account.id, label:account.username || account.id,
        secret:{...tokens, expires_at: Date.now() + 1000 * tokens.expires_in}})
      const live = await db.query(
        'UPDATE desk_oauth SET x_ready_at=now(),x_result=$2 WHERE state=$1 AND expires_at>now() RETURNING state', [state, result])
      if (!live.rows.length) throw httpError(400, '授权已过期、已取消或已处理')
    })
    return 'X 已授权 @' + (account.username || account.id) + '。请返回工作台的「账号与 API」完成连接。'
  }
  app.post(base + '/connections/x/complete', async req => transaction(pool, async db => {
    const actor = req.actor, owner = [actor.teamId, actor.id]
    const member = await db.query('SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR UPDATE', owner)
    if (!member.rows.length) throw httpError(403, '工作台权限已撤回')
    const {rows} = await db.query(
      'SELECT state,x_app_scope,app_revision FROM desk_oauth WHERE team_id=$1 AND owner_id=$2 AND x_result IS NOT NULL AND expires_at>now() ORDER BY x_ready_at,state', owner)
    let connected = 0
    for (const flow of rows) {
      try {
        await getXApp(db, actor, flow.x_app_scope, flow.app_revision, true)
      } catch (error) {
        if (!error.waitingAuth) throw error
        await db.query('DELETE FROM desk_oauth WHERE state=$1', [flow.state])
        continue
      }
      const live = await db.query('DELETE FROM desk_oauth WHERE state=$1 AND expires_at>now() RETURNING x_result', [flow.state])
      if (!live.rows.length) continue
      const result = unseal(live.rows[0].x_result)
      const connection = await bindConnection(db, actor, 'x', result.id, result.label, result.secret, flow.app_revision, flow.x_app_scope)
      await db.query("UPDATE desk_deliveries SET status='scheduled',detail=NULL,version=version+1 WHERE connection_id=$1 AND status='waiting_auth'", [connection.id])
      connected++
    }
    return {connected}
  }))
  app.get('/v1/oauth/x/callback', async (req, reply) => {
    const browser = req.headers.accept?.includes('text/html')
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer')
    try {
      const message = await completeX(req)
      return browser ? reply.type('text/html; charset=utf-8').send(xAuthorizationPage(true, message)) : { message }
    } catch (err) {
      if (!browser) throw err
      const status = err.statusCode || 502
      return reply.code(status).type('text/html; charset=utf-8').send(xAuthorizationPage(false, err.statusCode ? err.message : '未能完成与 X 的连接，请稍后重试。'))
    }
  })
  app.get(base + '/deliveries', async (req) => {
    const attention = req.query?.attention === '1'
    if (attention) await transaction(pool, db => recoverOverdueDeliveries(db, req.actor))
    const result = await pool.query(
        `SELECT d.*, c.platform, c.target_id, c.label, m.redacted
           FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
           LEFT JOIN desk_post_monitor m ON m.delivery_id=d.id AND d.owner_id=$3
          WHERE d.team_id=$1 AND ($2::text IS NULL OR d.artifact_id=$2)
          AND (NOT $4::boolean OR (d.owner_id=$3 AND d.status IN ('failed','unknown')))
          ORDER BY d.scheduled_at DESC`,
        [req.actor.teamId, req.query?.artifactId || null, req.actor.id, attention]
      )
    return {items:result.rows.map(viewDelivery)}
  })
  app.get(base + '/deliveries/:id/attempts', async (req) => ({
    items: (
      await pool.query(
        `SELECT a.id,a.delivery_id,a.started_at,a.ended_at,a.result,a.detail FROM desk_delivery_attempts a
    JOIN desk_deliveries d ON d.id=a.delivery_id WHERE d.team_id=$1 AND d.id=$2 ORDER BY started_at`,
        [req.actor.teamId, req.params.id]
      )
    ).rows
  }))
  app.post(base + '/deliveries/:id/reconcile', (req) =>
    reconcile(pool, req.actor, req.params.id, req.body?.postId, undefined,
      (db, row, action) => withTelegramReader(db, row, action, accountAdapters?.telegramClient))
  )
  app.post(base + '/deliveries/:id/confirm-not-sent', async req => {
    const { version, confirmed } = req.body || {}
    if (!Number.isInteger(version) || confirmed !== true) throw httpError(400, '请先到平台确认这条帖子未发布')
    return transaction(pool, async db => {
      const {rows:[delivery]} = await db.query(`UPDATE desk_deliveries SET status='failed',
        detail='负责人已确认平台未发布',version=version+1,attempt_id=NULL,receipt=NULL,
        lease_until=NULL,online_ticket=NULL,ticket_expires=NULL
        WHERE team_id=$1 AND owner_id=$2 AND id=$3 AND version=$4 AND status='unknown' AND lease_until IS NULL
        RETURNING *`, [req.actor.teamId,req.actor.id,req.params.id,version])
      if (!delivery) throw httpError(409, '只可处理本人结果待核对且已停止发送的投递')
      await db.query(`INSERT INTO desk_delivery_attempts(id,delivery_id,ended_at,result,detail)
        VALUES($1,$2,now(),'confirmed_not_sent',$3)`, [randomUUID(),delivery.id,delivery.detail])
      return viewDelivery(delivery)
    })
  })
  app.post(base + '/deliveries/:id/return-to-drafts', async req => {
    const version = req.body?.version
    if (!Number.isInteger(version)) throw httpError(400, '请携带投递版本')
    const {teamId,id} = req.actor
    return transaction(pool, async db => {
      const {rows:[delivery]} = await db.query(`SELECT d.*,v.snapshot FROM desk_deliveries d JOIN desk_versions v
        ON v.team_id=d.team_id AND v.id=d.artifact_id AND v.version=d.artifact_version
        WHERE d.team_id=$1 AND d.owner_id=$2 AND d.id=$3 AND d.version=$4 AND d.status='failed' FOR UPDATE OF d`,
        [teamId,id,req.params.id,version])
      if (!delivery) throw httpError(409, '只可将本人失败的投递存回草稿')
      const snap = delivery.snapshot
      const sourceFiles = snap.data?.attachments || []
      const attachments = delivery.attachments.map(fileId => sourceFiles.find(f => f?.id === fileId) || fileId)
      const draft = await newDraft(db, req.actor, { title:snap.title, body:delivery.body, tags:snap.tags,
        data:{attachments,format:snap.data?.format || (snap.kind === 'script' ? 'script' : 'article')} })
      await db.query(`UPDATE desk_deliveries SET status='cancelled',detail='已跳过发送，内容已存入草稿',
        version=version+1,online_ticket=NULL,ticket_expires=NULL WHERE id=$1`, [delivery.id])
      return { draft }
    })
  })
  app.post(base + '/deliveries', async (req) => {
    const { artifactId, artifactVersion, connectionId, scheduledAt, requestId, attachmentIds } =
      req.body || {}
    const { id, teamId } = req.actor
    if (
      !Number.isInteger(artifactVersion) ||
      typeof requestId !== 'string' ||
      !requestId ||
      requestId.length > 160
    )
      throw httpError(400, '请携带成品版本和本次操作编号')
    return transaction(pool, async (db) => {
      const {
        rows: [conn]
      } = await db.query(
        'SELECT * FROM desk_connections WHERE id=$1 AND team_id=$2 AND owner_id=$3 AND active FOR SHARE',
        [connectionId, teamId, id]
      )
      const {
        rows: [artifact]
      } = await db.query(
        `SELECT v.snapshot FROM desk_versions v JOIN desk_records r ON v.team_id=r.team_id AND v.id=r.id
        WHERE v.team_id=$1 AND v.id=$2 AND v.version=$3 AND r.kind='artifact' FOR UPDATE OF v`,
        [teamId, artifactId, artifactVersion]
      )
      if (!conn || !artifact) throw httpError(404, '未找到已授权连接或此版本的成品')
      const snap = artifact.snapshot,
        permitted = (snap.data?.attachments || []).map((f) => (typeof f === 'string' ? f : f.id))
      if (snap.data?.making || snap.data?.handoff?.external)
        throw httpError(422, '这类成品请在浏览器发布，再登记实际帖子链接')
      const text = req.body.text ?? snap.body ?? ''
      const ids = attachmentIds ?? permitted
      if (
        typeof text !== 'string' ||
        !Array.isArray(ids) ||
        ids.length > 10 ||
        new Set(ids).size !== ids.length ||
        ids.some((i) => !permitted.includes(i))
      )
        throw httpError(400, '文案或附件选择无效')
      const media = await db.query(
        'SELECT id,mime FROM desk_files WHERE team_id=$1 AND id=ANY($2::text[])',
        [teamId, ids]
      )
      if (media.rows.length !== ids.length) throw httpError(400, '附件不可用')
      checkMedia(
        conn.platform,
        text,
        media.rows.map((f) => f.mime)
      )
      await checkDuplicateTarget(db,teamId,artifactId,artifactVersion,conn,id,requestId)
      const immediateTicket = !scheduledAt && onlineVerifier ? seal({ token: req.headers.authorization.slice(7) }) : null
      await db.query(
        `INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,attachments,request_id,scheduled_at,online_ticket,ticket_expires)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,CASE WHEN $11::text IS NOT NULL THEN now()+interval '10 minutes' END)
        ON CONFLICT(team_id,owner_id,request_id) DO NOTHING`,
        [
          randomUUID(),
          teamId,
          id,
          artifactId,
          artifactVersion,
          connectionId,
          text,
          JSON.stringify(ids),
          requestId,
          scheduledAt ? validDate(scheduledAt) : new Date(),
          immediateTicket
        ]
      )
      const {
        rows: [d]
      } = await db.query(
        'SELECT * FROM desk_deliveries WHERE team_id=$1 AND owner_id=$2 AND request_id=$3',
        [teamId, id, requestId]
      )
      if (
        d.artifact_id !== artifactId ||
        d.artifact_version !== artifactVersion ||
        d.connection_id !== connectionId ||
        d.body !== text ||
        JSON.stringify(d.attachments) !== JSON.stringify(ids)
      )
        throw httpError(409, '操作编号已用于其他投递')
      return viewDelivery({
        ...d,
        platform: conn.platform,
        target_id: conn.target_id,
        label: conn.label
      })
    })
  })
  app.patch(base + '/deliveries/:id', async (req) => {
    const { version, scheduledAt, cancel, retry } = req.body || {}
    if (!Number.isInteger(version) || (!scheduledAt && cancel !== true && retry !== true))
      throw httpError(400, '请选择改期、取消或重试')
    return transaction(pool,async db=>{
      if (retry === true && cancel === true) throw httpError(400, '请只选择一项操作')
      const date = scheduledAt ? validDate(scheduledAt) : null
      if (retry && date && date.getTime() <= Date.now()) throw httpError(400, '请选择未来的发送时间')
      if (retry && !cancel) {
        const {rows:[item]}=await db.query(
          `SELECT d.artifact_id,d.artifact_version,d.request_id,c.platform,c.target_id
           FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
           JOIN desk_versions v ON v.team_id=d.team_id AND v.id=d.artifact_id AND v.version=d.artifact_version
           WHERE d.team_id=$1 AND d.owner_id=$2 AND d.id=$3 AND d.status='failed' FOR UPDATE OF v`,
          [req.actor.teamId,req.actor.id,req.params.id])
        if(!item) throw httpError(409,'计划已变动或已执行')
        await checkDuplicateTarget(db,req.actor.teamId,item.artifact_id,item.artifact_version,item,req.actor.id,item.request_id)
      }
      const {
        rows: [d]
      } = await db.query(
        `UPDATE desk_deliveries SET scheduled_at=COALESCE($5,scheduled_at),version=version+1,
        status=CASE WHEN status='waiting_auth' AND $6='scheduled' THEN status ELSE $6 END,detail=NULL,
        online_ticket=$8,ticket_expires=CASE WHEN $8::text IS NOT NULL THEN now()+interval '10 minutes' END
        WHERE team_id=$1 AND owner_id=$2 AND id=$3 AND version=$4 AND status=ANY($7::text[]) RETURNING *`,
        [
          req.actor.teamId,
          req.actor.id,
          req.params.id,
          version,
          date || (retry ? new Date() : null),
          cancel ? 'cancelled' : 'scheduled',
          retry ? ['failed'] : ['scheduled','waiting_auth'],
          retry && !scheduledAt && onlineVerifier ? seal({token:req.headers.authorization.slice(7)}) : null
        ]
      )
      if (!d) throw httpError(409, '计划已变动或已执行')
      return viewDelivery(d)
    })
  })
  app.get(base + '/metrics', req => {
    const query=req.query??{}
    return Object.hasOwn(query,'ids') || Object.hasOwn(query,'person')
      ? coreTransaction(pool,req,false,(tx,actor)=>internalMetrics(tx,actor,query))
      : getReport(pool,req.actor.teamId,query)
  })
  addImportRoutes(app, pool, base)
  app.post(base + '/metrics/:id/history', (req) =>
    Promise.reject(httpError(410, '平台读数由团队采集连接按帖子发布时间定期观察，可从数据台查看实际读数'))
  )
  app.post(base + '/metrics/summary', (req) => reportSummary(pool, req.actor, req.body || {}))
  app.get(base + '/metrics/:id/telegram-graph', (req) => telegramGraph())
  app.post(base + '/metrics', (req) => saveManualReading(pool, req.actor, req.body))
  return boards
}
