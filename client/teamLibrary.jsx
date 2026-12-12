import { tr } from './teamLocale.js'
import React from 'react'
import { StyleTools } from './teamExtras.jsx'
import { enc, day, safeUrl, useResource } from './teamApi.js'
import { IdeaControls, TeamIdeaCanvas, TeamIdeaWall } from './teamIdeas.jsx'
import ideaStyles from './teamIdeas.css'
import { recordKinds } from './teamEditor.jsx'
import { materialCategories, materialCategory } from '../src/material-library.js'
import { hash, styleIcon } from './util.js'
import { MaterialFlags } from './teamMaterialCard.jsx'
import { MaterialRankings } from './teamRankings.jsx'
import { Segmented } from './ui.jsx'
export { RecordEditor } from './teamEditor.jsx'

const dims = { tag: '标签', author: '作者', day: '日期', kind: '类型' }
const names = { ideas: '灵感', materials: '素材', styles: '风格', artifacts: '成品' }
const untitled = '未命名'
function MaterialImage({ row, base }) {
  const file = row.data?.attachments?.find(f => f?.type?.startsWith('image/'))
  const src = file ? base + '/files/' + enc(file.id) : safeUrl(row.data?.source?.image)
  const [failed, setFailed] = React.useState('')
  if (!src || failed === src) return null
  return <img src={src} className="tm-material-image" loading="lazy" referrerPolicy="no-referrer"
    alt={file ? file.name : '来源配图预览'} onError={() => setFailed(src)} />
}
export function Library({
  base,
  me,
  team,
  people,
  revision,
  refresh,
  open,
  type,
  scope,
  setScope,
  onWecom,
  initialDay,
  op
}) {
  const ideas = type === 'ideas'
  const materials = type === 'materials'
  const [materialView, setMaterialView] = React.useState('list')
  const [category, setCategory] = React.useState('')
  const [materialSort, setMaterialSort] = React.useState('uses')
  const [top, setTop] = React.useState('')
  const [canvas, setCanvas] = React.useState(ideas && scope === me.id && !initialDay)
  const [cardKind, setCardKind] = React.useState('all')
  const [filtersOpen, setFiltersOpen] = React.useState(true)
  const [author, setAuthor] = React.useState('')
  const [publication, setPublication] = React.useState('')
  const [platform, setPlatform] = React.useState('')
  const [q, setQ] = React.useState('')
  const [clock, setClock] = React.useState('published')
  const [order, setOrder] = React.useState('desc')
  const [from, setFrom] = React.useState(type === 'ideas' ? initialDay : '')
  const [to, setTo] = React.useState(type === 'ideas' ? initialDay : '')
  const [dim, setDim] = React.useState('')
  const [setAside, showSetAside] = React.useState(false)
  const [path, setPath] = React.useState([])
  const zone = team.timezone || team.timeZone || 'Asia/Shanghai'
  const currentScope = type === 'ideas' ? scope : author
  const board = Boolean(type === 'ideas' && canvas && currentScope)
  const params = new URLSearchParams({ clock, order, zone })
  if (materials) {
    params.set('library', '1')
    params.set('sort', top ? 'uses' : materialSort)
    if (category) params.set('category', category)
  }
  if (ideas && !currentScope) params.set('scope','team')
  // Removed ideas are listed only on one's own board; delisted materials and hidden artifacts for authors and admins.
  const asideLabel = materials ? '已下架' : type === 'artifacts' ? '已隐藏' : ideas && currentScope === me.id ? '已移除' : ''
  const showingAside = setAside && Boolean(asideLabel)
  if (showingAside) params.set('scope', materials ? 'archived' : type === 'artifacts' ? 'hidden' : 'archived')
  if (type === 'artifacts' && publication) params.set('publication', publication)
  if (type === 'artifacts' && platform) params.set('platform', platform)
  if (q) params.set('q', q)
  if (currentScope) params.set('authorId', currentScope)
  if (from) params.set('from', from)
  if (to) params.set('to', to)
  const url = board ? base + '/boards/' + enc(scope) : base + '/' + type + '?' + params
  const results = useResource(materials && materialView === 'top' ? '' : url, revision, 15000)
  let rows = results.value?.items || []
  function recordTime(row) {
    if (type !== 'ideas') return row.createdAt
    if (!currentScope && row.boardPublishedAt)
      return clock === 'modified' ? row.boardModifiedAt || row.boardPublishedAt : row.boardPublishedAt
    if (clock === 'modified' && row.modifiedAt) return row.modifiedAt
    return row.firstPublishedAt || row.createdAt
  }
  function dateLabel(row) {
    if (type !== 'ideas') return ''
    if (!currentScope && row.attributedTo && clock === 'published') return tr('改编公开')
    if (clock === 'published') return tr('首次公开')
    return tr(row.modifiedAt ? '最近修改' : '尚未修改 · 首次公开')
  }
  const keys = (row, key) => {
    if (key === 'tag') return row.tags?.length ? row.tags : ['未标标签']
    if (key === 'author') return [row.authorId]
    if (key === 'day') return [day(recordTime(row), zone)]
    return [(materials ? materialCategory(row.kind) : row.kind) || '未分类']
  }
  const pretty = (key, v) => {
    if (key === 'author') return people.find((p) => p.id === v)?.name || v
    if (key === 'kind') return tr(recordKinds[type].find(([id]) => id === v)?.[1] || v)
    return v
  }
  rows = rows.filter((row) => path.every(([key, v]) => keys(row, key).includes(v)))
  const groups = new Map()
  if (dim)
    for (const row of rows)
      for (const val of new Set(keys(row, dim))) groups.set(val, (groups.get(val) || 0) + 1)
  const selectScope = (value) => {
    type === 'ideas' ? setScope(value) : setAuthor(value)
    if (!value) setCanvas(false)
    setPath([])
    setCardKind('all')
  }
  const detail = (row, origin) => open({ type, row, origin })
  function clearMaterialFilters() {
    setAuthor('')
    setCategory('')
    setQ('')
    setFrom('')
    setTo('')
    setDim('')
    setPath([])
    setTop('')
    setMaterialSort('uses')
  }
  const selector = materials && me.membership!=='personal' && <Segmented label={tr('素材视图')} value={materialView} onChange={setMaterialView}
    options={[{value:'list',label:tr('列表')}, {value:'top',label:'Top'}]} />
  if (materials && materialView === 'top') return <>{selector}<MaterialRankings {...{base,people,open,revision,team}} /></>
  return (
    <section className={ideas ? 'md-home ti-home' : 'tm-library'}>
      {selector}
      {ideas && <><style>{ideaStyles}</style><IdeaControls scope={scope} selectScope={selectScope} people={people} me={me}
        board={board} setBoard={setCanvas} kind={cardKind} setKind={setCardKind} filtersOpen={filtersOpen}
        toggleFilters={() => setFiltersOpen(!filtersOpen)} onNew={() => open({type})} onWecom={onWecom} /></>}
      {!ideas && <div className="tm-tools">
        <button className="md-btn is-primary tm-main" onClick={() => open(type === 'artifacts' ? { type, external: true } : { type })}>
          {tr('＋ 新建')}
          {tr(names[type])}
        </button>
          {me.membership!=='personal' && <label>
            {tr('作者')}
            <select value={currentScope} onChange={(e) => selectScope(e.target.value)}>
              <option value="">{tr('全团队')}</option>
              <option value={me.id}>
                {tr('我的')}
                {tr(names[type])}
              </option>
              {people
                .filter((p) => p.id !== me.id && p.active !== false)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name || p.id}
                  </option>
                ))}
            </select>
          </label>}
      </div>}
      <div className={ideas && !board ? 'md-wall-scroll ti-rules' : undefined}>
      {!board && (!ideas || filtersOpen) && (
        <div className="tm-filters">
          {materials && <>
            <label>{tr('分类')}
              <select value={category} onChange={e => { setCategory(e.target.value); setPath([]) }}>
                <option value="">{tr('全部素材')}</option>
                {materialCategories.map(([id,label]) => <option key={id} value={id}>{tr(label)}</option>)}
              </select>
            </label>
            <label>{tr('排序')}
              <select value={top ? 'uses' : materialSort} onChange={e => { setMaterialSort(e.target.value); setTop('') }}>
                <option value="uses">{tr('按工作稿引用量')}</option>
                <option value="time">{tr('按添加时间')}</option>
              </select>
            </label>
            {me.membership!=='personal' && <label>{tr('榜单')}
              <select value={top} onChange={e => setTop(e.target.value)}>
                <option value="">{tr('全部记录')}</option>
                <option value="3">Top 3</option>
                <option value="10">Top 10</option>
              </select>
            </label>}
          </>}
          {type === 'artifacts' && (
            <>
              <label>
                {tr('发布情况')}
                <select
                  aria-label={tr('发布情况')}
                  value={publication}
                  onChange={(e) => setPublication(e.target.value)}
                >
                  {[
                    ['', '全部'],
                    ['sent', '已发布'],
                    ['pending', '待发送'],
                    ['failed', '失败'],
                    ['unknown', '待核对'],
                    ['not_sent', '尚无成功回执']
                  ].map(([v, label]) => (
                    <option key={v} value={v}>
                      {tr(label)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {tr('平台')}
                <select
                  aria-label={tr('发布平台')}
                  value={platform}
                  onChange={(e) => setPlatform(e.target.value)}
                >
                  <option value="">{tr('全部平台')}</option>
                  <option value="x">X</option>
                  <option value="telegram">Telegram</option>
                </select>
              </label>
            </>
          )}
          <label>
            {tr('搜索')}
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={tr('标题、正文或标签')}
            />
          </label>
          {type === 'ideas' && (
            <label>
              {tr('日期依据')}
              <select value={clock} onChange={(e) => setClock(e.target.value)}>
                <option value="published">{tr('首次公开')}</option>
                <option value="modified">{tr('最近修改')}</option>
              </select>
            </label>
          )}
          <label>
            {tr('起始日')}
            <input
              type="date"
              value={from}
              max={to || undefined}
              onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label>
            {tr('结束日')}
            <input
              type="date"
              value={to}
              min={from || undefined}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
          <button className="md-btn is-small" disabled={!from} onClick={() => setTo(from)}>
            {tr('仅起始日')}
          </button>
          {!materials && <label>
            {tr('时间顺序')}
            <select value={order} onChange={(e) => setOrder(e.target.value)}>
              <option value="desc">{tr('从新到旧')}</option>
              <option value="asc">{tr('从旧到新')}</option>
            </select>
          </label>}
          {asideLabel && <label>
            {tr('显示')}
            <select aria-label={tr('显示')} value={showingAside ? 'aside' : ''} onChange={(e) => { showSetAside(e.target.value === 'aside'); setPath([]) }}>
              <option value="">{tr('正常')}</option>
              <option value="aside">{tr(asideLabel)}</option>
            </select>
          </label>}
          <label>
            {tr('分组')}
            <select aria-label={tr('分组')} value={dim} onChange={(e) => setDim(e.target.value)}>
              <option value="">{tr('全部记录')}</option>
              {Object.entries(dims)
                .filter(([k]) => !path.some(([selected]) => selected === k))
                .map(([k, v]) => (
                  <option value={k} key={k}>
                    {tr(v)}
                  </option>
                ))}
            </select>
          </label>
        </div>
      )}
      {!board && path.length > 0 && (
        <div className="tm-tools">
          <button className="md-btn is-small" onClick={() => setPath([])}>{tr('全部')}</button>
          {path.map(([key, v], i) => (
            <button className="md-btn is-small" key={key} onClick={() => setPath(path.slice(0, i + 1))}>
              {tr(dims[key])} · {pretty(key, v)}
            </button>
          ))}
          <button className="md-btn is-small" onClick={() => setPath(path.slice(0, -1))}>{tr('返回上一级')}</button>
        </div>
      )}
      {type === 'styles' && <StyleTools base={base} revision={revision} refresh={refresh} open={open} />}
      {results.error ? (
        <p role="alert">{results.error}</p>
      ) : !results.value ? (
        <p>{tr('正在读取…')}</p>
      ) : board ? (
        <TeamIdeaCanvas key={scope} rows={results.value.items} base={base} scope={scope} me={me} people={people}
          team={team} detail={detail} refresh={refresh} op={op} kind={cardKind} onNew={() => open({type})} />
      ) : dim ? (
        <div className="tm-grid">
          {[...groups]
            .sort(([a], [b]) =>
              order === 'desc' && dim === 'day' ? String(b).localeCompare(a) : String(a).localeCompare(b)
            )
            .map(([v, n]) => (
              <button
                className="tm-tile"
                key={v}
                onClick={() => {
                  setPath([...path, [dim, v]])
                  setDim('')
                }}
              >
                <strong>{pretty(dim, v)}</strong>
                <small>{n} 项</small>
              </button>
            ))}
          {!groups.size && <p>{tr('没有符合条件的记录。')}</p>}
        </div>
      ) : ideas ? (
        rows.length ? <TeamIdeaWall rows={rows} base={base} people={people} detail={detail}
          metadata={row => pretty('author', row.authorId) +
            (row.attributedTo ? ' · ' + tr('引自') + pretty('author',row.attributedTo) : '') +
            ' · ' + dateLabel(row) + ' ' + day(recordTime(row), zone)} />
          : <p className="md-muted">{tr('没有符合条件的')}{tr('灵感')}。</p>
      ) : (
        <div className={type === 'styles' ? 'md-style-grid tm-grid' : 'tm-grid'}>
          {(materials && top ? rows.slice(0, Number(top)) : rows).map((row) => type === 'styles' ? (
            <article className="md-style tm-tile" key={row.id} onClick={() => detail(row)}>
              <header>
                <span className={`md-style-icon tone-${hash(row.id) % 6}`} aria-hidden="true">{styleIcon(row.data)}</span>
                <div><button className="tm-link"><strong>{row.title || untitled}</strong></button>
                  <small>{pretty('author', row.authorId)} · {day(recordTime(row), zone)}</small></div>
              </header>
              {(row.data?.summary || row.body) && <p className="md-style-summary">{row.data?.summary || row.body}</p>}
              {row.data?.samples?.[0] && <blockquote>{row.data.samples[0]}</blockquote>}
              {row.tags?.length > 0 && <div className="md-style-words">{row.tags.map(tag => <span key={tag}>{tag}</span>)}</div>}
            </article>
          ) : (
            <button className="tm-tile" key={row.id} onClick={() => detail(row)}>
              {materials && materialCategory(row.kind) === 'file' && <MaterialImage row={row} base={base} />}
              <small>
                {materials && pretty('kind', materialCategory(row.kind)) + ' · '}
                {pretty('author', row.authorId)} · {dateLabel(row)} {day(recordTime(row), zone)}
              </small>
              <strong>{row.title || untitled}</strong>
              {materials && <MaterialFlags state={row.state} flags={row.flags}/>}
              {type === 'artifacts' && row.data?.making &&
                <small>{tr(row.data.making.returned ? '已有最终作品' : '尚未回传')}</small>}
              <span>{row.data?.summary || row.data?.plugin?.purpose || row.body}</span>
              <small>{(row.tags || []).join(' · ')}</small>
              {materials && <small>{row.materialUses == null ? tr('引用量暂不可用') :
                row.materialUses + ' ' + tr('次工作稿引用')}</small>}
            </button>
          ))}
          {!rows.length && (
            <p>
              {tr('没有符合条件的')}
              {tr(names[type])}。
              {materials && <button className="md-btn is-small" onClick={clearMaterialFilters}>{tr('清除筛选')}</button>}
            </p>
          )}
        </div>
      )}
      </div>
    </section>
  )
}
