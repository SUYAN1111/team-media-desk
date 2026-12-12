import { SpaceGate, SpaceControls, JoinTeam } from './teamSpace.jsx'
import { ExternalArtifactStudio } from './teamArtifactDelivery.jsx'
import { MakingStudio } from './teamMakingStudio.jsx'
import { Creation } from './teamCreation.jsx'
import { tr } from './teamLocale.js'
import React from 'react'
import { watchPageRefresh } from './teamActivity.js'
import { useLang, setLanguagePreference } from './i18n.js'
import { api, enc, host, request, useOperation, useResource, write, UploadProgress } from './teamApi.js'
import { Library, RecordEditor } from './teamLibrary.jsx'
import { Hotspots, Settings } from './teamOperations.jsx'
import { ReviewsPage } from './teamReviews.jsx'
import { TeamTodos } from './teamTodos.jsx'
import { PublishedCalendar } from './teamCalendar.jsx'
import { PostsPage } from './teamPosts.jsx'
import { Dashboard } from './teamDashboard.jsx'
import { PersonalNode } from './teamPersonalNode.jsx'
import { Dialog, Icon, IconButton } from './ui.jsx'
import deskStyles from './styles.css'
import css from './team.css'
import shellStyles from './teamShell.css'

const titles = {
  ideas: '灵感',
  hotspots: '热点',
  materials: '素材',
  create: '一键创作',
  styles: '风格',
  artifacts: '成品',
  calendar: '日历',
  deliveries: '帖子',
  dashboard: '数据台',
  insights: '复盘',
  settings: '设置'
}

setLanguagePreference('zh')

