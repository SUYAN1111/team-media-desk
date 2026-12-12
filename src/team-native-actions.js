import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { productFormats } from './capability-rules.js'

// Each action names a business operation. Neither the model nor a saved record supplies an API path.
const help = {
  help: '查看动作与参数。查到多个同名对象先让用户选一个，再用其 id 和 version。',
  find_ideas: '在团队灵感板查找。q 可选，也可传 authorId、tag、page。',
  find_hotspots: '在已收录的 AIHOT、GitHub、DSH、HN 四源统一搜索。必填 q，可选 page、source。',
  hotspot_board: '读取榜单。board 为 today、aihot、aihot-news、github-day、github-week、dsh-stars、dsh-popular（近期热门）、dsh-discover（新发现）、hn，可传 page。',
  list_chat_attachments: '列出本人在此 Work 会话提交的附件编号，供 chatAttachmentIds 选用。旧会话的附件找不到时，请用户在新的 Work 会话中重新上传。',
  create_idea: '记灵感。传 title、body、tags、url，或用 attachmentIds 引团队文件、chatAttachmentIds 引当前会话的附件。',
  update_idea: '改本人灵感。传 id、version 和要改的 title、body、tags、summary、outline、url（本人填写的网页）、platform（拟用平台）。可用 attachmentIds、chatAttachmentIds 追加附件，明确传 replaceAttachments:true 才替换整组。',
  collect_idea: '将可见灵感收藏至本人名下。传 id。',
  remove_idea: '按用户要求从画布和灵感榜移除本人的灵感。保留版本与同事已有的副本。传 id、version，可撤销。',
  removed_ideas: '查本人已移除的灵感及其版本。可传 q、page。',
  restore_idea: '将已移除的本人灵感恢复到画布。先用 removed_ideas，传 id、version。',
  list_records: '传 collection（ideas/materials/artifacts/styles），可选 q、authorId、tag、kind、page。',
  read_record: '读取记录与当前版本。传 collection、id。可选 version 读历史版本。drafts 仅限当前会话选段关联的草稿，不支持查历史。',
  create_material: '先存为本人灵感，整理素材卡后再发布。传 title、body、kind、tags、url，可传 attachmentIds、chatAttachmentIds。插件素材可传 purpose 和 useCase。',
  update_material: '改本人素材。传 id、version 及要更新的 title、body、tags、summary、kind。',
  read_draft: '只读当前会话由工作台明确授权的草稿，不传其他稿件编号。',
  replace_selection: '只改从工作稿带来的选区。传 replacement，选区和版本使用打开时的原文。',
  get_preferences: '查看本人的常用风格及稿件格式。',
  set_style: '设置本人此后的默认风格。传 styleId，null 清除。',
  list_rules: '查看本人的规则、待采纳的建议和启用状态。',
  propose_rule: '把长期写作偏好加到本人的待采纳建议。传 name、rule。',
  set_rule: '采纳或停用已存在的本人规则。传 name、status（active/disabled）。',
  revise_rule: '改本人已保存的规则。先读 list_rules，传 name、expectedRule 原文、expectedStatus、replacement 新文。',
  remove_rule: '用户明确要求移除本人的已保存规则时用。先读 list_rules，传 name、expectedRule 原文、expectedStatus。',
  extract_style: '按要求从 text、urls、postIds 或单条 deliveryId 提炼风格预览。可指定 name。会调用本人模型。',
  save_style: '保存已确认的风格预览。传 previewId。',
  published_calendar: '查团队已发布作品。传 month（YYYY-MM），可传 authorId、platform。',
  list_todos: '读取本人待办。',
  read_reviews: '读取最近五份可见复盘及与本人相关的议题。',
  view_recommendations: '读取本人进行中创作里已经保存的推荐摘要。',
  list_posts: '查看团队帖子。可传 authorId、platform、from、to。',
  open_creation: '在一键创作的 AI 帮我做中填好 brief，可传 format（copy/post/image/slides/video/agent）和 ideaId。请成员点击聊天里的打开入口。',
  undo: '撤销本人最近一次可撤销的工作台编辑或卡片移动。',
  open_view: '选择工作台下次打开时显示的页面。传 tab（ideas/hotspots/materials/create/styles/artifacts/calendar/deliveries/dashboard/insights/settings），记录页可传 id。请用户打开团队社媒工作台。'
}
export const teamNativeActions = Object.freeze(Object.keys(help))
export const teamNativeActionHelp = Object.entries(help).map(([action, text]) => action + ' ' + text).join('\n')

