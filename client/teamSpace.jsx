import React from 'react'
import { rootPath, request, write, selectSpace, useOperation } from './teamApi.js'
import { Icon } from './ui.jsx'

export function SpaceGate({children, styles}) {
  const [space,set] = React.useState(null)
  const [joining,join] = React.useState(false)
  const [url,address] = React.useState('')
  const op = useOperation()
  const endpoint = rootPath+'/workspace'
  const change = (action,extra={}) => op.run(async()=>{
    const next = action ? await write(endpoint,'POST',{scope:space.scope,action,...extra}) : await request(endpoint)
    selectSpace(next.scope)
    address(next.url || '')
    join(false)
    set(next)
  })
  React.useEffect(()=>{ void change() },[])
  const control = {space,change,op}
  if (space && space.mode!=='choose' && !space.problem) return children(control)
  return <div className="md-root tm-desk tm-palette-fallback">
    {styles}
    <div className="md-ambient" aria-hidden="true"><i/><i/><i/></div>
    <main className="tm-welcome">
      <section className="tm-welcome-panel tm-entry">
        <Icon name="scatter" size={28}/>
        <h1>Team Media Desk</h1>
        {!space || space.problem ? <>
          <p>{space?.problem || (op.error?'暂时无法打开工作台':'正在读取工作空间…')}</p>
          <button className="md-btn" disabled={op.busy} onClick={()=>change()}>重试</button>
          {space && <button className="md-btn" onClick={()=>change('choose')}>返回选择</button>}
        </> : joining ? <form className="md-form" onSubmit={e=>{e.preventDefault();change('team',{url})}}>
          <label className="md-field">团队服务地址
            <input required type="url" placeholder="https://desk.example.org" value={url} onChange={e=>address(e.target.value.trim())}/>
          </label>
          <p>向管理员获取地址。只连接你信任的服务，个人稿件留在本机。</p>
          <button className="md-btn is-primary" disabled={op.busy}>检查并继续</button>
          <button className="md-btn" type="button" disabled={op.busy} onClick={()=>{op.clear();join(false)}}>返回</button>
        </form> : <>
          <p>把一条灵感写成稿件，跟踪发布后的表现。</p>
          <button className="tm-choice" aria-label="个人工作空间" disabled={op.busy} onClick={()=>change('personal')}>
            <b>个人工作空间</b><span>稿件和附件保存在本机，无需注册</span>
          </button>
          <button className="tm-choice" aria-label="加入团队" disabled={op.busy} onClick={()=>{op.clear();join(true)}}>
            <b>加入团队</b><span>连接团队服务，与同事共享素材和成品</span>
          </button>
          <p>联网获取热点或调用 AI 时，相应请求将发往外部服务。模型可能计费。</p>
        </>}
        {op.busy && <p role="status">正在准备，请稍候…</p>}
        {op.error && <p role="alert" className="tm-shell-error">{op.error}</p>}
      </section>
    </main>
  </div>
}

export function SpaceControls({control,inside}) {
  const [selected,select] = React.useState('')
  if (!control) return null
  const {space,op,change} = control
  return <>
    {space.mode==='personal' && <details>
      <summary>本机数据与备份</summary>
      <p style={{overflowWrap:'anywhere',userSelect:'text'}}>{space.directory}</p>
      <p>请先保存编辑。备份含附件和密钥，存入同级 backups 文件夹。恢复将保留原目录。</p>
      <button className="md-btn" disabled={op.busy} onClick={()=>change('backup')}>创建备份</button>
      <select aria-label="选择备份" value={selected} onChange={e=>select(e.target.value)}>
        <option value="">选择备份（{space.backups.length}）</option>
        {space.backups.map(id=><option key={id} value={id}>{new Date(Number(id.slice(0,13))).toLocaleString()}</option>)}
      </select>
      {selected && <button className="md-btn" disabled={op.busy} onClick={()=>change('restore',{id:selected})}>确认恢复所选备份</button>}
    </details>}
    {space.mode==='invite' && inside && <details><summary>当前团队服务</summary>
      <p>{space.url}</p>
      <button className="md-btn" disabled={op.busy} onClick={()=>change('logout')}>注销此设备（需新登录码）</button>
    </details>}
    <button className="md-btn" disabled={op.busy} onClick={()=>change('choose')}>切换工作空间</button>
    {op.busy && <p role="status">正在处理，请勿关闭宿主…</p>}
    {op.error && <p role="alert">{op.error} <button className="md-btn" disabled={op.busy} onClick={()=>change()}>刷新工作空间</button></p>}
  </>
}

export function JoinTeam({control,session}) {
  const {space,op,change} = control
  const [name,rename] = React.useState('')
  const [code,input] = React.useState('')
  return <form className="md-form" onSubmit={e=>{e.preventDefault();change('join',{name,code})}}>
    <p>{space.url}</p>
    {session.status!==401 || session.error!=='请先连接工作台' ? <p role="alert">{session.error}</p> : <p>首次加入请向管理员索取一次性邀请码。换设备请使用本人登录码。</p>}
    <label className="md-field">昵称<input required maxLength={48} value={name} onChange={e=>rename(e.target.value)}/></label>
    <label className="md-field">邀请码或登录码<input required type="password" autoComplete="off" value={code} onChange={e=>input(e.target.value.trim())}/></label>
    <button className="md-btn is-primary" disabled={op.busy}>进入团队</button>
    <button className="md-btn" type="button" disabled={op.busy} onClick={session.revalidate}>重新连接</button>
  </form>
}
