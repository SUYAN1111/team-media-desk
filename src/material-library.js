import { allowedUsages, productFormats } from './capability-rules.js'

export const materialTemplates = {
  file: { label: '文件素材', body: '文件用途', hint: '说明用于直接引用、外观参考还是事实依据。' },
  template: { label: '模板', body: '适用场景与替换位置', hint: '提供可编辑的文件或获取入口，并说明哪些地方要替换。' },
  prompt: { label: '提示词', body: '可复制的提示词正文', hint: '保留完整原文、换行和占位符。把输入和预期结果写在试法中。' },
  skill: { label: 'Skill', body: 'Skill 用途与基本用法', hint: '补充原始入口、输入、运行条件、用法和预期结果。' },
  plugin: { label: '插件／工具', body: '获取方式与开始步骤', hint: '说明在哪使用、解决哪一步以及怎样开始。' },
  workflow: { label: '工作流', body: '输入、步骤与交付', hint: '按顺序写步骤、相关素材、需要人工判断的地方及交付。' },
  experience: { label: '经验／案例', body: '适用场景与具体做法', hint: '一句能照着做的窍门即可。案例可指出作品中值得借鉴的位置。' }
}

export const materialCategories = Object.entries(materialTemplates).map(([id, template]) => [id, template.label])
export const legacyFileKinds = ['image', 'reference']

export const materialFieldDefinitions = {
  file: {
    description: { label: '内容描述', required: true },
    placement: { label: '放置方式', required: true, options: { direct: '直接放进成品', reference: '仅作参考' } },
    specs: { label: '文件规格', generated: true }, rights: { label: '授权或肖像注意' }
  },
  template: {
    structure: { label: '结构说明', required: true },
    replaceSlots: { label: '必须替换的位置', required: true },
    locked: { label: '不能改的部分' }, linkOnly: { label: '仅链接交付', generated: true }
  },
  prompt: {
    variables: { label: '变量说明', required: true },
    sampleOutput: { label: '预期输出样例', required: true },
    models: { label: '适合的模型' }, knownIssues: { label: '已知问题' }
  },
  skill: {
    runtime: { label: '运行条件', required: true }, io: { label: '输入与输出', required: true },
    steps: { label: '使用步骤', required: true },
    callable: { label: '调用方式', required: true, options: { info: '仅说明', external: '需外部执行', work: '可在 Work 调用' } },
    skillBody: { label: 'Skill 正文', max: 60000 }, skillSource: { label: '全文来源', generated: true },
    sampleResult: { label: '示例结果' }, limits: { label: '已知限制' }
  },
  plugin: {
    step: { label: '用在哪一步', required: true }, start: { label: '开始使用的步骤', required: true },
    cost: { label: '费用或账号要求' }, outputFormat: { label: '输出格式' }
  },
  workflow: {
    inputs: { label: '起始材料', required: true },
    steps: { label: '步骤表', required: true, type: 'steps' },
    decisions: { label: '人工决定点', required: true }, delivery: { label: '最终交付', required: true },
    duration: { label: '预计耗时' }
  },
  experience: {
    why: { label: '为什么有效', required: true },
    limits: { label: '限制或反例' }, location: { label: '案例的具体位置' }
  }
}

export function materialCategory(kind) {
  return legacyFileKinds.includes(kind) ? 'file' : kind
}

