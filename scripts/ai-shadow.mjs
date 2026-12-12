// Real-model shadow for AI task cards. Load it before a business script:
//   node --import tsx --import ./scripts/ai-shadow.mjs scripts/test-team-makings.mjs
// Every text run the script makes is also sent, with the same prompts and budget, to DeepSeek's
// Anthropic-compatible endpoint (the route Work uses for deepseek-flash). The reply goes through the same
// retry loop and acceptance checks as production; the script's own fake model and assertions are untouched.
// TEAM_AI_SHADOW_PER_CARD caps samples per card stage in one process (default 3); TEAM_AI_SHADOW_REPEAT asks each
// sampled question that many times (default 1).
// Results are appended as JSON lines to TEAM_AI_SHADOW_REPORT; summarise with scripts/ai-shadow-report.mjs.
// Image generation (T6 image stage) is not covered.
import { appendFileSync } from 'node:fs'
import { askForJson, textObservers } from '../service/task-runner.ts'

const key = process.env.DEEPSEEK_API_KEY
const report = process.env.TEAM_AI_SHADOW_REPORT
if (!key || !report) throw Error('需要 DEEPSEEK_API_KEY 和 TEAM_AI_SHADOW_REPORT')
const endpoint = (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/anthropic').replace(/\/$/, '') + '/v1/messages'
const model = process.env.TEAM_AI_SHADOW_MODEL ?? 'deepseek-flash'
const perCard = Number(process.env.TEAM_AI_SHADOW_PER_CARD ?? 3)
const repeat = Number(process.env.TEAM_AI_SHADOW_REPEAT ?? 1)
const thinking = process.env.TEAM_AI_SHADOW_THINKING !== 'off'
const script = process.argv[1]?.split(/[\\/]/).pop()

const seen = new Map(), queue = []
let running = 0
function schedule(job) {
  queue.push(job)
  pump()
}
function pump() {
  while (running < 4 && queue.length) {
    running++
    queue.shift()().finally(() => { running--; pump() })
  }
}

async function deepseek(system, prompt, limits, calls) {
  const started = Date.now()
  const response = await fetch(endpoint, {
    method: 'POST', signal: AbortSignal.timeout(limits.timeoutMs),
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: limits.maxTokens, system,
      messages: [{ role: 'user', content: prompt }],
      ...(thinking ? { thinking: { type: 'enabled', budget_tokens: Math.max(1024, limits.maxTokens - 512) } } : {}) })
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw Error('DeepSeek ' + response.status + ' ' + JSON.stringify(body).slice(0, 300))
  const text = (body.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('')
  const reply = { text, finish: body.stop_reason === 'max_tokens' ? 'length' : 'stop' }
  calls.push({ maxTokens: limits.maxTokens, finish: reply.finish, ms: Date.now() - started,
    outputTokens: body.usage?.output_tokens, text })
  return reply
}

textObservers.add(({ cardId, stage, system, user, params, accept }) => {
  const label = cardId + '/' + stage
  const count = seen.get(label) ?? 0
  if (count >= perCard) return
  seen.set(label, count + 1)
  for (let round = 0; round < repeat; round++) schedule(async () => {
    const calls = []
    let row
    try {
      const reply = await askForJson(user, params, null, (prompt, limits) => deepseek(system, prompt, limits, calls), accept)
      const verdict = reply.verdict ?? { ok: false, reason: reply.truncated ? 'truncated' : 'parse' }
      row = { label, script, ok: verdict.ok, reason: verdict.reason, retried: reply.retried, truncated: reply.truncated }
    } catch (error) {
      row = { label, script, ok: false, reason: 'error', error: String(error?.message ?? error) }
    }
    row.calls = calls.map(({ text, ...call }) => row.ok ? call : { ...call, text })
    if (!row.ok) row.user = user.slice(0, 4000)
    appendFileSync(report, JSON.stringify(row) + '\n')
  })
})
