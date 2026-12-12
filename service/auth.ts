import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { joinRequestsOf } from './desk-membership.ts'

export class DeskFailure extends Error {
  statusCode: number
  constructor(statusCode: number, message: string) {
    super(message)
    this.statusCode = statusCode
  }
}
export function failure(statusCode: number, message: string) {
  return new DeskFailure(statusCode, message)
}

// Call inside the writing transaction so a later demotion waits for its commit.
export async function lockedMemberRole(db, actor, exclusive = false) {
  const { rows } = await db.query(
    `SELECT role FROM team_members WHERE team_id=$1 AND user_id=$2 AND active
     ${exclusive ? 'FOR UPDATE' : 'FOR SHARE'}`,
    [actor.teamId, actor.id]
  )
  return rows[0]?.role
}

export async function checkMembership(db, actor, admin = false) {
  const role = await lockedMemberRole(db, actor)
  if (!role || (admin && role !== 'admin')) throw failure(403, '成员资格或管理权限已变更')
}

export function publicProfile(user: any) {
  const name = user?.displayName || user?.display_name || user?.name || user?.username
  const avatar = user?.avatarUrl || user?.avatar_url
  const profile: {name?: string, avatarUrl?: string} = {}
  if (typeof name === 'string' && name.trim()) profile.name = name.trim().slice(0, 160)
  if (typeof avatar === 'string' && avatar.length < 2048 && /^https:\/\//i.test(avatar))
    profile.avatarUrl = avatar
  return profile
}
export function demoVerifier(users: string[], teamId: string) {
  const tokens = users.map((id) => ({ id, token: randomBytes(32).toString('base64url') }))
  const grants = new Map(users.map(id => [id, [teamId]]))
  const digest = (s: string) => createHash('sha256').update(s).digest()
  return {
    tokens,
    grants,
    verify: async (token: string) => {
      const item = tokens.find((item) => timingSafeEqual(digest(item.token), digest(token)))
      if (!item) throw failure(401, '登录信息无效')
      return { id: item.id, teamIds: [...(grants.get(item.id) || [])] }
    }
  }
}

export async function fetchWork(url: URL | string, options: RequestInit) {
  try {
    return await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(6000) })
  } catch {
    throw failure(503, '暂时无法连接 Work 核验服务，请稍后重试')
  }
}
// The configured Work-side verifier must validate the bearer, stable personal ID,
// and CURRENT organization/resource grants. No client-provided identity is accepted.
export function workVerifier(endpoint: string | undefined) {
  if (!endpoint || new URL(endpoint).protocol !== 'https:')
    throw new Error('需配置受信 HTTPS WORK_VERIFY_URL')
  return async (token: string) => {
    const response = await fetchWork(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token }
    })
    if (response.status === 401 || response.status === 403) throw failure(401, 'Work 登录或授权已失效')
    if (!response.ok) throw failure(503, 'Work 身份服务暂不可用')
    const data = await response.json()
    if (
      typeof data.id !== 'string' ||
      !data.id ||
      !Array.isArray(data.teamIds) ||
      !data.teamIds.every((s: unknown) => typeof s === 'string')
    )
      throw failure(403, 'Work 身份响应缺少个人或组织信息')
    return { id: data.id, teamIds: data.teamIds as string[], ...publicProfile(data) }
  }
}

// Only a verified Work identity can populate this directory. Keep the desk role and
// historic authorship when Work withdraws a grant. Unknown organizations have no desk.
export async function syncWorkMemberships(pool: any, identity: {id: string, teamIds: string[], checkedTeamIds?: string[], membership?: string}) {
  // L13: a desk-managed roster is never changed by Work grants (see desk-membership.ts).
  if (['desk','invite','personal'].includes(identity.membership)) return
  const profile = publicProfile(identity)
  await pool.query(
    `WITH revoked AS (
       UPDATE team_members SET active=false
        WHERE user_id=$1 AND active AND NOT (team_id=ANY($2::text[]))
          AND ($5::text[] IS NULL OR team_id=ANY($5::text[]))
     )
     INSERT INTO team_members(team_id,user_id,role,active,display_name,avatar_url)
     SELECT t.id,$1,'member',true,$3,$4 FROM teams t
     LEFT JOIN team_members m ON m.team_id=t.id AND m.user_id=$1
     WHERE t.id=ANY($2::text[]) AND
       (m.active IS DISTINCT FROM true OR ($3::text IS NOT NULL AND m.display_name IS DISTINCT FROM $3)
        OR ($4::text IS NOT NULL AND m.avatar_url IS DISTINCT FROM $4))
     ORDER BY t.id
     ON CONFLICT(team_id,user_id) DO UPDATE SET active=true,
       display_name=coalesce(excluded.display_name,team_members.display_name),
       avatar_url=coalesce(excluded.avatar_url,team_members.avatar_url)`,
    [identity.id, identity.teamIds, profile.name || null, profile.avatarUrl || null, identity.checkedTeamIds ?? null]
  )
}

