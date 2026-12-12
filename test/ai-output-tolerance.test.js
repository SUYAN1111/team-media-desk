import assert from 'node:assert/strict'
import test from 'node:test'
import { checkEvidenceRefs } from '../src/ai-tasks/common.js'
import organizeIdea from '../src/ai-tasks/T17-organize-idea.js'
import { databaseLimitBytes, retention } from '../src/capability-rules.js'
import { agentToolsListed, modelPlanPart, planPart } from '../service/making-plan-shape.ts'
import { strictJson } from '../service/task-runner.ts'

const evidence = [{ id: 'E1', text: '第一条资料' }, { id: 'E4', text: '第四条资料' }]

test('evidence may carry an explanation, but every number it names must exist', () => {
  assert.equal(checkEvidenceRefs({ evidence: 'E1' }, evidence), true)
  assert.equal(checkEvidenceRefs({ evidence: ['E1', 'E4'] }, evidence), true)
  assert.equal(checkEvidenceRefs({ kinds: [{ evidence: 'E1 明写了发布时间，E4 给出数据' }] }, evidence), true)
  assert.equal(checkEvidenceRefs({ evidence: 'E1 和 E2 都提到' }, evidence), false)
  assert.equal(checkEvidenceRefs({ evidence: '原文明写' }, evidence), false)
  assert.equal(checkEvidenceRefs({ evidence: 'E14' }, evidence), false)
  assert.equal(checkEvidenceRefs({ evidence: { id: 'E4', quote: '第四条' } }, evidence), true)
  assert.equal(checkEvidenceRefs({ evidence: { id: 'E4', quote: '不存在' } }, evidence), false)
})

test('a single fenced JSON object is accepted; prose around it is not', () => {
  const fence = '`'.repeat(3)
  assert.deepEqual(strictJson(fence + 'json\n{"a":1}\n' + fence), { a: 1 })
  assert.deepEqual(strictJson(' {"a":1} '), { a: 1 })
  assert.equal(strictJson('结果：{"a":1}'), null)
  assert.equal(strictJson(fence + 'json\n{"a":1}\n' + fence + '\n说明'), null)
  assert.equal(strictJson('[1]'), null)
})

test('idea organizing accepts an outline list and tidies tags', () => {
  const long = '超'.repeat(21)
  const result = organizeIdea.validate('main', {
    summary: '一句话摘要', outline: [' 第一条 ', '', '第二条'],
    tags: [' AI ', 'AI', long, 3, '工具', 'a', 'b', 'c', 'd', 'e', 'f', 'g']
  })
  assert.equal(result.ok, true)
  assert.equal(result.value.outline, '第一条\n第二条')
  assert.deepEqual(result.value.tags, ['AI', '工具', 'a', 'b', 'c', 'd', 'e', 'f'])
  assert.equal(organizeIdea.validate('main', { summary: '摘要', outline: [], tags: [] }).ok, false)
})

test('an agent step naming an unlisted tool keeps the step as a human decision', () => {
  const tools = new Map([['m1', { id: 'm1', kind: 'skill' }]])
  const plan = { goal: '目标', skillDraft: '# Skill', acceptance: ['能跑通'],
    examples: [{ input: '甲', output: '乙' }, { input: '丙', output: '丁' }],
    steps: [{ action: '写钩子', tool: 'm1', input: '简介', output: '钩子', human: '' },
      { action: '写分镜', tool: '待补（资料未列工具）', input: '钩子', output: '分镜', human: '确认时长' },
      { action: '检查', input: '分镜', output: '结论' }] }
  assert.equal(planPart('t9', plan, { tools }), false)
  const fixed = agentToolsListed(plan, tools)
  assert.equal(planPart('t9', fixed, { tools }), true)
  assert.equal(fixed.steps[0].tool, 'm1')
  assert.equal(Object.hasOwn(fixed.steps[1], 'tool'), false)
  assert.equal(fixed.steps[1].human, '确认时长；工具待定：待补（资料未列工具）')
  assert.deepEqual(fixed.steps[2], plan.steps[2])
})

test('database size limit follows TEAM_DATABASE_LIMIT_MB, else the 10 GB default', () => {
  assert.equal(databaseLimitBytes({}), retention.databaseLimitBytes)
  assert.equal(retention.databaseLimitBytes, 10240 * 1024 * 1024)
  assert.equal(databaseLimitBytes({ TEAM_DATABASE_LIMIT_MB: '20480' }), 20480 * 1024 * 1024)
  assert.equal(databaseLimitBytes({ TEAM_DATABASE_LIMIT_MB: 'abc' }), retention.databaseLimitBytes)
  assert.equal(databaseLimitBytes({ TEAM_DATABASE_LIMIT_MB: '-5' }), retention.databaseLimitBytes)
})

test('model plan tidy-up repairs shapes but never invents layouts or assets', () => {
  const copy = modelPlanPart('t5', { outline: [{ heading: '开头', content: '先给结论' }, '第二段'], length: '约600字' })
  assert.deepEqual(copy.outline, ['开头：先给结论', '第二段'])
  assert.equal(copy.length, 600)
  assert.equal(modelPlanPart('t5', { length: '待补' }).length, '待补')
  const slides = modelPlanPart('t7', { slides: [{ title: '封面', bullets: [], layout: '待补（模板版式名）', assets: ['f1', '封面模板.pptx'] },
    { title: '目录', bullets: [], layout: '标题页', assets: [] }] }, { files: new Set(['f1']), layouts: new Set(['标题页']) })
  assert.deepEqual(slides.slides.map(slide => [slide.layout, slide.assets]), [['', ['f1']], ['标题页', []]])
})

test('bare keys copied from the output format are quoted, text inside strings is not touched', () => {
  assert.deepEqual(strictJson('{items:[{"id":"a",reason:"注意, note: 原样"}]}'),
    { items: [{ id: 'a', reason: '注意, note: 原样' }] })
  assert.equal(strictJson('结果：{items:[]}'), null)
  const image = modelPlanPart('t6', { images: [{ negative: ['水印', 'logo'] }, { negative: '模糊' }] })
  assert.deepEqual(image.images.map(row => row.negative), ['水印，logo', '模糊'])
})
