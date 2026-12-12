// 能力工作台的共用选项、门槛与纯计算，界面和服务端使用同一份定义。
export const productFormats = {
  copy: { label: '文案', inDesk: true },
  post: { label: '图文帖子', inDesk: true },
  image: { label: '图片', inDesk: false },
  slides: { label: 'PPT', inDesk: false },
  video: { label: '视频', inDesk: false },
  agent: { label: 'Agent', inDesk: false }
}

export const usageLabels = {
  'required-image': '必须出现', 'image-reference': '仅参考外观',
  attachment: '直接用附件', reference: '参考事实', template: '套模板', instruction: '作为写作要求'
}

export function fileFamily(files = []) {
  return files.length && files.every(file => /^(image|video)\//.test(file?.type ?? '')) ? 'media' : 'document'
}

const usageByKind = {
  template: ['template', 'image-reference'],
  prompt: ['instruction'],
  skill: ['instruction'],
  plugin: ['instruction'],
  workflow: ['instruction'],
  experience: ['instruction', 'reference']
}

export function allowedUsages(kind, files = []) {
  if (kind === 'file') return fileFamily(files) === 'media'
    ? ['required-image', 'image-reference', 'attachment']
    : ['reference', 'attachment']
  return Object.hasOwn(usageByKind, kind) ? [...usageByKind[kind]] : []
}

/** Only describes reasons for redirecting a normally in-desk AI creation to external tools. */
export function needsPackage(format, materials) {
  if (!Object.hasOwn(productFormats, format) || !productFormats[format].inDesk) return []
  return materials.flatMap(material => {
    const callable = material.data?.card?.fields?.callable ?? material.card?.fields?.callable
    const skillBody = material.data?.card?.fields?.skillBody ?? material.card?.fields?.skillBody
    const reason = material.kind === 'plugin' ? 'plugin'
      : material.kind === 'skill' && callable === 'info' ? 'skill-info'
      : material.kind === 'skill' && (callable !== 'work' || !skillBody?.trim()) ? 'skill-external'
      : null
    return reason ? [{ materialId: material.id, title: material.title, reason }] : []
  })
}

const makingProgress = {
  materials: '方案中', plan: '方案中', generating: '生成中',
  editing: '编辑中', package: '待回传', done: '已完成'
}
export function progressOf(stage) {
  return Object.hasOwn(makingProgress, stage) ? makingProgress[stage] : ''
}

/** Returns null on malformed or unsafe integers. Missing data is handled by the caller. */
export function parseCount(input) {
  if (typeof input !== 'string') return null
  const match = /^(?:(\d+|\d{1,3}(?:,\d{3})+)|(\d+(?:\.\d+)?)([kKmM万]))$/.exec(input.trim())
  if (!match) return null
  const units = { k: 1000, m: 1000000, 万: 10000 }
  const value = match[3] ? Math.round(Number(match[2]) * units[match[3].toLowerCase()]) : Number(match[1].replaceAll(',', ''))
  return Number.isSafeInteger(value) ? { value, approximate: Boolean(match[3]) } : null
}

export const tiers = {
  small: { maxTokens: 2000, timeoutMs: 60000 },
  medium: { maxTokens: 4000, timeoutMs: 90000 },
  large: { maxTokens: 8000, timeoutMs: 180000 }
}
export const modelWaitMarginMs = 20000
export const personalModelWakeMs = 8000
export const operationMaxMs = 15 * 60 * 1000
export const limits = {
  tavilyMonthlyDefault: 800, tavilyMonthlyMax: 1000, searchPerMemberDaily: 10,
  boardRefreshPerMemberDaily: 2, dailyReviewsPerTeam: 3, reviewRegeneratePerPeriod: 1,
  recommendMax: 8, recommendCandidates: 60, coldStartSlots: 2, newMaterialDays: 30,
  topMinUpvoters: 2, rankingWindowDays: 90, sampleMin: 3, irrelevantHighlight: 2,
  irrelevantExclude: 2, maxPostsPerArtifact: 30, postStaleDays: 14, postStaleWindowDays: 60, evaluationBatch: 10,
  orphanBatch: 200
}
export const retention = {
  aiRunFullDays: 90, materialDraftDays: 30, hotCacheDays: 14, orphanFileDays: 7,
  databaseLimitBytes: 10240 * 1024 * 1024, capacityWarnRatio: 0.7
}
/** Capacity review line. TEAM_DATABASE_LIMIT_MB matches the deployed instance; the default fits a 20 GB instance. */
export function databaseLimitBytes(env = globalThis.process?.env ?? {}) {
  const mb = Number(env.TEAM_DATABASE_LIMIT_MB)
  return Number.isSafeInteger(mb) && mb > 0 ? mb * 1024 * 1024 : retention.databaseLimitBytes
}

export const defaultPlatforms = [
  ['x', 'X', '浏览'], ['telegram', 'Telegram', '浏览'], ['xiaohongshu', '小红书', '浏览'],
  ['wechat', '公众号', '浏览'], ['douyin', '抖音', '播放'], ['wechat-video', '视频号', '播放'],
  ['bilibili', 'B 站', '播放'], ['other', '其他', '浏览']
].map(([id, name, views]) => ({
  id, name, custom: id === 'other', active: true, verified: false,
  metrics: [{ id: 'views', label: views, active: true }, { id: 'likes', label: '点赞', active: true },
    { id: 'comments', label: '评论', active: true }]
}))

export const defaultSceneTags = {
  scenes: ['产品介绍或发布', '功能教程或操作说明', '活动宣传', '品牌形象', '行业观点或资讯解读', '案例展示',
    '客户提案或方案', '汇报总结', '内部培训或课件', '招聘与团队', '社群日常运营', '节日或热点借势',
    '数据报告', '技术分享', '直播或口播'],
  channels: ['X', 'Telegram', '公众号', '小红书', '抖音或视频号', 'B 站', '线下演示']
}
export const reasonTags = ['不相关', '过时或有错', '说明看不懂', '质量不够', '用不了']
