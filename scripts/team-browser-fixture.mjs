import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { startDemo } from '../service/demo.ts'
import { fullCard } from './material-fixtures.mjs'
import { materialFieldsFor, workflowStepFields } from '../src/material-library.js'
import { productFormats } from '../src/capability-rules.js'

export async function openBlankCopy(page,title,brief='成员亲自完成',afterStart) {
  const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
  await button(page.locator('nav'),'一键创作').click()
  await button(page,'空白开始').click()
  const studio=page.getByRole('dialog',{name:'一键创作',exact:true})
  await studio.getByLabel('成品名称').fill(title)
  await studio.getByLabel('创作需求').fill(brief)
  await studio.getByLabel('创作类型').selectOption('copy')
  await button(studio,'开始').click()
  await afterStart?.(studio)
  await button(studio,'保存选材').click()
  const editor=page.getByRole('dialog',{name:'工作稿详情',exact:true})
  await editor.waitFor()
  return editor
}

export async function fillMaterialCard(scope, kind, options = {}) {
  const draft = fullCard(kind, {data:{card:options.card}})
  const {card} = draft.data
  const defs = materialFieldsFor(kind)
  await scope.getByLabel('用途', {exact:true}).fill(draft.data.summary)
  const formats=scope.getByRole('group',{name:'适用成品类型',exact:true})
  const scenes=scope.getByRole('group',{name:'适用场景',exact:true})
  for (const key of card.formats) await formats.getByRole('checkbox',{name:productFormats[key].label,exact:true}).check()
  for (const label of card.scenes) await scenes.getByRole('checkbox',{name:label,exact:true}).check()
  await scope.getByLabel('默认用法',{exact:true}).selectOption(card.defaultUsage)
  for (const [key,value] of Object.entries(card.fields)) {
    if (options.skip?.includes(key)) continue
    const field=defs['fields.'+key]
    if (field.options) await scope.getByLabel(field.label,{exact:true}).selectOption(value)
    else if (field.type==='steps') {
      for (const [index,step] of value.entries()) {
        await scope.getByRole('button',{name:'添加步骤',exact:true}).click()
        const group=scope.getByRole('group',{name:'步骤 '+(index+1),exact:true})
        for (const [column,label] of Object.entries(workflowStepFields)) await group.getByLabel(label,{exact:true}).fill(step[column])
      }
    } else await scope.getByLabel(field.label,{exact:true}).fill(value)
  }
}

export async function seedHotItems(pool, items, key = 'hn') {
  const result = await pool.query(
    "UPDATE desk_hot_boards SET items=$1::jsonb,as_of=now(),next_fetch=now()+interval '1 day' WHERE board_key=$2",
    [JSON.stringify(items), key]
  )
  assert.equal(result.rowCount, 1, '测试榜单不存在 ' + key)
}

export async function dismissInitialTodos(page, connect) {
  const response = page.waitForResponse(result => result.ok() && result.url().endsWith('/todos') &&
    result.request().method() === 'GET')
  await connect()
  if (!(await (await response).json()).unseen) return
  await Promise.all([
    page.waitForResponse(result => result.ok() && result.url().endsWith('/todos/seen')),
    page.getByRole('dialog',{name:'你有新的待办'}).getByRole('button',{name:'稍后查看'}).click()
  ])
}

export async function withTeamBrowser(run, {demo = startDemo, keepInitialTodos = false, pageSetup, ...demoOptions} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'team-desk-browser-'))
  let instance, browser
  try {
    instance = await demo(directory, 0, demoOptions)
    browser = await chromium.launch(process.env.BROWSER_PATH
      ? {executablePath: process.env.BROWSER_PATH, headless: true}
      : {channel: process.env.BROWSER_CHANNEL || 'msedge', headless: true})
    const errors = []
    async function signIn(person,{locale='zh-CN'}={}) {
      const token = instance.tokens.find(member => member.id === person)?.token
      assert.ok(token, '缺少测试成员 ' + person)
      const context = await browser.newContext({locale})
      const page = await context.newPage()
      await pageSetup?.(page)
      page.on('pageerror', error => errors.push(error.message))
      if (locale !== 'zh-CN') await page.route(new URL('/',instance.origin).href,async route=>{
        const response=await route.fetch()
        const body=(await response.text()).replace('lang="zh-CN"','lang="'+locale+'"')
        await route.fulfill({response,body})
      })
      await page.goto(instance.origin)
      await page.getByLabel('访问票据').fill(token)
      const connect = () => page.getByRole('button', {name:'连接', exact:true}).click()
      if (keepInitialTodos) await connect()
      else await dismissInitialTodos(page,connect)
      await page.locator('nav').waitFor()
      return page
    }
    const nav = (page, name) => page.locator('nav').getByRole('button',{name,exact:true}).click()
    await run({instance, browser, signIn, nav, errors, directory})
    assert.deepEqual(errors, [], '页面出现未处理的异常')
  } finally {
    try { await browser?.close() }
    finally {
      try { await instance?.stop() }
      finally { await rm(directory, {recursive:true, force:true, maxRetries:3}) }
    }
  }
}
