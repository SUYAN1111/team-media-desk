import { materialLink } from '../src/material-library.js'
import { imageSpecs, mp4Specs, pdfSpecs, pptxSpecs } from '../src/file-specs.js'
import { canUseFile, readFileBytes, readVisionImage } from './files.ts'
import { fetchPlainText } from './source-reader.ts'
import { githubToken } from './team-settings.ts'
import { readZipEntries } from './zip-read.ts'

const kb = 1024, mb = 1024 * kb
const unknown = () => ({ status:'unknown' })
const layoutFile = name => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(name)

export async function inspectMaterialFiles(pool, actor, files, signal) {
  const results = []
  for (const file of files) {
    signal.throwIfAborted()
    const id = typeof file === 'string' ? file : file.id
    if (!await canUseFile(pool, actor.teamId, actor.id, id)) continue
    const type = file.type ?? '', name = file.name ?? ''
    const summary = { id, name, type, specs: unknown() }
    try {
      const read = (options) => readFileBytes(pool, actor.teamId, id, options)
      if (type.startsWith('image/')) summary.specs = imageSpecs((await read({maxBytes:8 * mb})).bytes)
      else if (/\.mp4$/i.test(name)) summary.specs = mp4Specs((await read({headBytes:mb})).bytes)
      else if (/\.pdf$/i.test(name)) summary.specs = pdfSpecs((await read({maxBytes:30 * mb})).bytes)
      else if (/\.pptx$/i.test(name)) summary.specs = pptxSpecs(readZipEntries((await read({maxBytes:30 * mb})).bytes, layoutFile))
      else if (type.startsWith('text/') || /\.(txt|md|csv|json)$/i.test(name)) {
        const { bytes } = await read({maxBytes:64 * kb})
        summary.text = bytes.toString('utf8')
      }
    } catch {
      signal.throwIfAborted()
    }
    results.push(summary)
  }
  return results
}

export async function materialImages(pool, actor, ids, model, signal) {
  const notices = [], images = [], names = []
  if (ids.length && !model.capabilities.vision)
    notices.push('当前个人模型不支持读图，本次未分析图片，仍可手动分享原图。')
  if (model.capabilities.vision) {
    for (const id of ids) {
      signal.throwIfAborted()
      let image
      try { image = await readVisionImage(pool, actor.teamId, actor.id, id, true) }
      catch (error) {
        if (error.statusCode === 403) throw error
        continue
      }
      if (!image) continue
      images.push({type:'image_url',image_url:{url:'data:' + image.type + ';base64,' + image.bytes.toString('base64')}})
      names.push(image.name)
    }
    if (images.length !== ids.length) notices.push('部分选图无法用于分析。请检查图片类型和大小。')
  }
  return { images, names, notices }
}

export async function readSkillAtCommit(pool, actor, address, signal, {
  github = fetch, readText = fetchPlainText
} = {}) {
  const href = materialLink(address)
  const missing = () => ({ body:'', notices:['请把 SKILL.md 全文贴进 Skill 正文'] })
  if (!href) return missing()
  const url = new URL(href)
  const [owner, project] = url.pathname.split('/').filter(Boolean)
  const repo = project?.replace(/\.git$/i,'')
  if (url.hostname !== 'github.com' || url.port || !/^[\w-]+$/.test(owner ?? '') || !/^[\w.-]+$/.test(repo ?? '')) return missing()
  const skillName = /\/skills\/([\w.-]+)(?:\/|$)/i.exec(url.pathname)?.[1] ?? repo
  const api = 'https://api.github.com/repos/' + owner + '/' + repo
  try {
    const token = await githubToken(pool, actor.teamId)
    const headers = { 'user-agent':'team-media-desk', accept:'application/vnd.github+json',
      ...(token && { authorization:'Bearer ' + token }) }
    const get = async path => {
      const response = await github(api + path, { headers, redirect:'error',
        signal:AbortSignal.any([signal,AbortSignal.timeout(8000)]) })
      return response.ok ? response.json() : null
    }
    const branch = (await get(''))?.default_branch
    const sha = typeof branch === 'string' && branch
      ? (await get('/commits/' + encodeURIComponent(branch)))?.sha : ''
    if (!/^[0-9a-f]{40}$/i.test(sha ?? ''))
      return {body:'',notices:['没有找到该版本',...missing().notices]}
    const base = 'https://raw.githubusercontent.com/' + owner + '/' + repo + '/' + sha + '/'
    for (const path of ['SKILL.md','skills/' + encodeURIComponent(skillName) + '/SKILL.md']) {
      let page
      try { page = await readText(base + path, {signal}) }
      catch { signal.throwIfAborted(); continue }
      if (page.truncated) return {body:'',notices:['原文被截断',...missing().notices]}
      if (page.text.length > 60000) return {body:'',notices:['原文超过 60000 字',...missing().notices]}
      if (page.text.trim()) return {body:page.text,source:{url:base+path,sha},notices:[]}
    }
  } catch {
    signal.throwIfAborted()
  }
  return {body:'',notices:['没有找到该版本',...missing().notices]}
}
