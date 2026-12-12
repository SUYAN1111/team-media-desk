import { failure, fetchWork, publicProfile } from './auth.ts'

const packageName = 'team-media-desk'
const invalid = () => failure(503, '工作台的 Work 应用登录配置不完整，请联系部署管理员')
const unverifiable = () => failure(503, 'Work 暂时无法核验当前组织的插件授权')
const object = (v: any) => v !== null && typeof v === 'object' && !Array.isArray(v)
const string = (v: any) => typeof v === 'string' && v.trim().length > 0
const strings = (v: any) => Array.isArray(v) && v.every(string)

function https(value: any) {
  if (!string(value)) throw invalid()
  let url: URL
  try { url = new URL(value) } catch { throw invalid() }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw invalid()
  return url
}
function mapping(value: string | undefined) {
  try {
    const parsed = JSON.parse(value || '')
    if (object(parsed)) return parsed
  } catch {}
  throw invalid()
}

type GrantSource = {team: string, id: string, version: string, key: string, url?: string}
function configuration(env: NodeJS.ProcessEnv) {
  if (![env.WORK_VISITOR_APP_ID, env.WORK_VISITOR_PUBLIC_KEY, env.WORK_VISITOR_ORG_VERIFIERS, env.WORK_VISITOR_RETURN_URL].some(Boolean)) return null
  const origin = https(env.WORK_ACCOUNT_ORIGIN)
  if (origin.pathname !== '/' || origin.search) throw invalid()
  const appId = env.WORK_VISITOR_APP_ID, publicKey = env.WORK_VISITOR_PUBLIC_KEY
  if (!string(appId) || !string(publicKey)) throw invalid()
  const options = {enabled:true, accountOrigin:origin.origin, appId:appId!, publicKey:publicKey!,
    returnUrl:https(env.WORK_VISITOR_RETURN_URL || origin.href).href}
  const organizations: GrantSource[] = []
  // L13: without an organization verifier, Work only identifies the person and the desk keeps its own roster.
  if (!env.WORK_VISITOR_ORG_VERIFIERS?.trim()) return {options, organizations, membership:'desk' as const}
  const publications = mapping(env.WORK_PUBLICATIONS), configured = mapping(env.WORK_VISITOR_ORG_VERIFIERS)
  const keys = new Set<string>()
  for (const [team, source] of Object.entries<any>(configured)) {
    const pub = Object.hasOwn(publications, team) ? publications[team] : null
    const keyName = typeof source === 'string' ? source : source?.keyEnv
    if (!string(team) || !string(pub?.id) || !string(pub?.version) || !/^[A-Z][A-Z0-9_]{1,127}$/.test(keyName)) throw invalid()
    const key = env[keyName]
    if (!key || keys.has(key) || Object.values(options).some(value =>
      typeof value === 'string' && (value === key || (key.length >= 12 && value.includes(key))))) throw invalid()
    keys.add(key)
    organizations.push({team, id:pub.id, version:pub.version, key, url:typeof source === 'string' ? undefined : https(source.url).href})
  }
  if (!organizations.length) throw invalid()
  return {options, organizations, membership:'work' as const}
}

// 'desk': the desk admits members itself (L13). 'work': the Work organization grant decides. null: no visitor login.
export function visitorMembership(env = process.env) {
  return configuration(env)?.membership ?? null
}

// Only these values belong in the first-login discovery response.
export function visitorLoginOptions(env = process.env) {
  return configuration(env)?.options || {enabled:false}
}

async function json(response: Response) {
  try { return await response.json() } catch { throw unverifiable() }
}

function hasDepartment(member: any, audience: any, departments: any[]) {
  const parents = new Map<string,string | null>()
  for (const d of departments) {
    if (!string(d?.id) || (d.parent_id !== null && !string(d.parent_id)) || parents.has(d.id)) throw unverifiable()
    parents.set(d.id, d.parent_id)
  }
  const seen = new Set<string>()
  let department = member.department_id
  while (department) {
    if (audience.departments.includes(department)) return true
    // Work caps the organization directory. A missing/cyclic ancestor is inconclusive.
    if (!parents.has(department) || seen.has(department)) throw unverifiable()
    seen.add(department)
    department = parents.get(department)
  }
  return false
}