export function installAuth(app: FastifyInstance, pool: any, verify: any) {
  app.decorateRequest('actor', null)
  app.addHook('preHandler', async (req: any) => {
    const route = req.routeOptions.url
    if (
      route === '/health' ||
      route === '/v1/oauth/x/callback' ||
      req.routeOptions.config?.public === true
    )
      return
    const bearer = req.headers.authorization
    if (!bearer?.startsWith('Bearer ')) throw failure(401, '请先连接工作台')
    const identity = await verify(bearer.slice(7))
    await syncWorkMemberships(pool, identity)
    req.actor = { id: identity.id, teamIds: identity.teamIds, ...publicProfile(identity),
      canDelegateCurrent: identity.authMethod === 'work-visitor' && bearer.startsWith('Bearer ipd_'),
      membership: identity.membership || 'work' }
    const team = req.params.teamId
    if (team === undefined) return
    if (identity.unavailableTeamIds?.includes(team)) throw failure(503, 'Work 暂时无法核验此组织的插件授权')
    if (!identity.teamIds.includes(team))
      throw failure(403, ['desk','invite','personal'].includes(identity.membership) ? '你还不是这个团队的成员，或已被管理员移出' : '没有此团队的 Work 授权')
    const { rows } = await pool.query(
      'SELECT role FROM team_members WHERE team_id=$1 AND user_id=$2 AND active',
      [team, identity.id]
    )
    if (!rows.length) throw failure(403, '当前团队尚未启用工作台或授权已变更')
    req.actor = { ...req.actor, teamId: team, role: rows[0].role }
  })
  app.get('/v1/me', async (req: any) => {
    const { rows } = await pool.query(
      'SELECT t.id,t.name,t.timezone,m.role FROM teams t JOIN team_members m ON m.team_id=t.id WHERE m.user_id=$1 AND m.active AND t.id=ANY($2::text[]) ORDER BY t.name',
      [req.actor.id, req.actor.teamIds]
    )
    if (['invite','personal'].includes(req.actor.membership)) return {id:req.actor.id,...publicProfile(req.actor),membership:req.actor.membership,teams:rows}
    if (req.actor.membership !== 'desk') return { id: req.actor.id, ...publicProfile(req.actor), teams: rows }
    return { id: req.actor.id, ...publicProfile(req.actor), teams: rows, membership: 'desk',
      ...(rows.length ? {} : { joinRequests: await joinRequestsOf(pool, req.actor.id) }) }
  })
  app.get('/v1/teams/:teamId/members', async (req: any) => {
    const { rows } = await pool.query(
      'SELECT user_id AS id,display_name AS name,avatar_url AS "avatarUrl",role,active FROM team_members WHERE team_id=$1 AND (active OR $2) ORDER BY user_id',
      [req.actor.teamId, req.actor.role === 'admin']
    )
    return { items: rows }
  })
  app.put('/v1/teams/:teamId/members/:id', async (req: any) => {
    if (req.actor.role !== 'admin') throw failure(403, '仅工作台管理员可设置角色')
    const { id } = req.params
    const { role } = req.body ?? {}
    if (!['admin', 'member'].includes(role) || Object.keys(req.body).some(key => key !== 'role'))
      throw failure(400, '这里只能设置工作台角色。请在 Work 组织空间管理成员和插件授权')
    if (id === req.actor.id && role !== 'admin')
      throw failure(409, '请用另一管理员管理当前账号')
    // Two administrators demoting one another must not both succeed.
    const changed = await pool.query(
      `WITH locked AS MATERIALIZED (
         SELECT user_id,role,active FROM team_members WHERE team_id=$1 AND user_id IN ($2,$4)
         ORDER BY user_id FOR UPDATE
       )
       UPDATE team_members SET role=$3 WHERE team_id=$1 AND user_id=$2 AND active
         AND EXISTS(SELECT 1 FROM locked WHERE user_id=$4 AND role='admin' AND active)
       RETURNING user_id`,
      [req.actor.teamId, id, role, req.actor.id]
    )
    if (!changed.rows.length) throw failure(403, '成员尚无可设置的工作台角色，或管理员权限已变更')
    return { id, role }
  })
}
