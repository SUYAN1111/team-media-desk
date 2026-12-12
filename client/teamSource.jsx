import React from 'react'
import { write, useOperation, safeUrl } from './teamApi.js'
import { SourceImage, PrivateSourceNote } from './teamHotChinese.jsx'
import { rowDates } from './teamHotspotBoards.jsx'
import { tr } from './teamLocale.js'

export function SourcePreview({ base, url, snapshot }) {
  const [preview, show] = React.useState(null)
  const op = useOperation()
  if (!safeUrl(url)) return null
  return (
    <section>
      {snapshot?.type === 'hot' && (
        <details>
          <summary>收藏时的热点原文及中文提炼</summary>
          <h4>{snapshot.originalTitle}</h4>
          <p>
            {snapshot.sourceName || snapshot.provider} · {rowDates(snapshot, snapshot.boardKey) || '原文日期未知'}
          </p>
          {snapshot.reason && <p>{snapshot.reason}</p>}
          <PrivateSourceNote base={base} url={url} />
          <SourceImage url={snapshot.image} />
          <p>{snapshot.originalSummary}</p>
          <p>{snapshot.excerpt}</p>
          {snapshot.sentence && <p>选题一句话　{snapshot.sentence}</p>}
          {(snapshot.translation || snapshot.feedChinese?.translation) && (
            <details>
              <summary>当时的译文</summary>
              {Object.values(snapshot.translation || snapshot.feedChinese.translation).map((s, i) => (
                <p key={i}>{s}</p>
              ))}
            </details>
          )}
        </details>
      )}
      <button className="md-btn"
        disabled={op.busy}
        onClick={() => op.run(async () => show(await write(base + '/source-preview', 'POST', { url })))}
      >
        {tr('预览公开来源')}
      </button>
      {op.error && <p role="alert">{op.error}</p>}
      {preview && preview.requestedUrl === url && (
        <article>
          <strong>{preview.title || preview.siteName}</strong>
          <p>{preview.description}</p>
          {preview.excerpt && <p>{preview.excerpt}</p>}
          <SourceImage url={preview.image} />
        </article>
      )}
    </section>
  )
}