const collections = ['ideas','materials','artifacts','styles']
const labels = { ideas:'灵感', hotspots:'热点', materials:'素材', create:'一键创作', styles:'风格',
  artifacts:'成品', calendar:'日历', deliveries:'帖子', dashboard:'数据台', insights:'复盘', settings:'设置' }
const boards = ['today','aihot','aihot-news','github-day','github-week','dsh-stars','dsh-popular','dsh-discover','dsh-downloads','dsh-growth','hn']
const readActions = new Set(['help','find_ideas','removed_ideas','find_hotspots','hotspot_board','list_chat_attachments',
  'list_records','read_record','read_draft','get_preferences','list_rules','published_calendar','open_view',
  'list_todos','read_reviews','view_recommendations','list_posts','open_creation'])
const pick = (obj, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(obj, key)).map(key => [key, obj[key]]))
function choice(value, allowed, label) {
  if (!allowed.includes(value)) throw Error(label + '无效')
  return value
}
function segment(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\\/\x00-\x1f]/.test(value) || ['.','..'].includes(value))
    throw Error('此入口需要有效的记录编号')
  return encodeURIComponent(value)
}
function version(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw Error('请先读取记录，使用读取时的版本号')
  return value
}
function query(path, args, keys) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(pick(args, keys))) {
    if (typeof value !== 'string' && typeof value !== 'number') throw Error('查询条件无效')
    if (String(value).length > 512) throw Error('查询条件过长')
    params.set(key, String(value))
  }
  return params.size ? path + '?' + params : path
}
function paginate(items, page = 1, map = value => value) {
  if (!Number.isSafeInteger(page) || page < 1) throw Error('页码无效')
  return { items: items.slice((page - 1) * 20, page * 20).map(map), page, total: items.length, pageSize: 20 }
}
// A streamed attachment can be a large video. Read it twice to compute the import key
// and then upload it, so a retried tool call reuses exactly the same stored file.
async function importAttachment(id, readAttachment, send) {
  if (!readAttachment) throw Error('当前 Work 宿主无法读取这条会话附件')
  const file = await readAttachment(id)
  if (typeof file?.name !== 'string' || (!file.stream && !(file.bytes instanceof Uint8Array)))
    throw Error('无法读取本会话的已选附件')
  const limit = 512 * 1024 * 1024
  const hash = createHash('sha256')
  let size = 0
  if (file.stream) {
    for await (const chunk of file.stream) {
      size += chunk.byteLength
      if (size > limit) throw Error('附件超过 512 MiB')
      hash.update(chunk)
    }
    if (file.size !== size) throw Error('读取到的聊天附件不完整')
  } else {
    if (file.bytes.byteLength > limit) throw Error('附件超过 512 MiB')
    hash.update(file.bytes)
  }
  const name = file.name.replace(/[\\/\x00-\x1f]/g, '_').slice(0, 200) || 'attachment'
  const body = file.stream ? (await readAttachment(id)).stream : file.bytes
  if (!body) throw Error('附件已变化，请在当前会话重新发送')
  return send('/files/import/' + hash.digest('hex') + '?name=' + encodeURIComponent(name), {
    method:'POST', headers:{ 'content-type':'application/octet-stream' }, body, duplex:'half'
  })
}

