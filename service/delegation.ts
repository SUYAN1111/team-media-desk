import { failure, syncWorkMemberships } from './auth.ts'
import { seal, unseal } from './jobs-platform.ts'
import { verifyDelegation } from './work.ts'

export function registerDelegation(app: any, pool: any, verify: any) {
  const path = '/v1/teams/:teamId/delegation'
  async function storeDecision(actor: any, ciphertext: string | null) {
    // The final transition to sending and an explicit withdrawal lock the same member row.
    const result = await pool.query(
      `WITH member AS (SELECT team_id,user_id FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR UPDATE)
       INSERT INTO desk_delegations(team_id,user_id,ciphertext) SELECT team_id,user_id,$3 FROM member
       ON CONFLICT(team_id,user_id) DO UPDATE SET ciphertext=EXCLUDED.ciphertext RETURNING user_id`,
      [actor.teamId, actor.id, ciphertext])
    if (!result.rows.length) throw failure(403, 'Work 组织授权已失效')
  }
  app.get(path, async (req: any) => ({
    canDelegateCurrent:req.actor.canDelegateCurrent === true,
    enabled: !!(
      await pool.query(
        'SELECT 1 FROM desk_delegations WHERE team_id=$1 AND user_id=$2 AND ciphertext IS NOT NULL',
        [req.actor.teamId, req.actor.id]
      )
    ).rows.length
  }))
  app.post(path, async (req: any) => {
    const useCurrent = req.body?.useCurrent === true
    if (useCurrent && (!req.actor.canDelegateCurrent || Object.keys(req.body).some(key => key !== 'useCurrent')))
      throw failure(403, '请先通过 Work 账号连接此工作台，再授权后台任务')
    const token = useCurrent ? req.headers.authorization.slice(7) : req.body?.token
    if (typeof token !== 'string' || !token || token.length > 16000)
      throw failure(400, '请提供要委托的个人 Work 凭据')
    const identity = await verify(token)
    if (identity.id !== req.actor.id || (useCurrent && identity.authMethod !== 'work-visitor'))
      throw failure(403, '只能委托本人在当前团队的授权')
    await syncWorkMemberships(pool, identity)
    if (identity.unavailableTeamIds?.includes(req.actor.teamId)) throw failure(503, 'Work 暂时无法核验此组织的插件授权')
    if (!identity.teamIds.includes(req.actor.teamId))
      throw failure(403, '只能委托本人在当前团队的授权')
    await storeDecision(req.actor, seal({ token }))
    return { enabled: true }
  })
  app.delete(path, async (req: any) => {
    await storeDecision(req.actor, null)
    return { enabled: false }
  })
}
export function delegatedVerifier(pool: any, verify: any) {
  return async (actor: any) => {
    const { rows } = await pool.query(
      `SELECT m.active,d.user_id AS delegated_id,d.ciphertext FROM team_members m LEFT JOIN desk_delegations d ON d.team_id=m.team_id AND d.user_id=m.user_id
      WHERE m.team_id=$1 AND m.user_id=$2`,
      [actor.teamId, actor.id]
    )
    if (!rows.length) throw failure(403, '没有可用的 Work 组织授权')
    if (rows[0].ciphertext) {
      const identity = await verify(unseal(rows[0].ciphertext).token)
      if (identity.id !== actor.id) throw failure(403, 'Work 授权已失效')
      await syncWorkMemberships(pool, identity)
      if (identity.unavailableTeamIds?.includes(actor.teamId)) throw failure(503, 'Work 暂时无法核验此组织的插件授权')
      if (!identity.teamIds.includes(actor.teamId))
        throw failure(403, 'Work 授权已失效')
      if (!(await pool.query('SELECT 1 FROM desk_delegations WHERE team_id=$1 AND user_id=$2 AND ciphertext=$3',
        [actor.teamId, actor.id, rows[0].ciphertext])).rows.length) throw failure(403, '本人已撤回或更换委托')
      return
    }
    if (rows[0].delegated_id) throw failure(403, '本人已撤回委托')
    if (process.env.WORK_DELEGATION_VERIFY_URL && process.env.WORK_DELEGATION_KEY) {
      await verifyDelegation(actor)
      if ((await pool.query('SELECT 1 FROM desk_delegations WHERE team_id=$1 AND user_id=$2 AND ciphertext IS NULL',
        [actor.teamId, actor.id])).rows.length) throw failure(403, '本人已撤回委托')
      if (!rows[0].active)
        await pool.query('UPDATE team_members SET active=true WHERE team_id=$1 AND user_id=$2', [actor.teamId, actor.id])
      return
    }
    throw failure(403, '请在设置中授权后台任务')
  }
}
