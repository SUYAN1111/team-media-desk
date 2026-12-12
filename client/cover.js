// 合成视频封面：有画面就叠大字，没有画面就用渐变做一张纯文字封面。
import { t } from './i18n.js'

const WIDTH = 1920
const HEIGHT = 1080

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error(t('封面图读取失败')))
    image.src = src
  })
}

// 中文按字断行，英文按词断行，单词本身太长时再按字母拆开
function wrap(ctx, text, maxWidth, maxLines) {
  const lines = []
  let line = ''
  const tokens = text.match(/[\u0021-\u024f]+\s*|\s+|[^\s]/gu) ?? []
  for (const token of tokens) {
    if (ctx.measureText((line + token).trimEnd()).width <= maxWidth || !line.trim()) {
      line += token
      continue
    }
    lines.push(line.trimEnd())
    line = token.trimStart()
  }
  if (line.trim()) lines.push(line.trimEnd())
  const out = []
  for (const row of lines) {
    if (ctx.measureText(row).width <= maxWidth) {
      out.push(row)
      continue
    }
    let part = ''
    for (const ch of row) {
      if (ctx.measureText(part + ch).width > maxWidth && part) {
        out.push(part)
        part = ch
      } else {
        part += ch
      }
    }
    if (part) out.push(part)
  }
  return out.slice(0, maxLines)
}

function drawBackground(ctx,width,height) {
  const base = ctx.createLinearGradient(0, 0, width, height)
  base.addColorStop(0, '#1a1b3a')
  base.addColorStop(0.55, '#4a2f6b')
  base.addColorStop(1, '#d9745a')
  ctx.fillStyle = base
  ctx.fillRect(0, 0, width, height)
  const glow = ctx.createRadialGradient(width * 0.8, height * 0.15, 0, width * 0.8, height * 0.15, width * 0.6)
  glow.addColorStop(0, 'rgba(255, 196, 150, .55)')
  glow.addColorStop(1, 'rgba(255, 196, 150, 0)')
  ctx.fillStyle = glow
  ctx.fillRect(0, 0, width, height)
}

/**
 * @param {{src?: string, text: string, preserveSize?: boolean}} options - 图片地址、叠加文字及是否沿用图片尺寸。
 * @returns {Promise<HTMLCanvasElement>} 合成的图片。
 */
export async function composeCover({ src, text, preserveSize = false }) {
  const image = src ? await loadImage(src) : null
  const width = preserveSize && image ? image.naturalWidth : WIDTH
  const height = preserveSize && image ? image.naturalHeight : HEIGHT
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  drawBackground(ctx,width,height)
  if (image) {
    const scale = Math.max(width / image.width, height / image.height)
    ctx.drawImage(image, (width - image.width * scale) / 2, (height - image.height * scale) / 2, image.width * scale, image.height * scale)
    const shade = ctx.createLinearGradient(0, height * 0.35, 0, height)
    shade.addColorStop(0, 'rgba(0, 0, 0, 0)')
    shade.addColorStop(1, 'rgba(0, 0, 0, .72)')
    ctx.fillStyle = shade
    ctx.fillRect(0, 0, width, height)
  }
  // 西文字母大约半个汉字宽
  const units = [...text].reduce((n, ch) => n + (/[\u0000-\u024f]/.test(ch) ? 0.55 : 1), 0)
  const requestedLines = preserveSize ? text.split('\n') : []
  const size = preserveSize ? Math.min(width / 24,height / (2 + requestedLines.length * 2)) : units > 12 ? 112 : 148
  ctx.font = `700 ${size}px "Songti SC", "STSong", "Noto Serif SC", serif`
  ctx.fillStyle = '#fff'
  ctx.textBaseline = 'alphabetic'
  ctx.shadowColor = 'rgba(0, 0, 0, .35)'
  ctx.shadowBlur = 24
  const margin = preserveSize ? Math.min(width,height)*0.05 : 100
  const lines = preserveSize ? requestedLines : wrap(ctx,text,width-2*margin,3)
  const lineHeight = size * 1.24
  lines.forEach((line, index) => {
    const y=height-margin-(lines.length-1-index)*lineHeight
    if (preserveSize) ctx.fillText(line,margin,y,width-2*margin)
    else ctx.fillText(line,margin,y)
  })
  return canvas
}

export async function coverDataUrl(options) {
  const canvas = await composeCover(options)
  return canvas.toDataURL('image/jpeg', 0.9)
}

export async function downloadCover(options, name) {
  const url = await coverDataUrl(options)
  const link = document.createElement('a')
  link.href = url
  link.download = `${String(name).replace(/[\\/:*?"<>|\s]+/g, ' ').trim().slice(0, 40) || t('视频封面')}.jpg`
  link.click()
}