export async function runTeamNativeAction({action, input = {}, grant = {}, readOnly, request}) {
  if (!Object.hasOwn(help, action)) throw Error('这个入口不允许此动作')
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('动作参数无效')
  if (!readActions.has(action) && readOnly) throw Error('当前 Work 会话只读')
  if (grant.selectedText && !readActions.has(action) && !['replace_selection','create_idea'].includes(action))
    throw Error('选段入口只允许改写当前选区，请在普通 Work 对话中操作其他记录')
  const read = path => send(path, {})
  const write = (path, method, body) => {
    const headers = { 'content-type': 'application/json' }
    if (method === 'POST' && ['/ideas','/ideas/from-web'].includes(path)) headers['x-desk-origin'] = 'work-chat'
    if (grant.callId) headers['idempotency-key'] = 'work:' + createHash('sha256').update(grant.callId).digest('hex')
    else if (['/ideas/from-web', '/styles/previews'].includes(path)) headers['idempotency-key'] = 'work:' + randomUUID()
    return send(path, { method, headers, body: JSON.stringify(body) })
  }
  async function send(path, opts) {
    const res = await request(path, opts)
    const data = await res.json().catch(() => null)
    if (!res.ok || data === null) throw Error(data?.message || data?.error || '团队服务暂时无法完成操作')
    return data
  }
  function discussionDraft() {
    if (!grant.draftId || (!grant.selectedText && !(grant.allowDraftRead && action==='read_draft')) || (input.id !== undefined && input.id !== grant.draftId) || input.version !== undefined)
      throw Error('请从当前工作稿选中需要讨论的文字，再打开 Work 会话')
    return '/drafts/' + segment(grant.draftId)
  }
  async function saveIdea(fields) {
    const { source, ...payload } = fields
    if (source?.url) return write('/ideas/from-web', 'POST', { ...payload, url: source.url, matchHotspot: true })
    return write('/ideas', 'POST', payload)
  }
  async function recordPayload(type, creating) {
    const fields = pick(input, ['title','body','tags','kind'])
    const data = pick(input, type === 'ideas' ? ['summary','outline','platform'] : ['summary'])
    if (!creating) fields.version = version(input.version)
    if (fields.kind !== undefined) {
      const kinds = type === 'materials' ? ['prompt','skill','image','plugin','reference'] : ['note','web','quote','image','video']
      choice(fields.kind,kinds,'内容类型')
    }
    if (data.platform !== undefined && (typeof data.platform !== 'string' || data.platform.length > 80))
      throw Error('拟用平台应为简短的平台名称')
    if (type === 'materials' && ('purpose' in input || 'useCase' in input))
      data.plugin = pick(input, ['purpose','useCase'])
    if (type === 'ideas' && !creating && Object.hasOwn(input,'url')) fields.webUrl = input.url
    if (creating && input.url) {
      let url
      try { url = new URL(input.url) } catch { throw Error('需要有效的网页链接') }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('需要普通网页链接')
      fields.source = { type:'web', url:url.href }
    }
    if ('attachmentIds' in input || 'chatAttachmentIds' in input) {
      const ids = input.attachmentIds ?? [], chatIds = input.chatAttachmentIds ?? []
      if (!Array.isArray(ids) || !Array.isArray(chatIds) || ids.length + chatIds.length > 30 ||
        [...ids, ...chatIds].some(id => typeof id !== 'string' || !id || id.length > 256))
        throw Error('请选择有效的附件编号')
      if (!creating) {
        const target = await read('/' + type + '/' + segment(input.id))
        if (grant.userId && target.authorId !== grant.userId) throw Error('只有本人可以编辑这条记录')
        fields.appendAttachments = input.replaceAttachments !== true
      }
      data.attachments = [...ids]
      for (const id of [...new Set(chatIds)]) {
        data.attachments.push(await importAttachment(id, grant.readAttachment, send))
      }
      const distinct = new Map()
      for (const entry of data.attachments) {
        const id = typeof entry === 'string' ? entry : entry.id
        if (!distinct.has(id)) distinct.set(id,entry)
      }
      data.attachments = [...distinct.values()]
    }
    if (Object.keys(data).length) fields.data = data
    if (!creating && !Object.keys(fields).some(key => key !== 'version'))
      throw Error('请提供要修改的字段')
    return fields
  }
  async function open(tab) {
    const destination=tab==='accounts'?'settings':tab
    choice(destination,Object.keys(labels),'工作台页面')
    const navigation={tab:destination}
    let row
    if (input.id !== undefined) {
      choice(destination,[...collections,'deliveries'],'记录所在页面')
      const type=destination==='deliveries'?'posts':destination
      row=await read('/'+type+'/'+segment(input.id))
      navigation.id=row.id
    }
    return {navigation,teamId:grant.teamId,title:row?.title||labels[destination],
      pathLabel:['工作台',labels[destination],row?.title].filter(Boolean).join(' → ')}
  }
  switch (action) {
    case 'help': return { actions:help }
    case 'list_chat_attachments': return { items:grant.listAttachments ? await grant.listAttachments() : [] }
    case 'list_records':
    case 'find_ideas':
    case 'removed_ideas': {
      const type = action === 'list_records' ? choice(input.collection, collections, '记录类型') : 'ideas'
      const args = type === 'ideas' ? { ...input, scope:action === 'removed_ideas' ? 'archived' : 'team' } : input
      const all = await read(query('/' + type, args, ['q','kind','authorId','tag','scope']))
      if (action === 'find_ideas') return paginate(all.items,input.page)
      return paginate(all.items, input.page, row => ({ ...pick(row, ['id','title','kind','version','authorId','tags','createdAt']),
        excerpt: String(row.body || '').slice(0, 220) }))
    }
    case 'read_record': {
      if (input.collection==='drafts') return read(discussionDraft())
      const type = choice(input.collection, collections, '记录类型')
      return read('/' + type + '/' + segment(input.id) + (input.version === undefined ? '' : '/versions/' + version(input.version)))
    }
    case 'find_hotspots': return read(query('/hotspots/search', input, ['q','page','source']))
    case 'hotspot_board': return read(query('/hotspots/boards/' + choice(input.board, boards, '榜单'), input, ['page']))
    case 'create_idea': return saveIdea(await recordPayload('ideas', true))
    case 'update_idea': return write('/ideas/' + segment(input.id), 'PATCH', await recordPayload('ideas', false))
    case 'collect_idea': return write('/ideas/' + segment(input.id) + '/copy', 'POST', {})
    case 'remove_idea': case 'restore_idea': return write('/ideas/' + segment(input.id) + '/archive','POST',{
      version:version(input.version), archived:action === 'remove_idea'
    })
    case 'create_material': {
      const fields = await recordPayload('materials', true)
      fields.kind = fields.source?.url ? 'web' : 'note'
      return saveIdea(fields)
    }
    case 'update_material': return write('/materials/' + segment(input.id), 'PATCH', await recordPayload('materials', false))
    case 'read_draft': return read(discussionDraft())
    case 'replace_selection': return write(discussionDraft()+'/selection','POST',{
      ...pick(grant,['version','start','end','selectedText']),replacement:input.replacement
    })
    case 'get_preferences': return read('/preferences')
    case 'set_style': {
      if (input.styleId !== null) segment(input.styleId)
      return write('/preferences','PUT',{ data:{styleId:input.styleId} })
    }
    case 'list_rules': return read('/writing/rules')
    case 'propose_rule': return write('/writing/rules','POST',pick(input,['name','rule']))
    case 'set_rule': return write('/writing/rules','PUT',pick(input,['name','status']))
    case 'revise_rule': return write('/writing/rules/revise','POST',pick(input,['name','expectedRule','expectedStatus','replacement']))
    case 'remove_rule': return write('/writing/rules/revise','POST',{ ...pick(input,['name','expectedRule','expectedStatus']), remove:true })
    case 'extract_style': {
      const { operationId } = await write('/styles/previews', 'POST', pick(input, ['name','text','urls','postIds','deliveryId']))
      const path = '/operations/' + segment(operationId)
      for (;;) {
        const operation = await read(path)
        if (operation.status === 'done') return operation.result
        if (operation.status !== 'running') throw Error(operation.problem || '风格提炼未完成')
        await wait(2000, undefined, { signal: grant.signal })
      }
    }
    case 'save_style': return write('/styles/previews/' + segment(input.previewId) + '/save','POST',{})
    case 'published_calendar': return read(query('/calendar',input,['month','authorId','platform']))
    case 'list_todos': return read('/todos')
    case 'read_reviews': {
      const [reviews,issues]=await Promise.all([read('/reviews?limit=5'),read('/issues?mine=1')])
      return {reviews:reviews.items,issues:issues.items}
    }
    case 'view_recommendations': {
      const {items}=await read('/makings/mine')
      return {items:items.filter(row=>row.recommendation).map(row=>pick(row,['id','title','format','recommendation']))}
    }
    case 'list_posts': {
      const filter=pick(input,['platform','from','to'])
      if (input.authorId!==undefined) filter.owner=input.authorId
      return read(query('/posts',filter,['owner','platform','from','to']))
    }
    case 'open_creation': {
      if (typeof input.brief!=='string'||!input.brief.trim()||input.brief.length>24000) throw Error('请提供创作需求，最多 24000 字')
      if (input.format!==undefined) choice(input.format,Object.keys(productFormats),'创作类型')
      if (input.ideaId!==undefined) await read('/makings/ideas/'+segment(input.ideaId)+'/prefill')
      return {navigation:{tab:'create',creation:{...pick(input,['format','ideaId']),brief:input.brief.trim()}},
        teamId:grant.teamId,title:labels.create,pathLabel:'工作台 → 一键创作 → AI 帮我做',
        message:'已为你填好，点此打开团队社媒工作台',openVia:'当前 Work 聊天输入框上方的打开按钮'}
    }
    case 'undo': return write('/undo','POST',{})
    case 'open_view': return open(input.tab)
  }
}
