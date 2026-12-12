import React from 'react'
import { makingFormats, makingInputGroups, makingNeedFields } from '../src/making-formats.js'
import { allowedUsages, needsPackage, productFormats, usageLabels } from '../src/capability-rules.js'
import { materialCategories, materialCategory } from '../src/material-library.js'
import { enc, request, uploadFile, useLongOperation, useOperation, useResource, write } from './teamApi.js'
import { tr } from './teamLocale.js'
import { downloadMakingPackage, MakingLinkPrompt } from './teamMakingActions.jsx'
import { initialPlan, MakingPlanFields } from './teamMakingPlan.jsx'
import editorStyles from './teamEditor.css'

const payloadMaterials=items=>items.map(({id,version,usage})=>({id,version,usage}))
const referencedFileIds=files=>files.map(file=>file.id)
const externalNotice='这条素材需要在外部工具使用，结果将生成接管包'

function Materials({base,people,revision,format,entry,selected,setSelected,recommendation,disabled}) {
  const [all,setAll]=React.useState(entry==='blank')
  const [category,setCategory]=React.useState('')
  const [author,setAuthor]=React.useState('')
  const [sort,setSort]=React.useState('uses')
  const [q,setQ]=React.useState('')
  const params=new URLSearchParams({library:'1',sort,...(q&&{q}),...(category&&{category}),...(author&&{authorId:author})})
  const library=useResource(all?base+'/materials?'+params:'',revision)
  const candidates=new Map(recommendation?.candidates?.map(item=>[item.id,item])??[])
  const manual=library.value?.items?.filter(row=>row.state!=='draft').map(row=>{
    const kind=materialCategory(row.kind)
    return {...row,kind,usages:allowedUsages(kind,row.data.attachments??[]),external:needsPackage(format,[{...row,kind}]).length>0}
  })??[]
  const rows=new Map([...candidates,...manual.map(row=>[row.id,row])])
  function toggle(row,usage) {
    setSelected(items=>items.some(item=>item.id===row.id)?items.filter(item=>item.id!==row.id):
      [...items,{id:row.id,version:row.version,title:row.title,usage:usage??row.usages[0],external:row.external,usages:row.usages}])
  }
  function choice(row,reason,role) {
    if (!row?.usages.length) return null
    return <label key={row.id}>
      <input type="checkbox" disabled={disabled} checked={selected.some(item=>item.id===row.id)}
        onChange={()=>toggle(row,role)}/> {row.title} · v{row.version}
      {row.authorId && <small>{people.find(person=>person.id===row.authorId)?.name||row.authorId}</small>}
      {reason && <small>{reason}</small>}
      {entry==='ai' && row.external && <small>{externalNotice}</small>}
    </label>
  }
  return <fieldset className="tm-material-picker">
    <legend>{tr("本次选材")}</legend>
    {entry==='ai' && recommendation && <>
      {recommendation.message && <p role="status">{recommendation.message}</p>}
      <div className="tm-material-options">
        {recommendation.items.map(item=>choice(candidates.get(item.id),item.reason,item.role))}
        {recommendation.degraded && [...candidates.values()].map(row=>choice(row))}
      </div>
      {!recommendation.degraded && !recommendation.items.length && <p>{tr("这次没有推荐，可以手工选材。")}</p>}
      {recommendation.tryNew.length>0 && <fieldset><legend>{tr("新素材，可以试试")}</legend>
        <div className="tm-material-options">{recommendation.tryNew.map(id=>choice(candidates.get(id)))}</div>
      </fieldset>}
    </>}
    <button type="button" className="md-btn" aria-expanded={all} onClick={()=>setAll(!all)}>
      {all?'收起全部素材':'查看全部素材'}
    </button>
    {all && <>
      <div className="tm-tools">
        <label>分类<select value={category} onChange={event=>setCategory(event.target.value)}>
          <option value="">{tr("全部素材")}</option>
          {materialCategories.map(([id,name])=><option key={id} value={id}>{name}</option>)}
        </select></label>
        <label>作者<select value={author} onChange={event=>setAuthor(event.target.value)}>
          <option value="">{tr("全团队")}</option>
          {people.map(person=><option key={person.id} value={person.id}>{person.name||person.id}</option>)}
        </select></label>
        <label>排序<select value={sort} onChange={event=>setSort(event.target.value)}>
          <option value="uses">{tr("按引用量")}</option><option value="time">{tr("按添加时间")}</option>
        </select></label>
        <label>搜索素材<input type="search" value={q} onChange={event=>setQ(event.target.value)}/></label>
      </div>
      {library.error && <p role="alert">{library.error}</p>}
      {library.value && !manual.length && <p>{tr("没有匹配的素材。")}</p>}
      <div className="tm-material-options">{manual.map(row=>choice(row))}</div>
    </>}
    {selected.map(row=>{
      const item=rows.get(row.id), roles=row.usages??item?.usages??[row.usage]
      return <div className="tm-tools" key={row.id}>
        <span>{row.title} · v{row.version}</span>
        <label>素材用途<select value={row.usage} disabled={disabled}
          onChange={event=>setSelected(items=>items.map(ref=>ref.id===row.id?{...ref,usage:event.target.value}:ref))}>
          {roles.map(id=><option key={id} value={id}>{tr(usageLabels[id])}</option>)}
        </select></label>
        {entry==='ai' && (row.external||item?.external) && <small>{externalNotice}</small>}
        <button type="button" className="md-btn is-small" disabled={disabled}
          onClick={()=>setSelected(items=>items.filter(item=>item.id!==row.id))}>{tr("移除")}</button>
      </div>
    })}
  </fieldset>
}

