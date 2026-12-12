import React from 'react'
import { tr } from './teamLocale.js'
import { useOperation, useResource, write } from './teamApi.js'

export function WecomServerSettings({base}) {
  const [expanded, setExpanded] = React.useState(false)
  const [version, reload] = React.useReducer(n => n+1,0)
  const path = base + '/wecom-form/server'
  const info = useResource(expanded ? path : null,version,30000)
  const [draft,setDraft] = React.useState(null)
  const op = useOperation()
  const address = draft ?? info.value?.address ?? ''
  function save(value) {
    op.run(async () => {
      await write(path,'PUT',{address:value})
      setDraft(null)
      reload()
    })
  }
  return <details onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>{tr('企微记灵感 · 同步服务器')}</summary>
    {expanded && <>
      <p aria-live="polite">{info.value ? tr(!info.value.address ? '使用本机同步' :
        info.value.online ? '服务器在线，可在电脑关机时同步' : '服务器暂时离线，可在工作台立即同步') : tr('正在读取…')}</p>
      <p>{tr('已有常开服务器时，先部署团队后台并连接同一份数据库和附件存储，再在这里连接。')}</p>
      <form className="tm-tools" onSubmit={event => {event.preventDefault(); save(address.trim())}}>
        <label>{tr('同步服务器地址')}<input type="url" placeholder="https://desk.example.com" value={address}
          onChange={e=>setDraft(e.target.value)} required /></label>
        <button className="md-btn" disabled={op.busy || !info.value || !address.trim()}>{tr('连接同步服务器')}</button>
        {info.value?.address && <button type="button" className="md-btn" disabled={op.busy} onClick={()=>save('')}>{tr('切回本机同步')}</button>}
      </form>
      {(op.error || info.error) && <p role="alert">{op.error || info.error}</p>}
    </>}
  </details>
}
