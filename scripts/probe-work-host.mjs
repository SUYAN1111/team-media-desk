import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const checkPublicSource = process.argv.includes('--public-source')
const runtimeUrl = new URL('../src/work-model-node.js', import.meta.url).href
const sourceAdaptersUrl = new URL('../dist/work-sources.mjs', import.meta.url).href
const executable = process.env.TEAM_TEST_WORK_EXE || ''
if (!existsSync(executable)) {
  console.log(JSON.stringify({ status: 'not-run', reason: '未找到 iPolloWork 可执行文件' }))
  process.exit(0)
}

const modules = join(dirname(executable), 'resources', 'app.asar', 'dsh', 'node_modules')
const electronEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
const sourceCheck = function (modules) {
  const { readFileSync } = require('node:fs')
  const { join } = require('node:path')
  const source = (name, file = 'index.js') =>
    readFileSync(join(modules, '@deepseek-ai', name, 'lib', file), 'utf8')
  const direct = source('dsh-web-fetch-http')
  const web = source('dsh-web')
  const models = source('dsh-llm', 'typert.host.js')
  console.log(JSON.stringify({
    directProviderId: direct.match(/const LOCAL_FETCH_PROVIDER_ID = "([^"]+)"/)?.[1],
    directAllowsLocalAddresses: direct.includes('Free, and can reach intranet and local addresses.'),
    directUsesHttp: /await import\("undici"\)/.test(direct),
    directFollowsSameOriginOnly: direct.includes('!isSameOrigin(validatedTarget, currentUrl)'),
    directHasAddressLookup: /dns\.lookup|lookup\s*[:(]|node:dns/.test(direct),
    hasIndependentDeepSeekFetch: source('dsh-web-deepseek-api').includes('new DeepSeekFetchApiProvider'),
    providerSelectionConfigurable: web.includes('this.config.fetchProvider.get() ?? this.fetchProviderEnv'),
    maxTokensMeansOutput: models.includes('Maximum output tokens, when disclosed.'),
    declaredTruncation: models.includes("'max-tokens': { kind: 'max-tokens'; }")
  }))
}
const staticProbe = spawnSync(executable, ['-e', '(' + sourceCheck + ')(process.argv[1])', modules], {
  env: electronEnv, encoding: 'utf8', windowsHide: true, timeout: 15000
})
if (staticProbe.status !== 0) throw Error('无法读取当前 Work 安装包中的宿主接口代码')
console.log('Work 源码 ' + staticProbe.stdout.trim())

async function listen(server) {
  const started = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await started
  return server.address().port
}

