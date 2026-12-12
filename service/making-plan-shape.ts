import { failure } from './auth.ts'

const text = (value,max=6000) => typeof value==='string' && value.length<=max
const required = (value,max) => text(value,max) && Boolean(value.trim())
const plain = value => value && typeof value==='object' && !Array.isArray(value)
const hasReferences = (value,allowed) => Array.isArray(value) && value.length<=60 && value.every(id=>typeof id==='string' && allowed.has(id))
const evidenceIds = value=>[value].flat().map(ref=>typeof ref==='string'?ref.replace(/^\[(E\d+)\]$/,'$1'):ref?.id)
const strings = (value,max=60,size=6000) => Array.isArray(value) && value.length<=max && value.every(item=>required(item,size))
const shapeError = (field,message) => { throw Object.assign(failure(422,message),{field}) }

/**
 * The model sometimes writes a placeholder such as "待补（资料未列工具）" where no listed tool fits. Keep the step,
 * drop the unknown tool and leave the text as a human decision, so no step points at a tool the library lacks.
 */
export function agentToolsListed(value, tools) {
  if (!plain(value) || !Array.isArray(value.steps)) return value
  return {...value, steps: value.steps.map(step => {
    if (!plain(step) || !step.tool) return step
    const id = typeof step.tool==='string' ? step.tool : step.tool.id
    if (tools.has(id)) return step
    const {tool, ...rest} = step
    const note = '工具待定：' + (typeof tool==='string' ? tool : JSON.stringify(tool))
    return {...rest, human: [typeof rest.human==='string' ? rest.human : '', note].filter(Boolean).join('；').slice(0, 2000)}
  })}
}

/**
 * Tidies a model-written plan part before planPart checks it; member edits go to planPart unchanged.
 * Only shapes are repaired: outline objects become lines, "约600字" becomes 600, and optional layout names, asset
 * ids or tools that the prepared materials do not contain are cleared instead of failing the whole plan.
 */
export function modelPlanPart(card, raw, {tools = new Map(), files = new Set(), layouts = new Set()} = {}) {
  if (!plain(raw)) return raw
  if (card==='t9') return agentToolsListed(raw, tools)
  if (card==='t5') {
    const value = {...raw}
    if (Array.isArray(value.outline)) value.outline = value.outline.map(line => plain(line)
      ? Object.values(line).filter(text => typeof text==='string' && text.trim()).join('：') : line)
    if (typeof value.length==='string' && /^\D{0,6}\d{1,5}\D{0,20}$/u.test(value.length.trim()))
      value.length = Number(value.length.match(/\d+/)[0])
    return value
  }
  if (card==='t7' && Array.isArray(raw.slides))
    return {...raw, slides: raw.slides.map(slide => !plain(slide) ? slide : {...slide,
      layout: layouts.has(slide.layout) ? slide.layout : '',
      assets: Array.isArray(slide.assets) ? slide.assets.filter(id => files.has(id)) : []})}
  if (card==='t6' && Array.isArray(raw.images))
    return {...raw, images: raw.images.map(image => !plain(image) ? image : {...image,
      ...(Array.isArray(image.negative) && {negative: image.negative.filter(item => typeof item==='string').join('，')})})}
  return raw
}

