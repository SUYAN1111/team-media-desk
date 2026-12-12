import { hotRef, HotIdeaNotes } from './teamHotIdeaNotes.jsx'
import { HotDirectionDiscovery, HotDirectionSettings } from './teamHotDirections.jsx'
import { Demands } from './teamDemands.jsx'
import { Dialog } from './ui.jsx'
import { DeskMembers } from './teamMembers.jsx'
import { TeamHotFollows } from './teamHotFollows.jsx'
import { WecomServerSettings } from './teamWecomServer.jsx'
import { PublishedStyleAction } from './teamPublishedStyle.jsx'
import { SourceImage, useHotChinese, PrivateSourceNote } from './teamHotChinese.jsx'
import { BoardNavigation, BoardPages, BoardRow, RelatedReports, SearchFilters, hotTime, rowDates } from './teamHotspotBoards.jsx'
import hotStyles from './teamHotspots.css'
import { tr } from './teamLocale.js'
import { toLocalInput } from './util.js'
import { observePageActivity } from './teamActivity.js'
import React from 'react'
import { AccountTools, ImageDiagnostic } from './teamExtras.jsx'
import { CapabilitySettings } from './teamCapabilitySettings.jsx'
import { TeamTaskCards } from './teamTaskCards.jsx'
import { DailyMaintenance } from './teamDailyMaintenance.jsx'
import { Report, ImportReadings } from './teamReport.jsx'
import { day, enc, request, safeUrl, useResource, useOperation, useRetriedWrite, write } from './teamApi.js'

export function Hotspots(props) {
  return <HotspotPage key={JSON.stringify([props.base, props.initialQuery || '', !!props.initialFeed, props.initialDemand])} {...props} />
}

function FollowedTopics({ base, query, revision, canFollow, onSearch, onFeed }) {
  const [expanded, expand] = React.useState(false)
  const [saved, setSaved] = React.useState(null)
  const list = useResource(expanded || canFollow ? base + '/hotspots/follows' : null, revision)
  const extraSources = useResource(expanded ? base + '/hotspots/settings' : null, revision)
  const op = useOperation()
  // Prefer the confirmed write until the next read has completed.
  const items = (saved && saved.prior === list.value ? saved.items : list.value?.items) || []
  const normalize = value => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
  const followed = items.some(word => normalize(word) === normalize(query))
  return <div className="hb-follows">
    <details open={expanded} onToggle={e => expand(e.currentTarget.open)}>
      <summary>{tr('团队关注')}</summary>
      {list.error ? <small role="alert">{list.error}</small> : !list.value ? <small>{tr('正在读取…')}</small>
        : items.length ? <div className="md-chips" aria-label={tr('已关注主题')}>{items.map(word =>
          <button key={word} type="button" aria-pressed={normalize(query) === normalize(word)}
            onClick={() => { expand(false); onSearch(word) }}>{word}</button>
        )}</div> : <small>{tr('团队还没有关注主题。')}</small>}
      {extraSources.error && <small role="alert">{extraSources.error}</small>}
      {extraSources.value?.query?.trim() && <button className="md-btn is-small" type="button"
        onClick={() => { expand(false); onFeed() }}>{tr('查看关注动态')}</button>}
    </details>
    {canFollow && <button className="md-btn is-small" type="button" disabled={op.busy || followed || !list.value}
      onClick={() => op.run(async () => {
        const reply = await write(base + '/hotspots/follows', 'PUT', { query })
        setSaved({ prior: list.value, items: reply.items })
      })}>{tr(followed ? '团队已关注' : '持续关注这个主题')}</button>}
    {!expanded && list.error && <small role="alert">{list.error}</small>}
    {op.error && <small role="alert">{op.error}</small>}
  </div>
}

