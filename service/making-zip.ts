import { crc32 } from 'node:zlib'

// Store entries without compression; media files are already compressed. Names use the ZIP UTF-8 flag.
export function writeZip(entries: { name: string, bytes: Buffer }[]) {
  const content: Buffer[] = [], directory: Buffer[] = []
  let offset = 0, directorySize = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const size = entry.bytes.length, crc = crc32(entry.bytes)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50,0)
    local.writeUInt16LE(20,4)
    local.writeUInt16LE(0x0800,6)
    local.writeUInt16LE(33,12) // 1980-01-01, deterministic.
    local.writeUInt32LE(crc,14)
    local.writeUInt32LE(size,18)
    local.writeUInt32LE(size,22)
    local.writeUInt16LE(name.length,26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50,0)
    central.writeUInt16LE(20,4)
    central.writeUInt16LE(20,6)
    central.writeUInt16LE(0x0800,8)
    central.writeUInt16LE(33,14)
    central.writeUInt32LE(crc,16)
    central.writeUInt32LE(size,20)
    central.writeUInt32LE(size,24)
    central.writeUInt16LE(name.length,28)
    central.writeUInt32LE(offset,42)
    content.push(local, name, entry.bytes)
    directory.push(central, name)
    offset += local.length + name.length + size
    directorySize += central.length + name.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50,0)
  end.writeUInt16LE(entries.length,8)
  end.writeUInt16LE(entries.length,10)
  end.writeUInt32LE(directorySize,12)
  end.writeUInt32LE(offset,16)
  return Buffer.concat([...content, ...directory, end], offset + directorySize + end.length)
}
