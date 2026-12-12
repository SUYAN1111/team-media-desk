import React from 'react'
import { IdeaWall, ScatterCanvas } from './canvas.jsx'
import { Stamp } from './stamps.jsx'
import { Icon, IconButton } from './ui.jsx'
import { relatedIdeas } from './related.js'
import { day, enc, request, safeUrl, uploadFile, useOperation, useResource, write } from './teamApi.js'
import { lang, t } from './i18n.js'
import { tr } from './teamLocale.js'

export function IdeaLineage({row,base,people,open}) {
  const [expanded,expand] = React.useState(false)
  const source = useResource(expanded ? base + '/ideas/' + enc(row.id) + '/lineage?version=' + row.version : '',0)
  const op = useOperation()
  const name = id => people?.find(person => person.id === id)?.name || id
  return <details onToggle={event => expand(event.currentTarget.open)}>
    <summary>{name(row.authorId)} · {tr('引自')}{name(row.data.origin.authorId)}</summary>
    {source.error || op.error ? <p role="alert">{source.error || op.error}</p>
      : !source.value ? <small>{tr('正在读取…')}</small> : <>
        <ol>{source.value.items.map(item => <li key={item.id}>
          <button className="md-btn" onClick={() => op.run(async () => {
            const parent = await request(base + '/ideas/' + enc(item.id) + '/versions/' + item.version)
            open({type:'ideas',row:parent,snapshot:true})
          })}>{name(item.authorId)} · {item.title} · v{item.version}</button>
          {item.original && <small> {tr('原始灵感')}</small>}
        </li>)}</ol>
        {!source.value.items.at(-1)?.original && <small>{tr('更早的来源版本不可用。')}</small>}
      </>}
  </details>
}

const kinds = [['all', '全部'], ['image', '图片'], ['video', '视频'], ['web', '网页'], ['quote', '金句'], ['note', '笔记']]

