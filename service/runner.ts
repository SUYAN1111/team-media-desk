import { setTimeout as wait } from 'node:timers/promises'
import { productionPool, migrate } from './db.ts'
import { startJobs } from './worker.ts'
import { resolvePublicationTimes } from './calendar.ts'
import { refreshDashboard } from './dashboard-maintenance.ts'
import { verifyWorkUser } from './work.ts'
import { delegatedVerifier } from './delegation.ts'
import { hotspotBoards } from './hotspot-boards.ts'
const pool = productionPool()
await migrate(pool)
const verifyOnline = verifyWorkUser()
const verifyDelegation = delegatedVerifier(pool, verifyOnline)
const stopJobs = await startJobs(pool, { verifyActor: verifyDelegation, verifyOnline })
const shutdown = new AbortController()
const boards = hotspotBoards(pool)
for (const sig of ['SIGINT', 'SIGTERM'])
  process.once(sig, () => {
    shutdown.abort()
    void boards.close()
  })
async function periodically(name: string, run: () => Promise<unknown>) {
  while (!shutdown.signal.aborted) {
    try {
      await run()
    } catch (error) {
      console.error(name + '失败', error instanceof Error ? error.name : '')
    }
    await wait(60_000, undefined, {signal: shutdown.signal}).catch(() => {})
  }
}
await Promise.all([
  periodically('热点榜单', async () => boards.scheduleRefresh()),
  periodically('平台发布时间核验', () => resolvePublicationTimes(pool, verifyDelegation)),
  periodically('数据台汇总', () => refreshDashboard(pool))
])
await boards.close()
await stopJobs()
await pool.end()
