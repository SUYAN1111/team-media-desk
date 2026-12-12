import React from 'react'
import { Dialog } from './ui.jsx'
import { tr } from './teamLocale.js'
import { safeUrl, useLongOperation, useOperation, useResource, write } from './teamApi.js'

export function HotDirectionSettings({ base, revision, refresh, team }) {
  const url = base + '/hotspots/directions/topics'
  const settings = useResource(url, revision)
  const [labels, setLabels] = React.useState({ team: '', personal: '' })
  const op = useOperation()
  async function save(scope, patch) {
    await write(url, 'PUT', { scope, ...patch })
    if (patch.label) setLabels(previous => ({ ...previous, [scope]: '' }))
    refresh()
  }
  return <section>
    <h3>{tr('热点方向')}</h3>
    {settings.error && <p role="alert">{settings.error}</p>}
    {['personal', 'team'].map(scope => {
      const editable = scope === 'personal' || team.role === 'admin'
      const label = scope === 'personal' ? '个人方向' : '团队方向'
      return <fieldset key={scope}>
        <legend>{tr(label)}</legend>
        {settings.value?.[scope].map(topic => <div key={topic.id} className="tm-tools">
          <span>{topic.label} · {tr(topic.active ? '启用' : '已暂停')}</span>
          {editable && <button type="button" className="md-btn is-small" disabled={op.busy}
            onClick={() => op.run(() => save(scope, { id: topic.id, active: !topic.active }))}>
            {tr(topic.active ? '暂停' : '恢复')} · {topic.label}
          </button>}
        </div>)}
        {editable && <form className="tm-tools" onSubmit={event => {
          event.preventDefault()
          op.run(() => save(scope, { label: labels[scope] }))
        }}>
          <label>{tr(label)}
            <input value={labels[scope]} maxLength={150}
              onChange={event => setLabels({ ...labels, [scope]: event.target.value })} />
          </label>
          <button type="submit" className="md-btn is-small" disabled={op.busy || !labels[scope].trim()}>
            {tr('添加主题')}
          </button>
        </form>}
      </fieldset>
    })}
    {op.error && <p role="alert">{op.error}</p>}
  </section>
}

export function HotDirectionDiscovery({ base, revision, term, query, view, collect, notes, onTemporary }) {
  const [scope, setScope] = React.useState('team')
  const [topic, setTopic] = React.useState('')
  const [version, increment] = React.useReducer(n => n + 1, 0)
  const [notice, setNotice] = React.useState('')
  const [detail, setDetail] = React.useState(null)
  const op = useOperation()
  const operation = useLongOperation()
  const screening = useLongOperation()
  const autoScreened = React.useRef(new Set())
  const endpoint = base + '/hotspots/directions'
  const criteria = new URLSearchParams({ scope, ...(topic ? { topic } : {}), ...(query ? { q: query } : {}) })
  const state = useResource(endpoint + '?' + criteria, revision + '/' + version, 60000)
  const screenable = state.value?.modelOnline && state.value?.pendingScreen
  const selection = base + '/' + scope + '/' + topic
  async function screen() {
    try {
      const result = await screening.run(endpoint + '/screen-pending',{scope,topic})
      if (result?.count) increment()
    } catch {}
  }
  React.useEffect(() => {
    if (!screenable || autoScreened.current.has(selection)) return
    autoScreened.current.add(selection)
    void screen()
  }, [screenable,selection])
  function select(next) {
    setScope(next)
    setTopic('')
    setNotice('')
    op.clear()
  }
  async function find(temporary) {
    const result = await operation.run(endpoint + '/search', temporary ? { query: term.trim() } : { scope, topic })
    if (!result) return
    if (temporary) {
      select('personal')
      onTemporary()
    }
    increment()
    setNotice(tr('本次找到') + ' ' + result.count + (result.errors.length ? ' · ' + result.errors.join('；') : ''))
  }
  return <section aria-label={tr('按方向找热点')}>
    <div className="tm-tools">
      {['team', 'personal'].map(value => <button key={value} type="button" className="md-btn"
        disabled={op.busy} aria-pressed={scope === value} onClick={() => select(value)}>
        {tr(value === 'team' ? '团队方向' : '个人方向')}
      </button>)}
      <label>{tr('主题')}<select value={topic} disabled={op.busy} onChange={event => setTopic(event.target.value)}>
        {!state.value?.[scope].some(row => row.id === topic) && topic && <option value={topic}>{tr('正在读取…')}</option>}
        <option value="">{tr('全部主题')}</option>
        {state.value?.[scope].filter(row => row.active || row.id === topic).map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
      </select></label>
      <button type="button" className="md-btn" disabled={op.busy || !state.value?.[scope].some(row => row.active && (!topic || row.id === topic))}
        onClick={() => op.run(() => find(false))}>{tr(topic ? '现在找一批' : '按启用主题找一批')}</button>
      {term.trim() && <button type="button" className="md-btn" disabled={op.busy}
        onClick={() => op.run(() => find(true))}>{tr('联网搜索这次问题')}</button>}
      {screenable && <button type="button" className="md-btn is-small" disabled={screening.busy}
        onClick={() => void screen()}>补做 AI 筛选</button>}
    </div>
    {state.value?.quota && <small>本月团队已用 {state.value.quota.tavily.used}/{state.value.quota.tavily.limit}
      {' · '}你今天已用 {state.value.quota.daily.used}/{state.value.quota.daily.limit}</small>}
    {term.trim() && <small>{tr('本次联网结果仅自己可见')}</small>}
    {op.busy && <p role="status">{tr('正在联网搜索…')}</p>}
    {notice && <p role="status">{notice}</p>}
    {(op.error || state.error || screening.problem) && <p role="alert">{op.error || state.error || screening.problem}</p>}
    {state.value?.onlineConfigured === false && <small>未配置 Tavily，仍可搜索 GitHub 和 DSH。</small>}
    {state.value?.items.length === 0 && <p className="md-muted">{tr('当前方向暂无匹配。可在设置添加主题，或主动联网搜索。')}</p>}
    {state.value?.items.length > 0 && <div className="hb-list">
      {state.value.items.map(item => <article key={item.url || item.id} className="hb-row">
        <div className="hb-row-body">
          <small>{item.audience === 'personal' ? tr('仅自己可见') :
            scope === 'personal' ? tr('来自团队热点') : item.source}
            {item.matchedTopics.length > 0 && ' · ' + tr('匹配主题') + ' ' + item.matchedTopics.join('、')}</small>
          <button type="button" className="tm-link hb-row-title" onClick={() =>
            item.audience === 'personal' ? setDetail(item) : view(item)}>{item.title}</button>
          {item.summary && <p className="hb-summary">{item.summary}</p>}
          {item.screen && <small>{item.screen.relevance === 'high' ? '高相关' : '中相关'} · {item.screen.reason}
            {item.screen.kind && ' · ' + item.screen.kind}</small>}
        </div>
      </article>)}
    </div>}
    {detail && <Dialog title={detail.title} onClose={() => setDetail(null)} className="tm-sheet tm-hot-dialog">
      <p>{tr('仅自己可见')}</p>
      <p>{detail.summary}</p>
      {safeUrl(detail.url) && <a href={safeUrl(detail.url)} target="_blank" rel="noreferrer">{tr('打开来源原文')}</a>}
      {notes?.(detail)}
      <footer><button type="button" className="md-btn" disabled={op.busy} onClick={() => op.run(async () => {
        await collect(detail)
        setDetail(null)
      })}>{tr('加入我的灵感')}</button></footer>
    </Dialog>}
  </section>
}
