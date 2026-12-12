import React from 'react'
import { tr } from './teamLocale.js'
import { usageLabels } from '../src/capability-rules.js'

const blankCopy=()=>({title:'',coverText:'',outline:[],facts:[],rulesApplied:[],promptVariables:{},length:800})
const blankImage=()=>({scene:'',prompt:'',promptEn:'',negative:'',overlayText:[],size:'1024x1024',references:[]})
const blankSlide=()=>({title:'',bullets:[],layout:'',notes:'',assets:[]})
const blankShot=()=>({visual:'',voiceover:'',seconds:5,source:'实拍',assets:[]})
const blankStep=()=>({action:'',tool:'',input:'',output:'',human:''})
const blankExample=()=>({input:'',output:''})

export function initialPlan(format,title) {
  const t5={...blankCopy(),title}
  switch (format) {
    case 'copy': return {format,t5}
    case 'post': return {format,t5:{...t5,images:[{anchor:'',caption:''}]},t6:{images:[blankImage()]}}
    case 'image': return {format,t6:{images:[blankImage()]}}
    case 'slides': return {format,t7:{slides:[blankSlide()]}}
    case 'video': return {format,t8:{totalSeconds:5,shots:[blankShot()]}}
    case 'agent': return {format,t9:{goal:'',examples:[blankExample(),blankExample()],
      steps:[blankStep()],acceptance:[],skillDraft:''}}
  }
}

function Field({label,value,onChange,rows,type='text'}) {
  const object=value!==null && typeof value==='object'
  const input=Array.isArray(value)?value.join('\n'):object?JSON.stringify(value,null,2):value??''
  const read=event=>onChange(type==='number'?Number(event.target.value):Array.isArray(value)?
    event.target.value.split('\n'):event.target.value)
  return <label>{tr(label)}{rows ? <textarea rows={rows} value={input} onChange={read}/> :
    <input type={type} value={input} onChange={read}/>}</label>
}

function Entries({title,items,onChange,create,render}) {
  return <fieldset>
    <legend>{tr(title)}</legend>
    {items.map((item,index)=><fieldset key={index}>
      <legend>{index+1}</legend>
      {render(item,patch=>onChange(items.map((entry,i)=>i===index?{...entry,...patch}:entry)),index)}
      <div className="tm-tools">
        <button type="button" className="md-btn is-small" disabled={!index} onClick={()=>{
          const next=[...items]
          ;[next[index-1],next[index]]=[next[index],next[index-1]]
          onChange(next)
        }}>{tr("上移")}</button>
        <button type="button" className="md-btn is-small" onClick={()=>onChange(items.filter((_,i)=>i!==index))}>{tr("移除")}{title}</button>
      </div>
    </fieldset>)}
    <button type="button" className="md-btn is-small" onClick={()=>onChange([...items,create()])}>{tr("添加")}{title}</button>
  </fieldset>
}

function Assets({files,assets,onChange}) {
  if (!files.length) return null
  return <fieldset><legend>{tr("使用文件")}</legend>
    {files.map(file=><label key={file.id}><input type="checkbox" checked={assets.includes(file.id)} onChange={event=>
      onChange(event.target.checked?[...assets,file.id]:assets.filter(id=>id!==file.id))}/>{file.name}</label>)}
  </fieldset>
}

