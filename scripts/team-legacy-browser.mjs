import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const fixture='/__legacy_desk_browser_test__'
let bundle

/** Mount preserved components in an isolated page with the same browser session. */
export async function openLegacy(page,kind,props={}) {
  bundle??=build({
    entryPoints:[fileURLToPath(new URL('./team-legacy-browser.jsx',import.meta.url))],bundle:true,write:false,
    loader:{'.css':'text'},define:{'process.env.NODE_ENV':'"production"'}
  }).then(result=>result.outputFiles[0].text)
  const url=new URL(fixture,page.url()).href
  await page.route(url,route=>route.fulfill({
    contentType:'text/html',body:'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body style="margin:0"><div id="app"></div></body></html>'
  }),{times:1})
  await page.goto(url)
  await page.addScriptTag({content:await bundle})
  await page.evaluate(options=>window.mountLegacyDeskFixture(options),{kind,...props})
}
