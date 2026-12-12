export const fileLimit = 512 * 1024 * 1024

const mediaTypes = {
  png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', gif:'image/gif',
  mp4:'video/mp4', webm:'video/webm', mov:'video/quicktime', txt:'text/plain', md:'text/plain'
}
export const fileExtension = (name: string) => name.split('.').pop()?.toLowerCase() || ''
export function typeFor(name: string) {
  const extension=fileExtension(name)
  return Object.hasOwn(mediaTypes,extension) ? mediaTypes[extension] : 'application/octet-stream'
}
export const safeType = (value: string) => Object.values(mediaTypes).includes(value) ? value : 'application/octet-stream'

const attachmentTypes = {
  csv:'text/csv', pdf:'application/pdf', zip:'application/zip',
  docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  potx:'application/vnd.openxmlformats-officedocument.presentationml.template',
  odp:'application/vnd.oasis.opendocument.presentation',
  ods:'application/vnd.oasis.opendocument.spreadsheet', odt:'application/vnd.oasis.opendocument.text'
}
export function downloadType(name: string, mime: string) {
  const extension=fileExtension(name)
  return Object.hasOwn(attachmentTypes,extension) ? attachmentTypes[extension] : safeType(mime)
}

export function fileHeaderMatches(name: string, data: Buffer) {
  const at = (start: number, text: string) => data.toString('latin1',start,start+text.length) === text
  switch (fileExtension(name)) {
    case 'png': return data.subarray(0,8).toString('hex')==='89504e470d0a1a0a' && at(12,'IHDR')
    case 'jpg': case 'jpeg': return data.subarray(0,3).toString('hex')==='ffd8ff'
    case 'gif': return at(0,'GIF87a') || at(0,'GIF89a')
    case 'webp': return at(0,'RIFF') && at(8,'WEBP')
    case 'mp4': return at(4,'ftyp')
    case 'mov': return at(4,'ftyp') || ['moov','mdat','wide','free'].some(type=>at(4,type))
    case 'webm': return data.subarray(0,4).toString('hex')==='1a45dfa3' && data.includes('webm')
    case 'pdf': return at(0,'%PDF-')
    case 'zip': case 'pptx': case 'potx': case 'docx': case 'xlsx': case 'odp': case 'ods': case 'odt':
      return ['504b0304','504b0506'].includes(data.subarray(0,4).toString('hex'))
    case 'txt': case 'md': case 'csv': return !/\u0000/.test(data.toString('utf8'))
    default: return true // Other types are served as opaque attachments.
  }
}

export function downloadDisposition(name: string, fallback: string, mode = 'attachment') {
  const encoded=encodeURIComponent(name.toWellFormed()).replace(/['()*]/g,char=>'%'+char.charCodeAt(0).toString(16))
  return mode+'; filename="'+fallback+'"; filename*=UTF-8\'\''+encoded
}
