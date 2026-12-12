import React from 'react'
import { tr } from './teamLocale.js'
import { enc, request, safeUrl, useResource, useRetriedWrite } from './teamApi.js'
import { Dialog } from './ui.jsx'
import { PostReadingHistory, readingTime, readingValue } from './teamPostReadings.jsx'
import { PublishedStyleAction } from './teamPublishedStyle.jsx'

export function PostLinkDialog({ base, artifactId, revision, initialPost, finish, prompt = false, refresh }) {
  const endpoint = base + '/artifacts/' + enc(artifactId) + '/posts'
  const [updated, reload] = React.useReducer(n => n + 1, 0)
  const resource = useResource(endpoint, revision + '/' + updated)
  const [post, setPost] = React.useState(initialPost || null)
  const [form, setForm] = React.useState(() => fields(initialPost))
  const [saved, setSaved] = React.useState(false)
  const op = useRetriedWrite()
  const selectable = resource.value?.platforms.filter(item => item.active || item.id === post?.platform) || []
  function fields(entry) {
    return {platform:entry?.platform || '', platformName:entry?.customPlatform || '',
      url:entry?.url || '', publishedOn:entry?.publishedOn || ''}
  }
  function change(field, value) { setForm(previous => ({ ...previous, [field]:value })) }
  function select(entry) { setPost(entry); setForm(fields(entry)); op.clear() }
  function updatedPosts() { setSaved(true); reload(); refresh?.() }
  async function save() {
    const payload = {...form, publishedOn:form.publishedOn || resource.value.today}
    if (post) {
      const path=base + '/posts/' + enc(post.id)
      const update={...payload,version:post.version}
      try { await op.send(path,'PATCH',update) }
      catch (error) {
        if (error.code!=='POST_READINGS_RESET_REQUIRED') throw error
        if (!window.confirm(error.message)) return
        await op.send(path,'PATCH',{...update,confirmReset:true})
      }
    } else await op.send(endpoint,'POST',payload)
    updatedPosts()
    select(null)
  }
  const close = () => { if (!op.busy) op.run(finish) }
  return <Dialog title={tr('登记帖子链接')} onClose={close} className="tm-sheet">
    <div className="tm-fields">
      <label>{tr('平台')}<select aria-label={tr('平台')} value={form.platform} disabled={op.busy} onChange={e => change('platform',e.target.value)}>
        <option value="">{tr('请选择平台')}</option>
        {selectable.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      {form.platform === 'other' && <label>{tr('其他平台名称')}<input maxLength={100} value={form.platformName}
        disabled={op.busy} onChange={e => change('platformName',e.target.value)} /></label>}
      <label>{tr('帖子链接')}<input type="url" value={form.url} maxLength={4096} onChange={e => change('url',e.target.value)}
        disabled={op.busy} /></label>
      <label>{tr('发布日期')}<input type="date" value={form.publishedOn || resource.value?.today || ''} max={resource.value?.today}
        onChange={e => change('publishedOn',e.target.value)} disabled={op.busy} /></label>
      {saved && <p role="status">{tr('已保存发布登记')}</p>}
      {(op.error || resource.error) && <p role="alert">{op.error || resource.error}</p>}
      <div className="md-form-foot">
        <button className="md-btn" type="button" onClick={close} disabled={op.busy}>{prompt && !saved ? tr('稍后登记') : tr('完成登记')}</button>
        <button className="md-btn is-primary" type="button" onClick={() => op.run(save)}
          disabled={op.busy || !resource.value || !form.platform || !form.url.trim() ||
            form.platform === 'other' && !form.platformName.trim()}>{tr('保存发布登记')}</button>
      </div>
    </div>
    <div className="tm-list">{resource.value?.rows.filter(entry => entry.kind === 'post').map(entry => <div key={entry.id} className="tm-tools">
      <a href={safeUrl(entry.url)} target="_blank" rel="noreferrer">{entry.platformName} · {entry.publishedOn}</a>
      {entry.origin === 'legacy-link' && <small>{tr('旧登记，日期为成品修改日，可以修改')}</small>}
      <button className="md-btn is-small" type="button" disabled={op.busy} onClick={() => select(entry)}>{tr('编辑')}</button>
      <button className="md-btn is-small" type="button" disabled={op.busy} onClick={() => {
        if (!window.confirm('移除这条发布登记？')) return
        op.run(async () => {
          await op.send(base + '/posts/' + enc(entry.id) + '/remove', 'POST', {version:entry.version})
          updatedPosts()
          if (post?.id === entry.id) select(null)
        })
      }}>{tr('移除')}</button>
    </div>)}</div>
  </Dialog>
}

function ReadingDialog({ base, post, zone, close, refresh }) {
  const [values, setValues] = React.useState({})
  const op = useRetriedWrite()
  const metrics = post.metricOptions.filter(item => item.active)
  const readings = metrics.filter(item => values[item.id]?.trim())
    .map(item => ({metric:item.id, text:values[item.id].trim()}))
  return <Dialog title={tr('录读数')} onClose={() => { if (!op.busy) close() }}>
    <p>{post.title} · {post.platformName}</p>
    <div className="tm-fields">
      {metrics.map(metric => {
        const last = post.latest.find(item => item.metric === metric.id)
        return <label key={metric.id}>{metric.label}<input value={values[metric.id] || ''} inputMode="decimal"
          placeholder={tr('可以填 1.2万、3.4K')} disabled={op.busy}
          onChange={e => setValues(previous => ({...previous, [metric.id]:e.target.value}))} />
          {last && <small>上次 {readingValue(last)} · {readingTime(last.observedAt,zone)}</small>}
        </label>
      })}
      <p>{tr('只保存填写的指标，读取时间由系统记录。')}</p>
      {op.error && <p role="alert">{op.error}</p>}
      <button className="md-btn is-primary" type="button" disabled={op.busy || !readings.length} onClick={() => op.run(async () => {
        await op.send(base + '/posts/' + enc(post.id) + '/readings','POST',{readings})
        refresh()
        close()
      })}>{tr('保存读数')}</button>
    </div>
  </Dialog>
}

export function ArtifactPosts({ base, row, own, team, revision, refresh }) {
  const [readingPost, setReadingPost] = React.useState(null)
  const posts = useResource(base + '/artifacts/' + enc(row.id) + '/posts', revision)
  const items = posts.value?.rows.filter(item => item.kind === 'post') || []
  return <>
    {!!items.length && <fieldset>
      <legend>{tr('已登记的帖子')}</legend>
      {items.map(item => <div key={item.id} className="tm-tools">
        <a href={safeUrl(item.url)} target="_blank" rel="noreferrer">{item.platformName} · 打开帖子</a>
        {own && <button className="md-btn is-small" type="button" onClick={() => setReadingPost(item)}>{tr('更新数据')}</button>}
      </div>)}
    </fieldset>}
    {posts.error && <p role="alert">{posts.error}</p>}
    {readingPost && <ReadingDialog base={base} post={readingPost} zone={team.timezone || 'Asia/Shanghai'}
      close={() => setReadingPost(null)} refresh={refresh} />}
  </>
}

const headings = ['成品','平台','发布日期','登记人','最新读数','约数标记','录数时距发布天数','读数次数','最近更新时间','读数来源']

function MetricGroups({ groups, render }) {
  return groups.map(group => <div key={group.platformName}>
    <strong>{group.platformName}</strong>
    <ul>{group.items.map(render)}</ul>
  </div>)
}

export function PostCards({ cards, zone }) {
  return <div className="tm-list tm-grid">
    <article className="md-tile"><h2>{tr('帖子数')}</h2>{cards.counts.map(group =>
      <p key={group.platformName}>{group.platformName} · {group.count}</p>)}</article>
    <article className="md-tile"><h2>{tr('各平台读数合计')}</h2><MetricGroups groups={cards.totals} render={point =>
      <li key={point.metric}>{point.label} · {readingValue(point)} · 其中最旧的读数录于 {point.oldestOn}</li>} /></article>
    <article className="md-tile"><h2>{tr('期间变化')}</h2><MetricGroups groups={cards.changes} render={point =>
      <li key={point.metric}>{point.label}{point.value != null && ' · ' + readingValue(point)}
        {point.insufficient > 0 && ' · ' + point.insufficient + ' 帖只有一次读数，算不出变化'}</li>} /></article>
    <article className="md-tile"><h2>{tr('待更新数据')}</h2><p>{cards.stale.count} 条</p></article>
    <article className="md-tile"><h2>{tr('各平台读数最高的 3 篇')}</h2><MetricGroups groups={cards.top} render={point =>
      <li key={point.id}>{point.title} · {point.label} {readingValue(point)} · 发布后 {point.daysAtReading} 天 · {readingTime(point.observedAt,zone)}</li>} /></article>
  </div>
}

export function PostsPage({ base, people, team, revision, open, refresh, review = false, initialPostId }) {
  const [filters, setFilters] = React.useState({platform:'',owner:'',from:'',to:''})
  const [dialog, setDialog] = React.useState(null)
  const posts = useResource(base + '/posts?' + new URLSearchParams(filters), revision)
  const op = useRetriedWrite()
  const zone = team.timezone || 'Asia/Shanghai'
  const change = key => event => setFilters(previous => ({...previous, [key]:event.target.value}))
  const jumped = React.useRef(null)
  React.useEffect(() => {
    const post = posts.value?.rows.find(row => row.id === initialPostId)
    if (post && jumped.current !== initialPostId) {
      jumped.current = initialPostId
      setDialog({kind:review ? 'history' : 'read',post})
    } else if (!initialPostId) jumped.current = null
  }, [initialPostId, posts.value, review])
  async function frozen(post) {
    const row = await request(base + '/artifacts/' + enc(post.artifactId) + '/versions/' + post.artifactVersion)
    open({type:'artifacts', row, snapshot:true})
  }
  async function saveIdea(post) {
    const row = await op.send(base + '/posts/' + enc(post.id) + '/to-idea','POST',{})
    refresh()
    open({type:'ideas',row})
  }
  return <section aria-label={review ? '帖子表现' : tr('帖子')}>
    <div className="tm-filters">
      <label>{tr('平台')}<select aria-label={tr('平台')} value={filters.platform} onChange={change('platform')}>
        <option value="">{tr('全部平台')}</option>{posts.value?.platforms.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <label>{tr('登记人')}<select aria-label={tr('登记人')} value={filters.owner} onChange={change('owner')}>
        <option value="">{tr('全团队')}</option>{people.map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
      </select></label>
      <label>{tr('起始日')}<input type="date" max={filters.to || undefined} value={filters.from} onChange={change('from')} /></label>
      <label>{tr('结束日')}<input type="date" min={filters.from || undefined} value={filters.to} onChange={change('to')} /></label>
    </div>
    {(posts.error || op.error) && <p role="alert">{posts.error || op.error}</p>}
    {posts.value && <>
      <PostCards cards={posts.value.cards} zone={zone} />
      {!posts.value.rows.length && <p>{tr('这个范围还没有帖子。')}</p>}
      <div className="md-table-wrap tm-scroll"><table className="md-table is-plain">
        <thead><tr>{headings.map(heading => <th key={heading} scope="col">{heading}</th>)}</tr></thead>
        <tbody>{posts.value.rows.map(post => <tr key={post.key}>
          <td><button type="button" className="md-btn is-small" disabled={op.busy || !post.contentBound} onClick={() => op.run(() => frozen(post))}>
            {post.title} · v{post.artifactVersion}</button></td>
          <td>{post.platformName}</td><td>{post.publishedOn}{post.unknownTime && tr(' · 实际发布时间未知')}
            {post.origin === 'legacy-link' && <small>{tr(' · 旧登记，日期为成品修改日，可以修改')}</small>}</td>
          <td>{post.authorName}</td>
          <td>{post.latest.length ? post.latest.map(point => <div key={point.metric}>
            {point.label} · {readingValue(point)}
          </div>) : tr('未知')}</td>
          <td>{post.latest.length ? post.latest.some(point => point.approximate) ? tr('含约数') : tr('精确') : '—'}</td>
          <td>{post.daysAtReading ?? '—'}</td><td>{post.readingCount}</td><td>{readingTime(post.lastObservedAt, zone)}</td>
          <td><span>{post.kind === 'delivery' ? tr('旧 API · 只读') : tr('手动')}</span><div className="tm-tools">
            {safeUrl(post.url) && <a href={safeUrl(post.url)} target="_blank" rel="noreferrer">{tr('打开帖子')}</a>}
            <button type="button" className="md-btn is-small" onClick={() => setDialog({kind:'history',post})}>{tr('读数历史')}</button>
            {review && <button type="button" className="md-btn is-small" disabled={op.busy || !post.contentBound}
              onClick={() => op.run(() => saveIdea(post))}>先存为灵感</button>}
            {!review && post.own && <>
              <button type="button" className="md-btn is-small" onClick={() => setDialog({kind:'edit',post})}>{tr('编辑登记')}</button>
              <button type="button" className="md-btn is-small" onClick={() => setDialog({kind:'read',post})}>{tr('更新数据')}</button>
            </>}
            {!review && post.canLearnStyle &&
              <PublishedStyleAction base={base} deliveryId={post.originalId} onSaved={refresh} />}
          </div></td>
        </tr>)}</tbody>
      </table></div>
    </>}
    {dialog?.kind === 'edit' && <PostLinkDialog base={base} artifactId={dialog.post.artifactId} initialPost={dialog.post}
      revision={revision} finish={() => setDialog(null)} refresh={refresh} />}
    {dialog?.kind === 'read' && <ReadingDialog base={base} post={dialog.post} zone={zone} close={() => setDialog(null)} refresh={refresh} />}
    {dialog?.kind === 'history' && <PostReadingHistory base={base} post={dialog.post} revision={revision} zone={zone} close={() => setDialog(null)} />}
  </section>
}
