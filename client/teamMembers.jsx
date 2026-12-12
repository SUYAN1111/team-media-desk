import React from 'react'
import { enc, useOperation, useResource, write } from './teamApi.js'
import { tr } from './teamLocale.js'

// L13: the desk admits members itself. Work only confirms who each person is.
export function DeskMembers({ base, me, people, revision, refresh }) {
  const invites = me.membership === 'invite'
  const [code, show] = React.useState('')
  const issue = member => op.run(async()=>{
    show('')
    show((await write(base+'/invites','POST',{member})).code)
  })
  const requests = useResource(invites ? '' : base + '/join-requests', revision, 30000)
  const op = useOperation()
  const [confirming, setConfirming] = React.useState('')
  const mutate = (fn) => op.run(async () => {
    await fn()
    setConfirming('')
    refresh()
  })
  const items = requests.value?.items || []
  const pending = items.filter(item => item.status === 'pending')
  const rejected = items.filter(item => item.status === 'rejected')
  const active = people.filter(p => p.active !== false)
  // A removed person who connects again is listed once, under the waiting requests.
  const removed = people.filter(p => p.active === false && !pending.some(r => r.id === p.id))
  const admit = (id) => mutate(() => write(base + '/members/' + enc(id) + '/admit', 'POST', {}))
  return (
    <>
      <h3>{tr('团队成员')}</h3>
      {invites ? <>
        <p>每个码限一人使用，24 小时内有效。请私下交给本人。为已有成员换发登录码可保留署名，兑换后旧设备下线。</p>
        <button className="md-btn is-primary" disabled={op.busy} onClick={()=>issue(null)}>生成新成员邀请码</button>
        {code && <label className="md-field">一次性码<input aria-label="一次性码" readOnly value={code} onFocus={e=>e.target.select()}/></label>}
      </> : <p>{tr('同事在插件里用自己的 Work 账号连接后，会出现在待批准列表。通过后才能使用；移出后立即失去访问，已有内容保留。')}</p>}
      {op.error && <p role="alert">{op.error}</p>}
      {requests.error && <p role="alert">{requests.error}</p>}
      {!invites && <><h4>{tr('待批准')}</h4>
      {pending.length === 0 ? <p>{tr('当前没有待批准的申请。')}</p> : (
        <div className="tm-list">
          {pending.map(p => (
            <article key={p.id}>
              <strong>{p.name || p.id}</strong>
              <small>{p.id}</small>
              <footer>
                <button className="md-btn is-primary" disabled={op.busy} onClick={() => admit(p.id)}>{tr('通过')}</button>
                <button className="md-btn" disabled={op.busy}
                  onClick={() => mutate(() => write(base + '/join-requests/' + enc(p.id) + '/reject', 'POST', {}))}>{tr('拒绝')}</button>
              </footer>
            </article>
          ))}
        </div>
      )}
      </>}
      <h4>{tr('当前成员')}</h4>
      <div className="tm-list">
        {active.map(p => (
          <article key={p.id}>
            <strong>{p.name || p.id}</strong>
            {invites && <button className="md-btn" disabled={op.busy} onClick={()=>issue(p.id)}>换发登录码</button>}
            {p.id === me.id ? (
              <span>{tr(p.role === 'admin' ? '管理员' : '成员')}</span>
            ) : (
              <footer>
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
                {confirming === p.id ? <>
                  <button className="md-btn is-danger" disabled={op.busy}
                    onClick={() => mutate(() => write(base + '/members/' + enc(p.id) + '/remove', 'POST', {}))}>{tr('确认移出')}</button>
                  <button className="md-btn" disabled={op.busy} onClick={() => setConfirming('')}>{tr('取消')}</button>
                </> : (
                  <button className="md-btn" disabled={op.busy} onClick={() => setConfirming(p.id)}>{tr('移出团队')}</button>
                )}
              </footer>
            )}
          </article>
        ))}
      </div>
      {(removed.length > 0 || rejected.length > 0) && (
        <details>
          <summary>{tr('已移出或未通过')}</summary>
          <div className="tm-list">
            {[...removed.map(p => ({ ...p, label: '已移出' })),
              ...rejected.filter(r => !removed.some(p => p.id === r.id)).map(r => ({ ...r, label: '未通过' }))].map(p => (
              <article key={p.id}>
                <strong>{p.name || p.id}</strong>
                <small>{tr(p.label)}</small>
                <footer>
                  <button className="md-btn" disabled={op.busy} onClick={() => admit(p.id)}>{tr('恢复为成员')}</button>
                </footer>
              </article>
            ))}
          </div>
        </details>
      )}
    </>
  )
}
