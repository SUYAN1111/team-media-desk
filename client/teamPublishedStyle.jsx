import React from 'react'
import { Dialog } from './ui.jsx'
import { enc, safeUrl, useLongOperation, useOperation, useResource, write } from './teamApi.js'
import { tr } from './teamLocale.js'

const aspects = [
  ['tone', '语气'], ['sentences', '句式'], ['opening', '开头'], ['structure', '结构'],
  ['logic', '思路'], ['story', '举例'], ['flow', '衔接'], ['words', '常用词'],
  ['avoid', '避免的写法'], ['samples', '代表句']
]

export function StyleCardDetails({ style }) {
  const links = Array.isArray(style.sourceUrls) ? style.sourceUrls.filter(link => typeof link === 'string' && safeUrl(link)) : []
  return <>
    {style.source?.type === 'published-copy' && <small>{tr('来源：发布者实际发出的文案')} · v{style.source.artifactVersion}</small>}
    {aspects.map(([key, label]) => {
      const field = style[key]
      const value = Array.isArray(field) ? field.filter(item => typeof item === 'string' && item) : field
      if (!(Array.isArray(value) || typeof value === 'string') || !value.length) return null
      return <div key={key}>
        <strong>{tr(label)}</strong>
        {Array.isArray(value)
          ? <ul>{value.map((item, i) => <li key={i}>{item}</li>)}</ul>
          : <p>{value}</p>}
      </div>
    })}
    {typeof style.reference === 'string' && style.reference && <details>
      <summary>{tr('随卡保存的原文摘录')}</summary>
      <p className="tm-source-excerpt">{style.reference}</p>
    </details>}
    {links.length > 0 && <details>
      <summary>{tr('作品原文链接')}</summary>
      <ul>{links.map(link => <li key={link}><a href={link} target="_blank" rel="noreferrer">{link}</a></li>)}</ul>
    </details>}
  </>
}

export function StylePreview({ base, preview, onSaved, onCancel }) {
  const op = useOperation()
  const heading = React.useRef(null)
  React.useEffect(() => { heading.current?.focus() }, [preview.previewId])
  const { style } = preview
  return <section className="tm-list" aria-label={tr('风格卡预览')}>
    <article>
      <h3 ref={heading} tabIndex={-1}>{style.name}</h3>
      {style.summary && <p>{style.summary}</p>}
      <StyleCardDetails style={style} />
    </article>
    <p>{tr('保存后，团队成员可以查看这张卡和原文摘录，并在写稿时使用。')}</p>
    <div className="tm-tools">
      <button type="button" className="md-btn is-primary" disabled={op.busy} onClick={() => op.run(async () => {
        const row = await write(base + '/styles/previews/' + enc(preview.previewId) + '/save', 'POST', {})
        onSaved(row)
      })}>{tr('保存为团队风格卡')}</button>
      <button type="button" className="md-btn" disabled={op.busy} onClick={onCancel}>{tr('放弃预览')}</button>
    </div>
    {op.error && <p role="alert">{op.error}</p>}
  </section>
}

function PublishedStyleDialog({ base, deliveryId, onClose, onSaved }) {
  const source = useResource(base + '/styles/published/' + enc(deliveryId), 0)
  const [preview, setPreview] = React.useState(null)
  const op = useOperation()
  const extraction = useLongOperation(base + '/styles/previews', { deliveryId })
  return <Dialog title={tr('从这篇作品学习写法')} width={640} className="tm-sheet tm-capture" onClose={() => { if (!op.busy) onClose() }}>
    {preview
      ? <StylePreview base={base} preview={preview} onCancel={onClose} onSaved={onSaved} />
      : <>
        <p>{tr('这是当时实际发送的文案。点击提炼后，你的 AI 会阅读这些文字，归纳语气、开头和结构。')}</p>
        <small>{tr('提炼会使用你的模型额度。预览和保存已有结果无需再次调用 AI。')}</small>
        {source.error ? <p role="alert">{source.error}</p> : source.value
          ? <p className="tm-source-excerpt">{source.value.text}</p>
          : <p role="status">{tr('正在读取发布文案…')}</p>}
        <button type="button" className="md-btn" disabled={!source.value?.text || op.busy} onClick={() => op.run(async () => {
          setPreview(await extraction.run())
        })}>{tr(op.busy ? 'AI 正在提炼…' : '用我的 AI 提炼')}</button>
        {op.error && <p role="alert">{op.error}</p>}
      </>}
  </Dialog>
}

export function PublishedStyleAction({ base, deliveryId, onSaved }) {
  const [open, setOpen] = React.useState(false)
  const [saved, setSaved] = React.useState('')
  return <>
    <button type="button" className="md-btn" onClick={() => { setSaved(''); setOpen(true) }}>
      {tr('从这篇作品学习写法')}
    </button>
    {saved && <span role="status">{tr('已保存到团队风格库')} · {saved}</span>}
    {open && <PublishedStyleDialog base={base} deliveryId={deliveryId} onClose={() => setOpen(false)} onSaved={(row) => {
      setOpen(false)
      setSaved(row.title)
      onSaved?.(row)
    }} />}
  </>
}