export function materialUrl(value) {
  try {
    const url = new URL(value)
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch { /* Invalid or incomplete URL. */ }
  return ''
}

export function editableTemplateFile(files) {
  return files.some(file => /\.(pptx?|potx?|docx?|dotx?|xlsx?|xltx?|od[pst]|psd|ai|fig|sketch|zip)$/i.test(file.name || ''))
}

export const materialProblemAt = (field, message) => ({ field, message })
const text = value => typeof value === 'string' && Boolean(value.trim())
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const steps = ['action', 'uses', 'by', 'output']
export const workflowStepFields = { action: '做什么', uses: '用什么', by: '谁来做', output: '产出' }

const commonCardFields = {
  title: { label:'名称', max:1500 }, body: { label:'正文', max:24000 }, summary: { label:'一句话用途', max:2500 },
  materialUrl: { label:'获取入口', max:4096, quoted:true },
  formats: { label:'适用成品类型', type:'list' }, scenes: { label:'适用场景', type:'list' },
  channels: { label:'发布渠道', type:'list' }, sceneNote: { label:'适用场景补充' },
  notFor: { label:'不适用或注意事项' }, defaultUsage: { label:'默认用法' },
  'source.origin': { label:'原创或引用', options:{original:'原创',cited:'引用'} },
  'source.url': { label:'引用来源网址', max:4096, quoted:true },
  'source.license': { label:'来源许可', quoted:true },
  'source.commercial': { label:'能否商用', options:{yes:'可以',no:'不可以',unknown:'未知'} },
  tags: { label:'关键词标签', type:'list' }
}

export function materialFieldsFor(kind) {
  const specific = Object.entries(materialFieldDefinitions[kind] ?? {}).map(([key, def]) => ['fields.' + key, def])
  return { ...commonCardFields, ...Object.fromEntries(specific) }
}

function materialPath(key) {
  if (['title','body','tags'].includes(key)) return [key]
  if (['summary','materialUrl','trial','untested'].includes(key)) return ['data',key]
  return ['data','card',...key.split('.')]
}

export function materialValue(input, key) {
  return materialPath(key).reduce((value, part) => value?.[part], input)
}

export function withMaterialFields(input, changes) {
  const next = { ...input, data: { ...input.data, card: { ...input.data?.card,
    source:{ ...input.data?.card?.source }, fields:{ ...input.data?.card?.fields } } } }
  for (const [key, value] of Object.entries(changes)) {
    const parts = materialPath(key)
    const field = parts.pop()
    parts.reduce((object, part) => object[part], next)[field] = value
  }
  return next
}

export function validMaterialField(value, definition) {
  if (definition.type === 'steps')
    return Array.isArray(value) && value.length <= 20 && value.every(step => record(step) &&
      Object.keys(step).every(key => steps.includes(key) && typeof step[key] === 'string' && step[key].length <= 12000))
  if (typeof value !== 'string' || value.length > (definition.max ?? 12000)) return false
  return !value || !definition.options || Object.hasOwn(definition.options, value)
}

export function materialLink(value) {
  const url = materialUrl(value)
  if (!url) return ''
  return [...new URL(url).searchParams.keys()].some(name =>
    /^(access[_-]?token|auth[_-]?token|api[_-]?key|token|sig(nature)?|x-amz-signature|password)$/i.test(name)) ? '' : url
}

export function materialProblem({ kind, title, body, url, files = [], summary, card, untested }, { sceneTags, previousTags } = {}) {
  if (!Object.hasOwn(materialTemplates, kind)) return materialProblemAt('kind', '请选择素材类型')
  if (!text(title)) return materialProblemAt('title', '请填写素材名称')
  if (url && !materialLink(url)) return materialProblemAt('materialUrl', '请输入有效的公开网址，不要包含访问凭据')
  if (card?.source?.url && !materialLink(card.source.url))
    return materialProblemAt('source.url', '请输入有效的公开来源网址，不要包含访问凭据')
  if (kind === 'prompt' && !text(body)) return materialProblemAt('body', '请贴上可复制的提示词正文')
  if (kind === 'experience' && !text(body)) return materialProblemAt('body', '请填写一句能照着做的做法')
  if (!text(summary)) return materialProblemAt('summary', '请填写一句话用途')
  if (!Array.isArray(card?.formats) || !card.formats.length || card.formats.some(key => !Object.hasOwn(productFormats, key)))
    return materialProblemAt('formats', '请选择适用成品类型')
  if (!Array.isArray(card.scenes) || !card.scenes.length)
    return materialProblemAt('scenes', '请至少选择一个适用场景')
  for (const key of ['scenes', 'channels']) {
    const tags = card[key] ?? []
    if (!Array.isArray(tags) || tags.some(tag => !sceneTags?.[key]?.includes(tag) && !previousTags?.[key]?.includes(tag)))
      return materialProblemAt(key, '请选择团队清单中的' + (key === 'scenes' ? '适用场景' : '发布渠道'))
  }
  if (!allowedUsages(kind, files).includes(card.defaultUsage)) return materialProblemAt('defaultUsage', '请选择允许的默认用法')
  if (typeof untested !== 'boolean') return materialProblemAt('untested', '请选择亲测状态')
  if (card.source?.origin === 'cited') {
    if (!materialLink(card.source.url)) return materialProblemAt('source.url', '请填写引用来源网址')
    if (!text(card.source.license)) return materialProblemAt('source.license', '请填写来源许可')
    if (!['yes', 'no', 'unknown'].includes(card.source.commercial))
      return materialProblemAt('source.commercial', '请注明能否商用')
  } else if (card.source?.origin && card.source.origin !== 'original') {
    return materialProblemAt('source.origin', '请选择原创或引用')
  }
  if (kind === 'file' && !files.length && !url) return materialProblemAt('attachments', '请上传文件或填写获取链接')
  if (kind === 'template' && !editableTemplateFile(files) &&
      (!url || /\.(avif|gif|jpe?g|png|svg|webp|bmp|pdf|mp4|webm)$/i.test(new URL(url).pathname)))
    return materialProblemAt('attachments', '请提供可编辑的模板文件或获取入口。成品截图可存为文件素材。')
  if (['skill', 'plugin'].includes(kind) && !url) return materialProblemAt('materialUrl', '请填写准确的获取入口')
  const fields = card.fields ?? {}
  for (const [key, definition] of Object.entries(materialFieldDefinitions[kind])) {
    if (definition.generated) continue
    const value = fields[key]
    const hasValue = definition.type === 'steps'
      ? Array.isArray(value) && value.length > 0 && value.every(step => steps.every(field => text(step?.[field])))
      : text(value)
    if (definition.required && !hasValue) return materialProblemAt('fields.' + key, '请填写' + definition.label)
    if (value !== undefined && !validMaterialField(value, definition))
      return materialProblemAt('fields.' + key, definition.label + '格式或长度有误')
  }
  if (kind === 'skill' && fields.callable === 'work' && !text(fields.skillBody))
    return materialProblemAt('fields.skillBody', '请填写 SKILL.md 全文')
  if (card.pending?.length) return materialProblemAt('pending', '请先确认 AI 草拟的格子')
  return null
}

export function materialState(record, settings) {
  if (record.data?.card?.state === 'draft') return 'draft'
  const { card, summary, materialUrl: url, attachments: files, untested } = record.data ?? {}
  const kind = materialCategory(record.subtype ?? record.kind)
  return materialProblem({ ...record, kind, summary, card, url, files, untested },
    { ...settings, previousTags: card }) ? 'incomplete' : 'published'
}
