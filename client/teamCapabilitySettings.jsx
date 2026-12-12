import React from 'react'
import { limits } from '../src/capability-rules.js'
import { useResource, useRetriedWrite } from './teamApi.js'
import { tr } from './teamLocale.js'

const idPattern = '[a-z][a-z0-9-]{0,29}'
const configured = value => tr(value ? '已配置' : '未配置')

function SearchSettings({value,admin,save,busy}) {
  const [token,setToken]=React.useState('')
  const [tavily,setTavily]=React.useState('')
  const [quota,setQuota]=React.useState(value.searchUsage.limit)
  const updateTavily=next=>save('tavilyToken',{token:next},()=>setTavily(''))
  const updateToken=next=>save('githubToken',{token:next},()=>setToken(''))
  return <details>
    <summary>{tr("搜索")}</summary>
    <p>{tr("GitHub 令牌")} · {configured(value.githubToken.configured)}</p>
    <p>Tavily · {configured(value.tavilyConfigured)}</p>
    <p>{tr("本月团队 Tavily 已用")} {value.searchUsage.used} / {value.searchUsage.limit} {tr("次")}</p>
    {admin && <>
      <form className="tm-tools" onSubmit={event=>{event.preventDefault();updateToken(token.trim())}}>
        <label>{tr("新 GitHub 令牌")}<input type="password" autoComplete="off" maxLength={255} required
          value={token} onChange={event=>setToken(event.target.value)}/></label>
        <button className="md-btn" disabled={busy||!token.trim()}>{tr("保存 GitHub 令牌")}</button>
        {value.githubToken.configured && <button type="button" className="md-btn" disabled={busy}
          onClick={()=>updateToken('')}>{tr("清除 GitHub 令牌")}</button>}
      </form>
      <form className="tm-tools" onSubmit={event=>{event.preventDefault();updateTavily(tavily.trim())}}>
        <label>新 Tavily 密钥<input type="password" autoComplete="off" maxLength={255} required
          value={tavily} onChange={event=>setTavily(event.target.value)}/></label>
        <button className="md-btn" disabled={busy||!tavily.trim()}>保存 Tavily 密钥</button>
        {value.tavilyToken.configured && <button type="button" className="md-btn" disabled={busy}
          onClick={()=>updateTavily('')}>清除 Tavily 密钥</button>}
      </form>
      <form className="tm-tools" onSubmit={event=>{event.preventDefault();save('searchQuota',{tavilyMonthly:Number(quota)})}}>
        <label>{tr("Tavily 每月上限")}<input type="number" min={1} max={limits.tavilyMonthlyMax} step={1} required
          value={quota} onChange={event=>setQuota(event.target.value)}/></label>
        <button className="md-btn" disabled={busy}>{tr("保存搜索额度")}</button>
      </form>
    </>}
  </details>
}

function MemberFetchSettings({value,save,busy}) {
  return <details>
    <summary>{tr("成员宿主读原文")}</summary>
    <p>{tr("优先由触发者的宿主直连公网读取原文。节点不可用或读取失败时由服务器尝试，两端均失败时标为「原文未读取」。")}</p>
    <label><input type="checkbox" checked={value.memberFetch.enabled} disabled={busy||!value.memberFetchAvailable}
      onChange={event=>save('memberFetch',{enabled:event.target.checked,note:value.memberFetch.note})}/> {tr("启用成员宿主读原文")}</label>
    {!value.memberFetchAvailable && <p>{tr("成员端公网读取通过测试后可开启。")}</p>}
  </details>
}

const newMetric=()=>({id:'',label:'',active:true})