async function organizationAccess(origin: string, source: GrantSource, userId: string) {
  const {team,id,version,key,url} = source
  const headers = {authorization:'Bearer ' + key}
  if (url) {
    const scope = {userId, organizationId:team, publicationId:id, packageName, version}
    const response = await fetchWork(url, {method:'POST', headers:{...headers,'content-type':'application/json'}, body:JSON.stringify(scope)})
    if (!response.ok) throw unverifiable()
    const grant = await json(response)
    if (!object(grant) || Object.entries(scope).some(([k,v]) => grant[k] !== v) || typeof grant.allowed !== 'boolean') throw unverifiable()
    return grant.allowed
  }
  const root = origin + '/api/v1/enterprises/' + encodeURIComponent(team)
  const members = await fetchWork(root + '/members?' + new URLSearchParams({userId,active:'true'}), {headers})
  if (!members.ok) throw unverifiable()
  const page = await json(members)
  if (!Array.isArray(page?.items) || page.more !== false || page.items.length > 1) throw unverifiable()
  if (!page.items.length) return false
  const member = page.items[0]
  if (member?.user_id !== userId || typeof member.status !== 'string' || !['member','owner','admin'].includes(member.role)) throw unverifiable()
  if (member.status !== 'active') return false
  const resource = await fetchWork(root + '/publications/plugin/' + encodeURIComponent(id), {headers})
  if (resource.status === 404) return false
  if (!resource.ok) throw unverifiable()
  const pub = await json(resource)
  if (!object(pub) || pub.id !== id || !string(pub.packageName) || !Object.hasOwn(pub,'publishedVersion')) throw unverifiable()
  if (pub.packageName !== packageName || pub.publishedVersion !== version) return false
  const audience = pub.audience
  if (!object(audience) || typeof audience.all !== 'boolean' || !strings(audience.members) || !strings(audience.departments)
    || (audience.includeSubdepartments !== undefined && typeof audience.includeSubdepartments !== 'boolean')) throw unverifiable()
  if (member.role === 'owner' || member.role === 'admin' || audience.all || audience.members.includes(userId)) return true
  if (!audience.departments.length || member.department_id === null) return false
  if (!string(member.department_id)) throw unverifiable()
  if (audience.departments.includes(member.department_id)) return true
  if (!audience.includeSubdepartments) return false
  const info = await fetchWork(root,{headers})
  if (!info.ok) throw unverifiable()
  const directory = await json(info)
  if (directory?.enterprise?.id !== team || !Array.isArray(directory.departments)) throw unverifiable()
  return hasDepartment(member,audience,directory.departments)
}

export function workVisitorVerifier(env = process.env) {
  const config = configuration(env)
  if (!config) return null
  const {options:{accountOrigin,appId,publicKey}, organizations, membership} = config
  async function verify(token: string) {
    const identity = await fetchWork(accountOrigin + '/api/data/v1/apps/' + encodeURIComponent(appId) + '/run', {
      method:'POST', headers:{authorization:'Bearer ' + token,'x-data-key':publicKey,'content-type':'application/json'}, body:JSON.stringify({me:true})
    })
    if (identity.status === 401 || identity.status === 403) throw failure(401, 'Work 应用登录已过期，请重新连接')
    if (!identity.ok) throw failure(503, 'Work 应用登录暂不可用，请检查数据应用和账号服务版本')
    const {user} = (await json(identity)) || {}
    if (!string(user?.id)) throw failure(401, 'Work 未能确认当前登录账号')
    // Team access is resolved from the desk roster by deskMembershipVerifier.
    if (membership === 'desk')
      return {id:user.id, teamIds:[] as string[], authMethod:'work-visitor', membership, ...publicProfile(user)}
    // A tenant's unavailable checker must neither grant that tenant nor revoke cached roles elsewhere.
    const checks = await Promise.allSettled(organizations.map(org => organizationAccess(accountOrigin,org,user.id)))
    const teamIds: string[] = [], checkedTeamIds: string[] = [], unavailableTeamIds: string[] = []
    checks.forEach((result, index) => {
      if (result.status === 'rejected') unavailableTeamIds.push(organizations[index].team)
      else {
        checkedTeamIds.push(organizations[index].team)
        if (result.value) teamIds.push(organizations[index].team)
      }
    })
    if (!teamIds.length && unavailableTeamIds.length) throw unverifiable()
    return {id:user.id, teamIds, checkedTeamIds, authMethod:'work-visitor', ...publicProfile(user),
      ...(unavailableTeamIds.length ? {unavailableTeamIds} : {})}
  }
  // Opening a panel requests several resources together. Share only checks still in flight.
  const pending = new Map<string,ReturnType<typeof verify>>()
  return (token: string) => {
    const existing = pending.get(token)
    if (existing) return existing
    const result = verify(token).finally(() => pending.delete(token))
    pending.set(token, result)
    return result
  }
}
