import { registerArtifactDelivery } from './artifact-delivery.ts'
import { registerMakingPackages } from './making-package.ts'
import { registerMakingPlans } from './making-plan.ts'
import { registerMakings } from './makings.ts'
import { registerHotIdeaNotes } from './hot-idea-notes.ts'
import { registerDelegation, delegatedVerifier } from './delegation.ts'
import { registerWecomForms } from './wecom-forms.ts'
import { registerWecomWorkerSites } from './wecom-worker-sites.ts'
import { isModelFailure, modelTask } from './personal-model.ts'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { registerInvites } from './invitations.ts'
import { installAuth } from './auth.ts'
import { deskMembershipVerifier, registerDeskMembership } from './desk-membership.ts'
import { registerCore } from './core.ts'
import { registerFiles } from './files.ts'
import { registerJobs } from './jobs.ts'
import { registerCreation } from './creation.ts'
import { registerExtras } from './extras.ts'
import { registerCalendar } from './calendar.ts'
import { registerDashboard } from './dashboard.ts'
import { registerMonitoring } from './monitoring.ts'
import { visitorLoginOptions } from './work-visitor.ts'
import { registerOperations } from './operations.ts'
import { registerTaskCards } from './task-cards.ts'
import { registerTeamSettings } from './team-settings.ts'
import { registerMaterialCard } from './material-card.ts'
import { registerMakingFlow } from './making-flow.ts'
import { registerWorkSkillRoutes } from './work-skills.ts'
import { registerPosts } from './posts.ts'
import { registerEvaluations } from './evaluations.ts'
import { registerRankings } from './rankings.ts'
import { registerMetrics } from './metrics.ts'
import { registerDemands } from './demands.ts'
import { registerReviewSources } from './review-sources.ts'
import { registerReviewIssues } from './review-issues.ts'
import { registerReviewProposals } from './review-proposals.ts'
import { registerReviews } from './reviews.ts'
import { registerTodos } from './todos.ts'
import { registerDailyJobs } from './daily-jobs.ts'

// Only emit recognized diagnostic identifiers. Provider-supplied names and messages may contain member data.
const safeCodes = new Set(['23502', '23503', '23505', '23514', '40001', '40P01', '42P01', '53300',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOENT', 'ENOSPC'])
function diagnosticCode(error: Error & { code?: string }) {
  if (error.code && safeCodes.has(error.code)) return error.code
  if (error instanceof TypeError) return 'TypeError'
  if (error instanceof RangeError) return 'RangeError'
  if (error instanceof SyntaxError) return 'SyntaxError'
  return 'REQUEST_FAILED'
}

export async function makeApp(pool: any, verify: any, {
  invitations = false, accounts = undefined, wecomForms = {}, refreshHotspotsOnRead = false, hotCapture = undefined, materialAi = undefined,
  reviewClock = undefined, todoCapacity = undefined, hotBoards = undefined, daily = undefined, directionSearch = undefined
} = {}) {
  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024, requestIdHeader: false, genReqId: () => randomUUID() })
  app.addHook('onRequest', (req, reply, done) => {
    const caller = new AbortController()
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) caller.abort() })
    modelTask.run({ id: req.id, signal: caller.signal }, done)
  })
  app.setErrorHandler((err: any, _req, reply) => {
    const code = err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500
    if (code === 500) console.error('工作台请求失败', { taskId: _req.id, stage: 'request', code: diagnosticCode(err) })
    if (code === 422 && typeof err.field === 'string')
      return reply.code(code).send({ field: err.field, message: err.message })
    if (code === 409 && err.code === 'DUPLICATE_ENTRY')
      return reply.code(code).send({ code: err.code, duplicate: err.duplicate })
    reply.code(code).send({ error: code === 500 ? '服务处理失败' : err.message,
      ...(isModelFailure(err) || (code===409 && err.code==='POST_READINGS_RESET_REQUIRED') ? { code: err.code } : {}) })
  })
  verify = deskMembershipVerifier(pool, verify)
  installAuth(app, pool, verify)
  registerDeskMembership(app, pool)
  if (invitations) registerInvites(app,pool)
  app.get('/auth/work/options', { config:{public:true} }, async (_req,reply) => {
    reply.header('cache-control','no-store')
    try {
      const options = visitorLoginOptions()
      if (!options.enabled) return {enabled:false}
      const {accountOrigin, appId, publicKey, returnUrl} = options
      return {enabled:true, accountOrigin, appId, publicKey, returnUrl}
    } catch {
      return reply.code(503).send({error:'工作台的 Work 登录配置不完整，请联系部署者'})
    }
  })
  registerDelegation(app, pool, verify)
  app.get('/health', async () => {
    await pool.query('SELECT 1')
    return { ok: true }
  })
  app.get('/health/team-media-desk', { config:{public:true} }, async (_req, reply) => {
    reply.header('cache-control','no-store')
    try {
      await pool.query('SELECT 1')
      return { service:'team-media-desk', ok:true, ...(invitations && {auth:'invite'}) }
    } catch {
      return reply.code(503).send({ service:'team-media-desk', ok:false })
    }
  })
  await registerCore(app, pool)
  registerOperations(app, pool)
  registerTaskCards(app, pool)
  registerTeamSettings(app, pool)
  registerMaterialCard(app, pool)
  registerMakingFlow(app, pool)
  registerPosts(app,pool)
  registerEvaluations(app,pool)
  registerRankings(app,pool)
  registerMetrics(app,pool)
  registerDemands(app,pool)
  registerReviewSources(app,pool)
  registerReviewIssues(app,pool)
  registerReviewProposals(app,pool)
  registerReviews(app,pool,reviewClock)
  registerTodos(app,pool,{clockOf:reviewClock,sizeOf:todoCapacity})
  registerWorkSkillRoutes(app,pool)
  registerHotIdeaNotes(app, pool)
  registerMakings(app, pool)
  registerMakingPlans(app, pool)
  registerMakingPackages(app, pool)
  registerArtifactDelivery(app, pool)
  registerFiles(app, pool)
  registerWecomForms(app, pool, {verifyActor:delegatedVerifier(pool, verify), ...wecomForms})
  registerWecomWorkerSites(app, pool)
  const boards=await registerJobs(app, pool, verify, accounts, refreshHotspotsOnRead, hotBoards, directionSearch)
  registerDailyJobs(app,pool,{refreshBoards:boards.refresh,...daily})
  registerCreation(app, pool, verify)
  registerCalendar(app, pool)
  await registerDashboard(app, pool)
  registerMonitoring(app, pool)
  await registerExtras(app, pool, { hotCapture, materialAi })
  return app
}
