import { defaultPlatforms, defaultSceneTags, limits } from '../src/capability-rules.js'
import { failure } from './auth.ts'
import { transaction } from './core.ts'
import { seal, unseal } from './jobs-platform.ts'
import { periodKey, teamClock } from './team-time.ts'
import { usedQuota } from './usage.ts'

const prefix = '/v1/teams/:teamId/settings/capability'
// B7a boundary and fallback tests cover the transport shared by this build and Work.
export const memberFetchVerified = true
const defaults = {
  platforms: defaultPlatforms,
  sceneTags: defaultSceneTags,
  searchQuota: { tavilyMonthly: limits.tavilyMonthlyDefault },
  recommendPrefs: [],
  memberFetch: { enabled: true, confirmedAt: null, note: '' },
  githubToken: { sealed: '' },
  tavilyToken: { sealed: '' }
}
type SettingKey = keyof typeof defaults

export async function capabilitySetting(db, teamId: string, key: SettingKey) {
  const { rows: [row] } = await db.query(
    'SELECT value,version FROM desk_team_settings WHERE team_id=$1 AND key=$2', [teamId, key])
  return row ?? { value: defaults[key], version: 0 }
}
async function storedSearchToken(db,teamId: string,key:'githubToken'|'tavilyToken') {
  const {value}=await capabilitySetting(db,teamId,key)
  return value.sealed ? unseal(value.sealed) as string : null
}
export const githubToken=(db,teamId: string)=>storedSearchToken(db,teamId,'githubToken')
export async function tavilyToken(db,teamId: string) {
  return await storedSearchToken(db,teamId,'tavilyToken') || process.env.TAVILY_API_KEY?.trim() || null
}
export async function tavilyConfigured(db,teamId: string) {
  const {value}=await capabilitySetting(db,teamId,'tavilyToken')
  return Boolean(value.sealed || process.env.TAVILY_API_KEY?.trim())
}

export async function monthlyTavilyUsage(db, teamId: string, today: string, limit: number) {
  const month=periodKey('month',today)
  return {month,used:await usedQuota(db,teamId,'team','tavily',month),limit}
}

const invalid = (message: string) => failure(422, message)
const otherMetrics = defaultPlatforms.find(platform=>platform.custom)!.metrics
const validId = (value: unknown) => typeof value === 'string' && /^[a-z][a-z0-9-]{0,29}$/.test(value)
function label(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw invalid('名称长度无效')
  return value.trim()
}
function tagList(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) throw invalid('标签清单无效')
  return [...new Set(value.map(entry => label(entry, 30)))]
}
function indexed(items: any[], what: string) {
  const byId = new Map(items.map(item => [item?.id, item]))
  if (byId.size !== items.length || items.some(item => !validId(item?.id))) throw invalid(what + '标识无效或重复')
  return byId
}
function platforms(input, old) {
  if (!Array.isArray(input) || !input.length || input.length > 30) throw invalid('最多维护 30 个平台')
  const incoming = indexed(input, '平台')
  const previous = new Map<string, any>(old.map(item => [item.id, item]))
  if ([...previous.keys()].some(id => !incoming.has(id))) throw invalid('已有平台只能停用')
  return input.map(platform => {
    if (!Array.isArray(platform.metrics) || platform.metrics.length > 30) throw invalid('指标清单无效')
    const metrics = indexed(platform.metrics, '指标')
    if ((previous.get(platform.id)?.metrics ?? []).some(metric => !metrics.has(metric.id)))
      throw invalid('已有指标只能停用')
    if (platform.id==='other' && (metrics.size!==otherMetrics.length||
        otherMetrics.some(metric=>metrics.get(metric.id)?.label!==metric.label||metrics.get(metric.id)?.active!==true)))
      throw invalid('其他平台统一记录浏览、点赞和评论')
    const active = platform.metrics.filter(metric => metric.active === true).length
    if (active < 1 || active > 6) throw invalid('每个平台须有 1 至 6 项启用指标')
    return {
      id: platform.id, name: label(platform.name, 20), active: platform.active === true,
      custom: platform.id === 'other', verified: platform.verified === true,
      metrics: platform.metrics.map(metric => ({ id: metric.id, label: label(metric.label, 20), active: metric.active === true }))
    }
  })
}