function PlatformSettings({value,save,busy}) {
  const [platforms,setPlatforms]=React.useState(value)
  function update(index,patch) {
    setPlatforms(items=>items.map((item,i)=>i===index?{...item,...patch}:item))
  }
  return <details>
    <summary>{tr("平台清单")}</summary>
    <form className="md-form" onSubmit={event=>{event.preventDefault();save('platforms',platforms)}}>
      <p>{tr("每个平台可启用 1 至 6 项指标。停用平台或指标后，已有读数仍可查看。")}</p>
      {platforms.map((platform,index)=>{
        const saved=value[index]
        function updateMetric(metricIndex,patch) {
          update(index,{metrics:platform.metrics.map((metric,i)=>i===metricIndex?{...metric,...patch}:metric)})
        }
        return <fieldset key={index} disabled={busy}>
          <legend>{saved?.name||tr('新平台')}</legend>
          <div className="tm-tools">
            <label>{tr("平台名称")}<input required maxLength={20} value={platform.name}
              onChange={event=>update(index,{name:event.target.value})}/></label>
            <label>{tr("平台标识")}<input required pattern={idPattern} value={platform.id} readOnly={Boolean(saved)}
              onChange={event=>update(index,{id:event.target.value})}/></label>
            <label><input type="checkbox" checked={platform.active}
              onChange={event=>update(index,{active:event.target.checked})}/> {tr("启用平台")}</label>
            <label><input type="checkbox" checked={platform.verified}
              onChange={event=>update(index,{verified:event.target.checked})}/> {tr("指标已实测")}</label>
            {!platform.verified && <small>{tr("指标待实测")}</small>}
            {!saved && <button type="button" className="md-btn" onClick={()=>setPlatforms(items=>items.filter((_,i)=>i!==index))}>{tr("移除未保存平台")}</button>}
          </div>
          {platform.metrics.map((metric,i)=><div className="tm-tools" key={i}>
            <label>{tr("指标名称")}<input required maxLength={20} value={metric.label} readOnly={platform.custom}
              onChange={event=>updateMetric(i,{label:event.target.value})}/></label>
            <label>{tr("指标标识")}<input required pattern={idPattern} value={metric.id} readOnly={Boolean(saved?.metrics[i])}
              onChange={event=>updateMetric(i,{id:event.target.value})}/></label>
            <label><input type="checkbox" checked={metric.active} disabled={platform.custom}
              onChange={event=>updateMetric(i,{active:event.target.checked})}/> {tr("启用指标")}</label>
            {!saved?.metrics[i] && platform.metrics.length>1 &&
              <button type="button" className="md-btn" onClick={()=>update(index,{metrics:platform.metrics.filter((_,j)=>i!==j)})}>{tr("移除未保存指标")}</button>}
          </div>)}
          {!platform.custom && <button type="button" className="md-btn" disabled={platform.metrics.length>=30}
            onClick={()=>update(index,{metrics:[...platform.metrics,newMetric()]})}>{tr("新增指标")}</button>}
        </fieldset>
      })}
      <div className="tm-tools">
        <button type="button" className="md-btn" disabled={busy||platforms.length>=30} onClick={()=>setPlatforms(items=>[
          ...items,{id:'',name:'',active:true,verified:false,metrics:[newMetric()]}
        ])}>{tr("新增平台")}</button>
        <button className="md-btn" disabled={busy}>{tr("保存平台清单")}</button>
      </div>
    </form>
  </details>
}

function SceneSettings({value,save,busy}) {
  const [scenes,setScenes]=React.useState(value.scenes.join('\n'))
  const [channels,setChannels]=React.useState(value.channels.join('\n'))
  const tags=text=>text.split('\n').map(line=>line.trim()).filter(Boolean)
  return <details>
    <summary>{tr("场景标签")}</summary>
    <form className="md-form" onSubmit={event=>{
      event.preventDefault()
      save('sceneTags',{scenes:tags(scenes),channels:tags(channels)})
    }}>
      <p>{tr("每行一个标签。")}</p>
      <label className="md-field">{tr("使用场景")}<textarea rows={5} value={scenes} onChange={event=>setScenes(event.target.value)}/></label>
      <label className="md-field">{tr("适用渠道")}<textarea rows={5} value={channels} onChange={event=>setChannels(event.target.value)}/></label>
      <button className="md-btn" disabled={busy}>{tr("保存场景标签")}</button>
    </form>
  </details>
}

export function CapabilitySettings({base,team,revision,refresh}) {
  const endpoint=base+'/settings/capability'
  const state=useResource(endpoint,revision)
  const write=useRetriedWrite()
  const [notice,setNotice]=React.useState('')
  const value=state.value
  const admin=team.role==='admin'
  function save(key,next,clear) {
    setNotice('')
    void write.run(async()=>{
      await write.send(endpoint+'/'+key,'PUT',{version:value.versions[key],value:next})
      clear?.()
      setNotice(tr('设置已保存'))
      refresh()
    })
  }
  return <>
    {value && <>
      <SearchSettings key={value.versions.searchQuota} value={value} admin={admin} save={save} busy={write.busy}/>
      {admin && <>
        <MemberFetchSettings value={value} save={save} busy={write.busy}/>
        <PlatformSettings key={value.versions.platforms} value={value.platforms} save={save} busy={write.busy}/>
        <SceneSettings key={value.versions.sceneTags} value={value.sceneTags} save={save} busy={write.busy}/>
      </>}
    </>}
    {(state.error||write.error) && <p role="alert">{state.error||write.error}</p>}
    {notice && <p role="status">{notice}</p>}
  </>
}
