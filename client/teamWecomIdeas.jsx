import React from 'react'
import { observePageActivity } from './teamActivity.js'
import { lang } from './i18n.js'
import { enc, request, safeUrl, useOperation, useResource, write } from './teamApi.js'
import { tr } from './teamLocale.js'
import { Dialog, Icon } from './ui.jsx'

export function useWecomIdeaSync(active, base, refresh) {
  const started = React.useRef(0)
  React.useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    const endpoint = base + '/wecom-form'
    let checking = false, visible = false
    let retry
    function waitForCurrentSync() {
      clearTimeout(retry)
      if (visible) retry=setTimeout(syncMine,10000)
    }
    async function syncMine() {
      if (!visible || checking || Date.now() - started.current < 60000) return
      checking = true
      try {
        const status = await request(endpoint,{signal:controller.signal,headers:{'x-desk-refresh':'timer'}})
        if (controller.signal.aborted || !visible || !status.enabled || !status.linked) return
        if (status.running) { waitForCurrentSync(); return }
        await request(endpoint+'/sync',{method:'POST',json:{scope:'mine'},headers:{'x-desk-refresh':'timer'}})
        started.current = Date.now()
        if (!controller.signal.aborted) refresh()
      } catch (error) {
        if (!controller.signal.aborted && error.status === 409 && error.message.includes('正在同步')) waitForCurrentSync()
        // The form dialog reports connection errors and offers manual retry.
      } finally {
        checking = false
      }
    }
    const stop=observePageActivity(active=>{
      visible=active
      clearTimeout(retry)
      if (active) void syncMine()
    })
    return ()=>{
      controller.abort()
      clearTimeout(retry)
      stop()
    }
  }, [active, base, refresh])
}

function ConnectionForm({ config = {}, configured, busy, submit }) {
  const columns = [['title', '标题列', '标题'], ['body', '正文列', '灵感']]
  function send(event) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const { corpId, secret, docId, sheetId, formUrl } = Object.fromEntries(data)
    const fields = Object.fromEntries(columns.map(([key]) => [key, data.get(key).trim()]))
    submit(event.nativeEvent.submitter?.value === 'test',
      { corpId:corpId.trim(), secret, docId:docId.trim(), sheetId:sheetId.trim(), formUrl:formUrl.trim(), fields, enabled:data.has('enabled') },
      form.elements.secret)
  }
  return <details open={configured ? undefined : true}>
    <summary>{tr('收集表设置')}</summary>
    <form onSubmit={send}>
      <fieldset className="ti-wecom-fields" disabled={busy}>
        <label>{tr('成员填写链接')}<input type="url" name="formUrl" required defaultValue={config.formUrl} placeholder="https://…" /></label>
        <div className="ti-wecom-grid">
          <label>{tr('企业 ID')}<input name="corpId" required defaultValue={config.corpId} /></label>
          <label>{tr('应用 Secret')}<input name="secret" type="password" autoComplete="new-password" required={!configured}
            placeholder={configured ? tr('留空保留当前密钥') : undefined} /></label>
          <label>{tr('智能表格文档 ID')}<input name="docId" required defaultValue={config.docId} /></label>
          <label>{tr('数据表 ID')}<input name="sheetId" required defaultValue={config.sheetId} /></label>
        </div>
        <div>
          <p>{tr('填写收集结果表中的列名或字段 ID。')}</p>
          <div className="ti-wecom-grid">{columns.map(([key, label, fallback]) =>
            <label key={key}>{tr(label)}<input name={key} defaultValue={config.fields?.[key] ?? fallback} /></label>)}</div>
          <small>{tr('图片、附件和链接列会一并读取。')}</small>
        </div>
        <label><input type="checkbox" name="enabled" defaultChecked={config.enabled ?? true} />{tr('启用灵感同步')}</label>
        <footer>
          <button className="md-btn is-small" type="submit" value="test">{tr('测试连接')}</button>
          <button className="md-btn is-small is-primary" type="submit" value="save">{tr('保存收集表设置')}</button>
        </footer>
      </fieldset>
    </form>
  </details>
}

function MemberMappings({ people, mappings, busy, save }) {
  const members = people.filter(person => person.active !== false)
  const [chosen, choose] = React.useState('')
  const member = members.find(person => person.id === chosen) || members[0]
  const userid = mappings.find(mapping => mapping.memberId === member?.id)?.userid || ''
  if (!member) return null
  return <details>
    <summary>{tr('管理成员绑定')}</summary>
    <form onSubmit={event => {
      event.preventDefault()
      save({ memberId:member.id, userid:new FormData(event.currentTarget).get('userid').trim() })
    }}>
      <fieldset className="ti-wecom-fields" disabled={busy}>
        <div className="ti-wecom-grid">
          <label>{tr('工作台成员')}<select value={member.id} onChange={e => choose(e.target.value)}>
            {members.map(person => <option key={person.id} value={person.id}>{person.name || person.id}</option>)}
          </select></label>
          <label>{tr('企业微信 UserID')}<input key={JSON.stringify([member.id, userid])} name="userid" defaultValue={userid}
            placeholder={tr('企业通讯录中的账号')} /></label>
        </div>
        {userid && <small>{tr('清空 UserID 并保存可解除绑定。')}</small>}
        <footer><button className="md-btn is-small" type="submit">{tr('保存成员绑定')}</button></footer>
      </fieldset>
    </form>
  </details>
}

