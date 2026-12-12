import { Readable } from 'node:stream'
import { createIdea, writeCoreVersion } from './core.ts'
import { saveFile } from './files.ts'
import { transaction } from './jobs.ts'

export async function archiveWecom(db, binding, frame, download?) {
  const body = frame?.body,
    parts = body?.mixed?.msg_item || []
  const text =
    body?.text?.content ??
    parts
      .filter((p) => p.msgtype === 'text')
      .map((p) => p.text.content)
      .join('\n')
  const images = body?.image
    ? [body.image]
    : parts.filter((p) => p.msgtype === 'image').map((p) => p.image)
  if (
    body?.chattype !== 'single' ||
    body?.aibotid !== binding.botId ||
    body?.from?.userid !== binding.senderId ||
    !body?.msgid ||
    typeof text !== 'string' ||
    (!text.trim() && !images.length)
  )
    return null
  return transaction(db, async (tx) => {
    const members = await tx.query(
      'SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR UPDATE',
      [binding.teamId, binding.ownerId]
    )
    if (!members.rows.length) return null
    const key = [binding.enterpriseId, binding.botId, body.msgid]
    const insert = await tx.query(
      `INSERT INTO desk_inbound(enterprise_id,bot_id,msg_id,team_id,owner_id,raw_text)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [...key, binding.teamId, binding.ownerId, text]
    )
    if (!insert.rowCount) {
      return (
        await tx.query(
          'SELECT idea_id FROM desk_inbound WHERE enterprise_id=$1 AND bot_id=$2 AND msg_id=$3',
          key
        )
      ).rows[0]?.idea_id
    }
    const target = ((images.length &&
      (String(body.quote?.text?.content || '').match(/已存入你的灵感，编号 ([\da-f-]{36})/i) ||
        text.trim().match(/^补图\s+([\da-f-]{36})$/i))) ||
      [])[1]
    let prior
    if (target) {
      prior = (
        await tx.query(
          "SELECT * FROM desk_records WHERE team_id=$1 AND id=$2 AND kind='idea' AND author_id=$3 FOR UPDATE",
          [binding.teamId, target, binding.ownerId]
        )
      ).rows[0]
      if (!prior) throw new Error('补图需要本人的灵感编号')
    }
    const attachments = []
    for (const image of images) {
      if (!download) throw new Error('未连接企微附件下载')
      const { buffer } = await download(image.url, image.aeskey)
      const ext = buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
        ? 'png'
        : buffer.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
          ? 'jpg'
          : buffer.subarray(0, 3).toString() === 'GIF'
            ? 'gif'
            : buffer.subarray(8, 12).toString() === 'WEBP'
              ? 'webp'
              : null
      if (!ext) throw new Error('企微图片格式不受支持')
      const file = await saveFile(
        tx,
        binding.teamId,
        binding.ownerId,
        '企微图片.' + ext,
        Readable.from(buffer)
      )
      attachments.push(file)
    }
    let card
    if (prior) {
      const data = { ...prior.data, attachments: [...(prior.data.attachments || []), ...attachments] }
      const {
        rows: [updated]
      } = await tx.query(
        `UPDATE desk_records SET data=$3::jsonb,version=version+1,modified_at=now()
        WHERE team_id=$1 AND id=$2 RETURNING *`,
        [binding.teamId, target, JSON.stringify(data)]
      )
      card = await writeCoreVersion(tx, updated)
    } else {
      card = await createIdea(
        tx,
        { teamId: binding.teamId, id: binding.ownerId },
        {
          title: [...text.trim()].slice(0, 70).join('') || '企微图片',
          body: text,
          data: { attachments },
          source: { type: 'wecom', messageId: body.msgid }
        }
      )
    }
    await tx.query(
      'UPDATE desk_inbound SET idea_id=$4 WHERE enterprise_id=$1 AND bot_id=$2 AND msg_id=$3',
      [...key, card.id]
    )
    return card.id
  })
}
function listenForFormEntry(pool, binding, client) {
  async function reply(frame) {
    const body = frame?.body
    if (!body?.msgid || body.aibotid !== binding.botId || !body.from?.userid) return
    if (body.from.corpid && body.from.corpid !== binding.enterpriseId) return
    const welcome = body.msgtype === 'event' && body.event?.eventtype === 'enter_chat'
    // enter_chat is single-chat only. The SDK marks chattype optional for events.
    if (!(body.chattype === 'single' || (welcome && !body.chattype && !body.chatid))) return
    if (!welcome && !(body.msgtype === 'text' && body.text?.content?.trim() === '记灵感')) return
    try {
      const { rows } = await pool.query(
        "SELECT config->>'formUrl' AS url FROM desk_wecom_forms WHERE team_id=$1 AND enabled AND config->>'corpId'=$2",
        [binding.teamId,binding.enterpriseId]
      )
      if (!rows[0]?.url) return
      const content = '打开团队灵感收集表，填写文字或添加附件后提交。\n' + rows[0].url
      if (welcome) await client.replyWelcome(frame, {msgtype:'text',text:{content}})
      else await client.replyStream(frame, 'desk-form-' + body.msgid, content, true)
    } catch {
      console.error('企微收集表入口回复失败，消息编号', body.msgid)
    }
  }
  client.on('message.text', reply)
  client.on('event.enter_chat', reply)
}

export async function startWecom(pool, verifyActor, createClient?) {
  const configs = JSON.parse(process.env.TEAM_WECOM_BOTS || '[]')
  if (!Array.isArray(configs)) throw new Error('企微机器人配置必须是列表')
  if (!configs.length) return () => {}
  if (!createClient) {
    const sdk = await import('@wecom/aibot-node-sdk')
    const WSClient = sdk.WSClient ?? sdk.default?.WSClient
    if (!WSClient) throw new Error('企微 SDK 未导出 WSClient')
    createClient = options => new WSClient(options)
  }
  const seen = new Set()
  for (const binding of configs) {
    if (
      !binding?.botId ||
      !binding.secret ||
      !binding.enterpriseId ||
      (binding.mode !== 'form-entry' && (!binding.ownerId || !binding.senderId)) ||
      !binding.teamId ||
      seen.has(binding.botId)
    )
      throw new Error('企微绑定缺必填字段或重复绑定机器人')
    seen.add(binding.botId)
  }
  const clients = configs.map((binding) => {
    const client = createClient({ botId: binding.botId, secret: binding.secret })
    if (binding.mode === 'form-entry') {
      listenForFormEntry(pool,binding,client)
      client.connect()
      return client
    }
    const onMessage = async (frame) => {
      try {
        await verifyActor({ teamId: binding.teamId, id: binding.ownerId })
        const id = await archiveWecom(pool, binding, frame, (url, key) => client.downloadFile(url, key))
        if (id)
          await client.replyStream(frame, 'desk-' + frame.body.msgid, '已存入你的灵感，编号 ' + id, true)
      } catch {
        console.error('企微归档或确认失败，消息编号', frame?.body?.msgid)
      }
    }
    for (const event of ['message.text', 'message.image', 'message.mixed']) client.on(event, onMessage)
    client.connect()
    return client
  })
  return () => {
    for (const client of clients) client.disconnect()
  }
}