function DeskNavigation({ tab, navigate }) {
  const navRef = React.useRef(null)
  const language = useLang()
  const [edges, setEdges] = React.useState({ overflow:false, start:true, end:true })
  React.useLayoutEffect(() => {
    const nav = navRef.current
    const measure = () => {
      const overflow = nav.scrollWidth > nav.parentElement.clientWidth - 8 + 1
      const start = nav.scrollLeft < 2, end = nav.scrollLeft + nav.clientWidth >= nav.scrollWidth - 2
      setEdges(old => old.overflow === overflow && old.start === start && old.end === end ? old : { overflow, start, end })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(nav.parentElement)
    observer.observe(nav)
    nav.addEventListener('scroll', measure)
    return () => { observer.disconnect(); nav.removeEventListener('scroll', measure) }
  }, [language])
  React.useLayoutEffect(() => {
    const nav = navRef.current, item = nav.querySelector('[aria-current="page"]')
    if (!item) return
    const bounds = nav.getBoundingClientRect(), active = item.getBoundingClientRect()
    if (active.right > bounds.right) nav.scrollLeft += active.right - bounds.right
    else if (active.left < bounds.left) nav.scrollLeft -= bounds.left - active.left
  }, [tab, language, edges.overflow])
  const step = direction => navRef.current.scrollBy({ left: direction * navRef.current.clientWidth * .72 })
  return (
    <div className="md-nav tm-nav-wrap">
      {edges.overflow && <IconButton className="tm-nav-arrow" icon="chevL" label={tr('向前浏览导航')}
        disabled={edges.start} onClick={() => step(-1)} />}
      <nav className="tm-shell-nav" ref={navRef} aria-label={tr('工作台导航')}
        onWheel={event => {
          if (!event.ctrlKey && !event.metaKey && Math.abs(event.deltaY) > Math.abs(event.deltaX))
            event.currentTarget.scrollLeft += event.deltaY
        }}>
        {Object.entries(titles).map(([id, title]) => (
          <button key={id} type="button" className={tab === id ? 'is-on' : ''} aria-current={tab === id ? 'page' : undefined} onClick={() => navigate(id)}>
            {tr(title)}
          </button>
        ))}
      </nav>
      {edges.overflow && <IconButton className="tm-nav-arrow" icon="chevR" label={tr('向后浏览导航')}
        disabled={edges.end} onClick={() => step(1)} />}
    </div>
  )
}

export function TeamDesk(props) {
  const [generation, replaceDesk] = React.useReducer(n => n + 1, 0)
  const render = control => <TeamDeskSession key={generation+':'+(control?.space.scope||'')} {...props}
    control={control} replaceDesk={control?()=>control.change():replaceDesk} />
  if (props.localDemo) return render(null)
  return <SpaceGate styles={<><style>{deskStyles}</style><style>{css}</style><style>{shellStyles}</style></>}>{render}</SpaceGate>
}

function ServiceAddress({ replaceDesk }) {
  const config = useResource(host + '/service-address')
  const [input, setInput] = React.useState(null)
  const [saved, setSaved] = React.useState(false)
  const op = useOperation()
  function save(event) {
    event.preventDefault()
    setSaved(false)
    void op.run(async () => {
      const result = await write(host + '/service-address', 'POST', { url:input ?? config.value?.url })
      if (result.changed) return replaceDesk()
      setInput(result.url)
      setSaved(true)
    })
  }
  return <details>
    <summary>{tr('团队服务地址')}</summary>
    <form className="md-form" onSubmit={save}>
      <label className="md-field">
        <span>{tr('团队服务 HTTPS 地址')}</span>
        <input type="url" required spellCheck={false} autoComplete="off" placeholder="https://"
          value={input ?? config.value?.url ?? ''} onChange={event => { setInput(event.target.value); setSaved(false) }} />
      </label>
      <button className="md-btn" disabled={op.busy}>{tr('检查并保存')}</button>
      {(op.error || config.error) && <p role="alert" className="tm-shell-error">{op.error || config.error}</p>}
      {saved && <p role="status">{tr('地址已保存，团队服务可访问。')}</p>}
    </form>
  </details>
}

function TeamDeskSession({ ctx, control, localDemo = false, replaceDesk, initialTeam = '' }) {
  useLang()
  const [revision, setRevision] = React.useState(0)
  const [chosen, choose] = React.useState(initialTeam)
  const [token, setToken] = React.useState('')
  const root = React.useRef(null)
  const [width, setWidth] = React.useState(null)
  const [paletteFallback, setPaletteFallback] = React.useState(false)
  React.useLayoutEffect(() => {
    const element = root.current
    setPaletteFallback(!getComputedStyle(element.parentElement).getPropertyValue('--dsw-alias-bg-base').trim())
    const measure = () => setWidth(element.getBoundingClientRect().width)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const session = useResource(api + '/me', revision, 30000)
  const op = useOperation()
  const me = session.value
  const workMode = control?.space.mode === 'work'
  const workSignIn = useResource(workMode && !me && session.error ? host + '/work-signin' : '', revision)
  const teams = me?.teams || []
  const team = teams.find((t) => t.id === chosen) || teams[0]
  const narrow = width === null || width < 1020
  const serviceAddress = workMode && <ServiceAddress replaceDesk={replaceDesk} />
  const disconnect = () => op.run(async () => {
    await write(host + '/disconnect', 'POST', {})
    choose('')
    setRevision((r) => r + 1)
  })
  const connect = async (e) => {
    e.preventDefault()
    await op.run(async () => {
      await write(host + '/connect', 'POST', { token: token.trim() })
      setToken('')
      choose('')
      setRevision((r) => r + 1)
    })
  }
  const connectWork = () => op.run(async () => {
    await write(host + '/work-signin', 'POST', {})
    setToken('')
    choose('')
    setRevision(r => r + 1)
  })
  const ticketForm = (
    <form className="md-form" onSubmit={connect}>
      <label className="md-field">
        <span>{tr('访问票据')}</span>
        <input autoComplete="off" type="password" required value={token} onChange={e => setToken(e.target.value)} />
      </label>
      <button className="md-btn is-primary" disabled={op.busy}>{tr('连接')}</button>
    </form>
  )
  return (
    <div className={['md-root', 'tm-desk', !ctx?.slots && 'tm-standalone', paletteFallback && 'tm-palette-fallback', narrow && 'is-narrow', width < 780 && 'is-compact'].filter(Boolean).join(' ')} ref={root} aria-label={tr('团队社媒工作台')}>
      <style>{deskStyles}</style>
      <style>{css}</style>
      <style>{shellStyles}</style>
      <div className="md-ambient" aria-hidden="true"><i /><i /><i /></div>
      {me && team ? (
        <Workspace key={me.id + ':' + team.id} ctx={ctx} me={me} team={team} choose={choose}
          control={control} disconnect={disconnect} connectionOp={op} root={root} localDemo={localDemo} serviceAddress={serviceAddress} />
      ) : (
        <main className="tm-welcome">
          <section className="tm-welcome-panel">
            <Icon name="scatter" size={25} />
            <h1>{tr('团队社媒工作台')}</h1>
            {me ? <>
              <p>{tr(me.membership !== 'desk' ? '请联系 Work 组织管理员，确认你已加入组织并获准使用社媒工作台。'
                : me.joinRequests?.some(r => r.status === 'pending') ? '已提交加入申请，请等待团队管理员在「设置 → 团队成员」中通过。通过后刷新即可使用。'
                : me.joinRequests?.some(r => r.status === 'rejected') ? '管理员暂未通过你的加入申请。如有疑问，请联系团队管理员。'
                : '你还不是这个团队的成员。请联系团队管理员。')}</p>
              {me.membership === 'desk' && <button className="md-btn" onClick={() => setRevision(r => r + 1)} disabled={op.busy}>{tr('刷新')}</button>}
              <button className="md-btn" onClick={disconnect} disabled={op.busy}>{tr('断开连接')}</button>
            </> : session.error && control?.space.mode==='invite' ? <JoinTeam session={session} control={control}/> : session.error ? (
              <>
                <p>{session.error}</p>
                {workSignIn.value?.available ? <>
                  <button className="md-btn is-primary" disabled={op.busy} onClick={connectWork}>{tr('用当前 Work 账号连接')}</button>
                  <details><summary>{tr('使用已有访问票据')}</summary>{ticketForm}</details>
                </> : ticketForm}
                {workSignIn.error && <p role="alert" className="tm-shell-error">{workSignIn.error}</p>}
              </>
            ) : <p className="md-shimmer">{tr('正在读取团队…')}</p>}
            {serviceAddress}
            <SpaceControls control={control}/>
            {op.error && <p className="tm-shell-error" role="alert">{op.error}</p>}
          </section>
        </main>
      )}
    </div>
  )
}

function Workspace({ ctx, control, me, team, choose, disconnect, connectionOp, root, localDemo, serviceAddress }) {
  const [tab, setTab] = React.useState('ideas')
  const [hotView, setHotView] = React.useState({})
  const [revision, refresh] = React.useReducer((n) => n + 1, 0)
  const [target, setTarget] = React.useState(null)
  const [notice, tell] = React.useState('')
  const [ideaScope, setIdeaScope] = React.useState(me.id)
  const [ideaDate, setIdeaDate] = React.useState('')
  const [calendarSelection, setCalendarSelection] = React.useState({})
  const [pending, setPending] = React.useState(null)
  const op = useOperation()
  const base = api + '/teams/' + enc(team.id)
  React.useEffect(() => {
    void write(base + '/daily/run','POST',{},crypto.randomUUID()).catch(() => {})
  }, [base,me.id])
  const appearance = useResource(base + '/preferences', revision)
  const contextRef = React.useRef(null)
  React.useEffect(() => {
    const selection = ctx.get?.('uiWorkspace')?.selection
    const workspaces = ctx.get?.('workspaces')?.list
    if (!selection || !workspaces || target || pending) return
    const controller = new AbortController()
    let running = false
    async function readNavigation() {
      if (running || controller.signal.aborted || document.hidden) return
      const sessionId = selection.getSnapshot().sessionId
      const workspace = workspaces.getSnapshot().items.find(item => item.sessionIds.includes(sessionId))
      if (!sessionId || !workspace) return
      running = true
      try {
        const query = new URLSearchParams({ teamId: team.id, workspaceId: workspace.workspaceId, sessionId })
        const options = { signal: controller.signal }
        const result = await request(host + '/navigation?' + query, options)
        const next = result?.navigation
        const destination = next?.tab
        if (result?.teamId !== team.id || !next || !Object.hasOwn(titles, destination)) return
        const record = next.id && ['ideas', 'materials', 'styles', 'artifacts'].includes(next.tab)
          ? await request(base + '/' + next.tab + '/' + enc(next.id), options) : null
        const idea = next.creation?.ideaId
          ? await request(base + '/makings/ideas/' + enc(next.creation.ideaId) + '/prefill', options) : null
        if (controller.signal.aborted || sessionId !== selection.getSnapshot().sessionId) return
        setTab(destination)
        setHotView(destination === 'deliveries' && next.id ? {id:next.id} : {})
        if (record) setTarget({ type:next.tab, row:record })
        if (next.creation) setTarget({ type:'makings', entry:'ai', prefill:{
          ...idea, brief:next.creation.brief, format:next.creation.format
        } })
        refresh()
      } catch (error) {
        if (!controller.signal.aborted && error.status !== 401 && error.status !== 403) tell(error.message)
      } finally {
        running = false
      }
    }
    const stop=watchPageRefresh(readNavigation,10000)
    return ()=>{
      controller.abort()
      stop()
    }
  }, [ctx, team.id, base, target, pending])
  React.useEffect(() => {
    if (!notice || notice.startsWith('已导出到 ')) return
    const timer = setTimeout(() => tell(''), notice.length > 24 ? 6000 : 3200)
    return () => clearTimeout(timer)
  }, [notice])
  React.useEffect(() => {
    const dismiss = event => {
      if (contextRef.current?.open && !contextRef.current.contains(event.target)) contextRef.current.open = false
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [])
  React.useEffect(() => {
    const prefs = appearance.value?.data || {}
    const element = root.current
    if (element && ['light', 'dark'].includes(prefs.theme)) {
      element.dataset.appearance = prefs.theme
      element.style.colorScheme = prefs.theme
    }
    return () => {
      if (element) {
        delete element.dataset.appearance
        element.style.colorScheme = ''
      }
    }
  }, [appearance.value, root])
  const members = useResource(base + '/members', revision, 30000)
  const people = members.value?.items || [{ id: me.id }]
  function open(next) {
    if (!next) {
      setTarget(null)
      return
    }
    const focused = document.activeElement
    const trigger = next.trigger || target?.trigger || (root.current?.contains(focused) ? focused : null)
    const rect = trigger?.getBoundingClientRect()
    setTarget({ ...next, trigger, origin: next.origin || (rect ? { x:rect.x, y:rect.y, w:rect.width, h:rect.height } : null) })
  }
  const args = { me, team, base, revision, refresh, people, open, tell, op }
  function undo() {
    return op.run(async () => {
      tell('')
      await write(base + '/undo', 'POST', {})
      tell('已撤销本人最近一次可撤销操作')
      refresh()
    })
  }
  function undoShortcut(event) {
    if ((!event.ctrlKey && !event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'z') return
    const active = document.activeElement
    if (event.defaultPrevented || event.isComposing || target || pending || !event.currentTarget.contains(active)) return
    if (!active.checkVisibility() || active.isContentEditable || active.closest('input, textarea, select, [role="textbox"]')) return
    if ([...root.current.querySelectorAll('[role="dialog"], dialog[open]')].some(dialog => dialog.checkVisibility())) return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) void undo()
  }
  function navigate(to, hot = {}) {
    open(null)
    tell('')
    op.clear()
    setHotView(hot)
    setTab(to === 'drafts' ? 'create' : to)
  }
  function jumpToDay(date, author) {
    setIdeaDate(date)
    setIdeaScope(author || '')
    navigate('ideas')
  }
  async function discussDraft(draft) {
    const runtime = ctx.get?.('uiWorkspace')
    if (!control?.space.tools || !runtime?.connectWorkspace || !runtime.openSession) throw Error(tr('当前宿主未提供工作台工具或会话预填，请复制正文到对话中。'))
    const { items } = await request(host + '/workspaces')
    if (!items.length) throw Error(tr('请先在宿主中创建一个工作区。'))
    if (items.length === 1) return openWorkDraft(items[0].id, draft)
    setPending({ draft, items, workspaceId: items[0].id })
  }
  async function openWorkDraft(id, draft) {
    const runtime = ctx.get?.('uiWorkspace')
    const sessionId = await runtime.connectWorkspace(id)
    const bound = await write(host + '/assistant', 'POST', {
      teamId: team.id,
      workspaceId: id,
      sessionId,
      ...draft
    })
    const prompt =
      '请使用 ' +
      bound.tool +
      ' 处理团队工作台任务。上下文编号 ' +
      bound.contextId +
      '。' +
      (draft.selectedText
        ? '请帮我改写当前选段，并写回这篇工作稿。'
        : '请调用 read_draft 读取这篇工作稿，和我讨论如何改进。')
    runtime.openSession(sessionId)
    const binding = ctx.get?.('sessions')?.binding(sessionId)
    const input = ctx.get?.('conversation')?.input
    if (!binding || !input || input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'append' }) === 'blocked')
      throw Error(tr('这次会话暂时无法接收稿件，请复制正文或新建会话后重试。'))
    setPending(null)
    tell('已在对话中准备好这篇稿件')
  }
  return (
    <>
      <div className="md-main" tabIndex={-1} onKeyDown={undoShortcut}>
        <header className="md-topbar tm-shell-bar" data-window-drag="">
          <DeskNavigation tab={tab} navigate={navigate} />
          <div className="tm-shell-actions">
            <TeamTodos key={base + '/' + me.id} {...args} navigate={navigate} blocked={!!(target || pending)} />
            <IconButton icon="undo" label={tr('撤销上一步')} disabled={op.busy}
              aria-keyshortcuts="Control+Z Meta+Z" onClick={undo} />
            <details className="tm-context" ref={contextRef} onKeyDown={e => {
              if (e.key === 'Escape') {
                e.currentTarget.open = false
                e.currentTarget.querySelector('summary')?.focus()
              }
            }}>
              <summary title={tr('当前团队') + ' · ' + (team.name || team.id)} aria-label={tr('当前团队') + ' · ' + (team.name || team.id)}>
                <Icon name="user" /><span>{team.name || team.id}</span><Icon name="chevD" size={12} />
              </summary>
              <section className="tm-context-panel" aria-label={tr('当前团队')}>
                <b>{me.name || me.id}</b>
                {me.membership!=='personal' && <label className="md-field"><span>{tr('当前团队')}</span>
                  <select value={team.id} onChange={e => choose(e.target.value)}>
                    {me.teams.map(t => <option key={t.id} value={t.id}>{t.name || t.id}</option>)}
                  </select>
                </label>}
                <PersonalNode cache={control?.space.cache} ctx={ctx} team={team} userId={me.id} />
                {connectionOp.error && <p role="alert" className="tm-shell-error">{connectionOp.error}</p>}
                <SpaceControls control={control} inside/>
                {(!control || control.space.mode==='work') && <button className="md-btn is-small" disabled={connectionOp.busy} onClick={disconnect}>{tr('断开连接')}</button>}
              </section>
            </details>
          </div>
        </header>
        <main className="md-content" key={tab}>
          <div className={tab === 'ideas' ? 'tm-ideas-surface' : tab === 'calendar' ? 'tm-calendar-surface' : 'md-page tm-page-surface'}>
            <div className={['ideas','calendar'].includes(tab) ? 'tm-full-surface' : 'tm-page-body'}>
              {tab !== 'ideas' && tab !== 'calendar' && <header className="md-page-head"><h1>{tr(titles[tab])}</h1></header>}
              {tab === 'create' && <Creation {...args} />}
              {['ideas', 'materials', 'styles', 'artifacts'].includes(tab) && (
                <Library
                  key={tab}
                  {...args}
                  type={tab}
                  scope={ideaScope}
                  setScope={setIdeaScope}
                  initialDay={ideaDate}
                />
              )}
              {tab === 'hotspots' && <Hotspots {...args} {...hotView} />}
              {tab === 'calendar' && <PublishedCalendar {...args} initial={calendarSelection} jumpToDay={jumpToDay} manage={() => navigate('deliveries')} />}
              {tab === 'dashboard' && <Dashboard {...args} openDay={selection => { setCalendarSelection(selection); navigate('calendar') }} />}
              {tab === 'deliveries' && <PostsPage {...args} initialPostId={hotView.id} />}
              {tab === 'insights' && <ReviewsPage {...args} selection={hotView} navigate={navigate} />}
              {tab === 'settings' && <>{serviceAddress}<Settings {...args} undo={undo} undoBusy={op.busy} taskCardId={hotView.cardId}
                openHotQuery={initialQuery => navigate('hotspots', { initialQuery })}
                openHotFeed={() => navigate('hotspots', { initialFeed: true })} /></>}
            </div>
          </div>
        </main>
      </div>
      {target?.type === 'makings' && <MakingStudio key={target.row?.id || 'new'} {...args} target={target} close={() => open(null)} />}
      {target?.external && <ExternalArtifactStudio {...args} close={() => open(null)} />}
      {target && !target.external && target.type !== 'makings' && (
        <RecordEditor
          key={target.type + ':' + (target.row?.id || 'new') + (target.snapshot ? ':snapshot:' + target.row.version : target.type === 'artifacts' && target.row ? ':' + target.row.version : '')}
          {...args}
          target={target}
          defaultStyleId={appearance.value?.data?.styleId}
          defaultFormat={appearance.value?.data?.format}
          localDemo={localDemo}
          close={() => open(null)}
          assistant={discussDraft}
          navigate={navigate}
        />
      )}
      {pending && target && (
        <div className="tm-assistant-layer">
          <Dialog title={tr('在哪个工作区讨论？')} onClose={() => setPending(null)}>
            <label className="md-field"><span>{tr('工作区')}</span>
              <select value={pending.workspaceId} onChange={event => setPending({ ...pending, workspaceId: event.target.value })}>
                {pending.items.map(space => <option key={space.id} value={space.id}>{space.title}</option>)}
              </select>
            </label>
            {op.error && <p className="tm-shell-error" role="alert">{op.error}</p>}
            <div className="md-form-foot">
              <button className="md-btn" onClick={() => setPending(null)}>{tr('取消')}</button>
              <button type="button" className="md-btn is-primary" disabled={op.busy}
                onClick={() => op.run(() => openWorkDraft(pending.workspaceId, pending.draft))}>{tr('打开对话')}</button>
            </div>
          </Dialog>
        </div>
      )}
      <UploadProgress />
      {((!target && op.error) || notice) && <div className="tm-shell-notices">
        {!target && op.error && <p className="md-toast is-error" role="alert">{op.error}</p>}
        {notice && <div className="md-toast" role="status"><span>{tr(notice)}</span>
          {notice.startsWith('已导出到 ') && <button onClick={() => tell('')} aria-label={tr('关闭')}><Icon name="close" size={13} /></button>}
        </div>}
      </div>}
    </>
  )
}