function HotspotPage({ base, me, team, revision, refresh, tell, open, initialQuery = '', initialFeed = false, initialDemand }) {
  const [term, enter] = React.useState(initialQuery),
    [query, search] = React.useState(initialQuery.trim())
  const [searchSource, filterSource] = React.useState('all')
  const [searchPage, setSearchPage] = React.useState(1)
  const [board, setBoard] = React.useState(initialDemand ? 'demands' : initialFeed ? 'legacy' : 'today')
  const [boardPage, setBoardPage] = React.useState(1)
  const [candidates, setCandidates] = React.useState(false)
  const [retry, reload] = React.useReducer(v => v + 1, 0)
  const [selected, setSelected] = React.useState(null)
  const [parentStory, setParentStory] = React.useState(null)
  const captures = React.useRef(new Map())
  const op = useOperation()
  const boardRefresh = useRetriedWrite()
  const page = query ? searchPage : boardPage
  const setPage = query ? setSearchPage : setBoardPage
  const followedFeed = board === 'legacy'
  const boardUrl = followedFeed ? base + '/hotspots'
    : base + '/hotspots/boards/' + board + '?page=' + boardPage + (candidates ? '&view=candidates' : '')
  const searchUrl = base + '/hotspots/search?' + new URLSearchParams({ q: query, page: searchPage, source: searchSource })
  const results = useResource(board === 'demands' ? null : query ? searchUrl : boardUrl, revision + '/' + retry, query ? 0 : 60000)
  const feed = results.value
  React.useEffect(() => {
    if (query || !feed || (!feed.pending && !feed.refreshing)) return
    let timer
    const stop=observePageActivity(active=>{
      clearTimeout(timer)
      if (active) timer=setTimeout(results.revalidate,3500)
    })
    return ()=>{clearTimeout(timer);stop()}
  }, [query,feed,boardUrl,results.revalidate])
  function showSearch(value) {
    if (followedFeed && value.trim()) {
      setBoard('today')
      setBoardPage(1)
    }
    search(value.trim())
    setSearchPage(1)
    filterSource('all')
    op.clear()
  }
  function clearSearch() {
    enter('')
    showSearch('')
  }
  function switchBoard(key) {
    clearSearch()
    setBoard(key)
    setBoardPage(1)
    setCandidates(false)
    op.clear()
  }
  const featured = !query && board === 'today' && !candidates
  const total = feed?.total ?? feed?.items?.length ?? 0
  const pageCount = Math.max(1, Math.ceil(total / 10))
  React.useEffect(() => {
    if (feed && !feed.pending && page > pageCount) setPage(pageCount)
  }, [feed, page, pageCount])
  const visibleItems = React.useMemo(() => followedFeed && !query
    ? feed?.items.slice((boardPage - 1) * 10, boardPage * 10) : feed?.items, [followedFeed, query, feed, boardPage])
  const hot = useHotChinese(base, visibleItems)
  const [language, setLanguage] = React.useState('original')
  const [sourceError, setSourceError] = React.useState('')
  const [previewing, setPreviewing] = React.useState(false)
  const currentUrl = React.useRef('')
  const detail = selected && hot.snapshot(selected)
  const chinese = detail && hot.entry(detail)
  function view(item, parent = null) {
    op.clear()
    setParentStory(parent)
    setSelected(item)
    setLanguage('original')
    setSourceError('')
    currentUrl.current = item.url
    setPreviewing(Boolean(safeUrl(item.url)))
    if (safeUrl(item.url))
      hot
        .fetchPreview(item)
        .catch(() => {
          if (currentUrl.current === item.url) setSourceError('来源页暂时打不开，下面是已取得的内容。')
        })
        .finally(() => {
          if (currentUrl.current === item.url) setPreviewing(false)
        })
  }
  async function collect(item, organize = false) {
    const key = JSON.stringify([base, item.provider || item.source, item.id, item.url])
    let capture = captures.current.get(key)
    if (!capture) {
      capture = { payload: { ref: hotRef(item) }, requestId: crypto.randomUUID() }
      captures.current.set(key, capture)
    }
    // A lost response can follow a committed write. Retry the same payload even if AI finished meanwhile.
    let card
    try {
      const result = await write(base + '/hotspots/capture', 'POST', capture.payload, capture.requestId)
      card = result.idea
    } catch (error) {
      if (error.status >= 400 && error.status < 500) captures.current.delete(key)
      throw error
    }
    refresh()
    tell('已加入我的灵感')
    setSelected(null)
    open({ type: 'ideas', row: card, organize })
  }
  if (board === 'demands') return <section className="hb-panel">
    <style>{hotStyles}</style>
    <BoardNavigation board={board} onChange={switchBoard} />
    <Demands {...{base,me,team,revision,refresh,open}} initialId={initialDemand} />
  </section>
  return (
    <section className="hb-panel">
      <style>{hotStyles}</style>
      <BoardNavigation board={query ? null : board} onChange={switchBoard} />
      <form className="tm-tools hb-search" role="search" onSubmit={e => { e.preventDefault(); showSearch(term) }}>
        <label>
          {tr('搜索已收录热点')}
          <input type="search" maxLength={150} value={term} placeholder={tr('输入关键词、项目名或插件名')}
            onChange={e => { enter(e.target.value); if (!e.target.value.trim()) showSearch('') }} />
        </label>
        <button className="md-btn is-primary" type="submit" disabled={!term.trim()}>{tr('搜索')}</button>
        {query && <button className="md-btn" type="button" onClick={clearSearch}>{tr('返回榜单')}</button>}
      </form>
      <FollowedTopics base={base} query={query} revision={revision} canFollow={team.role === 'admin' && Boolean(query && feed)}
        onSearch={word => { enter(word); showSearch(word) }} onFeed={() => switchBoard('legacy')} />
      {query && <SearchFilters counts={feed?.sourceCounts} selected={searchSource} query={query} total={feed?.total}
        onChange={key => { filterSource(key); setSearchPage(1) }} />}
      {!query && !followedFeed && board !== 'today' && <button type="button" className="md-btn is-small"
        disabled={boardRefresh.busy} onClick={() => boardRefresh.run(async () => {
          const result = await boardRefresh.send(base + '/hotspots/boards/' + enc(board) + '/refresh','POST',{})
          tell(result.message)
          reload()
        })}>刷新本榜</button>}
      {boardRefresh.error && <p role="alert">{boardRefresh.error}</p>}
      {op.error && <p role="alert">{op.error}</p>}
      {feed?.error && !feed.refreshing && <p role="alert">{feed.error}{feed.items?.length > 0 && '；下方保留上次取得的内容。'}</p>}
      {followedFeed && !query && <h3>{tr('团队关注动态')}</h3>}
      {followedFeed && feed?.lastSuccess && <p className="hb-status">{tr('上次成功更新')} {hotTime(feed.lastSuccess)}</p>}
      <HotDirectionDiscovery base={base} revision={revision} term={term} query={query} view={view} collect={collect} onTemporary={() => search('')}
        notes={item => <HotIdeaNotes key={item.id} base={base} item={item} me={me} revision={revision} refresh={refresh} />} />
      {!query && !followedFeed && feed && <div className="hb-status">
        <span>
          {featured ? (feed.editionDate || '今日选题') : candidates ? '今日其余候选' : board === 'dsh-discover' ? '本期发现' : '榜单'}
          {featured ? ' · 入选 ' + (feed.featuredCount ?? feed.items.length) + ' 条' : ' · ' + total + ' 条'}
        </span>
        {feed.asOf && <span>{board === 'today' ? '选题更新于 ' : '数据时间 '}{hotTime(feed.asOf)}</span>}
        {feed.checkedAt && <span>上次检查 {hotTime(feed.checkedAt)}</span>}
        {feed.error && feed.nextCheckAt && <span>下次检查 {hotTime(feed.nextCheckAt)}</span>}
      </div>}
      {!query && feed?.notice && <p className="hb-notice">{feed.notice}</p>}
      {(feed?.pending || feed?.refreshing) && <p role="status">{feed.items?.length ? '正在更新，先显示上次取得的内容…' : '正在读取来源…'}</p>}
      {results.error ? (
        <p role="alert">{results.error}</p>
      ) : !results.value ? (
        <p>{tr('正在读取…')}</p>
      ) : (
        <div className="hb-list">
          {visibleItems.map(h =>
            <BoardRow key={h.searchId || h.provider + ':' + h.id} item={{ ...h, publishedAt: hot.snapshot(h).publishedAt }} board={query ? 'search' : board}
              asOf={feed.asOf} previousAsOf={feed.previousAsOf} editionDate={feed.editionDate}
              sentence={hot.entry(hot.snapshot(h)).sentence || hot.entry(hot.snapshot(h, null)).sentence}
              image={hot.snapshot(h).image} busy={op.busy} query={query}
              onView={() => view(h)} onSentence={() => op.run(() => hot.chinese(h, 'sentence'))}
              onCollect={() => op.run(() => collect(h))} onMaterial={() => op.run(() => collect(h, true))} />
          )}
          {!feed.items.length && !feed.pending && !feed.refreshing && feed.error && <p>暂未取得内容，系统将稍后自动重试。</p>}
          {!feed.items.length && !feed.pending && !feed.refreshing && !feed.error && <p>{tr(query
            ? '没有找到匹配的已收录热点。可以换个关键词或查看其他来源。' : '当前条件没有热点。')}</p>}
        </div>
      )}
      {!featured && feed && <BoardPages page={page} total={total} search={Boolean(query)} onChange={setPage} />}
      {!query && board === 'today' && (candidates || total > (feed?.featuredCount ?? 10)) &&
        <button type="button" className="md-btn hb-more" onClick={() => {setCandidates(!candidates); setPage(1)}}>
          {candidates ? '返回今日选题' : '查看今日其余候选'}
        </button>}
      {selected && (
        <Dialog title={selected.title} onClose={() => setSelected(null)} width={640} className="tm-sheet tm-hot-dialog">
            {parentStory && <button className="md-btn is-small" type="button" onClick={() => view(parentStory)}>返回事件</button>}
            <small>
              {[selected.source, rowDates(detail, selected.sourceBoard || selected.boardKey || board, feed?.asOf)].filter(Boolean).join(' · ')}
            </small>
            {previewing && <p>正在读取来源页…</p>}
            {sourceError && <p>{sourceError}</p>}
            <SourceImage url={detail.image} />
            <div className="tm-tools">
              <button className="md-btn" onClick={() => setLanguage('original')} aria-pressed={language === 'original'}>
                原文
              </button>
              <button className="md-btn"
                disabled={op.busy || previewing || !safeUrl(selected.url)}
                onClick={() =>
                  op.run(async () => {
                    if (!chinese.translation) await hot.chinese(selected, 'translation')
                    if (currentUrl.current === selected.url) setLanguage('zh')
                  })
                }
                aria-pressed={language === 'zh'}
              >
                中文翻译
              </button>
              <button className="md-btn"
                disabled={op.busy || previewing || !safeUrl(selected.url)}
                onClick={() => op.run(() => hot.chinese(selected, 'sentence'))}
              >
                提炼一句话
              </button>
            </div>
            {op.error && <p role="alert">{op.error}</p>}
            {chinese.sentence && (
              <p>
                <strong>选题一句话　</strong>
                {chinese.sentence}
              </p>
            )}
            <strong>
              {language === 'zh' && chinese.translation ? chinese.translation.title : detail.title}
            </strong>
            <p>
              {language === 'zh' && chinese.translation
                ? chinese.translation.description
                : detail.description}
            </p>
            <p>{language === 'zh' && chinese.translation ? chinese.translation.excerpt : detail.excerpt}</p>
            {!detail.excerpt && !detail.description && <p>目前只取得标题。</p>}
            <RelatedReports base={base} item={selected} onReport={report => view({ ...report, boardKey: 'story', storyId: null }, selected)} />
            <HotIdeaNotes key={JSON.stringify([selected.provider,selected.id,selected.url])} base={base} item={{ ...selected, image: detail.image || selected.image }} me={me}
              revision={revision} refresh={refresh} analysis={chinese.sentence} />
            {safeUrl(selected.url) && <PrivateSourceNote key={selected.url} base={base} url={selected.url} />}
            {safeUrl(selected.url) && (
              <a target="_blank" rel="noopener noreferrer" href={selected.url}>
                {tr('打开来源原文')}
              </a>
            )}
            <footer>
              <button type="button" className="md-btn" disabled={op.busy}
                onClick={() => op.run(() => collect(selected, true))}>{tr('加入灵感并整理素材')}</button>
              <button className="md-btn"
                disabled={op.busy}
                onClick={() => op.run(() => collect(selected))}
              >
                {tr('加入我的灵感')}
              </button>
            </footer>
        </Dialog>
      )}
    </section>
  )
}