function syncTime(value, zone) {
  return new Date(value).toLocaleString(lang() === 'en' ? 'en-US' : 'zh-CN', {
    timeZone:zone, month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'
  })
}

const receiptLabels = { saved:'已存入灵感', pending_attachment:'附件待同步', pending:'待同步' }

function RecentSubmissions({ items, zone, busy, openIdea }) {
  if (!items?.length) return null
  return <section className="ti-wecom-recent">
    <h3>{tr('我的最近提交')}</h3>
    <ul>{items.map(item => <li key={item.recordId}>
      <div>
        {item.status === 'saved' && item.ideaId
          ? <button type="button" className="tm-link" disabled={busy} onClick={() => openIdea(item.ideaId)}>{item.title || item.recordId}</button>
          : <strong>{item.title || item.recordId}</strong>}
        <span>{tr(receiptLabels[item.status] || '待同步')}</span>
      </div>
      <small>{[
        item.updatedAt && syncTime(item.updatedAt, zone),
        item.attachmentCount > 0 && tr('附件') + ' × ' + item.attachmentCount,
        item.detail
      ].filter(Boolean).join(' · ')}</small>
    </li>)}</ul>
  </section>
}

export function WecomIdeaDialog({ base, team, people, revision, refresh, open, close }) {
  const endpoint = base + '/wecom-form'
  const [changed, reload] = React.useReducer(n => n + 1, 0)
  const state = useResource(endpoint, revision + ':' + changed, 15000)
  const op = useOperation()
  const [message, setMessage] = React.useState('')
  const [pair, setPair] = React.useState(null)
  const [pairUser, setPairUser] = React.useState('')
  const [confirmUnlink, setConfirmUnlink] = React.useState(false)
  const [manualCopy, setManualCopy] = React.useState('')
  const status = state.value
  const admin = team.role === 'admin'
  const zone = team.timezone || team.timeZone || 'Asia/Shanghai'
  const url = safeUrl(status?.formUrl)
  const last = status?.lastRun
  const claim = status?.pendingPair
  const code = !status?.linked && !claim && status?.pairExpiresAt === pair?.expiresAt && new Date(pair?.expiresAt) > new Date() ? pair.code : ''
  function run(action) {
    setMessage('')
    setManualCopy('')
    op.run(action)
  }
  function copy(value) {
    run(async () => {
      try {
        await navigator.clipboard.writeText(value)
        setMessage(tr('已复制'))
      } catch {
        setManualCopy(value)
      }
    })
  }
  function sync() {
    run(async () => {
      try { await write(endpoint + '/sync', 'POST', {}) }
      finally { refresh() }
    })
  }
  return <Dialog title={tr('企业微信记灵感')} className="tm-sheet ti-wecom-sheet" width={570} onClose={() => { if (!op.busy) close() }}>
    {status && <>
      {url && <div className="ti-wecom-actions">
        <a className="md-btn is-primary" href={url} target="_blank" rel="noopener noreferrer">
          <Icon name="upRight" size={15} />{tr('打开记灵感表单')}</a>
        <button className="md-btn" type="button" disabled={op.busy} onClick={() => copy(url)}>{tr('复制填写链接')}</button>
      </div>}
      {!status.configured && <p>{tr(admin ? '连接企业微信智能表格后，成员即可填写记灵感表单。' : '请联系团队管理员连接记灵感表单。')}</p>}
      {status.configured && <>
        <h3>{tr('我的企业微信')}</h3>
        {status.linked ? <div className="ti-wecom-actions">
          <span>{tr('已绑定')} · {status.userid}</span>
          <button type="button" className="md-btn is-small" disabled={op.busy} onClick={() => {
            if (!confirmUnlink) { setConfirmUnlink(true); return }
            run(async () => {
              await write(endpoint + '/pair','DELETE')
              setConfirmUnlink(false)
              setPair(null)
              reload()
            })
          }}>{tr(confirmUnlink ? '确认解除绑定' : '解除绑定')}</button>
          {confirmUnlink && <button type="button" className="md-btn is-small" disabled={op.busy}
            onClick={()=>setConfirmUnlink(false)}>{tr('取消')}</button>}
        </div> : claim ? <div className="ti-wecom-pair">
          <p>{tr('这次提交绑定码的企业微信账号')} <strong>{claim.userid}</strong></p>
          <p>{tr('请核对这是你自己的账号。确认后即可同步这位账号提交的灵感。')}</p>
          <div className="ti-wecom-actions">
            <button type="button" className="md-btn is-primary" disabled={op.busy || status.running || !status.enabled}
              onClick={() => run(async () => {
                await write(endpoint + '/pair/confirm','POST',{claimId:claim.id})
                setPair(null)
                reload()
                setMessage(tr('已绑定，点击「立即同步」存入灵感。'))
              })}>{tr('确认绑定这个账号')}</button>
            <button type="button" className="md-btn" disabled={op.busy} onClick={() => run(async () => {
              await write(endpoint + '/pair/pending','DELETE',{claimId:claim.id})
              setPair(null)
              reload()
            })}>{tr('取消，重新配对')}</button>
          </div>
        </div> : <>
          <p>{tr('首次使用时，先在表单中提交一次绑定码。')}</p>
          {code && <div className="ti-wecom-pair">
            <p>{tr('单独提交绑定码，把整行复制到表单正文。若标题必填，也填入同一个码。提交后点击「立即同步」。')}</p>
            <div className="ti-wecom-actions"><code>{code}</code>
              <button className="md-btn is-small" disabled={op.busy} onClick={() => copy(code)}>{tr('复制绑定码')}</button></div>
            <small>{tr('有效至')} {syncTime(pair.expiresAt, zone)}</small>
          </div>}
          {!code && status.pairExpiresAt && new Date(status.pairExpiresAt) > new Date() &&
            <p>{tr('绑定码已发放，提交后点击同步。')}</p>}
          <form className="ti-wecom-bind" onSubmit={event => {
            event.preventDefault()
            run(async () => {
              const userid = pairUser.trim()
              setPair(await write(endpoint + '/pair', 'POST', userid ? {userid} : {}))
              reload()
            })
          }}>
            <label>{tr('企业微信账号（通讯录 UserID，可选）')}
              <input autoComplete="off" maxLength={256} value={pairUser} onChange={event => setPairUser(event.target.value)} />
              <small>{tr('若表格只显示创建人姓名，请填写此账号。可在企微个人资料中查看或向管理员索取。')}</small>
            </label>
            <button type="submit" className="md-btn is-small" disabled={!status.enabled || op.busy}>
              {tr(code || status.pairExpiresAt ? '重新获取绑定码' : '获取绑定码')}</button>
          </form>
        </>}
        <h3>{tr(admin ? '团队同步' : '我的同步')}</h3>
        {!status.enabled && <p>{tr('管理员已暂停同步。')}</p>}
        {last?.at ? <>
          <p>{tr('最近同步')} <time dateTime={last.at}>{syncTime(last.at, zone)}</time></p>
          <p>{[
            [tr('已入库'), last.imported], [tr('已跳过'), last.skipped],
            ...(admin ? [[tr('待绑定'), last.unmapped]] : []), [tr('失败'), last.failed]
          ].filter(([, count]) => Number.isFinite(count)).map(([label,count]) => label + ' ' + count).join(' · ')}</p>
          {last.error && <p role="alert">{last.error}</p>}
        </> : <p>{tr('尚无同步记录。')}</p>}
        {last?.more && <p>{tr('还有表单记录待同步。')}</p>}
        <button className="md-btn is-small" disabled={op.busy || status.running || !status.enabled ||
          (!admin && !status.linked && !status.pairExpiresAt)}
          onClick={sync}><Icon name="refresh" size={14} />{tr(status.running ? '同步中…' : '立即同步')}</button>
        {status.enabled && status.linked && <p><small>{tr('在「设置」中授权本人后台任务，可自动同步表单。')}</small></p>}
        <RecentSubmissions items={status.recent} zone={zone} busy={op.busy} openIdea={id => run(async () => {
          const row = await request(base + '/ideas/' + enc(id))
          close()
          open({type:'ideas', row})
        })} />
      </>}
      {admin && <ConnectionForm key={JSON.stringify(status.config || {})} config={status.config || {}} configured={status.configured}
        busy={op.busy} submit={(test, values, secretField) => run(async () => {
          if (test) {
            await write(endpoint + '/test', 'POST', values)
            setMessage(tr('连接测试通过。'))
          } else {
            await write(endpoint + '/config', 'PUT', values)
            secretField.value = ''
            setMessage(tr('收集表设置已保存。'))
            reload()
          }
        })} />}
      {admin && status.configured && <MemberMappings people={people} mappings={status.mappings || []} busy={op.busy}
        save={values => run(async () => {
          await write(endpoint + '/mappings', 'PUT', values)
          setMessage(tr('成员绑定已更新。'))
          reload()
        })} />}
    </>}
    {!status && !state.error && <p>{tr('正在读取…')}</p>}
    {state.error && <p role="alert">{state.error} <button className="md-btn is-small" onClick={reload}>{tr('重试')}</button></p>}
    {op.error && <p role="alert">{op.error}</p>}
    {manualCopy && <label>{tr('选择并复制')}<input readOnly value={manualCopy} ref={input => input?.select()} /></label>}
    {message && <p role="status">{message}</p>}
  </Dialog>
}
