import { createHash } from 'node:crypto'

export function observeWorkConsent(ctx) {
  const suite = () => ctx.get?.('ipolloServices')
  const pendingFiles = new WeakMap()
  let pendingConnections = new WeakMap()
  function accountSnapshot() {
    const account = suite()?.account
    if (!account) return null
    const generation = account.generation ?? suite().generation
    return { account, current: () => suite()?.account === account && (account.generation ?? suite().generation) === generation }
  }
  // The log identifies user input but does not stamp the account on each attachment.
  // Observe it live so files left in an older, shared local profile cannot be claimed.
  const unsubscribe = ctx.on?.('session/event', (session,event) => {
    if (event.type !== 'user/message' || event.data.source?.kind !== 'user') return
    pendingConnections.delete(session)
    const blocks = event.data.content || []
    const explicit = blocks.length === 1 && blocks[0].type === 'text' &&
      /^(?:请)?(?:(?:用|使用)(?:我(?:的)?|当前的?)?(?:iPollo)?Work账号)?连接(?:团队)?(?:社媒)?工作台[。！!]?$/i.test(blocks[0].text.replace(/\s+/g,''))
    if (!explicit && !blocks.some(b => ['image','file'].includes(b.type) && b.attachment)) return
    const snapshot = accountSnapshot()
    if (!snapshot) return
    if (explicit) {
      pendingConnections.set(session,{snapshot,expiry:Date.now()+5*60000})
      return
    }
    if (!pendingFiles.has(session)) pendingFiles.set(session,new Map())
    pendingFiles.get(session).set(event.seq,snapshot)
  })
  return {
    close() { if (typeof unsubscribe === 'function') unsubscribe() },
    resetConnections() { pendingConnections = new WeakMap() },
    accountSnapshot,
    pendingFiles,
    takeConsent(session) {
      const consent = pendingConnections.get(session)
      pendingConnections.delete(session)
      return Boolean(consent && consent.expiry > Date.now() && consent.snapshot.current())
    }
  }
}

// These records belong to the desk. The Work account grant stays with its issuer.
export function workIdentity(ctx, serviceUrl, fallbackToken = process.env.TEAM_MEDIA_WORK_TOKEN, consent = observeWorkConsent(ctx)) {
  const key = (id) => 'team-media-desk/member-' +
    createHash('sha256').update(JSON.stringify([new URL(serviceUrl).href, id])).digest('hex')
  return {
    takeConsent: consent.takeConsent,
    async actor() {
      const snapshot = consent.accountSnapshot()
      if (!snapshot) return null
      const user = await snapshot.account.user()
      if (!user?.id || !snapshot.current()) return null
      return { id: user.id, current:snapshot.current }
    },
    async claim(actor,workspaceId,session) {
      if (typeof session === 'string') session = ctx.get?.('sessions')?.get(session)
      const credentials = ctx.get?.('credentials')
      if (!credentials || !session?.id) throw Error('无法确认本地 Work 会话归属，请新建会话后重试')
      const sessionKey = key(['session',workspaceId,session.id])
      const owner = createHash('sha256').update(actor.id).digest('hex')
      const pending = consent.pendingFiles.get(session)
      const newEvents = [...(pending || [])].filter(([,snapshot]) => snapshot.current()).map(([seq]) => seq)
      let allowed
      function check(record) {
        if (!actor.current()) throw Error('Work 账号已切换，请在新会话重试')
        if (record && record.payload?.owner !== owner) throw Error('此 Work 会话已绑定其他成员，请新建一个会话并重新附上文件')
        allowed = new Set(record?.payload?.attachmentEvents || [])
      }
      const record = await credentials.readRecord(sessionKey)
      check(record)
      if (!record || newEvents.some(seq => !allowed.has(seq))) {
        await credentials.modifyRecord(sessionKey, async previous => {
          check(previous)
          for (const seq of newEvents) allowed.add(seq)
          return {kind:'grant',payload:{owner,attachmentEvents:[...allowed]}}
        })
      }
      for (const seq of newEvents) pending.delete(seq)
      return allowed
    },
    async ticket(id) {
      const record = await ctx.get?.('credentials')?.readRecord(key(id))
      if (record?.payload?.disconnected) return null
      return record?.payload?.token || fallbackToken || null
    },
    async save(id, token, check) {
      const credentials = ctx.get?.('credentials')
      if (!credentials) throw Error('Work 凭据服务暂不可用')
      await credentials.modifyRecord(key(id), async () => {
        check?.()
        return {kind:'grant',payload:token ? {token} : {disconnected:true}}
      })
    },
    async allowImage(id, teamId, allow) {
      const credentials = ctx.get?.('credentials')
      const recordKey = key([id,teamId]) + '-image'
      const enabled = (await credentials?.readRecord(recordKey))?.payload?.enabled === true
      if (allow === undefined || allow === enabled) return enabled
      if (!credentials) throw Error('Work 凭据服务暂不可用')
      await credentials.modifyRecord(recordKey, async () => ({ kind:'grant', payload:{enabled:allow} }))
      return allow
    }
  }
}

export function workChatAttachments(session, storage, signal, allowed) {
  const references = new Map()
  for (const event of session.ownEvents?.() || []) {
    if (event.type !== 'user/message' || event.data.source?.kind !== 'user' || allowed && !allowed.has(event.seq)) continue
    for (const [offset, block] of (event.data.content || []).entries()) {
      if (!['file','image'].includes(block.type) || !block.attachment?.attachmentId) continue
      const ref = block.attachment
      const name = ref.name || ('图片.' + (ref.mediaType?.split('/')[1] || 'png'))
      // A file and an image can share bytes but use different storage representations.
      references.set(block.type + '-' + event.seq + '-' + offset, { type: block.type, ref, name })
    }
  }
  return {
    listAttachments() {
      return [...references].map(([id, { ref, name, type }]) => ({ id, name, type: ref.mediaType || type, bytes: ref.bytes }))
    },
    async readAttachment(id) {
      const item = references.get(id)
      if (!item) throw Error('请选择本次 Work 对话中亲自上传的附件。旧文件归属无法确认时，请在新会话重新附上文件')
      const { ref, name, type } = item
      if (!Number.isSafeInteger(ref.bytes) || ref.bytes < 1 || ref.bytes > 512 * 1024 * 1024)
        throw Error('单个聊天附件须在 512 MiB 以内且具有内容')
      if (!storage) throw Error('Work 附件服务暂不可用，请稍后重试')
      signal?.throwIfAborted()
      if (type === 'image') {
        const image = await storage.readImage(ref, signal)
        if (image.data.byteLength !== ref.bytes) throw Error('聊天图片不完整')
        // Work may normalize an uploaded photo to another format. The team store derives MIME from its name.
        const extensions = { 'image/jpeg':['jpg','jpeg'], 'image/png':['png'], 'image/gif':['gif'], 'image/webp':['webp'] }
        const valid = extensions[ref.mediaType]
        const filename = valid && !valid.includes(name.split('.').at(-1).toLowerCase())
          ? name.replace(/\.[^./\\]+$/,'') + '.' + valid[0] : name
        return { name:filename, bytes:image.data }
      }
      return { name, size: ref.bytes, stream: storage.readFileStream(ref, signal) }
    }
  }
}
