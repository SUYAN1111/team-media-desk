import { getXApp, waitingAuth } from './accounts.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { httpError, readHotspots, feedUrl, subscriptionTerms } from './jobs-feed.ts'
import { recoverOverdueDeliveries, transaction } from './jobs.ts'
import { collectReadings } from './jobs-metrics.ts'
import { seal, unseal, tokenRequest, publish } from './jobs-platform.ts'
import { startWecom } from './jobs-wecom.ts'
import { syncDueWecomForms } from './wecom-forms.ts'
import { formWorkerSite } from './wecom-worker-sites.ts'
import { teamTelegramCredentials, checkTeamTelegramBeforeSend } from './team-publish-telegram.ts'

export async function credentials(pool, id) {
  return transaction(pool, async (db) => {
    const {
      rows: [conn]
    } = await db.query('SELECT * FROM desk_connections WHERE id=$1 AND active FOR UPDATE', [id])
    if (!conn) throw httpError(403, '发布连接已撤权')
    if (conn.platform === 'telegram' && conn.tg_user_id) return teamTelegramCredentials(db, conn)
    const application = conn.platform === 'x' ? await getXApp(db, {teamId:conn.team_id,id:conn.owner_id}, conn.x_app_scope, conn.app_revision) : null
    let secret = unseal(conn.secret)
    if (conn.platform === 'x' && Number(secret.expires_at) < Date.now() + 60000) {
      if (!secret.refresh_token) throw waitingAuth()
      const next = await tokenRequest({
        grant_type: 'refresh_token',
        refresh_token: secret.refresh_token
      }, application).catch(error => {
        if ([400,401,403].includes(error.upstreamStatus)) throw waitingAuth()
        throw error
      })
      secret = { ...secret, ...next, expires_at: Date.now() + Number(next.expires_in) * 1000 }
      await db.query('UPDATE desk_connections SET secret=$2 WHERE id=$1', [id, seal(secret)])
    }
    return {...secret, publishRevision:conn.auth_revision}
  })
}

