// OpenAI-compatible image editing. Supply an explicit trusted model endpoint
// (e.g. a provider's /v1/images/edits), distinct from its text-to-image endpoint.
import { imageBuffer } from '../src/images.js'
export async function renderReferenceImage(files: any[], prompt: string, signal: AbortSignal) {
  const url = process.env.IMAGE_EDIT_URL
  if (!url) throw Error('需要配置支持参考图的 IMAGE_EDIT_URL')
  const body = new FormData()
  body.set('model', process.env.IMAGE_EDIT_MODEL || process.env.IMAGE_MODEL_ID || 'gpt-image-1')
  body.set('prompt', prompt)
  for (const f of files)
    body.append(files.length === 1 ? 'image' : 'image[]', new Blob([f.bytes], { type: f.type }), f.name)
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
    headers: process.env.IMAGE_MODEL_KEY
      ? { authorization: 'Bearer ' + process.env.IMAGE_MODEL_KEY }
      : {},
    body
  })
  if (!res.ok) throw Error('参考图服务返回 ' + res.status)
  const encoded = (await res.json()).data?.[0]?.b64_json
  if (typeof encoded !== 'string' || !encoded) throw Error('参考图服务未返回图片数据')
  return imageBuffer(Buffer.from(encoded, 'base64'))
}
