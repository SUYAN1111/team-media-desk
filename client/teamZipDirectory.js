// Read only the ZIP directory to show the names an owner is about to share.
export async function zipDirectory(file) {
  const size = Math.min(file.size, 65557)
  const tail = new DataView(await file.slice(file.size - size).arrayBuffer())
  let footer = tail.byteLength - 22
  for (; footer >= 0; footer--) {
    if (tail.getUint32(footer, true) === 0x06054b50 &&
        footer + 22 + tail.getUint16(footer + 20, true) === tail.byteLength) break
  }
  const error = () => Error('无法读取这个 ZIP 的文件目录，请检查压缩包后重试')
  if (footer < 0 || tail.getUint16(footer + 4, true) || tail.getUint16(footer + 6, true)) throw error()
  const count = tail.getUint16(footer + 10, true)
  const length = tail.getUint32(footer + 12, true), start = tail.getUint32(footer + 16, true)
  if (count > 2000 || length > 3 * 1024 * 1024 || start + length > file.size - size + footer) throw error()
  const view = new DataView(await file.slice(start, start + length).arrayBuffer())
  const decoder = new TextDecoder()
  const names = []
  let offset = 0
  for (let index = 0; index < count; index++) {
    if (offset + 46 > view.byteLength || view.getUint32(offset, true) !== 0x02014b50) throw error()
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const next = offset + 46 + nameLength + extraLength + commentLength
    if (!nameLength || next > view.byteLength) throw error()
    names.push(decoder.decode(new Uint8Array(view.buffer, offset + 46, nameLength)))
    offset = next
  }
  return names
}
