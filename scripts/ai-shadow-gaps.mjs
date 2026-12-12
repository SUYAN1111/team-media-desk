// Drives the AI steps no business script reaches, so scripts/ai-shadow.mjs can test them on the real model:
// T13 translate and the five T13 material kinds through the real /hotspots/chinese route, and T9 and T16 with the
// evidence layout and validation their services use. The stand-in node answers "{}"; only the shadow verdict counts.
import assert from 'node:assert/strict'
import { demoVerifier } from '../service/auth.ts'
import { makeApp } from '../service/app.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { modelPlanPart, planPart } from '../service/making-plan-shape.ts'
import { runTask } from '../service/task-runner.ts'
import { materialKinds } from '../src/material-capture.js'
import { startWorkNode } from '../src/work-model-node.js'

const pool = await embeddedPool()
const auth = demoVerifier(['作者'], 'gaps')
const token = auth.tokens[0].token
const actor = { teamId: 'gaps', id: '作者' }
let app, node
try {
  await migrate(pool)
  await pool.query("INSERT INTO teams(id,name) VALUES('gaps','补测')")
  await pool.query("INSERT INTO team_members(team_id,user_id,role) VALUES('gaps','作者','admin')")
  app = await makeApp(pool, auth.verify, { refreshHotspotsOnRead: false })
  node = await startWorkNode({
    teamId: 'gaps', userId: '作者', workspaceId: 'w', sessionId: 's', active: () => true,
    runtime: { identity: async () => '作者', validSession: () => true, generation: () => 1,
      capabilities: async () => ({ text: true, model: '补测替身' }),
      async run() { return { text: '{}', model: '补测替身' } } },
    request: (url, init) => app.inject({ method: init.method, url, payload: init.body,
      headers: { ...init.headers, authorization: 'Bearer ' + token } })
      .then(response => new Response(response.body, { status: response.statusCode }))
  })
  await node.ready()

  const item = {
    url: 'https://github.com/example/prompt-kit', title: 'Prompt Kit: reusable prompts for product launch videos',
    description: 'A curated set of prompts and a Claude skill that turns a product brief into a 60-second launch video script.',
    excerpt: 'Usage: copy prompts/launch.md into your assistant, fill {product} and {audience}. The skill folder ' +
      'contains SKILL.md which asks for the brief, drafts three hooks, then writes a shot list with voiceover. ' +
      'Example output: Hook 1 - "What if your launch video wrote itself?" Shots: 1) logo reveal 3s ...',
    publishedAt: '2026-11-20T00:00:00Z', releaseVersion: 'v1.2.0'
  }
  for (const kind of ['translation', ...materialKinds.map(([id]) => 'material-' + id)]) {
    const response = await app.inject({ method: 'POST', url: '/v1/teams/gaps/hotspots/chinese',
      headers: { authorization: 'Bearer ' + token }, payload: { kind, item } })
    assert.ok(response.statusCode >= 200, kind)
  }

  const signal = AbortSignal.timeout(60000)
  const quiet = promise => promise.catch(error => assert.equal(error.code, 'MODEL_INVALID_RESULT'))
  const nonblank = (value, max) => typeof value === 'string' && !!value.trim() && value.length <= max
  const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
  await quiet(runTask(pool, actor, 'T16', 'main', { signal,
    evidence: [{ id: 'E1', label: '生效指令', text: '只依据热点原文，提炼一句不超过 40 字的中文概括。' },
      { id: 'E2', label: '禁止事项', text: '不编造原文没有的数字，不加营销语气。' },
      { id: 'E3', label: '提案与公开原话', text: JSON.stringify({ problem: '概括经常漏掉产品名，同事看不出说的是哪个工具',
        beforeAfter: { before: '一个新工具可以自动写视频脚本', after: 'Prompt Kit 可把产品简介写成 60 秒发布视频脚本' },
        quotes: ['看了一句话不知道是哪个产品', '能不能把名字带上'] }) }],
    payload: { cardId: 'T13', version: 1 },
    validate(output) {
      const valid = exactKeys(output, ['instructions', 'prohibitions', 'changes']) && nonblank(output.instructions, 8000) &&
        nonblank(output.prohibitions, 8000) && Array.isArray(output.changes) && output.changes.length > 0 &&
        output.changes.every(change => exactKeys(change, ['before', 'after', 'reason']) && nonblank(change.before, 2000) &&
          nonblank(change.after, 2000) && nonblank(change.reason, 1000))
      return { ok: Boolean(valid), value: output }
    }
  }))

  const subject = { kind: 'making', id: 'agent-making' }
  await quiet(runTask(pool, actor, 'T9', 'main', { signal, subject,
    evidence: [
      { id: 'E1', label: '需求卡', text: JSON.stringify({ title: '发布视频脚本助手',
        brief: '做一个 Skill：输入产品简介和目标人群，输出三个开头钩子和一份 60 秒分镜脚本。', known: ['团队常用 30-60 秒竖版视频'] }),
        source: subject },
      { id: 'E2', label: '用料表', text: JSON.stringify({ files: [], groups: { rules: [{ id: 'm1', title: '短视频写作经验', kind: 'experience' }] }, layouts: [] }), source: subject },
      { id: 'E3', label: '短视频写作经验', text: '前三秒必须出现产品名或核心利益点；每个镜头口播不超过 4 字/秒；结尾给出明确行动。',
        source: { kind: 'material', id: 'm1', version: 1, field: 'writing' } }],
    payload: { format: 'agent', previousPlan: null, revision: '', notices: [], experience: [{ id: 'E3', title: '短视频写作经验' }] },
    validate(raw) {
      const value = modelPlanPart('t9', raw)
      return { ok: planPart('t9', value, { rules: [{ id: 'E3', title: '短视频写作经验' }] }), value }
    }
  }))
} finally {
  await node?.stop?.()
  await app?.close()
  await pool.end()
}
