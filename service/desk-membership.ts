import { failure, publicProfile } from './auth.ts'

// L13: Work confirms who the person is; the desk roster decides who belongs to the team.
// A person without an active membership files a join request that a desk admin approves.

export function deskMembershipVerifier(pool: any, verify: any) {
  if (!verify) return verify
  return async (token: string) => {
    const identity = await verify(token)
    if (identity?.membership !== 'desk') return identity
    return {...identity, teamIds: await deskTeams(pool, identity)}
  }
}

async function deskTeams(pool: any, identity: any) {
  const {name, avatarUrl} = publicProfile(identity)
  const {rows} = await pool.query(
    `WITH profile AS (
       UPDATE team_members SET display_name=coalesce($2,display_name), avatar_url=coalesce($3,avatar_url)
        WHERE user_id=$1 AND (($2::text IS NOT NULL AND display_name IS DISTINCT FROM $2)
          OR ($3::text IS NOT NULL AND avatar_url IS DISTINCT FROM $3))
     )
     SELECT team_id FROM team_members WHERE user_id=$1 AND active ORDER BY team_id`,
    [identity.id, name || null, avatarUrl || null]
  )
  const teams = rows.map((row: any) => row.team_id)
  if (!teams.length)
    // One deployment serves one team. A rejected request stays rejected until an admin admits the person.
    await pool.query(
      `INSERT INTO desk_join_requests(team_id,user_id,display_name,avatar_url,status)
       SELECT id,$1,$2,$3,'pending' FROM teams
       ON CONFLICT(team_id,user_id) DO UPDATE SET
         display_name=coalesce(excluded.display_name,desk_join_requests.display_name),
         avatar_url=coalesce(excluded.avatar_url,desk_join_requests.avatar_url)
       WHERE desk_join_requests.display_name IS DISTINCT FROM coalesce(excluded.display_name,desk_join_requests.display_name)
          OR desk_join_requests.avatar_url IS DISTINCT FROM coalesce(excluded.avatar_url,desk_join_requests.avatar_url)`,
      [identity.id, name || null, avatarUrl || null]
    )
  return teams
}

export async function joinRequestsOf(pool: any, userId: string) {
  const {rows} = await pool.query(
    `SELECT t.name AS "teamName", r.status FROM desk_join_requests r JOIN teams t ON t.id=r.team_id
     WHERE r.user_id=$1 ORDER BY t.name`, [userId])
  return rows
}

function deskAdmin(req: any) {
  if (!['desk','invite'].includes(req.actor.membership)) throw failure(409, '此服务的成员由 Work 组织授权管理，请在 Work 组织空间操作')
  if (req.actor.role !== 'admin') throw failure(403, '仅工作台管理员可管理成员')
}

export function registerDeskMembership(app: any, pool: any) {
  const root = '/v1/teams/:teamId'
  app.get(root + '/join-requests', async (req: any) => {
    deskAdmin(req)
    const {rows} = await pool.query(
      `SELECT user_id AS id,display_name AS name,avatar_url AS "avatarUrl",status,requested_at AS "requestedAt"
       FROM desk_join_requests WHERE team_id=$1 ORDER BY status,requested_at,user_id`, [req.actor.teamId])
    return {items: rows}
  })
  // Approves a request or restores a removed member. Always as a plain member.
  app.post(root + '/members/:id/admit', async (req: any) => {
    deskAdmin(req)
    const {teamId, id: admin} = req.actor, {id} = req.params
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const {rows:[actor]} = await client.query(
        "SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND role='admin' AND active FOR UPDATE", [teamId, admin])
      if (!actor) throw failure(403, '管理员权限已变更')
      const {rows:[request]} = await client.query(
        'DELETE FROM desk_join_requests WHERE team_id=$1 AND user_id=$2 RETURNING display_name,avatar_url', [teamId, id])
      const admitted = await client.query(
        `INSERT INTO team_members(team_id,user_id,role,active,display_name,avatar_url)
         SELECT $1,$2,'member',true,$3,$4 WHERE $5 OR EXISTS(SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2)
         ON CONFLICT(team_id,user_id) DO UPDATE SET active=true,
           role=CASE WHEN team_members.active THEN team_members.role ELSE 'member' END,
           display_name=coalesce(excluded.display_name,team_members.display_name),
           avatar_url=coalesce(excluded.avatar_url,team_members.avatar_url)
         RETURNING user_id`,
        [teamId, id, request?.display_name ?? null, request?.avatar_url ?? null, Boolean(request)])
      if (!admitted.rowCount) throw failure(404, '没有这位同事的加入申请')
      await client.query('COMMIT')
      return {id, active:true}
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  })
  app.post(root + '/join-requests/:id/reject', async (req: any) => {
    deskAdmin(req)
    const {rowCount} = await pool.query(
      `UPDATE desk_join_requests SET status='rejected',decided_at=now(),decided_by=$3
       WHERE team_id=$1 AND user_id=$2 AND status='pending'`, [req.actor.teamId, req.params.id, req.actor.id])
    if (!rowCount) throw failure(404, '没有待处理的加入申请')
    return {id: req.params.id, status:'rejected'}
  })
  // Removal keeps the person's past work and authorship; access ends on the next request.
  app.post(root + '/members/:id/remove', async (req: any) => {
    deskAdmin(req)
    const {teamId, id: admin} = req.actor, {id} = req.params
    if (id === admin) throw failure(409, '不能移出自己，请由另一位管理员操作')
    const changed = await pool.query(
      `WITH locked AS MATERIALIZED (
         SELECT user_id,role,active FROM team_members WHERE team_id=$1 AND user_id IN ($2,$3)
         ORDER BY user_id FOR UPDATE
       )
       , removed AS (UPDATE team_members SET active=false, role='member' WHERE team_id=$1 AND user_id=$2 AND active
         AND EXISTS(SELECT 1 FROM locked WHERE user_id=$3 AND role='admin' AND active)
       RETURNING user_id),
       sessions AS (DELETE FROM desk_sessions WHERE team_id=$1 AND user_id IN (SELECT user_id FROM removed)),
       invites AS (DELETE FROM desk_invites WHERE team_id=$1 AND (member_id IN (SELECT user_id FROM removed) OR issued_by IN (SELECT user_id FROM removed)))
       SELECT user_id FROM removed`, [teamId, id, admin])
    if (!changed.rowCount) throw failure(404, '这位同事不在团队中，或管理员权限已变更')
    // Record a withdrawal (not a deletion) so no offline delegation path can act for or reactivate them.
    await pool.query(
      `INSERT INTO desk_delegations(team_id,user_id,ciphertext) VALUES($1,$2,NULL)
       ON CONFLICT(team_id,user_id) DO UPDATE SET ciphertext=NULL`, [teamId, id])
    return {id, active:false}
  })
}