export async function dispatchOne(
  pool,
  { verifyActor, verifyOnline, loadFile, send = publish, getSecret = credentials } = {}
) {
  const picked = await transaction(pool, async (db) => {
    await recoverOverdueDeliveries(db)
    const {
      rows: [d]
    } =
      await db.query(`SELECT d.*,c.platform,c.target_id FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
      WHERE status='scheduled' AND scheduled_at<=now() ORDER BY scheduled_at LIMIT 1 FOR UPDATE OF d SKIP LOCKED`)
    if (!d) return null
    const attempt = randomUUID()
    await db.query(
      `UPDATE desk_deliveries SET status='preparing',attempt_id=$2,lease_until=now()+interval '20 minutes',version=version+1 WHERE id=$1`,
      [d.id, attempt]
    )
    await db.query('INSERT INTO desk_delivery_attempts(id,delivery_id) VALUES($1,$2)', [attempt, d.id])
    return { ...d, attempt }
  })
  if (!picked) return false
  const actor = { teamId: picked.team_id, id: picked.owner_id }
  const permitted = async () => {
    if (picked.online_ticket) {
      if (!verifyOnline || new Date(picked.ticket_expires).getTime() <= Date.now())
        throw httpError(403, '即时发布授权已过期，请本人重新确认')
      const who = await verifyOnline(unseal(picked.online_ticket).token)
      if (who.id !== actor.id || !who.teamIds.includes(actor.teamId)) throw httpError(403, '个人 Work 授权已变更')
    } else {
      if (typeof verifyActor !== 'function') throw httpError(503, '没有可用的 Work 后台任务授权核验')
      await verifyActor(actor)
    }
    const { rows } = await pool.query(
      `SELECT 1 FROM team_members m JOIN desk_connections c ON c.team_id=m.team_id AND c.owner_id=m.user_id
      WHERE m.team_id=$1 AND m.user_id=$2 AND c.id=$3 AND m.active AND c.active`,
      [actor.teamId, actor.id, picked.connection_id]
    )
    if (!rows.length) throw httpError(403, '成员或发布连接已撤权')
  }
  let status = 'failed',
    receipt = null,
    detail = null
  let renewal: Promise<unknown> | undefined
  const heartbeat = setInterval(() => {
    if (renewal) return
    renewal = pool.query(`UPDATE desk_deliveries SET lease_until=now()+
      CASE WHEN status='sending' THEN interval '3 minutes' ELSE interval '20 minutes' END
      WHERE id=$1 AND attempt_id=$2 AND status IN('preparing','sending') AND lease_until>now()`,
      [picked.id,picked.attempt])
      .catch(error => console.error('无法续期发布任务', error.code || error.name))
      .finally(() => { renewal = undefined })
  },30_000)
  heartbeat.unref()
  try {
    await permitted()
    const secret = await getSecret(pool, picked.connection_id)
    const files = []
    for (const id of picked.attachments) {
      const read = loadFile || (await import('./files.ts')).readFileBytes
      files.push(await read(pool, actor.teamId, id))
    }
    const beforeSend = async (media = []) => {
      if (secret.tgUserId) await checkTeamTelegramBeforeSend(pool, actor.teamId, picked.target_id, secret)
      await permitted()
      await transaction(pool, async tx => {
        // Hold the member and target through the transition to sending. A concurrent
        // disconnect must either stop this delivery or observe it already in flight.
        const member = await tx.query('SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR SHARE',
          [actor.teamId, actor.id])
        if (!member.rows.length) throw httpError(403, '成员权限已撤回')
        if (!picked.online_ticket && (await tx.query(
          'SELECT 1 FROM desk_delegations WHERE team_id=$1 AND user_id=$2 AND ciphertext IS NULL',
          [actor.teamId, actor.id])).rows.length) throw httpError(403, '本人已撤回委托')
        const live = await tx.query(`SELECT 1 FROM desk_connections c
          WHERE c.id=$1 AND c.team_id=$2 AND c.owner_id=$3 AND c.active
            AND ($4::boolean OR (
              c.auth_revision IS NOT DISTINCT FROM $5
              AND (c.platform<>'x'
                OR (c.x_app_scope='team' AND EXISTS (SELECT 1 FROM desk_team_x_apps a WHERE a.team_id=c.team_id AND a.revision=c.app_revision))
                OR (c.x_app_scope='personal' AND EXISTS (SELECT 1 FROM desk_x_apps a WHERE a.team_id=c.team_id AND a.owner_id=c.owner_id AND a.revision=c.app_revision)))
              AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM desk_team_telegram_bots b
                WHERE b.team_id=c.team_id AND b.bot_id=c.tg_bot_id AND b.revision=$6))))
          FOR SHARE OF c`, [picked.connection_id,actor.teamId,actor.id,!('publishRevision' in secret),
            secret.publishRevision ?? null,secret.tgBotRevision ?? null])
        if (!live.rows.length) throw picked.platform === 'x' ? waitingAuth() : httpError(403, '频道发布连接已解除或更换')
        const { rowCount } = await tx.query(
          `UPDATE desk_deliveries SET status='sending',lease_until=now()+interval '3 minutes'
          WHERE id=$1 AND attempt_id=$2 AND status='preparing' AND lease_until>now()`,
          [picked.id, picked.attempt]
        )
        if (!rowCount) throw httpError(409, '任务租期或版本已过期')
        await tx.query('UPDATE desk_delivery_attempts SET media_proof=$2::jsonb WHERE id=$1',
          [picked.attempt, JSON.stringify(media)])
      })
    }
    receipt = await send(picked, secret, picked.body, files, fetch, beforeSend)
    status = receipt?.confirmed ? 'sent' : 'unknown'
    if (status === 'unknown') detail = '平台受理结果待核对，请勿重复发送'
  } catch (error) {
    status = error.waitingAuth || (picked.platform==='x' && error.upstreamStatus===401) ? 'waiting_auth' : error.uncertain ? 'unknown' : 'failed'
    detail = String(error.message).slice(0, 400)
  } finally {
    clearInterval(heartbeat)
    await renewal
  }
  await transaction(pool, async (db) => {
    const done = await db.query(
      `UPDATE desk_deliveries SET status=$3,receipt=$4::jsonb,detail=$5,
      confirmed_at=CASE WHEN $3='sent' THEN now() END,
      actual_at=CASE WHEN $3='sent' THEN $6::timestamptz END,
      lease_until=NULL,online_ticket=NULL,ticket_expires=NULL,version=version+1 WHERE id=$1 AND attempt_id=$2 AND status IN('preparing','sending','unknown')`,
      [
        picked.id,
        picked.attempt,
        status,
        receipt ? JSON.stringify(receipt) : null,
        detail,
        receipt?.sentAt || null
      ]
    )
    if (done.rowCount)
      await db.query(
        'UPDATE desk_delivery_attempts SET ended_at=now(),result=$2,detail=$3 WHERE id=$1',
        [picked.attempt, status, detail]
      )
  })
  return true
}
export async function tickJobs(pool, options = {}) {
  const subs = await pool.query(
    "SELECT DISTINCT coalesce(f.query,'') AS query FROM teams t LEFT JOIN desk_feed_settings f ON f.team_id=t.id"
  )
  for (const query of new Set<string>(subs.rows.flatMap((r) => subscriptionTerms(r.query)))) {
    const cached = await pool.query('SELECT succeeded_at FROM desk_feed_cache WHERE feed_key=$1', [
      feedUrl(query).href
    ])
    if (
      cached.rows[0]?.succeeded_at &&
      Date.now() - new Date(cached.rows[0].succeeded_at).getTime() < 86400000
    )
      continue
    try {
      await readHotspots(pool, query)
    } catch {
      /* status and last success exposed in the feed */
    }
  }
  await pool.query('DELETE FROM desk_oauth WHERE expires_at < now()')
  await pool.query("UPDATE desk_deliveries SET online_ticket=NULL,ticket_expires=NULL WHERE ticket_expires<now() AND status NOT IN('scheduled','preparing','sending')")
  await pool.query('DELETE FROM desk_tg_logins WHERE expires_at < now()')
  await pool.query('DELETE FROM desk_team_tg_pairings WHERE expires_at < now()')
  await pool.query(`DELETE FROM desk_feed_cache WHERE (succeeded_at<now()-interval '7 days' AND next_fetch<now())
    OR (succeeded_at IS NULL AND next_fetch<now()-interval '7 days')`)
}
export async function startJobs(pool, options = {}) {
  if (typeof options.verifyActor !== 'function' || typeof options.verifyOnline !== 'function')
    throw new Error('后台服务需要配置 Work 成员和离线任务授权核验')
  const controller = new AbortController()
  const site = formWorkerSite(pool, process.env.WECOM_FORM_SERVER_URL)
  const stopBots = await startWecom(pool, options.verifyActor)
  async function loop(task, delay) {
    while (!controller.signal.aborted) {
      try {
        await task()
      } catch (err) {
        console.error('运营任务执行失败', err.message)
      }
      try {
        await pause(delay, undefined, { signal: controller.signal })
      } catch {
        break
      }
    }
  }
  const running = Promise.all([
    loop(() => site.heartbeat(), 30000),
    loop(() => syncDueWecomForms(pool, {...options, canRunTeam:site.canRunTeam}), 30000),
    loop(async () => { for (let n=0;n<10;n++) if (!(await dispatchOne(pool, options))) break }, 1000),
    loop(() => collectReadings(pool), 5000),
    loop(() => tickJobs(pool, options), 15000)
  ])
  return async () => {
    controller.abort()
    stopBots()
    await running
  }
}