function validate(key: SettingKey, input, old) {
  switch (key) {
    case 'platforms': return platforms(input, old)
    case 'sceneTags': return { scenes: tagList(input?.scenes), channels: tagList(input?.channels) }
    case 'searchQuota': {
      const amount = input?.tavilyMonthly
      if (!Number.isInteger(amount) || amount < 1 || amount > limits.tavilyMonthlyMax) throw invalid('Tavily 每月额度须为 1 至 1000 的整数')
      return { tavilyMonthly: amount }
    }
    case 'memberFetch': {
      if (typeof input?.enabled !== 'boolean' || (input.note !== undefined &&
          (typeof input.note !== 'string' || input.note.length > 500))) throw invalid('成员端读取设置无效')
      if (input.enabled && !memberFetchVerified) throw invalid('成员端公网读取尚未通过验证')
      return { enabled: input.enabled, confirmedAt: input.enabled ? new Date().toISOString() : null, note: input.note ?? '' }
    }
    case 'recommendPrefs': {
      if (!Array.isArray(input) || input.length > 100) throw invalid('推荐偏好无效')
      indexed(input, '偏好')
      return input.map(item => ({ id: item.id, text: label(item.text, 800), proposalId: typeof item.proposalId === 'string' ? item.proposalId : '' }))
    }
    case 'githubToken':
    case 'tavilyToken': {
      const token = input?.token
      if (typeof token !== 'string' || !/^[!-~]{0,255}$/.test(token)) throw invalid('搜索凭据须为可见 ASCII，最多 255 字符')
      return { sealed: token ? seal(token) : '' }
    }
  }
}

function publicValue(key: SettingKey, value) {
  return ['githubToken','tavilyToken'].includes(key) ? { configured: Boolean(value.sealed) } : value
}

/** The caller holds the team's write lock while validating the current setting version. */
export async function writeCapabilitySetting(tx,actor,key:SettingKey,value,version) {
  const old=await capabilitySetting(tx,actor.teamId,key)
  if (version!==old.version) throw failure(409,'设置已更新，请刷新后再试')
  const normalized=validate(key,value,old.value)
  await tx.query(
    'INSERT INTO desk_team_settings(team_id,key,value,version,updated_by) VALUES($1,$2,$3::jsonb,$4,$5) '+
    'ON CONFLICT(team_id,key) DO UPDATE SET value=excluded.value,version=excluded.version,updated_by=excluded.updated_by,updated_at=now()',
    [actor.teamId,key,JSON.stringify(normalized),old.version+1,actor.id])
  return {key,value:publicValue(key,normalized),version:old.version+1}
}

export function registerTeamSettings(app, pool) {
  app.get(prefix, req => transaction(pool, req, false, async (tx, actor) => {
    const values = {}, versions = {}
    for (const key of Object.keys(defaults) as SettingKey[]) {
      const { value, version } = await capabilitySetting(tx, actor.teamId, key)
      values[key] = publicValue(key, value)
      versions[key] = version
    }
    const {today}=await teamClock(tx,actor.teamId)
    const searchUsage=await monthlyTavilyUsage(tx,actor.teamId,today,values.searchQuota.tavilyMonthly)
    return { ...values, versions, searchUsage, memberFetchAvailable: memberFetchVerified,
      tavilyConfigured: values.tavilyToken.configured || Boolean(process.env.TAVILY_API_KEY?.trim()) }
  }))
  app.put(prefix + '/:key', (req, reply) => {
    // The idempotency record holds a request fingerprint and the sanitized response, never the token.
    if (['githubToken','tavilyToken'].includes(req.params.key)) reply.header('cache-control', 'no-store')
    return transaction(pool, req, true, async (tx, actor) => {
      if (actor.role !== 'admin') throw failure(403, '仅管理员可修改团队设置')
      const key = req.params.key as SettingKey
      if (!Object.hasOwn(defaults, key)) throw failure(404, '设置不存在')
      await tx.query('SELECT 1 FROM teams WHERE id=$1 FOR UPDATE', [actor.teamId])
      const { version, value, ...fields } = req.body ?? {}
      return writeCapabilitySetting(tx,actor,key,value??fields,version)
    })
  })
}
