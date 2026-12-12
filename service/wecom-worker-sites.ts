import { transaction } from './jobs.ts'
import { checkMembership, failure } from './auth.ts'

function serverOrigin(input: unknown) {
  try {
    const url = new URL(String(input).trim())
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/') return url.origin
  } catch {}
  throw failure(400, '请输入团队服务器的 HTTPS 地址，例如 https://desk.example.com')
}

// Workers announce themselves through the team's own database. An address typed
// into the UI cannot redirect Work tokens or WeCom secrets to another service.
export function formWorkerSite(pool: any, address = '') {
  const origin = address ? serverOrigin(address) : ''
  return {
    async heartbeat() {
      if (origin) await pool.query(`INSERT INTO desk_wecom_workers(origin) VALUES($1)
        ON CONFLICT(origin) DO UPDATE SET seen_at=now()`,[origin])
    },
    async canRunTeam(team: string) {
      const {rows} = await pool.query(`SELECT r.origin,
        coalesce(w.seen_at > now()-interval '3 minutes', false) AS online
        FROM desk_wecom_worker_routes r LEFT JOIN desk_wecom_workers w ON w.origin=r.origin
        WHERE r.team_id=$1`,[team])
      const route = rows[0]
      return origin ? route?.origin === origin : !route?.online
    }
  }
}
export function registerWecomWorkerSites(app: any, pool: any) {
  const path = '/v1/teams/:teamId/wecom-form/server'
  async function state(team: string) {
    const {rows} = await pool.query(`SELECT r.origin AS address, w.seen_at AS "lastSeen",
      coalesce(w.seen_at > now()-interval '3 minutes', false) AS online
      FROM desk_wecom_worker_routes r LEFT JOIN desk_wecom_workers w ON w.origin=r.origin WHERE r.team_id=$1`,[team])
    return rows[0] || {address:'',online:false,lastSeen:null}
  }
  app.get(path, async (req: any) => {
    if (req.actor.role !== 'admin') throw failure(403,'仅管理员可设置同步服务器')
    return state(req.actor.teamId)
  })
  app.put(path, async (req: any) => {
    const actor = req.actor
    if (actor.role !== 'admin') throw failure(403,'仅管理员可设置同步服务器')
    if (typeof req.body?.address !== 'string') throw failure(400,'请填写服务器地址')
    const address = req.body.address.trim()
    await transaction(pool, async db => {
      await checkMembership(db, actor, true)
      if (!address) {
        await db.query('DELETE FROM desk_wecom_worker_routes WHERE team_id=$1',[actor.teamId])
      } else {
        const origin = serverOrigin(address)
        const changed = await db.query(`INSERT INTO desk_wecom_worker_routes(team_id,origin)
          SELECT $1, origin FROM desk_wecom_workers WHERE origin=$2 AND seen_at>now()-interval '3 minutes'
          ON CONFLICT(team_id) DO UPDATE SET origin=excluded.origin RETURNING origin`,[actor.teamId,origin])
        if (!changed.rows.length) throw failure(409, '这台服务器尚未连到当前团队数据库。请确认已部署团队后台、配置同步地址并启动 worker。')
      }
    })
    return state(actor.teamId)
  })
}
