import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as pause } from 'node:timers/promises'
import { defaultSelection } from './ai.js'
import { generateToolImage, imageTool } from './image-tool.js'
import { harvestText, pinnedRequest, PublicUrlRefused } from './harvest.js'
import { modelWaitMarginMs, tiers } from './capability-rules.js'

export function workModelRuntime(ctx, loadSources = () => import(new URL('../dist/work-sources.mjs', import.meta.url).href)) {
  const suite = () => ctx.get('ipolloServices')
  return {
    validSession: (sessionId, workspaceId) => {
      const session = ctx.get('sessions')?.get(sessionId)
      return Boolean(
        session &&
        ctx
          .get('workspaceRegistry')
          ?.list()
          .some((w) => w.id === workspaceId && w.path === session.header.cwd)
      )
    },
    identity: async () => (await suite()?.account?.user?.())?.id,
    generation: () => suite()?.generation,
    async capabilities() {
      const selection = defaultSelection(ctx),
        llm = ctx.get('llm')
      const text = Boolean(selection && llm?.prepareCall)
      const models = text && llm.listModels ? await llm.listModels(selection.provider).catch(() => []) : []
      const model = models.find(m => m.id === selection.model)
      const vision = Boolean(ctx.get('attachments')?.saveImages && model?.inputModalities?.includes('image'))
      const maxOutput = Number.isSafeInteger(model?.maxTokens) && model.maxTokens > 0 ? model.maxTokens : null
      return { text, vision, image: Boolean(imageTool(ctx)), fetch: true, sources: true, maxOutput,
        model: selection?.model || '', provider: selection?.provider || '' }
    },
    async run({ kind, payload }, sessionId, signal) {
      if (kind === 'board' || kind === 'search') {
        const { collectSource } = await loadSources()
        return { packets:await collectSource(kind,payload,signal) }
      }
      if (kind === 'fetch') {
        const maxChars = payload.maxChars
        if (typeof payload.url !== 'string' || payload.url.length > 4096 ||
            !Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > 16000)
          throw Object.assign(Error('网页读取参数无效'), { code: 'MODEL_CONFIG' })
        try {
          const data = await harvestText(payload.url, pinnedRequest, { signal })
          return { ...data, text: data.text.slice(0, maxChars), model: '宿主公网直连' }
        } catch (error) {
          if (error instanceof PublicUrlRefused) return { refused: true, model: '宿主公网直连' }
          throw error
        }
      }
      if (kind === 'image') {
        const { buffer } = await generateToolImage(ctx, {}, payload.prompt, { signal })
        if (buffer.length > 11000000) throw Object.assign(Error('生成图片超过 11 MB'), { code: 'MODEL_INVALID_RESULT' })
        return { base64: buffer.toString('base64'), model: imageTool(ctx)?.name }
      }
      const route = defaultSelection(ctx)
      if (!route || !ctx.get('llm')?.prepareCall || !['text', 'vision'].includes(kind)) throw Object.assign(Error('当前个人节点不可用'), {code:'MODEL_CONFIG'})
      const expected = payload.prompts.expectedModel
      if (expected && (expected.model !== route.model || expected.provider !== route.provider))
        throw Object.assign(Error('个人节点的模型已切换，请使用新配置重试'), {code:'MODEL_CONFIG'})
      const llm = ctx.get('llm')
      const content = [{ type: 'text', text: payload.prompts.user }]
      if (kind === 'vision') {
        const inputs = payload.images.map((image) => {
          const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([\w+/=]+)$/.exec(image.image_url?.url)
          if (!match) throw Error('图片格式不可用')
          return { mediaType: match[1], data: Buffer.from(match[2], 'base64') }
        })
        const refs = await ctx.get('attachments').saveImages(inputs)
        content.push(...refs.map((attachment) => ({ type: 'image', attachment })))
      }
      signal.throwIfAborted()
      const requested = payload.prompts.limits?.maxTokens
      const maxTokens = Number.isSafeInteger(requested) && requested > 0 && requested <= tiers.large.maxTokens
        ? requested : tiers.medium.maxTokens
      const call = await llm.prepareCall({ ...route, maxTokens }, signal, (controls, model) => {
        if (kind === 'vision' && !model.inputModalities?.includes('image')) throw Object.assign(Error('当前节点不支持读图'), {code:'MODEL_CONFIG'})
        return controls
      })
      let text = '', finish = 'stop'
      for await (const chunk of call.stream({
        ...call.config,
        system: payload.prompts.system,
        messages: [{ role: 'user', content, source: { kind: 'team-media-desk' } }],
        sessionId,
        signal
      })) {
        if (chunk.type === 'text-delta') text += chunk.text
        if (chunk.type === 'finish' && chunk.reason?.kind === 'aborted') throw new DOMException('生成已取消', 'AbortError')
        if (chunk.type === 'finish' && chunk.reason?.kind === 'error')
          throw Error('个人节点生成失败')
        if (chunk.type === 'finish' && chunk.reason?.kind === 'max-tokens') finish = 'length'
      }
      if (!text.trim() && finish !== 'length') throw Object.assign(Error('个人节点返回空文本'), {code:'MODEL_INVALID_RESULT'})
      return { text, finish, model: route.provider + '/' + route.model }
    }
  }
}

