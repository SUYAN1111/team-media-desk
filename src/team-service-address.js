const recordName = 'team-media-desk/service-address'

export function checkedAddress(value, local = false) {
  let url
  if (typeof value === 'string' && /^https?:\/\//i.test(value.trim())) {
    try { url = new URL(value.trim()) } catch {}
  }
  if (!url || (url.protocol !== 'https:' && !(local && ['127.0.0.1','[::1]','localhost'].includes(url.hostname))) || url.username || url.password || url.href !== url.origin + '/')
    throw Object.assign(Error('请填写完整的 HTTPS 团队服务地址，只保留域名和可选端口'), { status:400 })
  return url.origin
}

export function teamServiceAddress(ctx, defaultUrl, makeBridge, onChange) {
  const credentials = () => ctx.get?.('credentials')
  let active, loading, saving = false, stopped = false
  const settings = {
    current: () => active.url,
    async save(value, signal) {
      const url = checkedAddress(value)
      if (saving) throw Object.assign(Error('正在保存团队服务地址'), { status:409 })
      const store = credentials()
      if (!store) throw Object.assign(Error('Work 凭据服务暂不可用，请稍后重试'), { status:503 })
      saving = true
      try {
        // Probe without any Work headers, credentials or redirects.
        const check = AbortSignal.any([signal, AbortSignal.timeout(20000)])
        try {
          const response = await fetch(url + '/health/team-media-desk', {
            signal:check, redirect:'error', cache:'no-store'
          })
          const data = await response.json()
          if (!response.ok || data.service !== 'team-media-desk' || data.ok !== true) throw Error()
        } catch {
          throw Object.assign(Error('团队服务未就绪。请核对 HTTPS 地址，或请管理员检查服务状态后重试'), { status:502 })
        }
        const changed = new URL(active.url).href !== new URL(url).href
        await store.modifyRecord(recordName, async () => {
          signal.throwIfAborted()
          return { kind:'grant', payload:{url} }
        })
        if (changed && !stopped) {
          const previous = active.bridge
          active = { url, bridge:makeBridge(url, settings, false) }
          previous.close()
          onChange()
        }
        return { url, changed }
      } finally {
        saving = false
      }
    }
  }
  async function current() {
    if (active) return active.bridge
    loading ??= (async () => {
      const stored = (await credentials()?.readRecord(recordName))?.payload?.url
      const url = stored ? checkedAddress(stored) : defaultUrl
      if (stopped) throw Error('团队工作台已关闭')
      active = { url, bridge:makeBridge(url, settings, new URL(url).href === new URL(defaultUrl).href) }
      return active.bridge
    })().catch(error => {
      loading = undefined
      throw error
    })
    return loading
  }
  return {
    async handler(req, res, peer) {
      let bridge
      try { bridge = await current() } catch {
        res.writeHead(503, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'})
        res.end(JSON.stringify({error:'无法读取团队服务地址，请重新打开 Work'}))
        return
      }
      return bridge.handler(req, res, peer)
    },
    async runTool(...args) { return (await current()).runTool(...args) },
    close() { stopped = true; active?.bridge.close() }
  }
}
