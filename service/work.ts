import { failure, fetchWork, publicProfile, workVerifier } from './auth.ts'
import { workVisitorVerifier } from './work-visitor.ts'

function trusted(value?: string) {
  if (!value || new URL(value).protocol !== 'https:') throw Error('工作台身份校验需要受信的 HTTPS 地址')
  return new URL(value)
}

// Work bundles may supply a suitably scoped personal bearer or a tenant-specific identity broker.
export function verifyWorkUser() {
  const visitor = workVisitorVerifier()
  const verify = personalVerifier()
  return (token: string) => visitor && token.startsWith('ipd_') ? visitor(token) : verify(token)
}
function personalVerifier() {
  if (process.env.WORK_VERIFY_URL) return workVerifier(process.env.WORK_VERIFY_URL)
  const origin = trusted(process.env.WORK_ACCOUNT_ORIGIN)
  const publications = JSON.parse(process.env.WORK_PUBLICATIONS || '{}')
  return async (token: string) => {
    const read = async (path: string) =>
      fetchWork(new URL(path, origin), {
        headers: { authorization: 'Bearer ' + token }
      })
    const response = await read('/api/v1/me/summary')
    if (!response.ok)
      throw failure(
        response.status === 401 || response.status === 403 ? 401 : 503,
        'Work 未能确认当前成员'
      )
    const summary = await response.json()
    if (typeof summary.user?.id !== 'string' || !Array.isArray(summary.enterprises))
      throw failure(401, 'Work 未返回成员身份')
    const teams: string[] = []
    for (const org of summary.enterprises) {
      const pub = publications[org.id]
      if (!pub?.id || !pub?.version) continue
      const path =
        '/api/v1/enterprises/' +
        encodeURIComponent(org.id) +
        '/publications/plugin/' +
        encodeURIComponent(pub.id) +
        '/versions/' +
        encodeURIComponent(pub.version)
      const res = await read(path)
      if (res.ok) {
        if ((await res.json()).spec === 'team-media-desk@' + pub.version) teams.push(org.id)
      } else if (res.status === 401) throw failure(401, 'Work 登录已过期')
      else if (res.status !== 403 && res.status !== 404) throw failure(503, 'Work 无法检查插件授权')
    }
    return { id: summary.user.id, teamIds: teams, ...publicProfile(summary.user) }
  }
}
export async function verifyDelegation(actor: { teamId: string; id: string }) {
  // A deployment can also verify consent through its own organization-side delegation service.
  const url = process.env.WORK_DELEGATION_VERIFY_URL,
    key = process.env.WORK_DELEGATION_KEY
  if (!url || !key) throw failure(503, '尚未配置离线委托资格检查')
  const response = await fetchWork(trusted(url), {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ teamId: actor.teamId, userId: actor.id })
  })
  if (!response.ok) throw failure(503, '无法确认离线委托')
  const data = await response.json()
  if (data.active !== true || data.teamId !== actor.teamId || data.userId !== actor.id)
    throw failure(403, '离线委托已失效')
}
