import { randomUUID } from 'node:crypto'
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { objectClient } from './object-store.ts'
import { visitorLoginOptions } from './work-visitor.ts'

export class CloudbaseConfigError extends Error {}

export function cloudbaseConfig(env = process.env) {
  if (env.TEAM_MEDIA_CLOUDBASE !== '1') return null
  const required = (name: string) => {
    const value = env[name]?.trim()
    if (!value) throw new CloudbaseConfigError('缺少环境变量 ' + name)
    return value
  }
  const database = required('DATABASE_URL')
  if (!/^postgres(?:ql)?:\/\//.test(database)) throw new CloudbaseConfigError('DATABASE_URL 需要 PostgreSQL 连接串')
  if (env.TEAM_LOCAL_FILES) throw new CloudbaseConfigError('云托管需使用私有对象存储，请移除 TEAM_LOCAL_FILES')
  const bucket = required('S3_BUCKET'), region = required('AWS_REGION')
  if (!/^[a-z0-9-]+-\d+$/.test(bucket) || !/^ap-[a-z0-9-]+$/.test(region) ||
      required('S3_ENDPOINT') !== 'https://cos.' + region + '.myqcloud.com' ||
      required('S3_ADDRESSING_STYLE') !== 'virtual')
    throw new CloudbaseConfigError('请核对 COS 私有桶全名、节点地域、HTTPS 区域端点及 virtual 寻址方式')
  required('AWS_ACCESS_KEY_ID')
  required('AWS_SECRET_ACCESS_KEY')
  if (Buffer.from(required('TEAM_MEDIA_SECRET_KEY'), 'base64').length !== 32)
    throw new CloudbaseConfigError('TEAM_MEDIA_SECRET_KEY 需要为 Base64 格式的 32 字节密钥')
  const team = required('TEAM_BOOTSTRAP_ORG_ID')
  const user = required('TEAM_BOOTSTRAP_ADMIN_ID')
  const name = required('TEAM_BOOTSTRAP_NAME')
  const timezone = env.TEAM_BOOTSTRAP_TIMEZONE || 'Asia/Shanghai'
  try { new Intl.DateTimeFormat('zh', { timeZone: timezone }) } catch {
    throw new CloudbaseConfigError('请检查 TEAM_BOOTSTRAP_TIMEZONE，例如 Asia/Shanghai')
  }
  // L13: the organization verifier is optional. Without it the desk admits members itself.
  const verifiers = env.WORK_VISITOR_ORG_VERIFIERS?.trim()
  try {
    if (!visitorLoginOptions(env).enabled || (verifiers && !Object.hasOwn(JSON.parse(verifiers), team))) throw Error()
  } catch {
    throw new CloudbaseConfigError(verifiers
      ? '请核对待初始化组织的 Work 登录应用、发行版本和 ACL 核验变量'
      : '请核对 Work 登录应用：WORK_ACCOUNT_ORIGIN、WORK_VISITOR_APP_ID 和 WORK_VISITOR_PUBLIC_KEY')
  }
  return { bucket, team, user, name, timezone, membership: verifiers ? 'work' as const : 'desk' as const }
}

export async function checkCloudStorage(bucket: string, client = objectClient()) {
  const Key = 'deployment-check/' + randomUUID()
  const Body = 'team-media-desk'
  const params = { Bucket:bucket, Key }
  const send = (command: any) => client.send(command, { abortSignal:AbortSignal.timeout(8000) })
  try {
    await send(new PutObjectCommand({ ...params, Body }))
    try {
      const result = await send(new GetObjectCommand({ ...params, Range:'bytes=0-3' }))
      if (await result.Body?.transformToString() !== 'team')
        throw Error('COS 返回字节范围与预期不同')
    } finally {
      await send(new DeleteObjectCommand(params))
    }
  } finally {
    client.destroy()
  }
}
