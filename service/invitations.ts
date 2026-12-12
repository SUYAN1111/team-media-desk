import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { failure } from './auth.ts'
import { bootstrapTeam } from './bootstrap-team.ts'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const invalid = () => failure(401, '邀请码无效、已使用或过期，请向管理员索取新码')

async function atomic(pool, fn) {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const result = await fn(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally { db.release() }
}

// One installation serves one team. Never grant an administrator on an existing roster.
export async function setupInvites(pool, env = process.env) {
  const team = env.TEAM_ID || 'studio'
  const admin = 'owner'
  if (!(await pool.query('SELECT 1 FROM teams LIMIT 1')).rowCount) {
    const code = env.TEAM_FIRST_INVITE
    if (!/^[\w-]{32,128}$/.test(code || '')) throw Error('需要高强度的 TEAM_FIRST_INVITE')
    if (await bootstrapTeam(pool, team, admin, env.TEAM_NAME || '创作团队', env.TEAM_TIMEZONE || 'Asia/Shanghai', async db => {
      await db.query('INSERT INTO desk_invite_teams(team_id) VALUES($1)', [team])
      await db.query("INSERT INTO desk_invites VALUES($1,$2,$3,$3,now()+interval '24 hours')", [digest(code!),team,admin])
    })) console.log('已初始化团队，请在 24 小时内使用首次邀请码')
  }
  const teams = await pool.query('SELECT i.team_id FROM teams t LEFT JOIN desk_invite_teams i ON t.id=i.team_id')
  if (teams.rowCount !== 1 || teams.rows[0].team_id !== team)
    throw Error('邀请模式需要独立的邀请团队库且 TEAM_ID 与原库一致')
  return async (token: string) => {
    const { rows:[member] } = await pool.query(
      `SELECT s.team_id,s.user_id,m.display_name FROM desk_sessions s JOIN team_members m USING(team_id,user_id)
       WHERE s.digest=$1 AND s.expires_at>now() AND m.active`, [digest(token)])
    if (!member) throw failure(401, '会话已失效，请向管理员索取新的登录码')
    return { id:member.user_id, name:member.display_name, teamIds:[member.team_id], membership:'invite' }
  }
}

export async function issueInvite(pool, team, admin, member = null) {
  return atomic(pool, async db => {
    const {rows} = await db.query(
      'SELECT user_id,role FROM team_members WHERE team_id=$1 AND user_id IN ($2,$3) AND active ORDER BY user_id FOR UPDATE',
      [team,admin,member])
    if (!rows.some(row => row.user_id === admin && row.role === 'admin')) throw failure(403,'仅管理员可邀请成员')
    if (member) {
      if (!rows.some(row => row.user_id === member)) throw failure(404,'成员不在团队中')
      await db.query('DELETE FROM desk_invites WHERE team_id=$1 AND member_id=$2',[team,member])
    }
    const code = secret()
    await db.query("INSERT INTO desk_invites VALUES($1,$2,$3,$4,now()+interval '24 hours')",
      [digest(code), team, admin, member])
    return {code}
  })
}

export function registerInvites(app, pool) {
  app.post('/auth/join', {config:{public:true},bodyLimit:2048}, async (req,reply) => {
    reply.header('cache-control','no-store')
    const {code,name} = req.body ?? {}
    if (typeof code !== 'string' || !/^[\w-]{32,128}$/.test(code)) throw invalid()
    if (typeof name !== 'string' || !name.trim() || name.length>48) throw failure(400,'请填写 1 到 48 字的昵称')
    return atomic(pool, async db => {
      const {rows:[invite]} = await db.query('DELETE FROM desk_invites WHERE digest=$1 AND expires_at>now() RETURNING *',[digest(code)])
      if (!invite) throw invalid()
      const {team_id:team,issued_by:admin,member_id:member} = invite
      const {rows} = await db.query(
        'SELECT user_id,role FROM team_members WHERE team_id=$1 AND user_id IN ($2,$3) AND active ORDER BY user_id FOR UPDATE',
        [team,admin,member])
      if (!rows.some(r => r.user_id === admin && r.role === 'admin')) throw invalid()
      const id = member || randomUUID()
      if (member) {
        if (!rows.some(r => r.user_id === id)) throw invalid()
        await db.query('UPDATE team_members SET display_name=coalesce(display_name,$3) WHERE team_id=$1 AND user_id=$2',[team,id,name.trim()])
        await db.query('DELETE FROM desk_sessions WHERE team_id=$1 AND user_id=$2',[team,id])
      } else {
        await db.query("INSERT INTO team_members(team_id,user_id,role,display_name) VALUES($1,$2,'member',$3)",[team,id,name.trim()])
      }
      const token = secret()
      await db.query("INSERT INTO desk_sessions VALUES($1,$2,$3,now()+interval '90 days')",[digest(token),team,id])
      return {id,token}
    })
  })
  app.post('/v1/teams/:teamId/invites', async (req,reply) => {
    reply.header('cache-control','no-store')
    const member = req.body?.member || null
    if (member && typeof member !== 'string') throw failure(400,'请选择成员')
    return issueInvite(pool, req.actor.teamId, req.actor.id, member)
  })
  app.post('/v1/logout', async req => {
    await pool.query('DELETE FROM desk_sessions WHERE digest=$1',[digest(req.headers.authorization.slice(7))])
    return {ok:true}
  })
}