function cardFor(row, base, people) {
  const attachment = row.data?.attachments?.find(file => file?.id && /^(image|video)\//.test(file.type))
  const snapshot = row.data?.source
  const attachedMedia = attachment && { src: base + '/files/' + enc(attachment.id) }
  const cover = safeUrl(snapshot?.image)
  let kind = ['quote', 'web'].includes(row.kind) ? row.kind : 'note'
  if (cover) kind = 'web'
  if (attachment) kind = attachment.type.split('/')[0]
  return {
    ...row,
    row,
    kind,
    title: row.title || row.body || tr('未命名'),
    body: row.data?.summary || row.body,
    status: 'idea',
    url: safeUrl(snapshot?.url),
    media: attachedMedia || (cover ? { src: cover } : null),
    source: people.find(person => person.id === row.authorId)?.name || row.authorId
  }
}

function shiftDay(iso, offset) {
  const value = new Date(iso + 'T12:00:00Z')
  value.setUTCDate(value.getUTCDate() + offset)
  return value.toISOString().slice(0, 10)
}

function IdeaHero({ cards, owner, mine, zone, onQuickCapture, onOpen, onNew, related, clear, busy }) {
  const [text, setText] = React.useState('')
  const now = new Date()
  const today = day(now, zone)
  const days = React.useMemo(() => {
    const map = new Map()
    for (const card of cards) {
      const key = day(card.firstPublishedAt || card.createdAt, zone)
      if (!map.has(key)) map.set(key, [])
      map.get(key).push(card)
    }
    return map
  }, [cards, zone])
  let streak = 0
  let cursor = days.has(today) ? today : shiftDay(today, -1)
  while (days.has(cursor)) {
    streak++
    cursor = shiftDay(cursor, -1)
  }
  const recent = Array.from({length:7}, (_, i) => days.get(shiftDay(today, -i)) || []).flat()
  const thumb = list => {
    const src = list.find(card => card.media && card.kind !== 'video')?.media.src
    return src ? <img className="md-inline-pic" src={src} alt="" /> : <span className="md-inline-pic is-empty" />
  }
  const english = lang() === 'en'
  const [year, month, date] = today.split('-')
  const weekday = now.toLocaleDateString(english ? 'en-US' : 'zh-CN', { timeZone:zone, weekday:'short' })
  async function submit(event) {
    event.preventDefault()
    const value = text.trim()
    if (value && await onQuickCapture(value)) setText('')
  }
  return <section className="md-hero" onPointerDown={event => event.stopPropagation()}>
    <p className="md-hero-date">{year} · {t('{m} 月 {d} 日', {m:Number(month), d:Number(date), mon:now.toLocaleString('en-US', {timeZone:zone, month:'short'})})} · {weekday}</p>
    <h1 className="md-hero-line">
      {mine ? (english ? 'You have' : '你已收藏') : owner + (english ? ' has' : ' 已收藏')} {thumb(cards)} <b>{t('{n} 个灵感', {n:cards.length, s:cards.length === 1 ? '' : 's'})}</b>{english ? ',' : '，'}<br />
      {thumb(recent)} <b>{english ? recent.length + ' new' : recent.length + ' 条'}</b> {english ? 'in the last 7 days,' : '记于最近七天，'}<br />
      {english ? 'with a streak of' : '已经连续记录'} <b className="md-hero-streak">{t('{n} 天', {n:streak, s:streak === 1 ? '' : 's'})}</b>{t('。')}
    </h1>
    {mine && <form className="md-hero-input" onSubmit={submit}>
      <Icon name="spark" /><input aria-label={t('记下灵感')} placeholder={t('记下一个灵感，或贴一个链接')}
        value={text} disabled={busy} onChange={event => setText(event.target.value)} />
      <button className="md-send" aria-label={t('记下')} disabled={busy || !text.trim()}><Icon name="send" /></button>
    </form>}
    <div className="md-ministamps"><div className="md-ministamps-row">
      {Array.from({length:10}, (_, i) => shiftDay(today, i-9)).map(date => {
        const list = days.get(date)
        return <Stamp key={date} list={list} today={date === today && mine} label={date}
          onCapture={onNew} onOpen={() => onOpen(list.find(card => card.media && card.kind !== 'video') || list[0])} />
      })}
    </div></div>
    {related && <p className="md-hero-related"><span>{tr('相关灵感')} · {related.ids.length}</span>
      <button className="md-inline-link" onClick={clear}>{t('放回去')}</button></p>}
  </section>
}

export function IdeaControls({ scope, selectScope, people, me, board, setBoard, kind, setKind, filtersOpen, toggleFilters, onNew, onWecom }) {
  const createLabel = tr('新建') + tr('灵感')
  return <div className="md-dockbar ti-dock" role="toolbar" aria-label={t('灵感视图')}>
    <label className="ti-owner"><Icon name="user" size={15} />
      <select aria-label={tr('灵感板')} value={scope} onChange={e => selectScope(e.target.value)}>
        <option value="">{tr('总灵感')}</option><option value={me.id}>{tr('我的灵感')}</option>
        {people.filter(p => p.id !== me.id && p.active !== false).map(p => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
      </select>
    </label>
    {scope && <div className="md-seg" aria-label={t('展示方式')}>
      <IconButton icon="scatter" label={board ? t('散落') : tr('切到画布')} active={board} aria-pressed={board} onClick={() => setBoard(true)} />
      <IconButton icon="wall" label={board ? tr('切到规则排') : tr('规则排')} active={!board} aria-pressed={!board} onClick={() => setBoard(false)} />
    </div>}
    {board && <><span className="md-dockbar-sep" /><div className="md-chips">
      {kinds.map(([id,label]) => <button type="button" key={id} className={kind === id ? 'is-on' : ''} aria-pressed={kind === id}
        onClick={() => setKind(id)}>{t(label)}</button>)}
    </div></>}
    {!board && <IconButton icon="list" label={lang() === 'en' ? 'Filters' : '筛选'} aria-expanded={filtersOpen} active={filtersOpen} onClick={toggleFilters} />}
    <span className="md-dockbar-sep" />
    {onWecom && <button className="md-btn is-small ti-wecom-entry" type="button" aria-haspopup="dialog"
      title={tr('企业微信记灵感')} aria-label={tr('企业微信记灵感')} onClick={onWecom}>
      <Icon name="chat" size={15} /><span>{tr('企业微信记灵感')}</span>
    </button>}
    <button className="md-round is-primary" type="button" title={createLabel} aria-label={createLabel} onClick={onNew}><Icon name="plus" size={18} /></button>
  </div>
}

export function TeamIdeaCanvas({ rows, base, scope, me, people, team, detail, refresh, op, kind, onNew }) {
  const [query, setQuery] = React.useState('')
  const [capturedId, setCapturedId] = React.useState(null)
  const [confirmed, setConfirmed] = React.useState({})
  const mine = scope === me.id
  const cards = React.useMemo(() => rows.map(row => {
    const newer = confirmed[row.id]
    const current = newer?.version > row.pos.version ? {...row, pos:newer} : row
    return cardFor(current, base, people)
  }), [rows, base, people, confirmed])
  const ids = React.useMemo(() => relatedIdeas(rows.filter(row => row.id !== capturedId), query), [rows, query, capturedId])
  const related = React.useMemo(() => query.trim() ? { ids, newId:capturedId } : null, [ids, query, capturedId])
  const replay = React.useRef(null)
  const moving = React.useRef(new Set())
  const [problem, setProblem] = React.useState('')
  const openCard = (card, origin) => detail(card.row, origin)
  async function capture(value, files = []) {
    let saved = false
    await op.run(async () => {
      const attachments = []
      for (const file of files) {
        const ref = await uploadFile(base, file)
        attachments.push({ id:ref.id, type:ref.type || file.type, name:ref.name || file.name })
      }
      const url = safeUrl(value)
      const payload = {
        title: value ? Array.from(value).slice(0,60).join('') : files[0]?.name,
        body: value, kind: url ? 'web' : 'note',
        data: { attachments },
        ...(url && { url })
      }
      // Use verified file identities so an actual retry and a different drop are distinguishable.
      const fingerprint = JSON.stringify(payload)
      if (replay.current?.fingerprint !== fingerprint) replay.current = { fingerprint, key:crypto.randomUUID() }
      const created = await write(base + (url ? '/ideas/from-web' : '/ideas'), 'POST', payload, replay.current.key)
      replay.current = null
      saved = true
      if (value && !url && relatedIdeas(rows, value).length) {
        setCapturedId(created.id)
        setQuery(value)
      }
      refresh()
    })
    return saved
  }
  async function move(card, pos) {
    if (!mine || moving.current.has(card.id)) return
    moving.current.add(card.id)
    setProblem('')
    try {
      const saved = await write(base + '/ideas/' + enc(card.id) + '/position', 'PUT', { ...pos, version:card.row.pos.version })
      setConfirmed(previous => ({ ...previous, [card.id]:saved }))
    } catch (error) {
      setProblem(error.message)
    } finally {
      moving.current.delete(card.id)
      refresh()
    }
  }
  function search(value) {
    setCapturedId(null)
    setQuery(value)
  }
  return <>
    <ScatterCanvas items={cards} kind={kind} related={ids.length ? related : null} arrangeRelated={mine} onRelated={() => search('')}
      nodeClassName="tm-card" centerLabel={tr('回到起点')} followNewItems={mine && !query.trim()}
      onOpen={openCard} onMove={mine && !related ? move : null} onDropFiles={mine ? files => capture('', files) : null}
      hero={<IdeaHero cards={cards} owner={people.find(p => p.id === scope)?.name || scope}
        mine={mine} zone={team.timezone || team.timeZone || 'Asia/Shanghai'} onNew={onNew} onOpen={openCard}
        onQuickCapture={capture} related={related} clear={() => search('')} busy={op.busy} />} />
    <label className="ti-related"><Icon name="search" size={15} /><input aria-label={tr('相关灵感')}
      type="search" placeholder={tr('相关灵感')} value={query} onChange={e => search(e.target.value)} /></label>
    {problem && <p className="ti-problem" role="alert">{problem}</p>}
  </>
}

export function TeamIdeaWall({ rows, base, people, detail, metadata }) {
  const cards = React.useMemo(() => rows.map(row => cardFor(row, base, people)), [rows, base, people])
  return <IdeaWall items={cards} cardClassName="tm-tile" onOpen={(card, origin) => detail(card.row, origin)}
    metadata={card => <div className="ti-meta"><small>{metadata(card.row)}</small>
      {card.row.tags?.length > 0 && <small>{card.row.tags.join(' · ')}</small>}</div>} />
}
