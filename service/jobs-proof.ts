import { createHash } from 'node:crypto'
import { httpError } from './jobs-feed.ts'

export function mismatch(reason: string): never {
  throw httpError(422, reason + '，保留待核对状态')
}

export function verifyXMedia(post, proof) {
  const keys = post.attachments?.media_keys || []
  if (keys.length !== proof.length || proof.some((media, i) => !media.key || media.key !== keys[i]))
    mismatch('原帖媒体编号或顺序无法匹配')
  let text = post.text || ''
  // X can append its own t.co link. Strip only a link the platform attributes to this post's verified media.
  if (proof.length) for (const u of [...(post.entities?.urls || [])].reverse()) {
    if (typeof u.url !== 'string' || !text.endsWith(u.url)) continue
    try {
      const url = new URL(u.expanded_url)
      if (['twitter.com','x.com'].includes(url.hostname) && url.pathname.match(/\/status\/(\d+)\/(?:photo|video)\/\d+$/)?.[1] === post.id)
        text = text.slice(0,-u.url.length).trimEnd()
    } catch { /* Keep unrelated links in the comparison. */ }
  }
  return text
}

export async function verifyTelegramMessages(client, peer, ids, proof, expectedText, inWindow) {
  const messages = await client.getMessages(peer,{ids:ids.map(Number)})
  if (messages.length !== ids.length) mismatch('频道未返回所有消息')
  const sorted = ids.map(id => messages.find(m => m && String(m.id) === id))
  const group = sorted[0]?.groupedId?.toString()
  if (ids.length > 1 && !group || ids.length === 1 && group) mismatch('相册分组不符')
  if (group) {
    const numbers = ids.map(Number)
    if (numbers.some((n, i) => i > 0 && n !== numbers[i-1] + 1))
      mismatch('无法确认完整且顺序正确的相册')
    const neighbors = [numbers[0]-1, numbers.at(-1)+1].filter(n => n > 0)
    const adjacent = await client.getMessages(peer, {ids: neighbors})
    if (adjacent.some(m => m?.groupedId?.toString() === group))
      mismatch('提交的消息只是原相册的一部分')
  }
  for (const [i,m] of sorted.entries()) {
    if (!m || !inWindow(m.date * 1000) || (m.message || '') !== (i === 0 ? expectedText : '') ||
        (group && m.groupedId?.toString() !== group)) mismatch('消息、正文、分组或投递时间不匹配')
    if (!proof.length) {
      if (m.media && m.media.className !== 'MessageMediaWebPage') mismatch('原帖含有意外的媒体')
      continue
    }
    if (!m.media || !proof[i]?.sha256) mismatch('缺少可核验的媒体')
    const hash=createHash('sha256')
    let size=0
    for await (const chunk of client.iterDownload(m.media)) {
      size+=chunk.length
      if (size>proof[i].size) mismatch('平台文件与原附件不同')
      hash.update(chunk)
    }
    if (size!==proof[i].size || hash.digest('hex')!==proof[i].sha256)
      mismatch('平台可能已转换文件，无法确认附件内容')
  }
  return { at:new Date(sorted[0].date*1000), group }
}
