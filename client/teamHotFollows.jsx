import React from 'react'
import { useOperation, useResource, write } from './teamApi.js'
import { tr } from './teamLocale.js'

const lines = text => [...new Set(text.split(/[；\n]/).map(value => value.trim()).filter(Boolean))]

function ExtraSources({ base, saved, refresh, openFeed }) {
  const terms = lines(saved)
  const [draft, setDraft] = React.useState(null)
  const fields = draft || {
    original: saved, repos: terms.filter(t => t.startsWith('github:')).map(t => t.slice(7)).join('\n'),
    topics: terms.filter(t => !t.startsWith('github:')).join('\n')
  }
  const [notice, setNotice] = React.useState('')
  const op = useOperation()
  const query = [...lines(fields.topics), ...lines(fields.repos).map(r => 'github:' + r.replace(/^github:/i, ''))].join('\n')
  const changed = JSON.stringify(lines(query).sort()) !== JSON.stringify([...terms].sort())
  function edit(field, value) {
    setNotice('')
    setDraft({ ...fields, [field]: value })
  }
  return <div>
    <h4>{tr('额外关注的来源')}</h4>
    <p>{tr('可以单独追踪一个仓库的新版本，或请 AIHOT 持续查找一个主题。每行填一个，两项合计最多八个。')}</p>
    <form className="tm-tools" onSubmit={event => {
      event.preventDefault()
      op.run(async () => {
        await write(base + '/hotspots/settings', 'PUT', { query, expectedQuery: fields.original })
        setDraft(null)
        setNotice(tr('已保存关注来源'))
        refresh()
      })
    }}>
      <label>{tr('GitHub 仓库的新版本')}<textarea value={fields.repos} onChange={e => edit('repos',e.target.value)}
        placeholder="owner/repo" /></label>
      <label>{tr('AIHOT 关注词')}<textarea value={fields.topics} onChange={e => edit('topics',e.target.value)}
        placeholder={tr('例如：视频生成')} /></label>
      <button className="md-btn" disabled={op.busy || !changed}>{tr('保存关注来源')}</button>
    </form>
    {terms.length > 0 && <div className="tm-tools">
      <button type="button" className="md-btn" onClick={openFeed}>{tr('查看关注动态')}</button>
      <button type="button" className="md-btn" disabled={op.busy || changed} onClick={() => op.run(async () => {
        const feed = await write(base + '/hotspots/refresh', 'POST', {})
        setNotice(feed.error || tr('已检查关注来源，可查看最近成功取得的动态'))
      })}>{tr('检查关注来源更新')}</button>
    </div>}
    {notice && <p role="status">{notice}</p>}
    {op.error && <p role="alert">{op.error}</p>}
  </div>
}

function FollowSettings({ base, revision, refresh, openQuery, openFeed }) {
  const follows = useResource(base + '/hotspots/follows', revision)
  const extra = useResource(base + '/hotspots/settings', revision)
  const op = useOperation()
  const items = follows.value?.items || []
  return <>
    {follows.error && <p role="alert">{follows.error}</p>}
    {follows.value && (items.length ? <ul>{items.map(query => <li key={query}>
      <button type="button" className="md-btn is-small" onClick={() => openQuery(query)}>{query}</button>
      <button type="button" className="md-btn is-small" aria-label={tr('取消关注') + ' ' + query}
        disabled={op.busy} onClick={() => op.run(async () => {
          await write(base + '/hotspots/follows', 'DELETE', { query })
          refresh()
        })}>{tr('取消关注')}</button>
    </li>)}</ul> : <p>{tr('在热点页搜索后，点击「持续关注这个主题」，团队成员就能在这里查看新收录的结果。')}</p>)}
    {op.error && <p role="alert">{op.error}</p>}
    {extra.error && <p role="alert">{extra.error}</p>}
    {extra.value && <ExtraSources base={base} saved={extra.value.query} refresh={refresh} openFeed={openFeed} />}
  </>
}

export function TeamHotFollows(props) {
  const [expanded, expand] = React.useState(false)
  return <details onToggle={e => expand(e.currentTarget.open)}>
    <summary>{tr('团队长期关注')}</summary>
    {expanded && <FollowSettings {...props} />}
  </details>
}
