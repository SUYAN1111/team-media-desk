import { productionPool, migrate } from './db.ts'
import { bootstrapTeam } from './bootstrap-team.ts'

const [team, user, name, timezone = 'Asia/Shanghai'] = process.argv.slice(2)
if (!team || !user || !name)
  throw Error('用法：npm run bootstrap -- <Work组织ID> <首位管理员Work用户ID> <团队名称> [时区]')
const pool = productionPool()
try {
  await migrate(pool)
  if (!await bootstrapTeam(pool, team, user, name, timezone))
    throw Error('团队已存在。请在 Work 组织空间管理成员和插件授权，在工作台设置中管理角色')
} finally {
  await pool.end()
}