export async function startWorkNode({
  runtime,
  userId,
  sessionId,
  workspaceId,
  teamId,
  allowImage = false,
  sourceOnly = false,
  request,
  active,
  clock = Date.now
}) {
  if (!runtime || !userId || (await runtime.identity()) !== userId)
    throw Error('当前身份与工作台成员不一致，请重新连接')
  if (!sourceOnly && !runtime.validSession(sessionId, workspaceId)) throw Error('请先在当前工作区打开对话，再连接模型')
  const instance = randomUUID(),
    epoch = runtime.generation()
  const capabilities = async () => {
    if (sourceOnly) return {fetch:true,sources:true,sourceOnly:true}
    const available = await runtime.capabilities()
    return { ...available, imageAvailable:Boolean(available.image), image: allowImage && available.image }
  }
  let caps = await capabilities(),
    checkedAt = Date.now()
  const control = new AbortController(),
    signal = control.signal
  const registration = new EventTarget()
  let registered = false, polling, indicatedAt = -Infinity
  const idleMs = 3 * 60000
  const valid = () => active() && runtime.generation() === epoch && !signal.aborted
  const guard = setInterval(() => {
    if (!valid()) control.abort()
  }, 500)
  const base = '/v1/teams/' + encodeURIComponent(teamId) + '/personal-ai/'
  const send = async (path, body) => {
    const response = await request(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, instance }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
    })
    if (!response.ok) {
      if ([401, 403].includes(response.status)) control.abort()
      throw Error('工作台连接已中断')
    }
    return response.json()
  }
  const loop = async () => {
    try {
      while (valid() && clock() - indicatedAt < idleMs) {
        try {
          if (Date.now() - checkedAt > 30000) {
            caps = await capabilities()
            checkedAt = Date.now()
          }
          const { task, working } = await send('claim', { caps })
          if (task || working) indicatedAt = clock()
          if (!registered) {
            registered = true
            registration.dispatchEvent(new Event('ready'))
          }
          if (!task) {
            await pause(2200, null, { signal })
            continue
          }
          if (!valid() || (await runtime.identity()) !== userId) { control.abort(); break }
          const taskControl = new AbortController()
          let missed = 0
          const beat = setInterval(() => {
            if (!valid()) return taskControl.abort()
            void send('claim', { caps, busy: true, id: task.id, lease: task.lease })
              .then((reply) => {
                missed = 0
                if (!reply.active) taskControl.abort()
              })
              .catch(() => {
                if (++missed >= 2) taskControl.abort()
              })
          }, 5000)
          try {
            let result, error
            const timeoutMs = task.payload?.prompts?.limits?.timeoutMs ?? task.payload?.limits?.timeoutMs
            const wait = task.kind === 'board' || task.kind === 'search' ? 35000 : task.kind === 'fetch' ? 30000 : Object.values(tiers).some(tier => tier.timeoutMs === timeoutMs)
              ? timeoutMs + modelWaitMarginMs : 145000
            const deadline = AbortSignal.any([signal, taskControl.signal, AbortSignal.timeout(wait)])
            try {
              result = await runtime.run(task, sessionId, deadline)
            } catch (cause) {
              const reason = deadline.aborted ? deadline.reason : cause
              if (reason?.name === 'TimeoutError' || reason?.cause?.name === 'TimeoutError') error = 'MODEL_TIMEOUT'
              else if (deadline.aborted || reason?.name === 'AbortError') error = 'MODEL_CANCELLED'
              else if (['MODEL_CONFIG', 'MODEL_INVALID_RESULT'].includes(cause?.code)) error = cause.code
              else if ([401, 403].includes(cause?.statusCode ?? cause?.status)) error = 'MODEL_CONFIG'
              else if ((cause?.statusCode ?? cause?.status) === 429) error = 'MODEL_RATE_LIMIT'
              else error = 'MODEL_PROVIDER_ERROR'
              console.warn('个人模型执行失败', {taskId: /^[0-9a-f-]{36}$/i.test(task.id) ? task.id : instance, stage: 'execute', code: error})
            }
            if (!valid() || (await runtime.identity()) !== userId) { control.abort(); break }
            if (taskControl.signal.aborted) continue
            await send('result', { id: task.id, lease: task.lease, result, error })
          } finally {
            clearInterval(beat)
            indicatedAt = clock()
          }
        } catch {
          if (valid()) await pause(2500, null, { signal })
        }
      }
    } finally {
      // A quiet node remains configured and can be woken by its owner again.
      registered = false
    }
  }
  signal.addEventListener('abort',()=>clearInterval(guard),{once:true})
  guard.unref?.()
  function wake() {
    if (!valid()) return
    indicatedAt = clock()
    if (!polling) polling = loop().catch(()=>{}).finally(()=>{
      polling = null
      if (valid() && clock()-indicatedAt<idleMs) wake()
    })
  }
  return {
    wake,
    signal,
    get caps() {
      return caps
    },
    async ready(caller) {
      wake()
      if (registered && valid()) return
      try {
        await once(registration, 'ready', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(16000), ...(caller ? [caller] : [])])
        })
      } catch {
        throw Error('宿主模型尚未连上工作台，请稍后重试')
      }
    },
    stop: () => control.abort(),
    active: () => valid()
  }
}
