import { productionPool, migrate } from './db.ts'
import { makeApp } from './app.ts'
import { verifyWorkUser } from './work.ts'
import { CloudbaseConfigError, checkCloudStorage, cloudbaseConfig } from './cloudbase.ts'
import { bootstrapTeam } from './bootstrap-team.ts'

import { setupInvites } from './invitations.ts'
let phase = '环境变量与身份验证'
let pool: ReturnType<typeof productionPool> | undefined
try {
  const cloud = cloudbaseConfig()
  const invitations = process.env.TEAM_AUTH === 'invite'
  if (invitations && (cloud || !process.env.TEAM_LOCAL_FILES && !process.env.S3_BUCKET ||
      Buffer.from(process.env.TEAM_MEDIA_SECRET_KEY || '', 'base64').length !== 32))
    throw Error('请核对 TEAM_AUTH、文件存储与 32 字节加密密钥')
  const work = invitations ? null : verifyWorkUser()
  phase = 'PostgreSQL 连接与迁移'
  pool = productionPool()
  await migrate(pool)
  if (!invitations && (await pool.query('SELECT 1 FROM desk_invite_teams LIMIT 1')).rowCount)
    throw Error('邀请团队库不可切换为 Work 认证')
  if (cloud) {
    phase = 'COS 私有附件写入、范围读取与删除'
    await checkCloudStorage(cloud.bucket)
    phase = '首次团队初始化'
    const created = await bootstrapTeam(pool, cloud.team, cloud.user, cloud.name, cloud.timezone)
    console.log(created ? '已初始化 Work 团队' : 'Work 团队已存在，沿用已有成员与角色')
  }
  phase = '初始化管理员与邀请'
  const verify = work ?? await setupInvites(pool)
  const daily = process.env.TEAM_AUTO_BOARDS === '0' ? {refreshBoards:async keys => Object.fromEntries(keys.map(key=>[key,'not-due']))} : undefined
  const app = await makeApp(pool, verify, { invitations, daily })
  phase = 'API 启动与监听'
  await app.listen({ host: process.env.HOST || '127.0.0.1', port: Number(process.env.PORT || 4827) })
  console.log('Team Media Desk API 已就绪')
  async function stop() {
    await app.close()
    await pool?.end()
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
} catch (error: any) {
  // Connection errors can contain deployment details. Log the phase and safe error codes.
  const code = [error?.code,error?.name].find(x => typeof x === 'string' && /^[A-Za-z0-9_.-]{2,40}$/.test(x))
  console.error('启动失败 · ' + phase, code || '')
  if (error instanceof CloudbaseConfigError)
    console.error(error.message)
  await pool?.end()
  process.exitCode = 1
}