export function PublishAttachment({url, file, id, index}) {
  const [detected, detect] = React.useState('')
  React.useEffect(() => {
    if (file.type) return
    const controller = new AbortController()
    fetch(url, {method:'HEAD', credentials:'same-origin', signal:controller.signal})
      .then(response => {
        if (response.ok) detect((response.headers.get('content-type') || '').split(';')[0])
      }).catch(() => {})
    return () => controller.abort()
  }, [url, file.type])
  const type = file.type || detected
  return <figure>
    {type.startsWith('image/') ? <img src={url} alt={file.name || '配图'} style={{maxWidth:'100%',maxHeight:180}} />
      : type.startsWith('video/') ? <video controls src={url} preload="metadata" style={{maxWidth:'100%',maxHeight:180}} />
      : <a href={url} target="_blank" rel="noreferrer">查看附件</a>}
    <figcaption>{index+1}. {file.name || id}</figcaption>
  </figure>
}

export function PublishForm({ base, artifact, revision, done, openAccounts, localDemo = false, initialSchedule }) {
  const channels = useResource(base + '/connections', revision)
  const [connection, pick] = React.useState(''),
    [time, plan] = React.useState(() => toLocalInput(initialSchedule)),
    [text, edit] = React.useState(artifact.body || artifact.title)
  const [ids, select] = React.useState([])
  const op = useOperation()
  const key = React.useRef({})
  const list = (channels.value?.items || []).filter((x) => x.active !== false && !x.needsAuthorization)
  const target = list.find(item => item.id === connection)
  const files = artifact.data?.attachments || []
  const selectedFiles = files.filter(file => ids.includes(file.id || file))
  async function submit() {
    if (!target) throw Error(tr('请选择已授权的发布目标'))
    const data = {
      connectionId: connection,
      artifactId: artifact.id,
      artifactVersion: artifact.version,
      text,
      attachmentIds: ids
    }
    if (time) {
      const date = new Date(time)
      if (!(date.getTime() > Date.now())) throw Error(tr('请选择未来的发布时间，或清空时间立即发布。'))
      data.scheduledAt = date.toISOString()
    }
    const signature = JSON.stringify(data)
    if (signature !== key.current.signature) key.current = { signature, id: crypto.randomUUID() }
    const delivery = await write(base + '/deliveries', 'POST', { ...data, requestId: key.current.id })
    done({ scheduledAt: data.scheduledAt || null, delivery })
  }
  return (
    <form
      className="tm-fields tm-publish"
      onSubmit={(e) => {
        e.preventDefault()
        op.run(submit)
      }}
    >
      <h3>{tr('确认发布内容')}</h3>
      {localDemo && <p role="note">{tr('本机演示可以保存发布任务。此启动方式不运行平台发送服务。')}</p>}
      <label>
        {tr('发布到')}
        <select aria-label={tr('发布到')} required value={connection} onChange={(e) => pick(e.target.value)}>
          <option value="">{tr('选择账号或频道')}</option>
          {list.map((c) => (
            <option key={c.id} value={c.id}>
              {c.platform === 'x' ? 'X' : 'Telegram'} · {c.label || c.targetId}
              {c.source === 'personal' && c.platform === 'x' ? '（个人应用额度）' : ''}
            </option>
          ))}
        </select>
      </label>
      {channels.error && <p role="alert">{channels.error}</p>}
      {channels.value && !list.length && <p>还没有可用的个人发布目标。
        <button className="md-btn" type="button" onClick={openAccounts}>前往账号与 API</button>
      </p>}
      <label>
        {tr('本次发送的文案')}
        <textarea rows={4} required={!ids.length} value={text} onChange={(e) => edit(e.target.value)} />
      </label>
      {files.length > 0 && <fieldset className="tm-publish-media">
        <legend>{tr('随帖发送的图片和视频')}</legend>
        {files.map((file) => {
          const id = file.id || file
          const unsupported = file.type && !/^(image|video)\//.test(file.type)
          return (
            <label key={id}>
              <input
                type="checkbox"
                disabled={Boolean(unsupported)}
                checked={ids.includes(id)}
                onChange={(e) => {
                  const chosen = new Set(ids)
                  if (e.target.checked) chosen.add(id)
                  else chosen.delete(id)
                  select(files.map(item => item.id || item).filter(item => chosen.has(item)))
                }}
              />
              <span>{file.name || id}{unsupported && ' · ' + tr('仅供参考，无法随帖发送')}</span>
            </label>
          )
        })}
        <p role="status">{ids.length
          ? tr('已选附件') + ' ' + ids.length + ' / ' + files.length + ' · ' + tr('仅发送勾选项，顺序见下方预览。')
          : tr('尚未选择附件。本次只发送文案。')}</p>
        {target?.platform === 'x' && <small>{tr('X 可选择最多四张普通图片，或单独选择一个视频或 GIF。')}</small>}
        {target?.platform === 'telegram' && <small>{tr('Telegram 支持图文或视频相册，GIF 需单独发送。')}</small>}
        {selectedFiles.length > 0 && <div className="tm-publish-previews" aria-label={tr('本次发送的媒体预览')}>
          {selectedFiles.map((file, i) => {
            const id = file.id || file
            return <PublishAttachment key={id} file={file} id={id} url={base + '/files/' + enc(id)} index={i} />
          })}
        </div>}
      </fieldset>}
      <label>
        {tr('定时发布（本机时间，留空立即发布）')}
        <input type="datetime-local" value={time} onChange={(e) => plan(e.target.value)} />
      </label>
      {op.error && <p role="alert">{op.error}</p>}
      <button className="tm-main md-btn is-primary" disabled={op.busy || !target || (!text.trim() && !ids.length)}>
        {tr(time ? '保存排期' : '立即发布')}
      </button>
    </form>
  )
}

