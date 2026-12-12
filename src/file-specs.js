const unknown = () => ({ status: 'unknown' })
const dimensions = (width, height) => width > 0 && height > 0 ? { status:'known', width, height } : unknown()

function jpegSpecs(data) {
  for (let offset = 2; offset + 4 <= data.length;) {
    if (data[offset++] !== 0xff) return unknown()
    while (data[offset] === 0xff) offset++
    const marker = data[offset++]
    if (marker === 0xda || marker === 0xd9 || offset + 2 > data.length) return unknown()
    if (marker === 1 || marker >= 0xd0 && marker <= 0xd7) continue
    const length = data.readUInt16BE(offset)
    if (length < 2 || offset + length > data.length) return unknown()
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return length >= 8 ? dimensions(data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3)) : unknown()
    offset += length
  }
  return unknown()
}

export function imageSpecs(data) {
  if (data.length >= 24 && data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
      data.toString('ascii', 12, 16) === 'IHDR')
    return dimensions(data.readUInt32BE(16), data.readUInt32BE(20))
  if (data.length >= 10 && /^(GIF87a|GIF89a)$/.test(data.toString('ascii', 0, 6)))
    return dimensions(data.readUInt16LE(6), data.readUInt16LE(8))
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) return jpegSpecs(data)
  if (data.length >= 30 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = data.toString('ascii', 12, 16)
    if (chunk === 'VP8X') return dimensions(1 + data.readUIntLE(24, 3), 1 + data.readUIntLE(27, 3))
    if (chunk === 'VP8 ' && data.subarray(23, 26).toString('hex') === '9d012a')
      return dimensions(data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff)
    if (chunk === 'VP8L' && data[20] === 0x2f) {
      const packed = data.readUInt32LE(21)
      return dimensions((packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1)
    }
  }
  return unknown()
}

export function mp4Specs(data) {
  const ftyp = data.toString('ascii', 4, 8)
  if (ftyp !== 'ftyp') return unknown()
  for (let offset = 0; offset + 8 <= data.length;) {
    const size = data.readUInt32BE(offset)
    const type = data.toString('ascii', offset + 4, offset + 8)
    if (size < 8) return unknown()
    if (type === 'moov') {
      for (let child = offset + 8; child + 8 <= Math.min(offset + size, data.length);) {
        const length = data.readUInt32BE(child)
        const name = data.toString('ascii', child + 4, child + 8)
        if (length < 8 || child + length > offset + size) return unknown()
        if (name === 'mvhd' && child + length <= data.length) {
          const payload = child + 8, version = data[payload]
          const long = version === 1
          if (![0, 1].includes(version) || length < (long ? 40 : 28)) return unknown()
          const ticksPerSecond = data.readUInt32BE(payload + (long ? 20 : 12))
          const ticks = long ? Number(data.readBigUInt64BE(payload + 24)) : data.readUInt32BE(payload + 16)
          if (!ticksPerSecond || !Number.isSafeInteger(ticks) || (!long && ticks === 0xffffffff)) return unknown()
          return { status:'known', seconds:ticks / ticksPerSecond }
        }
        child += length
      }
      return unknown()
    }
    offset += size
  }
  return unknown()
}

export function pdfSpecs(data) {
  const text = data.toString('latin1')
  if (!text.startsWith('%PDF-') || (text.match(/%%EOF/g) || []).length !== 1 ||
      /\/(?:Encrypt|ObjStm)\b/.test(text)) return unknown()
  const objects = text.replace(/\bstream\r?\n[\s\S]*?\r?\nendstream\b/g, '')
  const pages = (objects.match(/\/Type\s*\/Page\b/g) || []).length
  return pages > 0 ? { status:'known', pages } : unknown()
}

const xmlText = value => value?.replace(/&(quot|apos|lt|gt|amp);/g, (_, entity) =>
  ({ quot:'"', apos:"'", lt:'<', gt:'>', amp:'&' })[entity])
const attribute = (tag, name) => xmlText(new RegExp('\\s' + name + '=(?:"([^"]*)"|\\\'([^\\\']*)\\\')').exec(tag)?.slice(1).find(Boolean))

export function pptxSpecs(zip) {
  if (!zip?.size) return unknown()
  const layouts = []
  for (const [file, bytes] of zip) {
    const xml = bytes.toString('utf8')
    const root = /<(?:\w+:)?sldLayout\b[^>]*>/.exec(xml)?.[0]
    if (!root) return unknown()
    const canvas = /<(?:\w+:)?cSld\b[^>]*>/.exec(xml)?.[0] ?? ''
    layouts.push({
      name: (attribute(canvas, 'name') || attribute(root, 'matchingName') || file.split('/').at(-1)).slice(0, 200),
      placeholders: Array.from(xml.matchAll(/<(?:\w+:)?ph\b[^>]*>/g), match =>
        ({ type:(attribute(match[0], 'type') || 'obj').slice(0,80),
          index:(attribute(match[0], 'idx') || '').slice(0,30) })).slice(0, 30)
    })
    if (layouts.length >= 100) break
  }
  return { status:'known', layouts }
}

export function promptVariables(body) {
  return [...new Set(Array.from(body.matchAll(/\{\{?([^{}\r\n]{1,120})\}\}?/g), match => match[1].trim()).filter(Boolean))].slice(0,20)
}
