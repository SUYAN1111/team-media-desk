import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { transaction } from './jobs.ts'
import { httpError } from './jobs-feed.ts'
import { seal, unseal, telegramCall, telegramCheck } from './jobs-platform.ts'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const unavailable = () => Object.assign(httpError(403, '团队 Telegram 发布授权已失效，请重新连接频道'), { waitingAuth: true })

async function member(db, actor, admin = false) {
  const { rows: [row] } = await db.query(
    'SELECT role FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR SHARE',
    [actor.teamId, actor.id]
  )
  if (!row || (admin && row.role !== 'admin')) throw httpError(403, '没有此团队的操作权限')
}

async function botFor(db, teamId, lock = false) {
  const { rows: [bot] } = await db.query('SELECT * FROM desk_team_telegram_bots WHERE team_id=$1' +
    (lock ? ' FOR UPDATE' : ''), [teamId])
  if (!bot) throw httpError(409, '管理员尚未连接团队 Telegram 机器人')
  return bot
}

async function assertChannelAdmin(token, target, tgUserId) {
  let membership
  try {
    membership = await telegramCall(token, 'getChatMember', { chat_id: target, user_id: Number(tgUserId) })
  } catch (error) {
    if ([400, 401, 403].includes(error.upstreamStatus)) throw unavailable()
    throw error
  }
  if (String(membership.user?.id) !== tgUserId ||
    !(membership.status === 'creator' || (membership.status === 'administrator' && membership.can_post_messages === true)))
    throw Object.assign(httpError(403, '此 Telegram 账号没有该频道的发帖权限'), { waitingAuth: true })
}

export async function teamTelegramCredentials(db, conn) {
  const { rows: [bot] } = await db.query('SELECT * FROM desk_team_telegram_bots WHERE team_id=$1 AND bot_id=$2',
    [conn.team_id, conn.tg_bot_id])
  if (!bot) throw unavailable()
  return { token: unseal(bot.secret), tgUserId: conn.tg_user_id, tgBotRevision: bot.revision, publishRevision: conn.auth_revision }
}

export async function checkTeamTelegramBeforeSend(db, teamId, target, secret) {
  await assertChannelAdmin(secret.token, target, secret.tgUserId)
  const live = await db.query('SELECT 1 FROM desk_team_telegram_bots WHERE team_id=$1 AND revision=$2',
    [teamId, secret.tgBotRevision])
  if (!live.rows.length) throw unavailable()
}

async function disconnectTargets(db, teamId) {
  await db.query("UPDATE desk_connections SET active=false, secret='', auth_revision=$2, last_error='团队机器人已断开，请重新绑定' WHERE team_id=$1 AND tg_user_id IS NOT NULL",
    [teamId, randomUUID()])
  await db.query(`UPDATE desk_deliveries SET status='cancelled',detail='团队机器人已断开',online_ticket=NULL,
    ticket_expires=NULL,version=version+1 WHERE team_id=$1 AND status IN ('scheduled','waiting_auth') AND connection_id IN
    (SELECT id FROM desk_connections WHERE team_id=$1 AND tg_user_id IS NOT NULL)`, [teamId])
}

// Consume one batch for the whole bot. Commit pairings and cursor together so one
// member's confirmation never acknowledges another member's unread /start first.
async function pollStarts(db, bot, token) {
  if (Date.now() - new Date(bot.last_poll_at || 0).getTime() < 1000) return
  const args: any = { timeout: 0, limit: 100, allowed_updates: ['message'] }
  // After a week of inactivity Telegram can select a random new update id.
  if (Date.now() - new Date(bot.last_update_at || 0).getTime() < 6 * 86400000) args.offset = Number(bot.next_offset)
  const updates = await telegramCall(token, 'getUpdates', args)
  if (!Array.isArray(updates)) throw httpError(502, 'Telegram 更新格式错误')
  let next = null
  for (const update of updates) {
    if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) throw httpError(502, 'Telegram 更新序号无效')
    next = Math.max(next || 0, update.update_id + 1)
    const msg = update.message
    if (msg?.chat?.type !== 'private' || msg.from?.is_bot !== false || msg.forward_origin ||
      !Number.isSafeInteger(msg.from.id) || msg.from.id <= 0 || msg.chat.id !== msg.from.id) continue
    const match = /^\/start ([\w-]{32})$/.exec(msg.text || '')
    if (match) await db.query(
      'UPDATE desk_team_tg_pairings SET tg_user_id=$3 WHERE team_id=$1 AND start_hash=$2 AND tg_user_id IS NULL AND expires_at>now()',
      [bot.team_id, digest(match[1]), String(msg.from.id)]
    )
  }
  await db.query(`UPDATE desk_team_telegram_bots SET last_poll_at=now(),next_offset=coalesce($2,next_offset),
    last_update_at=CASE WHEN $2::bigint IS NULL THEN last_update_at ELSE now() END WHERE team_id=$1`, [bot.team_id, next])
}