export const deliveryStates = {
  preparing: '准备中',
  scheduled: '已排期',
  waiting_auth: '等待本人重新授权',
  sending: '发送中',
  published: '已发布',
  confirmed: '已确认',
  sent: '已发出',
  success: '已成功',
  failed: '失败',
  cancelled: '已取消',
  canceled: '已取消',
  unknown: '待核对',
  accepted: '已受理'
}
export function Operations({ base, me, team, people, revision, refresh, open, type, jumpToDay, openArtifacts,
  attention, setAttention, tell }) {
  const states = deliveryStates
  const zone = team.timezone || 'Asia/Shanghai'
  const schedule = type === 'deliveries'
  const today = day(Date.now(),zone)
  const [manualOpen,setManualOpen]=React.useState(false),[importOpen,setImportOpen]=React.useState(false)
  const [person, author] = React.useState(''),
    [platform, filter] = React.useState(''),
    [date, chooseDay] = React.useState(()=>schedule?'':new Date(Date.parse(today)-6*86400000).toISOString().slice(0,10)),
    [to, setTo] = React.useState(()=>schedule?'':today)
  const [month, setMonth] = React.useState(day(Date.now(), zone).slice(0, 7))
  const [target, setTarget] = React.useState(''),
    [when, setWhen] = React.useState(''),
    [receiptIds, enterIds] = React.useState({})
  const [metric, setMetric] = React.useState('views'),
    [count, setCount] = React.useState('')
  const [delivery, setDelivery] = React.useState('')
  const [confirmNotSent, setConfirmNotSent] = React.useState(null)
  const op = useOperation()
  const all = useResource(schedule||manualOpen||importOpen ? base + '/deliveries' + (attention ? '?attention=1' : '') : '', revision, schedule?12000:0)
  const params = new URLSearchParams()
  if (person) params.set('authorId', person)
  if (platform) params.set('platform', platform)
  if (date) params.set('from', date)
  if (to) params.set('to', to)
  if (!schedule) params.set('view','review')
  const report = useResource(!schedule ? base + '/metrics?' + params : '', revision, 30000)
  const records = (all.value?.items || []).filter(
    (d) =>
      attention || ((!person || d.ownerId === person || d.authorId === person) &&
      (!platform || d.platform === platform))
  )
  const rows = records.filter(
    (d) =>
      !schedule || attention ||
      (date ? day(d.scheduledAt, zone) === date : day(d.scheduledAt, zone).startsWith(month))
  )
  async function openArtifact(id, version) {
    const row = await request(base + '/artifacts/' + enc(id) + (version ? '/versions/' + enc(version) : ''))
    open({ type: 'artifacts', row, snapshot: Boolean(version) })
  }
  return (
    <section>
      {schedule && <p>{tr('查看团队安排的发布、平台返回的结果，以及需要处理的任务。')}</p>}
      {schedule && <button type="button" className="md-btn" aria-pressed={!!attention}
        onClick={() => setAttention(!attention)}>{tr(attention ? '返回团队投递' : '查看待处理投递')}</button>}
      {!attention && <div className="tm-filters">
        <label>
          {tr('负责人')}
          <select value={person} onChange={(e) => author(e.target.value)}>
            <option value="">{tr('全团队')}</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name || p.id}
              </option>
            ))}
          </select>
        </label>
        <label>
          {tr('平台')}
          <select value={platform} onChange={(e) => filter(e.target.value)}>
            <option value="">{tr('全部平台')}</option>
            <option value="x">X</option>
            <option value="telegram">Telegram</option>
          </select>
        </label>
        {schedule && (
          <label>
            {tr('月份')}
            <input
              type="month"
              value={month}
              onChange={(e) => {
                setMonth(e.target.value)
                chooseDay('')
              }}
            />
          </label>
        )}
        <label>
          {schedule ? '指定日期' : '起始日期'}
          <input type="date" value={date} onChange={(e) => chooseDay(e.target.value)} />
        </label>
        {!schedule && (
          <label>
            {tr('结束日期')}
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
        )}
      </div>}
      {op.error && <p role="alert">{op.error}</p>}
      {(all.error || report.error) && <p role="alert">{all.error || report.error}</p>}
      {schedule ? (
        <>
          <div className="tm-list">
            {rows.map((d) => (
              <article key={d.id}>
                <small>
                  {tr('计划发送')} · {day(d.scheduledAt, zone)}{' '}
                  {new Date(d.scheduledAt).toLocaleTimeString('zh-CN', { timeZone: zone })} ·{' '}
                  {d.platform} · {d.ownerId || d.authorId}
                </small>
                <strong>
                  {d.label || d.targetId || d.connectionId} · {tr(d.status === 'scheduled' && Date.parse(d.scheduledAt) <= Date.now()
                    ? '等待后台发送' : states[d.status] || d.status)}
                </strong>
                <p>{d.text || d.body || ''}</p>
                {d.status === 'sent' && <small>
                  {d.actualAt ? '平台发布时间 ' + new Date(d.actualAt).toLocaleString('zh-CN', { timeZone: zone }) : '已取得帖号，等待读取平台发布时间'}
                  {d.confirmedAt && ' · 服务确认 ' + new Date(d.confirmedAt).toLocaleString('zh-CN', { timeZone: zone })}
                </small>}
                {d.detail && <p>{d.detail}</p>}
                {d.receipt && (
                  <details>
                    <summary>{tr('平台回执')}</summary>
                    <pre>{JSON.stringify(d.receipt, null, 2)}</pre>
                  </details>
                )}
                <footer>
                  <button className="md-btn" onClick={() => op.run(() => openArtifact(d.artifactId, d.artifactVersion))}>
                    {tr('查看成品 v')}
                    {d.artifactVersion}
                  </button>
                  {d.status === 'sent' && d.ownerId === me.id && d.text?.trim() && !d.redacted && (
                    <PublishedStyleAction base={base} deliveryId={d.id} onSaved={refresh} />
                  )}
                  {(d.ownerId === me.id || d.authorId === me.id) && ['scheduled','waiting_auth'].includes(d.status) && (
                    <>
                      <button className="md-btn"
                        onClick={() => {
                          setTarget(d.id)
                          setWhen('')
                        }}
                      >
                        {tr('改期')}
                      </button>
                      <button className="md-btn"
                        disabled={op.busy}
                        onClick={() =>
                          op.run(async () => {
                            await write(base + '/deliveries/' + enc(d.id), 'PATCH', {
                              version: d.version,
                              cancel: true
                            })
                            refresh()
                          })
                        }
                      >
                        {tr('取消投递')}
                      </button>
                    </>
                  )}
                  {d.ownerId === me.id && d.status === 'failed' && (
                    <>
                      <button className="md-btn" disabled={op.busy} onClick={() => op.run(async () => {
                          await write(base + '/deliveries/' + enc(d.id), 'PATCH', {
                            version: d.version,
                            retry: true
                          })
                          tell('已提交立即发送')
                          refresh()
                        })}>{tr('立即发送')}</button>
                      <button className="md-btn" disabled={op.busy} onClick={() => {
                        setTarget(d.id)
                        setWhen('')
                      }}>{tr('重新排期')}</button>
                      <button className="md-btn" disabled={op.busy} onClick={() => op.run(async () => {
                        const {draft} = await write(base + '/deliveries/' + enc(d.id) + '/return-to-drafts', 'POST', {version:d.version})
                        tell('已跳过发送，内容已存入草稿')
                        refresh()
                        open({type:'drafts',row:draft})
                      })}>{tr('跳过并存入草稿')}</button>
                    </>
                  )}
                  {d.ownerId === me.id && d.status === 'unknown' && <button type="button" className="md-btn"
                    disabled={op.busy} onClick={() => setConfirmNotSent(d)}>{tr('确认未发布')}</button>}
                </footer>
                {d.ownerId === me.id && d.status === 'unknown' && (
                  <form
                    className="tm-tools"
                    onSubmit={(e) => {
                      e.preventDefault()
                      op.run(async () => {
                        await write(base + '/deliveries/' + enc(d.id) + '/reconcile', 'POST', {
                          postId: receiptIds[d.id] || ''
                        })
                        refresh()
                        enterIds(values => ({...values, [d.id]: ''}))
                      })
                    }}
                  >
                    <label>
                      {d.platform === 'telegram' && d.attachmentIds?.length > 1
                        ? tr('按附件顺序填写相册全部消息链接或编号，逗号分隔') : tr('填写平台帖子链接或编号')}
                      <input required value={receiptIds[d.id] || ''} onChange={(e) => {
                        const value = e.target.value
                        enterIds(values => ({...values, [d.id]: value}))
                      }} />
                    </label>
                    <button className="md-btn" disabled={op.busy}>{tr('核对线上结果')}</button>
                  </form>
                )}
                {target === d.id && (
                  <form
                    className="tm-tools"
                    onSubmit={(e) => {
                      e.preventDefault()
                      op.run(async () => {
                        await write(base + '/deliveries/' + enc(d.id), 'PATCH', {
                          version: d.version,
                          scheduledAt: new Date(when).toISOString(),
                          ...(d.status === 'failed' && {retry:true})
                        })
                        setTarget('')
                        if (d.status === 'failed') tell('已保存新的发送时间')
                        refresh()
                      })
                    }}
                  >
                    <input
                      type="datetime-local"
                      required
                      value={when}
                      onChange={(e) => setWhen(e.target.value)}
                    />
                    <button className="md-btn" disabled={op.busy}>{tr('保存新时间')}</button>
                  </form>
                )}
              </article>
            ))}
            {!all.value && !all.error && <p role="status">{tr('正在读取发布记录…')}</p>}
            {all.value && !rows.length && (attention ? <p>{tr('你没有待处理的投递。')}</p> : all.value.items.length ? <div className="tm-tile">
              <strong>{tr('当前筛选下没有发布记录')}</strong>
              <button type="button" className="md-btn" onClick={() => {
                author(''); filter(''); chooseDay(''); setMonth('')
              }}>{tr('清除筛选，查看全部记录')}</button>
            </div> : <div className="tm-tile">
              <strong>{tr('团队还没有发布记录')}</strong>
              <p>{tr('打开一篇成品，选择账号和发布时间。提交后，可以在这里跟踪结果。')}</p>
              <button type="button" className="md-btn" onClick={openArtifacts}>{tr('去成品选择作品')}</button>
            </div>)}
          </div>
          {confirmNotSent && <Dialog title={tr('确认平台没有发布这条帖子？')} onClose={() => {
            if (!op.busy) setConfirmNotSent(null)
          }}>
            <p>{tr('请先到目标账号或频道检查。确认后，这次投递会标为失败，你可以再决定如何处理。')}</p>
            {op.error && <p role="alert">{op.error}</p>}
            <div className="md-form-foot">
              <button type="button" className="md-btn" disabled={op.busy} onClick={() => setConfirmNotSent(null)}>{tr('取消')}</button>
              <button type="button" className="md-btn is-primary" disabled={op.busy} onClick={() => op.run(async () => {
                await write(base + '/deliveries/' + enc(confirmNotSent.id) + '/confirm-not-sent', 'POST',
                  {version:confirmNotSent.version,confirmed:true})
                setConfirmNotSent(null)
                refresh()
              })}>{tr('确认未发布')}</button>
            </div>
          </Dialog>}
        </>
      ) : (
        <>
          <Report
            open={open}
            filters={{ from: date, to, authorId: person, platform }}
            base={base}
            me={me}
            revision={revision}
            people={people}
            value={report.value}
            openArtifact={(id, version) => op.run(() => openArtifact(id, version))}
          />
          <details onToggle={e=>setManualOpen(e.currentTarget.open)}>
            <summary>{tr('手工补录观察')}</summary>
            <form
              className="tm-tools"
              onSubmit={(e) => {
                e.preventDefault()
                op.run(async () => {
                  await write(base + '/metrics', 'POST', {
                    deliveryId: delivery,
                    metric,
                    value: Number(count),
                    observedAt: new Date().toISOString()
                  })
                  refresh()
                  setCount('')
                })
              }}
            >
              <label>
                {tr('投递记录')}
                <select required value={delivery} onChange={(e) => setDelivery(e.target.value)}>
                  <option value="">{tr('选择本人投递')}</option>
                  {records
                    .filter((d) => d.status === 'sent' && (d.ownerId === me.id || d.authorId === me.id))
                    .map((d) => (
                      <option value={d.id} key={d.id}>
                        {d.label || d.targetId || d.platform} · {d.id}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                {tr('指标')}
                <input required value={metric} onChange={(e) => setMetric(e.target.value)} />
              </label>
              <label>
                {tr('当前累计')}
                <input
                  type="number"
                  min="0"
                  required
                  value={count}
                  onChange={(e) => setCount(e.target.value)}
                />
              </label>
              <button className="md-btn" disabled={op.busy}>{tr('保存读数')}</button>
            </form>
          </details>
          <ImportReadings
            base={base}
            onToggle={setImportOpen}
            revision={revision}
            refresh={refresh}
            deliveries={records.filter((r) => r.ownerId === me.id && r.status === 'sent')}
          />
        </>
      )}
    </section>
  )
}

export function Settings({ base, me, team, revision, refresh, people, undo, undoBusy, openHotQuery, openHotFeed, taskCardId }) {
  const appearance = useResource(base + '/preferences', revision)
  const delegation = useResource(base + '/delegation', revision)
  const [ticket, setTicket] = React.useState('')
  const op = useOperation()
  const mutate = (fn) =>
    op.run(async () => {
      await fn()
      refresh()
    })
  return (
    <section className="tm-settings">
      <HotDirectionSettings base={base} revision={revision} refresh={refresh} team={team} />
      {op.error && <p role="alert">{op.error}</p>}
      <div className="tm-tools">
        <label>
          {tr('外观')}
          <select
            value={appearance.value?.data?.theme || 'auto'}
            onChange={(e) => {
              const theme = e.target.value
              mutate(() => write(base + '/preferences', 'PUT', { data: { theme } }))
            }}
          >
            <option value="auto">{tr('跟随宿主')}</option>
            <option value="light">{tr('浅色')}</option>
            <option value="dark">{tr('深色')}</option>
          </select>
        </label>
      </div>
      {team.role === 'admin' && ['invite','desk'].includes(me.membership) && (
        <DeskMembers base={base} me={me} people={people} revision={revision} refresh={refresh} />
      )}
      {team.role === 'admin' && !['personal','invite','desk'].includes(me.membership) && (
        <>
          <h3>{tr('工作台角色')}</h3>
          <p>{tr('在 Work 组织空间邀请同事并授予插件访问权限。这里可以为已登记的同事设置工作台角色。')}</p>
          <div className="tm-list">
            {people.map((p) => (
              <article key={p.id}>
                <strong>{p.name || p.id}</strong>
                {p.active === false && <small>{tr('上次核验时没有 Work 授权')}</small>}
                {p.id === me.id || p.active === false ? (
                  <span>{tr(p.role === 'admin' ? '管理员' : '成员')}</span>
                ) : (
                  <label>
                    {tr('工作台角色')}
                    <select value={p.role} disabled={op.busy} onChange={(e) => {
                      const role = e.target.value
                      mutate(() => write(base + '/members/' + enc(p.id), 'PUT', { role }))
                    }}>
                      <option value="member">{tr('成员')}</option>
                      <option value="admin">{tr('管理员')}</option>
                    </select>
                  </label>
                )}
              </article>
            ))}
          </div>
        </>
      )}
      {team.role === 'admin' && <TeamHotFollows base={base} revision={revision} refresh={refresh}
        openQuery={openHotQuery} openFeed={openHotFeed} />}
      {!['personal','invite'].includes(me.membership) && <>
      {team.role === 'admin' && <WecomServerSettings base={base} />}
      <details>
        <summary>{tr('本人离线任务委托')}</summary>
        <p>
          {tr(delegation.value?.enabled
            ? '已授权后台在你退出 Work 后执行委托任务。'
            : '当前没有个人离线委托。')}
        </p>
        {delegation.error && <p role="alert">{delegation.error}</p>}
        {delegation.value?.canDelegateCurrent && (
          <div>
            <p>{tr('授权后，工作台可在你离线时按排期发布或同步企微灵感。你可以随时撤回，也可以在授权到期后重新授权。')}</p>
            <button className="md-btn" disabled={op.busy} onClick={() => mutate(() => write(base + '/delegation', 'POST', { useCurrent: true }))}>
              {tr('使用当前 Work 授权后台任务')}
            </button>
          </div>
        )}
        <details key={String(delegation.value?.canDelegateCurrent)} open={delegation.value?.canDelegateCurrent === false}>
          <summary>{tr('使用单独的委托凭据')}</summary>
          <form
            className="tm-tools"
            onSubmit={(e) => {
              e.preventDefault()
              mutate(async () => {
                await write(base + '/delegation', 'POST', { token: ticket.trim() })
                setTicket('')
              })
            }}
          >
            <label>
              {tr('专用于后台核验的本人 Work 令牌')}
              <input
                type="password"
                required
                autoComplete="off"
                value={ticket}
                onChange={(e) => setTicket(e.target.value)}
              />
            </label>
            <button className="md-btn" disabled={op.busy}>{tr('授权本人后台任务')}</button>
          </form>
        </details>
        {delegation.value?.enabled && (
          <button className="md-btn" disabled={op.busy} onClick={() => mutate(() => write(base + '/delegation', 'DELETE'))}>
            {tr('撤回离线委托')}
          </button>
        )}
      </details>
      <AccountTools base={base} revision={revision} refresh={refresh} />
      </>}
      <h3>{tr('我的操作记录')}</h3>
      <button className="md-btn" disabled={op.busy || undoBusy} onClick={undo}>
        {tr('撤销上一次操作')}
      </button>
      <CapabilitySettings base={base} team={team} revision={revision} refresh={refresh} />
      {team.role === 'admin' && <TeamTaskCards base={base} revision={revision} refresh={refresh} initialId={taskCardId} />}
      {team.role === 'admin' && <DailyMaintenance base={base} revision={revision} />}
      <ImageDiagnostic base={base} />
    </section>
  )
}