export function MakingPlanFields({plan,onChange,inputs,disabled=false}) {
  const {t5,t6,t7,t8,t9}=plan
  const files=inputs?.files??[], refs=inputs?.references??[]
  const set=(key,patch)=>onChange({...plan,[key]:{...plan[key],...patch}})
  const field=(key,part,update,label,rows,type)=><Field label={label} value={part[key]}
    onChange={value=>update({[key]:value})} rows={rows} type={type}/>
  return <fieldset disabled={disabled}>
    <legend>{tr("制作方案")}</legend>
    {t5 && <>
      {field('title',t5,patch=>set('t5',patch),'方案标题')}
      {field('coverText',t5,patch=>set('t5',patch),'封面文字')}
      {field('length',t5,patch=>set('t5',patch),'目标字数',0,'number')}
      {field('outline',t5,patch=>set('t5',patch),'小标题（每行一条）',4)}
      <Entries title="事实及出处" items={t5.facts} onChange={facts=>set('t5',{facts})}
        create={()=>({text:'',evidence:[]})} render={(item,change)=><>
          {field('text',item,change,'事实')}
          <Field label="证据编号（每行一条）" rows={2}
            value={[item.evidence].flat().map(ref=>typeof ref==='string'?ref:ref.id)}
            onChange={evidence=>change({evidence:evidence.filter(Boolean)})}/>
        </>}/>
      <Entries title="规则落实" items={t5.rulesApplied} onChange={rulesApplied=>set('t5',{rulesApplied})}
        create={()=>({rule:'',how:''})} render={(item,change)=><>
          {field('rule',item,change,'规则')}{field('how',item,change,'如何落实',2)}
        </>}/>
      {Object.entries(t5.promptVariables).map(([name,value])=><Field key={name} label={name} value={value}
        onChange={text=>set('t5',{promptVariables:{...t5.promptVariables,[name]:text}})}/>)}
    </>}
    {t6 && <Entries title="画面" items={t6.images} create={blankImage} onChange={images=>{
      if (!t5) return set('t6',{images})
      const positions=images.map((image,index)=>t5.images?.[t6.images.indexOf(image)]??t5.images?.[index]??{anchor:'',caption:''})
      onChange({...plan,t6:{...t6,images},t5:{...t5,images:positions}})
    }} render={(image,change,index)=><>
      {t5 && <>
        {field('anchor',t5.images?.[index]??{},patch=>set('t5',{images:t5.images.map((entry,i)=>i===index?{...entry,...patch}:entry)}),'配图位置')}
        {field('caption',t5.images?.[index]??{},patch=>set('t5',{images:t5.images.map((entry,i)=>i===index?{...entry,...patch}:entry)}),'配图说明')}
      </>}
      {field('scene',image,change,'画面描述',3)}
      {field('prompt',image,change,'生图提示词',3)}
      {field('promptEn',image,change,'英文生图提示词',3)}
      {field('negative',image,change,'禁止元素')}
      {field('overlayText',image,change,'上图文字（每行不超过 20 字）',3)}
      {field('size',image,change,'图像尺寸')}
      {files.flatMap(file=>file.roles.filter(role=>['required-image','image-reference'].includes(role)).map(role=><label key={file.id+role}>
        <input type="checkbox" checked={image.references.some(ref=>ref.fileId===file.id && ref.role===role)} onChange={event=>
          change({references:event.target.checked?[...image.references,{fileId:file.id,role}]:
            image.references.filter(ref=>ref.fileId!==file.id || ref.role!==role)})}/>{usageLabels[role]} · {file.name}
      </label>))}
    </>}/>}
    {t6?.notices?.map(notice=><p role="status" key={notice}>{notice}</p>)}
    {t7 && <Entries title="逐页大纲" items={t7.slides} create={blankSlide} onChange={slides=>set('t7',{slides})}
      render={(item,change)=><>{field('title',item,change,'页面标题')}{field('bullets',item,change,'要点（每行一条）',3)}
        {field('layout',item,change,'模板版式')}{field('notes',item,change,'讲者备注',3)}
        <Assets files={files} assets={item.assets} onChange={assets=>change({assets})}/></>}/>}
    {t8 && <>
      {field('totalSeconds',t8,patch=>set('t8',patch),'总秒数',0,'number')}
      <Entries title="分镜" items={t8.shots} create={blankShot} onChange={shots=>set('t8',{shots})}
        render={(item,change)=><>{field('visual',item,change,'画面',3)}{field('camera',item,change,'景别与运镜')}
          {field('voiceover',item,change,'旁白')}{field('subtitle',item,change,'字幕')}{field('audio',item,change,'音效或音乐')}
          {field('seconds',item,change,'镜头秒数',0,'number')}
          <label>镜头来源<select value={item.source} onChange={event=>change({source:event.target.value})}>
            {['实拍','生图关键帧','外部工具'].map(source=><option key={source}>{source}</option>)}</select></label>
          {item.source==='生图关键帧' && field('prompt',item,change,'关键帧提示词',3)}
          <Assets files={files} assets={item.assets} onChange={assets=>change({assets})}/></>}/>
    </>}
    {t9 && <>
      {field('goal',t9,patch=>set('t9',patch),'目标',3)}
      <Entries title="输入输出样例" items={t9.examples} create={blankExample} onChange={examples=>set('t9',{examples})}
        render={(item,change)=><>{field('input',item,change,'样例输入',3)}{field('output',item,change,'期望输出',3)}</>}/>
      <Entries title="流程步骤" items={t9.steps} create={blankStep} onChange={steps=>set('t9',{steps})}
        render={(item,change)=><>{field('action',item,change,'动作')}
          <label>使用工具<select value={item.tool?.id??item.tool??''} onChange={event=>{
            const tool=refs.find(ref=>ref.id===event.target.value)
            change({tool:tool?.kind==='plugin'?{id:tool.id,use:'external'}:tool?.id??''})
          }}><option value="">{tr("无需工具")}</option>{refs.filter(ref=>['skill','plugin','workflow'].includes(ref.kind))
            .map(ref=><option key={ref.id} value={ref.id}>{ref.title}{ref.kind==='plugin'?'（外部使用）':''}</option>)}</select></label>
          {field('input',item,change,'输入',3)}{field('output',item,change,'输出',3)}
          {field('human',item,change,'人工决定与失败处理',3)}</>}/>
      {field('acceptance',t9,patch=>set('t9',patch),'验收清单（每行一条）',4)}
      {field('skillDraft',t9,patch=>set('t9',patch),'SKILL.md 草稿',7)}
    </>}
  </fieldset>
}
