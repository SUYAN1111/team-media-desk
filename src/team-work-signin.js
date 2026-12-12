// Work sends its account credential only to its own issuer. The desk receives the
// credential that issuer creates specifically for the configured data application.
function httpsUrl(raw) {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw Error('工作台账号连接配置无效，请联系部署管理员')
  return url
}

export function workSignIn(ctx, serviceUrl) {
  const discovery = new URL('/auth/work/options', serviceUrl)
  const account = () => ctx.get?.('ipolloServices')?.account
  async function options(signal) {
    const response = await fetch(discovery, {
      redirect: 'error', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000)
    })
    if (response.status === 404) return null
    if (!response.ok) throw Error('暂时无法读取团队登录配置')
    const data = await response.json()
    if (data.enabled !== true) return null
    const issuer = httpsUrl(data.accountOrigin), target = httpsUrl(data.returnUrl)
    if (issuer.pathname !== '/' || issuer.search ||
        typeof data.appId !== 'string' || !data.appId || typeof data.publicKey !== 'string' || !data.publicKey)
      throw Error('工作台账号连接配置不完整，请联系部署管理员')
    return { issuer: issuer.origin, returnUrl: target.href, appId: data.appId, publicKey: data.publicKey }
  }
  return {
    async available(signal) {
      const work = account()
      return Boolean(work?.request && work.state && await options(signal))
    },
    async issue(actor, signal) {
      const work = account()
      if (!actor?.id || !actor.current() || !work?.request || !work.state)
        throw Error('请先用本人的账号登录 iPolloWork')
      const config = await options(signal)
      if (!config) throw Error('团队尚未配置 Work 账号连接')
      const state = await work.state()
      if (!actor.current() || state.status !== 'signed-in' || state.user?.id !== actor.id ||
          httpsUrl(state.origin).origin !== config.issuer)
        throw Error('当前 Work 登录账号或账号服务与团队配置不一致')
      let issued
      try {
        issued = await work.request('/api/v1/data-signin', {
          app: config.appId, key: config.publicKey, return: config.returnUrl
        }, 'POST', signal)
      } catch {
        throw Error('Work 未能授权这个应用，请检查专用登录应用及允许的返回地址')
      }
      if (!actor.current()) throw Error('Work 账号已切换，请重新连接')
      let result
      try { result = new URL(issued?.url) } catch { throw Error('Work 未返回有效的应用授权') }
      const tokens = new URLSearchParams(result.hash.slice(1)).getAll('ipollo_token')
      result.hash = ''
      if (result.href !== config.returnUrl || tokens.length !== 1 || !/^ipd_[A-Za-z0-9._~-]{1,15996}$/.test(tokens[0]))
        throw Error('Work 返回的应用授权与本次连接不匹配')
      return tokens[0]
    }
  }
}
