import assert from 'node:assert/strict'
import test from 'node:test'
import { allowedUsages, fileFamily, needsPackage, parseCount, progressOf } from '../src/capability-rules.js'

test('六种用法按素材类型限制，文件按媒体和文档区分', () => {
  assert.equal(fileFamily([{ type: 'image/jpeg' }, { type: 'video/mp4' }]), 'media')
  assert.equal(fileFamily([{ type: 'image/jpeg' }, { type: 'text/plain' }]), 'document')
  assert.deepEqual(allowedUsages('file', [{ type: 'video/mp4' }]), ['required-image', 'image-reference', 'attachment'])
  assert.deepEqual(allowedUsages('file', [{ type: 'text/plain' }]), ['reference', 'attachment'])
  for (const [kind, expected] of [
    ['template', ['template', 'image-reference']], ['prompt', ['instruction']], ['skill', ['instruction']],
    ['plugin', ['instruction']], ['workflow', ['instruction']], ['experience', ['instruction', 'reference']]
  ]) assert.deepEqual(allowedUsages(kind), expected)
})
test('D3c：插件和两类外部 Skill 提供接管包原因', () => {
  const skill = (id, callable, skillBody = '') => ({ id, title: id, kind: 'skill', data: { card: { fields: { callable, skillBody } } } })
  assert.deepEqual(needsPackage('copy', [
    { id: 'tool', title: '工具', kind: 'plugin' }, skill('i', 'info'), skill('e', 'external'), skill('w', 'work', '正文')
  ]), [
    { materialId: 'tool', title: '工具', reason: 'plugin' }, { materialId: 'i', title: 'i', reason: 'skill-info' },
    { materialId: 'e', title: 'e', reason: 'skill-external' }
  ])
  assert.deepEqual(needsPackage('post', [skill('w', 'work', '正文')]), [])
})
test('读数保留真实零和约数语义；创作进度覆盖各阶段', () => {
  for (const [raw, value, approximate] of [
    ['1.2万', 12000, true], ['3.4k', 3400, true], ['3.4K', 3400, true], ['1.5M', 1500000, true],
    ['12,345', 12345, false], ['12345', 12345, false], ['0', 0, false]
  ]) assert.deepEqual(parseCount(raw), { value, approximate })
  for (const raw of ['', '-1', '苹果', '123,45', '9007199254740992']) assert.equal(parseCount(raw), null)
  assert.deepEqual(['materials', 'plan', 'generating', 'editing', 'package', 'done'].map(progressOf),
    ['方案中', '方案中', '生成中', '编辑中', '待回传', '已完成'])
})
