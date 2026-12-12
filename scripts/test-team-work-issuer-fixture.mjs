import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { currentVersion } from '../src/version.js'

// Simulate only the remote account authority. The installed Work AccountService
// still signs its own requests, and the desk uses its production grant verifier.
export async function startTestIssuer(profile, userId) {
  const issuer = 'https://cloud.ipollo.net', app = 'desk-login-qa', key = 'desk-public-qa'
  const version = currentVersion()
  const user = { id:userId, name:userId, email:'desk-qa@example.invalid' }
  const login = randomUUID(), visitor = 'ipd_' + randomUUID(), admin = randomUUID()
  let member = true, pluginAllowed = true, issues = 0, checks = 0
  const paths = new Set()
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const url = new URL(req.url, issuer), token = req.headers.authorization?.slice(7)
    paths.add(url.pathname)
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
    function send(status, data) {
      res.writeHead(status, { 'content-type':'application/json' })
      res.end(JSON.stringify(data))
    }
    if (url.pathname === '/api/auth/get-session' && token === login) return send(200, {user})
    if (url.pathname === '/api/v1/me/summary' && token === login) return send(200, {user, enterprises:[{id:'demo'}]})
    if (url.pathname === '/api/v1/data-signin' && token === login && req.method === 'POST' &&
        payload.app === app && payload.key === key && payload.return === issuer + '/') {
      issues++
      return send(200, {name:'Desk QA', origin:issuer, url:payload.return + '#ipollo_token=' + visitor})
    }
    if (url.pathname === '/api/data/v1/apps/' + app + '/run' && token === visitor &&
        req.headers['x-data-key'] === key && payload.me === true) return send(200, {user})
    if (url.pathname === '/api/v1/enterprises/demo/members' && token === admin &&
        url.searchParams.get('userId') === user.id && url.searchParams.get('active') === 'true') {
      checks++
      return send(200, {items:member ? [{user_id:user.id, status:'active', role:'member', department_id:null}] : [], more:false})
    }
    if (url.pathname === '/api/v1/enterprises/demo/publications/plugin/desk' && token === admin)
      return send(200, {id:'desk', packageName:'team-media-desk', publishedVersion:version,
        audience:{all:pluginAllowed, members:[], departments:[]}})
    return send(404, {error:'Unknown test route'})
  })
  await new Promise((ok, fail) => { server.once('error',fail); server.listen(0,'127.0.0.1',ok) })
  const local = 'http://127.0.0.1:' + server.address().port
  const preload = join(profile, 'qa-transport.cjs')
  // Both processes run in an empty test profile. Reject all external traffic.
  const transport = `const fetchLocal = globalThis.fetch
globalThis.fetch = (input, options) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.origin === ${JSON.stringify(issuer)}) return fetchLocal(${JSON.stringify(local)} + url.pathname + url.search, options)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw Error('Test requires a loopback request')
  return fetchLocal(input, options)
}
`
  await writeFile(preload, transport)
  const originalFetch = globalThis.fetch
  const { createRequire } = await import('node:module')
  createRequire(import.meta.url)(preload)
  const settings = {WORK_ACCOUNT_ORIGIN:issuer, WORK_VISITOR_APP_ID:app, WORK_VISITOR_PUBLIC_KEY:key,
    WORK_VISITOR_RETURN_URL:issuer + '/',
    WORK_PUBLICATIONS:JSON.stringify({ demo:{ id:'desk', version } }),
    WORK_VISITOR_ORG_VERIFIERS:JSON.stringify({ demo:'WORK_TEST_ACL_TOKEN' }), WORK_TEST_ACL_TOKEN:admin}
  const previous = Object.fromEntries(Object.keys(settings).map(name=>[name,process.env[name]]))
  Object.assign(process.env, settings)
  return {
    preload, login, issuer,
    get issued() { return issues },
    get checked() { return checks },
    observed: () => [...paths],
    revokePlugin() { pluginAllowed = false },
    restorePlugin() { pluginAllowed = true },
    revoke() { member = false },
    async close() {
      globalThis.fetch = originalFetch
      for (const [name,value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      server.closeAllConnections()
      await new Promise(ok => server.close(ok))
    }
  }
}
