// Operator-only, executed from the server console. No password reset endpoint.
import { productionPool } from './db.ts'
import { issueInvite, setupInvites } from './invitations.ts'
if (process.env.TEAM_AUTH!=='invite') throw Error('仅邀请模式支持重新签发')
const pool = productionPool()
try {
  await setupInvites(pool, {TEAM_ID:process.env.TEAM_ID})
  const id = process.argv[2] || 'owner'
  console.log(await issueInvite(pool,process.env.TEAM_ID||'studio',id,id))
} finally { await pool.end() }