export function registerTeamTelegram(app, pool, base) {
  const config = base + '/accounts/telegram-bot'
  app.get(config, async (req) => {
    const { rows: [bot] } = await pool.query('SELECT username FROM desk_team_telegram_bots WHERE team_id=$1', [req.actor.teamId])
    return { configured: !!bot, username: bot?.username || null }
  })
  app.put(config, async (req) => {
    const { actor } = req
    if (actor.role !== 'admin') throw httpError(403, '仅管理员可配置团队机器人')
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : ''
    if (token.length > 256 || !/^\d+:[\w-]+$/.test(token))
      throw httpError(400, '请输入有效的 Telegram Bot token')
    const identity = await telegramCall(token, 'getMe', {})
    if (identity.is_bot !== true || !Number.isSafeInteger(identity.id) || identity.id <= 0 ||
      !/^[a-zA-Z0-9_]{1,32}$/.test(identity.username || '')) throw httpError(422, '无法验证机器人的身份')
    const hook = await telegramCall(token, 'getWebhookInfo', {})
    if (typeof hook.url !== 'string' || hook.url) throw httpError(409, '请选择工作台专用机器人，该机器人已连接其他接收服务')
    try {
      await transaction(pool, async (db) => {
        await member(db, actor, true)
        await db.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE', [actor.teamId])
        const { rows: [old] } = await db.query('SELECT bot_id,username,secret FROM desk_team_telegram_bots WHERE team_id=$1 FOR UPDATE', [actor.teamId])
        if (old?.bot_id === String(identity.id) && unseal(old.secret) === token) {
          if (old.username !== identity.username)
            await db.query('UPDATE desk_team_telegram_bots SET username=$2 WHERE team_id=$1', [actor.teamId,identity.username])
          return
        }
        if (old && old.bot_id !== String(identity.id)) {
          await disconnectTargets(db, actor.teamId)
          await db.query('DELETE FROM desk_team_telegram_bots WHERE team_id=$1', [actor.teamId])
        }
        await db.query(`INSERT INTO desk_team_telegram_bots(team_id,bot_id,username,secret,revision) VALUES($1,$2,$3,$4,$5)
          ON CONFLICT(team_id) DO UPDATE SET secret=excluded.secret,username=excluded.username,revision=excluded.revision`,
          [actor.teamId, String(identity.id), identity.username, seal(token), randomUUID()])
      })
    } catch (error) {
      if (error.code === '23505') throw httpError(409, '该机器人已用于另一个团队，请使用专用机器人')
      throw error
    }
    return { configured: true, username: identity.username }
  })
  app.delete(config, async (req) => transaction(pool, async (db) => {
    await member(db, req.actor, true)
    await db.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE', [req.actor.teamId])
    await db.query('SELECT team_id FROM desk_team_telegram_bots WHERE team_id=$1 FOR UPDATE', [req.actor.teamId])
    await disconnectTargets(db, req.actor.teamId)
    await db.query('DELETE FROM desk_team_telegram_bots WHERE team_id=$1', [req.actor.teamId])
    return { configured: false, username: null }
  }))

  app.post(base + '/connections/telegram/start', async (req) => {
    const actor = req.actor, target = req.body?.targetId
    if (typeof target !== 'string' || !/^(@[a-zA-Z\d_]{1,32}|-\d{1,18})$/.test(target.trim()))
      throw httpError(400, '请输入频道的 @频道名或数字编号')
    const bot = await botFor(pool, actor.teamId)
    const channel = await telegramCheck(unseal(bot.secret), target.trim())
    const start = randomBytes(24).toString('base64url'), id = randomUUID()
    const expiresAt = await transaction(pool, async (db) => {
      await member(db, actor)
      const current = await botFor(db, actor.teamId, true)
      if (current.revision !== bot.revision) throw httpError(409, '团队机器人已变更，请重新开始')
      const { rows: [pair] } = await db.query(`INSERT INTO desk_team_tg_pairings(id,team_id,owner_id,target_id,label,start_hash,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes') ON CONFLICT(team_id,owner_id) DO UPDATE SET
        id=excluded.id,target_id=excluded.target_id,label=excluded.label,start_hash=excluded.start_hash,
        expires_at=excluded.expires_at,tg_user_id=NULL,code_hash=NULL,tries=0 RETURNING expires_at`,
        [id, actor.teamId, actor.id, channel.id, String(channel.label || channel.id).slice(0,120), digest(start)])
      return pair.expires_at
    })
    return { url: 'https://t.me/' + bot.username + '?start=' + start, challengeId: id, expiresAt, channelLabel: channel.label }
  })
  app.post(base + '/connections/telegram/confirm', async (req) => {
    const { actor } = req, { challengeId, code } = req.body || {}
    if (typeof challengeId !== 'string' || challengeId.length !== 36) throw httpError(400, '无效的连接请求')
    if (code !== undefined && (typeof code !== 'string' || !/^\d{8}$/.test(code))) throw httpError(400, '请输入 8 位验证码')
    const result = await transaction(pool, async (db) => {
      await member(db, actor)
      const bot = await botFor(db, actor.teamId, true), token = unseal(bot.secret)
      const load = async () => (await db.query(`SELECT * FROM desk_team_tg_pairings WHERE id=$1 AND team_id=$2
        AND owner_id=$3 AND expires_at>clock_timestamp() AND tries<5 FOR UPDATE`, [challengeId, actor.teamId, actor.id])).rows[0]
      let pair = await load()
      if (!pair) throw httpError(410, '验证已失效，请重新连接频道')
      if (!pair.tg_user_id) {
        await pollStarts(db, bot, token)
        pair = await load()
      }
      if (!pair?.tg_user_id) return { error: 409, message: '请先点开 Telegram 私聊，点击开始，再回来获取验证码' }
      if (code === undefined && pair.code_hash) return { needsCode: true }
      const share = [pair.id, pair.tg_user_id, bot.bot_id].join(':')
      if (code !== undefined && (!pair.code_hash || pair.code_hash !== digest(share + ':' + code))) {
        await db.query('UPDATE desk_team_tg_pairings SET tries=tries+1 WHERE id=$1', [pair.id])
        return { error: 400, message: '验证码不正确，多次错误后需重新连接' }
      }
      await assertChannelAdmin(token, pair.target_id, pair.tg_user_id)
      if (code === undefined) {
        const pin = String(randomInt(100000000)).padStart(8, '0')
        await db.query('UPDATE desk_team_tg_pairings SET code_hash=$2 WHERE id=$1', [pair.id, digest(share + ':' + pin)])
        return { needsCode: true, notification: { token, chat: pair.tg_user_id, label: pair.label, pin } }
      }
      // Re-check the bot too; permissions/channel title may have changed since start.
      const channel = await telegramCheck(token, pair.target_id)
      if (channel.id !== pair.target_id) throw httpError(403, '频道身份已变更，请重新连接')
      const claimed = await db.query('DELETE FROM desk_team_tg_pairings WHERE id=$1 AND expires_at>clock_timestamp()', [pair.id])
      if (!claimed.rowCount) throw httpError(410, '验证已过期，请重新连接')
      const { rows: [row] } = await db.query(`INSERT INTO desk_connections
        (id,team_id,owner_id,platform,target_id,label,secret,tg_bot_id,tg_user_id,auth_revision,checked_at)
        VALUES($1,$2,$3,'telegram',$4,$5,'',$6,$7,$8,now()) ON CONFLICT(team_id,owner_id,platform,target_id)
        DO UPDATE SET label=excluded.label,secret='',tg_bot_id=excluded.tg_bot_id,tg_user_id=excluded.tg_user_id,
        active=true,auth_revision=excluded.auth_revision,checked_at=now(),last_error=NULL RETURNING id,label,checked_at`,
        [randomUUID(), actor.teamId, actor.id, channel.id, String(channel.label || channel.id).slice(0,120),
          bot.bot_id, pair.tg_user_id, randomUUID()])
      await db.query("UPDATE desk_deliveries SET status='scheduled',detail=NULL,version=version+1 WHERE connection_id=$1 AND status='waiting_auth'", [row.id])
      return { id: row.id, platform: 'telegram', source: 'team', targetId: channel.id, label: row.label, active: true, checkedAt: row.checked_at }
    })
    if (result.error) throw httpError(result.error, result.message)
    if (result.notification) {
      // Reserve the code before sending. Even if the network loses the response,
      // retrying the same request cannot repeatedly message the Telegram account.
      const { token, chat, label, pin } = result.notification
      try {
        await telegramCall(token, 'sendMessage', { chat_id: chat, text: '你正在将频道「' + label +
          '」绑定到团队工作台。验证码 ' + pin + '。仅在你本人发起的工作台页面输入，请勿转发。' })
      } catch {
        throw httpError(502, '验证码发送结果未确认，请查看 Telegram 私聊。如未收到，请重新发起频道连接')
      }
      return { needsCode: true }
    }
    return result
  })
}
