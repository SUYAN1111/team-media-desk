import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { withTeamBrowser } from './team-browser-fixture.mjs'

await withTeamBrowser(async ({ signIn, nav }) => {
  const admin = await signIn('管理员')
  await admin.setViewportSize({ width: 1440, height: 1000 })
  await nav(admin, '设置')
  const panel = admin.getByRole('region', { name: 'AI 任务卡', exact: true })
  const first = panel.locator('summary').filter({ hasText: /^T1 · 热点分析/ })
  await first.waitFor()
  assert.equal(await panel.locator(':scope > details').count(), 25)
  const oldActions = await admin.getByRole('heading', { name: '我的操作记录' }).boundingBox()
  const taskHeading = await panel.getByRole('heading', { name: 'AI 任务卡' }).boundingBox()
  assert.ok(taskHeading.y > oldActions.y + oldActions.height, '任务卡应追加在原有设置之后')
  const destination = resolve('.qa/m1')
  await mkdir(destination, { recursive: true })
  await admin.screenshot({ path: resolve(destination, '11-设置.png'), fullPage: true, animations: 'disabled' })
  await taskHeadingVisible(panel)
  await admin.screenshot({ path: resolve(destination, '12-AI任务卡.png'), animations: 'disabled' })

  await first.click()
  await panel.getByRole('button', { name: '复制当前版本' }).click()
  await panel.getByRole('textbox', { name: 'AI 指令' }).fill('替身测试指令')
  await panel.getByRole('button', { name: '保存候选版本' }).click()
  const candidate = panel.getByRole('row').filter({ hasText: /v2/ })
  await candidate.waitFor()
  await candidate.getByRole('button', { name: '设为生效' }).click()
  await panel.locator('summary').filter({ hasText: /^T1 · 热点分析 · v2/ }).waitFor()
  const original = panel.getByRole('row').filter({ hasText: /v1/ })
  await original.getByRole('button', { name: '设为生效' }).click()
  await panel.locator('summary').filter({ hasText: /^T1 · 热点分析 · v1/ }).waitFor()

  const member = await signIn('测试成员乙')
  await nav(member, '设置')
  await member.getByRole('heading', { name: '我的操作记录' }).waitFor()
  assert.equal(await member.getByRole('region', { name: 'AI 任务卡' }).count(), 0)
  console.log('AI 任务卡：管理员追加区块、起草、激活、退回，成员区块不可见。')
}, { pollHotspots: false })

async function taskHeadingVisible(panel) {
  await panel.getByRole('heading', { name: 'AI 任务卡' })
    .evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
}
