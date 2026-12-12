import React from 'react'
import { safeUrl, write, request } from './teamApi.js'

const signature = (item) =>
  JSON.stringify([
    item.url,
    item.title,
    item.description || item.summary || '',
    item.excerpt || '',
    item.publishedAt || ''
  ])

function originalDate(item, preview) {
  if (item.publishedAt || !preview?.publishedAt) return item.publishedAt
  const board = item.sourceBoard || item.boardKey || 'legacy'
  if (!['aihot-news', 'story', 'legacy'].includes(board) || item.storyId || item.latestAt) return
  // The aggregator can link to its own copy when an original URL is unavailable.
  for (const url of [item.url, preview.url || item.url]) {
    const safe = safeUrl(url)
    if (!safe || /(^|\.)aihot\.news$/i.test(new URL(safe).hostname)) return
  }
  return preview.publishedAt
}

export function useHotChinese(base, items) {
  const [entries, update] = React.useState({})
  const [previews, setPreviews] = React.useState({})
  const previewRequests = React.useRef(new Map())
  const snapshot = (item, preview = previews[item.url]) => ({
    ...item,
    title: preview?.title || item.title,
    description: preview?.description || item.summary || '',
    excerpt: preview?.excerpt || item.excerpt || '',
    image: preview?.image || item.image || '',
    publishedAt: originalDate(item, preview),
    originalTitle: item.title,
    originalSummary: item.summary || ''
  })
  React.useEffect(() => {
    if (!items?.length) return
    let live = true
    // Different sources can use the same numeric story ID on a single search page.
    const batch = items.slice(0, 150).map((item, index) => {
      const { url, title, description, excerpt, publishedAt } = snapshot(item)
      return { id: String(index), url, title, description, excerpt, publishedAt }
    })
    write(base + '/hotspots/chinese/cache', 'POST', { items: batch })
      .then(({ items: cached }) => {
        if (!live) return
        update((old) => {
          const next = { ...old }
          for (const row of cached) {
            const item = batch[Number(row.id)]
            if (item) {
              const key = signature(item)
              next[key] = { ...next[key], ...row }
            }
          }
          return next
        })
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [base, items, previews])
  async function fetchPreview(item) {
    if (previews[item.url]) return snapshot(item)
    if (!previewRequests.current.has(item.url)) {
      const pending = write(base + '/source-preview', 'POST', { url: item.url }).finally(() =>
        previewRequests.current.delete(item.url)
      )
      previewRequests.current.set(item.url, pending)
    }
    const preview = await previewRequests.current.get(item.url)
    setPreviews((old) => ({ ...old, [item.url]: preview }))
    return snapshot(item, preview)
  }
  async function chinese(item, kind) {
    const evidence = snapshot(item),
      key = signature(evidence)
    const { digest, result } = await write(base + '/hotspots/chinese', 'POST', { kind, item: evidence })
    update((old) => ({ ...old, [key]: { ...old[key], digest, [kind]: result } }))
  }
  return { snapshot, fetchPreview, chinese, entry: (item) => entries[signature(item)] || {} }
}

export function SourceImage({ url }) {
  const [failed, setFailed] = React.useState('')
  const href = safeUrl(url)
  if (!href || href === failed) return null
  return (
    <a className="tm-source-image" href={href} target="_blank" rel="noopener noreferrer">
      <img
        src={href}
        referrerPolicy="no-referrer"
        loading="lazy"
        alt="来源页提供的配图，点击打开图片链接"
        onError={() => setFailed(href)}
      />
    </a>
  )
}

export function PrivateSourceNote({ base, url }) {
  const [note, setNote] = React.useState(''),
    [state, show] = React.useState('读取中…')
  React.useEffect(() => {
    let live = true
    show('读取中…')
    request(base + '/hotspots/note?url=' + encodeURIComponent(url))
      .then((data) => {
        if (live) {
          setNote(data.body)
          show('')
        }
      })
      .catch((e) => {
        if (live) show(e.message)
      })
    return () => {
      live = false
    }
  }, [base, url])
  return (
    <details>
      <summary>我的私人笔记</summary>
      <textarea
        aria-label="我的私人笔记"
        maxLength={6000}
        value={note}
        disabled={state === '读取中…'}
        onChange={(e) => {
          setNote(e.target.value)
          show('待保存')
        }}
      />
      <button className="md-btn"
        disabled={state !== '待保存'}
        onClick={async () => {
          try {
            show('保存中…')
            await write(base + '/hotspots/note', 'PUT', { url, body: note })
            show('已保存')
          } catch (e) {
            show(e.message)
          }
        }}
      >
        仅自己保存
      </button>
      <small>{state}</small>
    </details>
  )
}