export function MakingStudio({base,target,people,revision,refresh,open,close}) {
  const [id,setId]=React.useState(target.row?.id??'')
  const [current,setCurrent]=React.useState(null)
  const [title,setTitle]=React.useState(target.prefill?.title??'')
  const [brief,setBrief]=React.useState(target.prefill?.brief??'')
  const [format,setFormat]=React.useState(target.prefill?.format??'')
  const [files,setFiles]=React.useState(target.prefill?.files??[])
  const [selected,setSelected]=React.useState([])
  const [requiresTemplate,setRequiresTemplate]=React.useState(false)
  const [need,setNeed]=React.useState(null)
  const [recommendation,setRecommendation]=React.useState(null)
  const [instruction,setInstruction]=React.useState('')
  const [plan,setPlan]=React.useState(null)
  const [allowImage,setAllowImage]=React.useState(false)
  const [adjustSelection,setAdjustSelection]=React.useState(false)
  const [adjustPlan,setAdjustPlan]=React.useState(false)
  const [notice,setNotice]=React.useState('')
  const [reloaded,reload]=React.useReducer(value=>value+1,0)
  const attempt=React.useRef(null)
  const frame=React.useRef(null)
  const back=React.useRef(null)
  const op=useOperation()
  const cancellation=useOperation()
  const long=useLongOperation()
  const root=base+'/makings'
  const endpoint=id?root+'/'+enc(id):''
  const draftId=current?.draftId
  const stage=current?.stage
  const entry=current?.entry??target.entry??'ai'
  const state=useResource(endpoint,reloaded,stage==='generating'?2000:0)
  const inputs=useResource(endpoint && current && !current.legacy && ['plan','package'].includes(stage)?endpoint+'/inputs':'',
    current?.version)
  const job=useResource(stage==='generating' && draftId?base+'/drafts/'+enc(draftId)+'/generation':'',reloaded,2000)
  const isConfirmed=Boolean(current?.planVersion && current.planVersion===current.planConfirmedVersion)
  const changed=!!current?.plan && JSON.stringify(plan)!==JSON.stringify(current.plan)
  const dirtyPlan=!!plan && (!current?.plan || changed)
  const busy=op.busy||long.busy
  const viewFormat=current?.format??format

  React.useLayoutEffect(()=>{
    const trigger=document.activeElement
    back.current?.focus()
    return ()=>{ if (trigger?.isConnected) trigger.focus({preventScroll:true}) }
  },[])
  React.useEffect(()=>{
    const next=state.value
    if (next && (!current || next.version>current.version)) accept(next)
    if (next?.recommendation && !recommendation) setRecommendation(next.recommendation)
  },[state.value])
  React.useEffect(()=>{
    if (current?.stage!=='editing' || !draftId) return
    let active=true
    request(base+'/drafts/'+enc(draftId)).then(row=>{ if (active) open({type:'drafts',row,making:current}) })
      .catch(error=>{ if (active) setNotice(error.message) })
    return ()=>{ active=false }
  },[stage,draftId])

  function accept(next) {
    setCurrent(next)
    setPlan(next.plan)
    setSelected(next.materials)
  }

  function updateForm(change) {
    if (attempt.current) return
    change()
  }

  async function analyze() {
    const value=await long.run(root+'/need',{brief,files:referencedFileIds(files),idea:target.prefill?.idea})
    setNeed(value)
    if (value.format) setFormat(value.format)
    else if (!value.alternatives.includes(format)) setFormat('')
  }

  async function start() {
    attempt.current??={key:crypto.randomUUID(),payload:{title,brief,format,entry,files:referencedFileIds(files),
      ...(entry==='ai' && need && {need:{...need,known:Object.fromEntries(Object.entries(need.known??{})
        .filter(([key])=>Object.hasOwn(makingNeedFields[format],key))),
        missing:need.missing.filter(item=>Object.hasOwn(makingNeedFields[format],item.item))}}),
      idea:target.prefill?.idea,requiresTemplate:format==='slides' && (requiresTemplate || /必须.{0,8}模板/u.test(brief))}}
    const {payload,key}=attempt.current
    try {
      const next=await write(root,'POST',payload,key)
      setId(next.id)
      accept(next)
      refresh()
    } catch (error) {
      if (error.status>=400 && error.status<500) attempt.current=null
      throw error
    }
  }

  async function recommend() {
    setRecommendation(await long.run(endpoint+'/recommend',{version:current.version}))
  }

  async function saveMaterials() {
    const next=await write(endpoint+'/materials','PUT',{version:current.version,materials:payloadMaterials(selected),
      ...(recommendation?.id && {recommendationId:recommendation.id})},crypto.randomUUID())
    accept(next)
    setAdjustSelection(false)
    refresh()
  }

  async function prepare() {
    const saved=dirtyPlan?await savePlan():current
    const next=await long.run(endpoint+'/prepare',{version:saved.version,instruction})
    accept(next)
    setInstruction('')
  }

  async function savePlan() {
    const next=await write(endpoint+'/plan','PATCH',{version:current.version,plan},crypto.randomUUID())
    accept(next)
    return next
  }

  async function confirm() {
    const saved=dirtyPlan?await savePlan():current
    accept(await write(endpoint+'/confirm-plan','POST',{version:saved.version},crypto.randomUUID()))
    setAdjustPlan(false)
  }

  async function generate() {
    const result=await write(endpoint+'/generate','POST',{version:current.version,allowImage},crypto.randomUUID())
    accept(result.making)
  }

  async function reviseFiles(patch) {
    accept(await write(endpoint+'/files','PATCH',{...patch,version:current.version},crypto.randomUUID()))
  }

  function fileChange(event) {
    const list=[...event.target.files]
    event.target.value=''
    op.run(async()=>{
      const uploaded=[]
      for (const f of list) uploaded.push(await uploadFile(base,f))
      if (current) await reviseFiles({files:referencedFileIds([...current.files,...uploaded])})
      else setFiles(previous=>[...previous,...uploaded])
    })
  }

  async function packageDownload() {
    await downloadMakingPackage(endpoint+'/package')
    if (!current.legacy && current.stage==='package')
      accept(await write(endpoint+'/package-received','POST',{version:current.version},crypto.randomUUID()))
  }

  async function openArtifact(returning=false) {
    open({type:'artifacts',row:await request(base+'/artifacts/'+enc(id)),...(returning&&{handoff:true})})
  }

  function leave() {
    const dirty=current ? dirtyPlan || JSON.stringify(payloadMaterials(selected))!==JSON.stringify(payloadMaterials(current.materials))
      : !!(title.trim()||brief.trim()||files.length)
    if (!busy && (!dirty || window.confirm(tr('放弃当前未保存的修改？')))) close()
  }

  function keys(event) {
    if (current?.linkPrompt==='pending') return
    if (event.key==='Escape') { event.preventDefault(); leave(); return }
    if (event.key!=='Tab') return
    const controls=[...frame.current.querySelectorAll('button:not(:disabled),a[href],input:not(:disabled),textarea:not(:disabled),select:not(:disabled),summary')]
      .filter(control=>control.tabIndex>=0 && control.getClientRects().length)
    const first=controls[0],last=controls.at(-1)
    if (controls.length && event.target===(event.shiftKey?first:last)) {
      event.preventDefault()
      ;(event.shiftKey?last:first).focus()
    }
  }

  const picking=stage==='materials'||(stage==='plan'&&adjustSelection)
  const planning=stage==='plan'||(stage==='package'&&adjustPlan)
  const needFormats=need?.format ? Object.keys(makingFormats) : need?.alternatives??Object.keys(makingFormats)
  return <section ref={frame} onKeyDown={keys} className="tm-sheet md-studio tm-record-studio tm-making-studio"
    role="dialog" aria-modal="true" aria-label={tr("一键创作")}>
    <style>{editorStyles}</style>
    <header className="tm-record-head">
      <button type="button" className="md-icon-btn" aria-label={tr("关闭")} ref={back} disabled={busy} onClick={leave}>‹</button>
      <h2>{current?'一键创作':entry==='blank'?'空白开始':'AI 帮我做'}</h2>
    </header>
    <aside className="tm-record-rail">
      {current && <div className="tm-record-byline">
        <strong>{current.title}</strong><small>{current.progress}</small>
        <button type="button" className="md-btn" disabled={busy} onClick={()=>op.run(()=>openArtifact())}>{tr("查看成品记录")}</button>
      </div>}
    </aside>
    <div className="tm-record-page">
      {(op.error||cancellation.error||state.error||inputs.error) && <p role="alert">{op.error||cancellation.error||state.error||inputs.error}</p>}
      {notice && <p role="status">{notice}</p>}
      {long.busy && <div className="tm-tools"><p role="status">{tr("正在等待本人模型完成…")}</p>
        <button type="button" className="md-btn" onClick={()=>cancellation.run(long.cancel)}>{tr("取消操作")}</button></div>}
      {!id && <div className="tm-record-properties">
        <label>成品名称<input value={title} maxLength={1500} readOnly={busy||!!attempt.current}
          onChange={event=>updateForm(()=>setTitle(event.target.value))}/></label>
        <label>创作类型<select value={format} disabled={busy||!!attempt.current} onChange={event=>setFormat(event.target.value)}>
          <option value="">{tr("请选择")}</option>
          {needFormats.map(key=><option key={key} value={key}>{tr(makingFormats[key].label)}</option>)}
        </select></label>
        <label>创作需求<textarea rows={6} value={brief} maxLength={24000} readOnly={busy||!!attempt.current}
          onChange={event=>updateForm(()=>{setBrief(event.target.value);setNeed(null)})}
          placeholder={tr("描述要做什么、给谁看、有哪些资料和限制")}/></label>
        <label>添加文件<input type="file" multiple disabled={busy||!!attempt.current} onChange={fileChange}/></label>
        <small>{tr('任务附件仅用于本次制作。成品和制作包由你另行上传分享。')}</small>
        {entry==='ai' && <button type="button" className="md-btn" disabled={!brief.trim()||busy||!!attempt.current}
          onClick={()=>op.run(analyze)}>{tr(need?'重新分析需求':'分析创作需求')}</button>}
        {!!files.length && <fieldset><legend>{tr("任务附件")}</legend>{files.map(file=><div className="tm-tools" key={file.id}>
          <span>{file.name}</span><button type="button" className="md-btn is-small" disabled={busy||!!attempt.current}
            onClick={()=>setFiles(items=>items.filter(item=>item.id!==file.id))}>{tr("移除")}</button></div>)}</fieldset>}
        {!!target.prefill?.readonly?.length && <fieldset><legend>{tr("灵感的只读附件")}</legend>
          {target.prefill.readonly.map(file=><a key={file.id} href={base+'/files/'+enc(file.id)+'?download=1'} download={file.name}>{file.name}</a>)}
        </fieldset>}
        {need && format && <fieldset disabled={busy||!!attempt.current}><legend>{tr("需求卡")}</legend>
          {!need.format && <p>{tr("请选择更接近你想要的成品类型。")}</p>}
          {Object.entries(makingNeedFields[format]).map(([key,label])=><label key={key}>{tr(label)}
            <input value={need.known[key]?.value??''} placeholder={need.missing.find(item=>item.item===key)?.question??'待补'}
              onChange={event=>setNeed(value=>({...value,known:{...value.known,[key]:{value:event.target.value}}}))}/>
          </label>)}
        </fieldset>}
        {format==='slides' && <label><input type="checkbox" checked={requiresTemplate} disabled={busy||!!attempt.current}
          onChange={event=>setRequiresTemplate(event.target.checked)}/>{tr("本次必须使用可编辑模板")}</label>}
        <button type="button" className="md-btn is-primary" disabled={!format||!title.trim()||!brief.trim()||busy}
          onClick={()=>op.run(start)}>{entry==='blank'?'开始':'确认需求并开始'}</button>
      </div>}
      {id && !current && !state.error && <p role="status">{tr("正在读取…")}</p>}
      {current && <div className="tm-record-properties">
        <p role="status">{current.progress}{current.problem?' · '+current.problem:''}</p>
        {current.legacy && <>
          <p>{tr("旧制作仅供查看。")}</p><h3>{makingFormats[viewFormat].label}</h3>
          <p className="tm-prewrap">{current.plan?.main}</p><p className="tm-prewrap">{current.plan?.extra}</p>
          {current.plan?.entries?.map((item,index)=><article key={index}><h4>{item.title}</h4><p>{item.content}</p></article>)}
          {current.status==='ready' && viewFormat!=='copy' && <button type="button" className="md-btn" disabled={busy}
            onClick={()=>op.run(packageDownload)}>{tr("下载接管包")}</button>}
        </>}
        {!current.legacy && <>
          {picking && <>
            {entry==='ai' && <button type="button" className="md-btn" disabled={busy}
              onClick={()=>op.run(recommend)}>{recommendation?'重新推荐素材':'推荐素材'}</button>}
            <Materials base={base} people={people} revision={revision} format={viewFormat} entry={entry} selected={selected}
              setSelected={setSelected} recommendation={recommendation} disabled={busy}/>
            <button type="button" className="md-btn is-primary" disabled={busy} onClick={()=>op.run(saveMaterials)}>{tr("保存选材")}</button>
          </>}
          {planning && !picking && <>
            <button type="button" className="md-btn" disabled={busy || stage==='package'} onClick={()=>setAdjustSelection(true)}>{tr("返回选材")}</button>
            <details open><summary>{tr("用料表")}</summary>
              {Object.entries(inputs.value?.groups??{}).filter(([,items])=>items.length).map(([key,items])=>
                <fieldset key={key}><legend>{tr(makingInputGroups[key])}</legend>{items.map((item,index)=>
                  <div key={item.id??index}><strong>{item.title}</strong>{item.version && <small> · v{item.version}</small>}
                    {item.text && <p className="tm-prewrap">{item.text}</p>}</div>)}</fieldset>)}
              <label>补传任务文件<input type="file" multiple disabled={busy} onChange={fileChange}/></label>
              {[...(inputs.value?.files??[]),...(inputs.value?.missing??[])].map(file=><div className="tm-tools" key={file.id}>
                <span>{file.name}</span><button type="button" className="md-btn is-small" disabled={busy}
                  onClick={()=>op.run(()=>reviseFiles(current.files.some(item=>item.id===file.id)?
                    {files:referencedFileIds(current.files.filter(item=>item.id!==file.id))}:{exclude:file.id}))}>{tr("从本次用料移除")}</button>
              </div>)}
            </details>
            <label>补充或修改要求<textarea rows={2} value={instruction} disabled={busy}
              onChange={event=>setInstruction(event.target.value)}/></label>
            <div className="tm-tools">
              <button type="button" className="md-btn" disabled={busy}
                onClick={()=>op.run(prepare)}>{current.plan?'用 AI 修改方案':'用 AI 准备方案'}</button>
              {!plan && <button type="button" className="md-btn" disabled={busy}
                onClick={()=>setPlan(initialPlan(viewFormat,current.title))}>{tr("手工填写方案")}</button>}
            </div>
            {plan && <>
              <MakingPlanFields plan={plan} onChange={setPlan} inputs={inputs.value} disabled={busy}/>
              {isConfirmed && !dirtyPlan && <small>{tr("方案已确认")}</small>}
              <div className="tm-tools">
                <button type="button" className="md-btn" disabled={busy||!dirtyPlan} onClick={()=>op.run(savePlan)}>{tr("保存方案")}</button>
                <button type="button" className="md-btn is-primary" disabled={busy||isConfirmed&&!dirtyPlan}
                  onClick={()=>op.run(confirm)}>{tr("确认方案")}</button>
              </div>
              {isConfirmed && !dirtyPlan && stage==='plan' && productFormats[viewFormat].inDesk && <>
                {viewFormat==='post' && <label><input type="checkbox" checked={allowImage} disabled={busy}
                  onChange={event=>setAllowImage(event.target.checked)}/>{tr("允许使用生图")}</label>}
                <button type="button" className="md-btn is-primary" disabled={busy} onClick={()=>op.run(generate)}>{tr("开始生成")}</button>
              </>}
            </>}
          </>}
          {stage==='generating' && <div className="tm-tools">
            <p role="status">{job.value?.detail||'等待本人模型处理'}</p>
            {['queued','running'].includes(job.value?.status) && <button type="button" className="md-btn" disabled={busy}
              onClick={()=>op.run(async()=>{await write(base+'/generations/'+enc(job.value.id)+'/cancel','POST',{},crypto.randomUUID());reload()})}>
              取消生成</button>}
          </div>}
          {stage==='package' && !adjustPlan && <div className="tm-tools">
            <button type="button" className="md-btn is-primary" disabled={busy} onClick={()=>op.run(packageDownload)}>{tr("下载接管包")}</button>
            <button type="button" className="md-btn" disabled={busy} onClick={()=>op.run(async()=>{
              const info=await request(endpoint+'/package-info')
              await navigator.clipboard.writeText(info.launch)
              setNotice('已复制启动提示词')
            })}>{tr("复制启动提示词")}</button>
            {entry==='ai' && !current.packageReceivedAt && <button type="button" className="md-btn" disabled={busy}
              onClick={()=>setAdjustPlan(true)}>{tr("查看或调整方案")}</button>}
            {current.packageReceivedAt && current.linkPrompt!=='pending' && <button type="button" className="md-btn" disabled={busy}
              onClick={()=>op.run(()=>openArtifact(true))}>{tr("回传成品")}</button>}
          </div>}
        </>}
      </div>}
    </div>
    {current?.linkPrompt==='pending' && stage==='package' && <MakingLinkPrompt base={base} flow={current}
      onDone={next=>{accept(next);refresh()}}/>}
  </section>
}
