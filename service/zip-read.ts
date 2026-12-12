import { crc32, inflateRawSync } from 'node:zlib'

const maxEntries = 2000
const maxTotal = 20 * 1024 * 1024
const maxFile = 5 * 1024 * 1024

/** Read selected entries entirely in memory. Return null for malformed or over-limit archives. */
export function readZipEntries(bytes: Buffer, select: (name: string) => boolean) {
  const selected = new Map<string, Buffer>()
  if (bytes.length < 22) return null
  let end = bytes.length - 22
  const lower = Math.max(0, end - 65535)
  while (end >= lower && (bytes.readUInt32LE(end) !== 0x06054b50 ||
    end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length)) end--
  if (end < lower || bytes.readUInt32LE(end + 4) !== 0) return null
  const count = bytes.readUInt16LE(end + 10)
  const start = bytes.readUInt32LE(end + 16)
  if (count > maxEntries || count !== bytes.readUInt16LE(end + 8) || start + bytes.readUInt32LE(end + 12) !== end)
    return null
  let total = 0, position = start
  try {
    for (let i = 0; i < count; i++) {
      if (position + 46 > end || bytes.readUInt32LE(position) !== 0x02014b50) return null
      const flags = bytes.readUInt16LE(position + 8)
      const method = bytes.readUInt16LE(position + 10)
      const crc = bytes.readUInt32LE(position + 16)
      const compressed = bytes.readUInt32LE(position + 20)
      const size = bytes.readUInt32LE(position + 24)
      const nameLength = bytes.readUInt16LE(position + 28)
      const next = position + 46 + nameLength + bytes.readUInt16LE(position + 30) + bytes.readUInt16LE(position + 32)
      const local = bytes.readUInt32LE(position + 42)
      total += size
      if (flags & 1 || size > maxFile || total > maxTotal || next > end || local + 30 > start ||
          bytes.readUInt32LE(local) !== 0x04034b50 || (method !== 0 && method !== 8) ||
          bytes.readUInt16LE(local + 8) !== method) return null
      const name = bytes.toString('utf8', position + 46, position + 46 + nameLength)
      const dataStart = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
      if (dataStart + compressed > start) return null
      if (select(name)) {
        if (selected.has(name)) return null
        const raw = bytes.subarray(dataStart, dataStart + compressed)
        const contents = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: size + 1 })
        if (contents.length !== size || crc32(contents) !== crc) return null
        selected.set(name, contents)
      }
      position = next
    }
  } catch {
    return null
  }
  return position === end ? selected : null
}