export function planPart(card, value, context) {
  const {files = new Set(), layouts = new Set(), references = new Map(), factIds = new Set(),
    rules = [], tools = new Map(), section} = context
  if (!plain(value)) return false
  switch(card) {
    case 't5': {
      if (!required(value.title,1500) || !text(value.coverText??'',300) || !strings(value.outline,60,500) || !value.outline.length ||
          !Number.isSafeInteger(value.length) || value.length<1 || value.length>60000 ||
          !plain(value.promptVariables) || Object.entries(value.promptVariables).length>60 ||
          Object.entries(value.promptVariables).some(([key,entry])=>!required(key,120) || !text(entry,12000))) return false
      if (!Array.isArray(value.facts) || value.facts.length>60 || value.facts.some(item => !required(item?.text,2000) ||
          !evidenceIds(item.evidence).length || evidenceIds(item.evidence).some(id=>!factIds.has(id)))) return false
      if (!Array.isArray(value.rulesApplied) || value.rulesApplied.length>60 ||
          value.rulesApplied.some(item=>!required(item?.rule,200) || !required(item.how,1500)) ||
          rules.some(rule=>!value.rulesApplied.some(item=>item.rule===rule.id || item.rule===rule.title))) return false
      if (value.images!==undefined && (!Array.isArray(value.images) || value.images.length>20 ||
          value.images.some(item=>!required(item?.anchor,500)||!required(item.caption,1000)))) return false
      return true
    }
    case 't6':
      return Array.isArray(value.images) && value.images.length>0 && value.images.length<=20 && value.images.every(image=>{
        const size=/^(\d{2,4})[x×](\d{2,4})$/u.exec(image?.size ?? '')
        return required(image?.scene,3000) && required(image.prompt,12000) && text(image.promptEn??'',12000) &&
          text(image.negative??'',6000) && strings(image.overlayText,20,60) &&
          image.overlayText.every(line=>[...line].length<=20 && !image.prompt.includes(line)) &&
          size && size.slice(1).every(dimension=>Number(dimension)>0 && Number(dimension)<=8192) &&
          Array.isArray(image.references) && image.references.length<=30 && image.references.every(ref=>
            ['required-image','image-reference'].includes(ref?.role) && references.get(ref.fileId)?.has(ref.role))
      })
    case 't7':
      return Array.isArray(value.slides) && value.slides.length>0 && value.slides.length<=60 &&
        (!section || value.slides.length===section.toPage-section.fromPage+1) && value.slides.every(slide =>
        required(slide?.title,500) && strings(slide.bullets,5,120) && slide.bullets.every(item=>[...item].length<=30) &&
        text(slide.layout??'',200) && (layouts.size ? layouts.has(slide.layout) : !slide.layout) &&
        hasReferences(slide.assets,files) && text(slide.notes??'',6000))
    case 't8': {
      if (!Number.isFinite(value.totalSeconds) || value.totalSeconds<=0 || !Array.isArray(value.shots) ||
          !value.shots.length || value.shots.length>120) return false
      if (value.shots.some(shot=>!required(shot?.visual,6000) || !Number.isFinite(shot.seconds) || shot.seconds<0.001 ||
          !text(shot.voiceover??'',6000) || [...(shot.voiceover??'')].length>shot.seconds*4 ||
          !text(shot.subtitle??'',6000) || !text(shot.camera??'',1500) || !text(shot.audio??'',1500) ||
          !['实拍','生图关键帧','外部工具'].includes(shot.source) || !hasReferences(shot.assets,files) ||
          (shot.source==='生图关键帧' ? !required(shot.prompt,12000) : !text(shot.prompt??'',12000)))) return false
      const sum=value.shots.reduce((total,shot)=>total+shot.seconds,0)
      return Math.abs(sum-value.totalSeconds)<=value.totalSeconds*0.1+Number.EPSILON
    }
    case 't9': {
      const sample = value=> value!==undefined && value!==null &&
        (required(value,12000) || (typeof value==='object' && JSON.stringify(value).length<=12000))
      return required(value.goal,6000) && required(value.skillDraft,60000) && strings(value.acceptance,60,2000) &&
        value.acceptance.length>0 && Array.isArray(value.examples) && value.examples.length>=2 && value.examples.length<=20 &&
        value.examples.every(example=>plain(example)&&sample(example.input)&&sample(example.output)) &&
        Array.isArray(value.steps) && value.steps.length>0 && value.steps.length<=60 && value.steps.every(step=>{
          if (!required(step?.action,2000) || !sample(step.input) || !sample(step.output) || !text(step.human??'',2000)) return false
          if (!step.tool) return true
          const id=typeof step.tool==='string'?step.tool:step.tool.id
          const tool=tools.get(id)
          return Boolean(tool && (tool.kind!=='plugin' || (step.tool.use==='external' || step.human?.includes('外部使用'))))
        })
    }
    default: return false
  }
}

export const planParts = { copy:['t5'], post:['t5','t6'], image:['t6'], slides:['t7'], video:['t8'], agent:['t9'] }

export function planFields(format, raw, context) {
  if (!plain(raw) || raw.format!==format || !planParts[format]) shapeError('plan','请选择同一成品类型的制作方案')
  const plan={format}
  for (const part of planParts[format]) {
    if (!planPart(part,raw[part],context))
      shapeError(part,'请核对方案中的必填项、引用资料、时长或用料')
    plan[part]=raw[part]
  }
  return plan
}

export function prunePlanFiles(plan, removed) {
  if (!plan) return plan
  return {
    ...plan,
    ...(plan.t6 && {t6:{...plan.t6,images:plan.t6.images.map(image=>({...image,
      references:image.references.filter(ref=>!removed.has(ref.fileId))}))}}),
    ...(plan.t7 && {t7:{...plan.t7,slides:plan.t7.slides.map(slide=>({...slide,assets:slide.assets.filter(id=>!removed.has(id))}))}}),
    ...(plan.t8 && {t8:{...plan.t8,shots:plan.t8.shots.map(shot=>({...shot,assets:shot.assets.filter(id=>!removed.has(id))}))}})
  }
}
