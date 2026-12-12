import { httpError } from './jobs-feed.ts'
import { xPost } from './jobs-platform.ts'
import { credentials } from './worker.ts'
import { withTelegramReader } from './jobs-metrics.ts'
import { transaction } from './jobs.ts'
import { mismatch, verifyXMedia, verifyTelegramMessages } from './jobs-proof.ts'

function postNumber(input, platform) {
  if (/^[1-9]\d{0,19}$/.test(input)) return input
  try {
    const url = new URL(input)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return
    if (platform === 'x' && /^(?:www\.|mobile\.)?(?:x\.com|twitter\.com)$/.test(url.hostname))
      return url.pathname.match(/^\/(?:[\w]+\/status|i\/web\/status)\/([1-9]\d{0,19})(?:\/(?:photo|video)\/\d+)?\/?$/)?.[1]
    if (platform === 'telegram' && /^(?:t\.me|telegram\.me)$/.test(url.hostname))
      return url.pathname.match(/^\/(?:(?:s\/)?[\w]+|c\/\d+)\/([1-9]\d{0,19})\/?$/)?.[1]
  } catch { /* The input can also be a plain post number. */ }
}

// A person supplies a candidate link or number; the platform must still return a matching post.
export async function reconcile(db, actor, deliveryId, input, loadX = xPost, readTelegram = withTelegramReader) {
  const entries = typeof input === 'string' && input.length <= 4096 ? input.trim().split(/[\s,，]+/) : []
  const args = [actor.teamId, actor.id, deliveryId]
  const {
    rows: [d]
  } = await db.query(
    `SELECT d.*,c.platform,c.target_id,a.started_at,a.ended_at,a.media_proof FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
    JOIN desk_delivery_attempts a ON a.id=d.attempt_id
    WHERE d.team_id=$1 AND d.owner_id=$2 AND d.id=$3 AND d.status='unknown' AND c.active`,
    args
  )
  if (!d) throw httpError(404, '需要本人结果待核对的投递和有效连接')
  const ids = entries.map(entry => postNumber(entry,d.platform))
  if (!ids.length || ids.length > 10 || ids.some(id => !id) || new Set(ids).size !== ids.length)
    throw httpError(400, '请填写有效的平台帖子链接或编号，相册须按附件顺序填写')
  const postId = ids[0]
  const proof = d.media_proof || []
  if (d.attachments.length !== proof.length) mismatch('本次投递缺少平台附件核对凭证')
  const earliest = new Date(d.started_at).getTime() - 1000
  const latest = Math.min(Date.now()+60000, (d.ended_at ? new Date(d.ended_at).getTime() : earliest+20*60000)+60000)
  const inWindow = time => Number.isFinite(time) && time >= earliest && time <= latest
  let at, group
  if (d.platform === 'x') {
    if (ids.length !== 1) throw httpError(400, '一条 X 投递只对应一个帖号')
    const secret = await credentials(db, d.connection_id)
    const { data } = await loadX(secret.access_token, postId)
    if (data?.id !== postId || data.author_id !== d.target_id)
      throw httpError(422, '平台返回的帖子或作者不匹配')
    at = new Date(data.created_at)
    if (!inWindow(at.getTime()) || verifyXMedia(data,proof) !== d.body) mismatch('X 原帖正文或投递时间不匹配')
  } else {
    if (ids.length !== Math.max(1,proof.length) || ids.some(id => !Number.isSafeInteger(Number(id))))
      throw httpError(400, '请按附件顺序填写完整的频道消息号')
    const checked = await readTelegram(db,
      { ...d, receipt: { ids: [Number(postId)] } },
      (client, channel) => verifyTelegramMessages(client,channel,ids,proof,d.body,inWindow)
    )
    at = checked.at
    group = checked.group
  }
  const receipt = {
    confirmed: true,
    ids,
    sentAt: at.toISOString(),
    verifiedBy: actor.id,
    verifiedAt: new Date().toISOString(),
    ...(d.platform === 'telegram' ? { chatId: d.target_id, mediaGroupId:group || null } : {})
  }
  return transaction(db, async (tx) => {
    // Serialize links on this platform account and confirm membership a second time after the network call.
    await tx.query('SELECT id FROM desk_connections WHERE team_id=$1 AND platform=$2 AND target_id=$3 ORDER BY id FOR UPDATE',
      [actor.teamId,d.platform,d.target_id])
    const { rows } = await tx.query(
      `SELECT c.id FROM desk_connections c JOIN team_members m ON m.user_id=c.owner_id AND m.team_id=c.team_id
      WHERE c.id=$1 AND c.team_id=$2 AND c.owner_id=$3 AND c.active AND m.active FOR UPDATE OF c`,
      [d.connection_id, actor.teamId, actor.id]
    )
    if (!rows.length) throw httpError(403, '连接或成员已撤权')
    const taken = await tx.query(
      `SELECT 1 FROM desk_deliveries same JOIN desk_connections c ON c.id=same.connection_id
      WHERE same.team_id=$1 AND c.platform=$4 AND c.target_id=$5 AND same.id<>$2 AND same.status='sent'
      AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(same.receipt->'ids') v WHERE v=ANY($3::text[]))`,
      [actor.teamId,d.id,ids,d.platform,d.target_id]
    )
    if (taken.rows.length) throw httpError(409, '此平台编号已关联另一条投递')
    const saved = await tx.query(
      `UPDATE desk_deliveries SET status='sent',actual_at=$4,confirmed_at=now(),receipt=$5::jsonb,detail='负责人已核对平台原帖',version=version+1
      WHERE team_id=$1 AND owner_id=$2 AND id=$3 AND status='unknown' AND version=$6 AND attempt_id=$7 RETURNING id`,
      [...args, at, JSON.stringify(receipt),d.version,d.attempt_id]
    )
    if (!saved.rows.length) throw httpError(409, '投递状态已变化')
    return { id: d.id, status: 'sent', receipt }
  })
}