const fixture = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const chunk = (delta, reason) => JSON.stringify({
    id: 'probe-completion', object: 'chat.completion.chunk', created: 1, model: 'probe-model',
    choices: [{ index: 0, delta, finish_reason: reason }]
  })
  response.end('data: ' + chunk({ role: 'assistant', content: 'sample' }, null) + '\n\n' +
    'data: ' + chunk({}, 'length') + '\n\ndata: [DONE]\n\n')
})
const home = await mkdtemp(join(tmpdir(), 'desk-work-probe-'))
const profile = join(home, 'profiles', 'desk-web')
let child
try {
  const modelPort = await listen(fixture)
  const reservation = createServer()
  const port = await listen(reservation)
  await new Promise(resolve => reservation.close(resolve))

  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'desk-work-probe', private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } }
  }))
  await writeFile(join(profile, 'cordis.yml'), '[]\n')
  const optional = join(profile, 'optional.mjs')
  const scoped = join(profile, 'scoped.mjs')
  await writeFile(optional, [
    "export const inject = { required: ['connection', 'webServer'], optional: ['web'] }",
    "export function apply(ctx) { console.log('DESK_OPTIONAL=' + JSON.stringify({ web: typeof ctx.web?.fetch === 'function' })) }"
  ].join('\n'))
  await writeFile(scoped, [
    "const report = value => console.log('DESK_PROBE=' + JSON.stringify(value))",
    "export function apply(ctx) {",
    ...(checkPublicSource ? [
      "  void (async () => {",
      "    try {",
      "      const { workModelRuntime } = await import(" + JSON.stringify(runtimeUrl) + ")",
      "      const runtime = workModelRuntime(ctx)",
      "      const caps = await runtime.capabilities()",
      "      const signal = AbortSignal.timeout(12000)",
      "      const publicPage = await runtime.run({ kind: 'fetch', payload: { url: 'https://example.com/', maxChars: 16000 } }, undefined, signal)",
      "      const local = await runtime.run({ kind: 'fetch', payload: { url: 'http://127.0.0.1/', maxChars: 16000 } }, undefined, signal)",
      "      const text = publicPage.text?.trim() ?? ''",
      "      report({ b7aAvailable: caps.fetch, b7aPublic: text.length > 0 && text !== publicPage.title && new URL(publicPage.url).hostname === 'example.com', b7aChars: text.length, b7aRefusedLocal: local.refused === true })",
      "    } catch (error) { report({ b7aError: error.code ?? error.name ?? 'PROBE_FAILED' }) }",
      "  })()",
      "  void (async () => {",
      "    try {",
      "      const { workModelRuntime } = await import(" + JSON.stringify(runtimeUrl) + ")",
      "      const { replaySource } = await import(" + JSON.stringify(sourceAdaptersUrl) + ")",
      "      const runtime = workModelRuntime(ctx)",
      "      const keys=['aihot','github-day','hn']",
      "      const boards=await Promise.allSettled(keys.map(async key=>{",
      "        const signal=AbortSignal.timeout(45000)",
      "        const keyTask={key}",
      "        const {packets}=await runtime.run({kind:'board',payload:keyTask},undefined,signal)",
      "        const data=await replaySource('board',keyTask,packets)",
      "        return {key,count:data.items.length,requests:packets.length}",
      "      }))",
      "      const publicBoards=boards.map((row,index)=>row.status==='fulfilled'?row.value:{key:keys[index],error:row.reason?.code??row.reason?.name??'SOURCE_FAILED'})",
      "      let article",
      "      try { article=await runtime.run({kind:'fetch',payload:{url:'https://www.rfc-editor.org/rfc/rfc2606.html', maxChars:16000}},undefined,AbortSignal.timeout(12000)) }",
      "      catch (error) { article={error:error.code??error.name??'SOURCE_FAILED'} }",
      "      report({publicBoards, overseasArticleChars:article.text?.length??0, overseasArticleError:article.error??null})",
      "    } catch (error) { report({publicBoards:[],sourceProbeError:error.code??error.name??'PROBE_FAILED'}) }",
      "  })()"
    ] : []),
    "  ctx.inject(['web'], scope => {",
    "    let fetchProvider = null",
    "    try { fetchProvider = scope.web.selectFetchProvider?.().id ?? null } catch {}",
    "    void Promise.resolve(scope.web.fetchReady()).then(ready => report({ scopedWeb: typeof scope.web.fetch === 'function', fetchReady: ready, fetchProvider, fetchProviders: scope.web.listProviders().fetch.map(p => p.id) })).catch(() => report({ webError: true }))",
    "  })",
    "  ctx.inject(['skills'], scope => report({ registerProvider: typeof scope.skills.registerProvider === 'function' }))",
    "  ctx.inject(['connection', 'webServer'], scope => report({ connectionOpenTab: typeof scope.connection?.openTab === 'function', webServerOpenTab: typeof scope.webServer?.openTab === 'function' }))",
    "  ctx.inject(['llm'], scope => {",
    "    const timer = setTimeout(async () => {",
    "      try {",
    "        const models = await scope.llm.listModels('desk-probe')",
    "        const model = models.find(m => m.id === 'probe-model')",
    "        report({ catalogModelFound: Boolean(model), maxOutput: model?.maxTokens ?? null })",
    "        const controller = AbortSignal.timeout(5000)",
    "        const call = await scope.llm.prepareCall({ provider: 'desk-probe', model: 'probe-model', maxTokens: 3 }, controller)",
    "        for await (const event of call.stream({ ...call.config, messages: [{ role: 'user', content: [{ type: 'text', text: 'sample' }] }], signal: controller })) {",
    "          if (event.type === 'finish') report({ finish: event.reason?.kind ?? null })",
    "        }",
    "      } catch (error) { report({ modelError: error.code ?? 'PROBE_FAILED' }) }",
    "    }, 2500)",
    "    scope.effect(() => () => clearTimeout(timer))",
    "  })",
    "}"
  ].join('\n'))
  await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'ipollowork-suite', disabled: true },
    { insert: [{ id: 'desk-optional', name: optional.replaceAll('\\', '/') },
      { id: 'desk-scoped', name: scoped.replaceAll('\\', '/') }] },
    { id: 'llm-pi-ai', config: { providers: { 'desk-probe': {
      api: 'openai-completions', baseURL: 'http://127.0.0.1:' + modelPort + '/v1',
      apiKeyEnv: 'DESK_PROBE_KEY', models: [{ id: 'probe-model', contextWindow: 16000, maxTokens: 4096, input: ['text'] }]
    } } } }
  ]))
  const cli = join(modules, '@ipollo', 'desktop-host', 'lib', 'cli.js')
  const env = {
    ...electronEnv, DSH_HOME: home, DSH_DESKTOP_USER_DATA_DIR: join(home, 'desktop'), DESK_PROBE_KEY: 'local-test'
  }
  delete env.DSH_WEB_FETCH_PROVIDER
  child = spawn(executable, ['--expose-internals', cli, '--profile', 'desk-web', '--no-open', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: home, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stderr.resume()
  const result = await new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(done, checkPublicSource ? 90000 : 65000)
    function done() {
      clearTimeout(timer)
      const optionalLine = output.match(/DESK_OPTIONAL=(\{[^\r\n]+\})/)?.[1]
      const scoped = Object.assign({}, ...[...output.matchAll(/DESK_PROBE=(\{[^\r\n]+\})/g)].map(match => JSON.parse(match[1])))
      resolve({ optional: optionalLine ? JSON.parse(optionalLine) : null, ...scoped })
    }
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', done)
    child.stdout.on('data', bytes => {
      output = (output + bytes.toString()).slice(-65536)
      if (/DESK_PROBE=\{"(?:finish|modelError)"/.test(output) &&
          (!checkPublicSource || /DESK_PROBE=\{"b7a/.test(output) && /DESK_PROBE=\{"publicBoards/.test(output))) done()
    })
  })
  console.log('Work 隔离配置 ' + JSON.stringify(result))
  if (!result.scopedWeb || !result.registerProvider || !result.catalogModelFound || result.finish !== 'max-tokens')
    throw Error('隔离配置未返回预期的宿主探测结果')
  if (checkPublicSource && (!result.b7aAvailable || !result.b7aPublic || !result.b7aRefusedLocal))
    throw Error('Work 内的 B7a 公网读取验收未通过')
  if (checkPublicSource && (result.publicBoards?.length!==3 || result.publicBoards.some(board=>!board.count) || !result.overseasArticleChars))
    throw Error('Work 内的 L10 固定榜单或海外原文验收未通过')
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'close')
    child.kill()
    await exit
  }
  await new Promise(resolve => fixture.close(resolve))
  await rm(home, { recursive: true, force: true, maxRetries: 3 })
}
