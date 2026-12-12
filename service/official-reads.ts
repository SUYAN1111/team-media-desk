import { httpError } from './jobs-feed.ts'

export const officialMetrics = {
  x: ['impression_count', 'like_count', 'reply_count', 'retweet_count', 'quote_count', 'bookmark_count'],
  telegram: ['views', 'forwards']
}
export async function readXPosts(bearer: string, ids: string[], request = fetch) {
  if (!ids.length || ids.length > 100 || ids.some((id) => !/^\d{1,20}$/.test(id)))
    throw httpError(400, '需要有效的 X 帖子编号')
  const url = new URL('https://api.x.com/2/tweets')
  url.searchParams.set('ids', [...new Set(ids)].join(','))
  url.searchParams.set('tweet.fields', 'public_metrics,author_id,created_at')
  const response = await request(url, {
    headers: { authorization: 'Bearer ' + bearer },
    redirect: 'error',
    signal: AbortSignal.timeout(20000)
  })
  if (!response.ok) {
    const reset = Number(response.headers.get('x-rate-limit-reset'))
    const rawRetry = response.headers.get('retry-after')
    const retry = rawRetry && /^\d+$/.test(rawRetry) ? Number(rawRetry) :
      rawRetry ? (Date.parse(rawRetry)-Date.now())/1000 : 0
    throw Object.assign(httpError(502, 'X 读取接口返回 HTTP ' + response.status), {
      rateLimited: response.status === 429,
      retryAfter: retry > 0 ? retry : reset > 0 ? Math.max(1,reset-Date.now()/1000) : 900,
      permission: response.status === 401 || response.status === 403
    })
  }
  return (await response.json()).data || []
}
export async function telegramClient(secret, run) {
  const { TelegramClient, Api } = await import('teleproto')
  const { StringSession } = await import('teleproto/sessions/index.js')
  const client = new TelegramClient(new StringSession(secret.session || ''), secret.apiId, secret.apiHash, {
    connectionRetries: 1,
    requestRetries: 1,
    autoReconnect: false,
    floodSleepThreshold: 0
  })
  client.setLogLevel('none')
  try {
    await client.connect()
    return await run(client, Api)
  } catch (err) {
    if (err.statusCode) throw err
    const known = String(err.errorMessage || '')
    if (
      [
        'PHONE_CODE_INVALID',
        'PHONE_CODE_EXPIRED',
        'PASSWORD_HASH_INVALID',
        'PHONE_NUMBER_INVALID',
        'API_ID_INVALID'
      ].includes(known)
    )
      throw httpError(400, 'Telegram 验证失败：' + known)
    if (known.startsWith('FLOOD_WAIT') || err.code===420) {
      const seconds = Number(err.seconds || known.match(/(\d+)$/)?.[1])
      const retryAfter = Number.isSafeInteger(seconds) && seconds>0 ? seconds : 900
      throw Object.assign(httpError(429,'Telegram 要求等待 '+retryAfter+' 秒后再采集'),{rateLimited:true,retryAfter})
    }
    if (['CHANNEL_PRIVATE','CHANNEL_INVALID','CHAT_ADMIN_REQUIRED','USER_BANNED_IN_CHANNEL',
      'AUTH_KEY_UNREGISTERED','SESSION_REVOKED','USER_DEACTIVATED'].includes(known))
      throw Object.assign(httpError(403,'Telegram 监测账号或频道访问权限已失效，请重新授权'),{
        permission:true, accountRevoked:['AUTH_KEY_UNREGISTERED','SESSION_REVOKED','USER_DEACTIVATED'].includes(known)
      })
    throw httpError(502, 'Telegram 连接或访问失败，请检查账号、频道权限和网络')
  } finally {
    await client.disconnect()
  }
}
export async function startTelegram(secret) {
  return telegramClient(secret, async (client) => {
    const sent = await client.sendCode({ apiId: secret.apiId, apiHash: secret.apiHash }, secret.phone)
    if (sent.emailRequired) throw httpError(422, '请先在 Telegram 完成电子邮箱设置后重试')
    return {
      ...secret,
      hash: sent.phoneCodeHash,
      emailCode: !!sent.emailCodeSent,
      session: client.session.save()
    }
  })
}
export async function finishTelegram(secret, step: string, input: string) {
  return telegramClient(secret, async (client, Api) => {
    if (step === 'code') {
      try {
        await client.invoke(
          new Api.auth.SignIn({
            phoneNumber: secret.phone,
            phoneCodeHash: secret.hash,
            ...(secret.emailCode
              ? { emailVerification: new Api.EmailVerificationCode({ code: input }) }
              : { phoneCode: input })
          })
        )
      } catch (err) {
        if (err.errorMessage === 'SESSION_PASSWORD_NEEDED')
          return { step: 'password', secret: { ...secret, session: client.session.save() } }
        throw err
      }
    } else {
      const { computeCheck } = await import('teleproto/Password.js')
      const challenge = await client.invoke(new Api.account.GetPassword())
      await client.invoke(new Api.auth.CheckPassword({ password: await computeCheck(challenge, input) }))
    }
    const me = await client.getMe()
    if (!me || me.bot) throw httpError(403, '请选择 Telegram 用户账号')
    const channels = []
    for await (const item of client.iterDialogs({})) {
      const chat = item.entity
      if (chat?.broadcast && chat.accessHash)
        channels.push({
          id: '-100' + chat.id.toString(),
          label: chat.title,
          hash: chat.accessHash.toString()
        })
    }
    return {
      step: 'channels',
      secret: { apiId: secret.apiId, apiHash: secret.apiHash, accountId:String(me.id), session: client.session.save(), channels }
    }
  })
}
export async function channelPeer(Api, channel) {
  const bigInt = (await import('big-integer')).default
  return new Api.InputPeerChannel({
    channelId: bigInt(channel.id.slice(4)),
    accessHash: bigInt(channel.hash)
  })
}
export async function readTelegramPosts(client, Api, channel, ids) {
  const peer = await channelPeer(Api, channel)
  const values = await client.getMessages(peer, { ids: ids.map(Number) })
  return values.filter(Boolean).map((msg) => ({
    id: String(msg.id),
    views: msg.views,
    forwards: msg.forwards,
    created_at:
      Number.isSafeInteger(msg.date) && msg.date > 0 ? new Date(msg.date * 1000).toISOString() : null
  }))
}
