import { transaction } from './core.ts'
import { postsContext } from './posts.ts'
import { publishedPosts } from './post-views.ts'
import { periodRange } from './team-time.ts'
import { xPost } from './jobs-platform.ts'
import { credentials } from './worker.ts'
import { failure } from './auth.ts'

export function registerCalendar(app,pool) {
  app.get('/v1/teams/:teamId/calendar',req=>transaction(pool,req,false,async(tx,actor)=>{
    const {month,authorId,platform}=req.query
    if (typeof month!=='string' || month.startsWith('0000')) throw failure(400,'请选择有效月份')
    let dates
    try { dates=periodRange('month',month) }
    catch { throw failure(400,'请选择有效月份') }
    const {clock,platforms}=await postsContext(tx,actor.teamId)
    if (platform && !platforms.some(item=>item.id===platform)) throw failure(400,'平台无效')
    const items=await publishedPosts(tx,actor,clock,platforms,{...dates,owner:authorId||null,platform:platform||null})
    return {items:items.reverse(),platforms}
  }))
}

// This task only reads an already-confirmed post. A lookup failure never enqueues a new send.
export async function resolvePublicationTimes(pool, verifyActor, readPost = xPost, getToken = credentials) {
  const { rows } = await pool.query(`
    WITH due AS (
      SELECT d.id,c.target_id FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
      WHERE d.status='sent' AND d.actual_at IS NULL AND c.platform='x' AND c.active
        AND (d.time_retry_at IS NULL OR d.time_retry_at <= now())
      ORDER BY d.time_retry_at NULLS FIRST, d.confirmed_at LIMIT 20 FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE desk_deliveries d SET time_retry_at=now()+interval '10 minutes'
    FROM due WHERE d.id=due.id RETURNING d.*,due.target_id`)
  for (const row of rows) {
    const postId = row.receipt?.ids?.[0]
    if (!postId) continue
    try {
      await verifyActor({ teamId: row.team_id, id: row.owner_id })
      const secret = await getToken(pool, row.connection_id)
      const { data } = await readPost(secret.access_token, String(postId))
      if (data?.id !== String(postId) || data.author_id !== row.target_id || !Number.isFinite(Date.parse(data.created_at))) continue
      await pool.query(
        `UPDATE desk_deliveries SET actual_at=$2, receipt=jsonb_set(receipt,'{sentAt}',to_jsonb($2::timestamptz)),
          time_retry_at=NULL,version=version+1 WHERE id=$1 AND status='sent' AND actual_at IS NULL`,
        [row.id, data.created_at])
    } catch { /* Leave the successful receipt intact and retry lookup after the lease. */ }
  }
}
