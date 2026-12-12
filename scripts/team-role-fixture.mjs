import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { transaction } from '../service/core.ts'

// Used only with the synthetic team and disposable cluster in test-team-postgres.
export async function checkRoleAtCommit(pool, app) {
  const actor = { teamId: 'A', id: 'role-check', role: 'admin' }
  await pool.query('INSERT INTO team_members(team_id,user_id,role) VALUES($1,$2,$3)',
    [actor.teamId, actor.id, actor.role])
  const directions = (label) => app.inject({
    method: 'PUT', url: '/v1/teams/A/hotspots/directions/topics',
    headers: { authorization: 'Bearer ' + actor.id }, payload: { scope: 'team', label }
  })
  const initial = await directions('S01 original')
  assert.equal(initial.statusCode, 200, initial.body)

  const admin = await pool.connect()
  async function duringDemotion(operation) {
    await admin.query('BEGIN')
    let pending, committed = false, finished = false
    try {
      await admin.query("UPDATE team_members SET role='member' WHERE team_id=$1 AND user_id=$2",
        [actor.teamId, actor.id])
      pending = operation()
      pending.then(() => { finished = true }, () => { finished = true })
      // Observe an actual blocked backend before releasing the member row lock.
      const deadline = Date.now() + 10000
      while (!(await admin.query(`SELECT EXISTS (SELECT FROM pg_stat_activity
        WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`)).rows[0].waiting) {
        if (Date.now() >= deadline) throw Error('S01: timed out waiting for the concurrent transaction')
        if (finished) {
          await pending
          throw Error('S01: write finished before demotion')
        }
        await delay(20)
      }
      await admin.query('COMMIT')
      committed = true
      return await pending
    } finally {
      // Release the row even on a timeout before waiting for the other operation.
      if (!committed) await admin.query('ROLLBACK')
      if (pending) await Promise.allSettled([pending])
    }
  }

  try {
    // Probe only the role handed to business logic before testing storage effects.
    const role = await duringDemotion(() => transaction(pool,
      { actor, params: { teamId: actor.teamId }, headers: {} }, true, async (_tx, lockedActor) => lockedActor.role))
    assert.equal(role, 'member', 'S01: the write transaction must receive the committed member role')

    await admin.query("UPDATE team_members SET role='admin' WHERE team_id=$1 AND user_id=$2",
      [actor.teamId, actor.id])
    const denied = await duringDemotion(() => directions('S01 denied'))
    assert.equal(denied.statusCode, 403, denied.body)
    const stored = await admin.query('SELECT role FROM team_members WHERE team_id=$1 AND user_id=$2',
      [actor.teamId, actor.id])
    assert.equal(stored.rows[0].role, 'member')
    const saved = await admin.query("SELECT label FROM desk_hot_directions WHERE team_id=$1 AND owner_id='' ORDER BY label",
      [actor.teamId])
    assert.deepEqual(saved.rows, [{ label: 'S01 original' }])
    console.log('PASS S01: locked role member, concurrent direction request 403, only the authorized direction persisted')
  } finally {
    admin.release()
  }
}
