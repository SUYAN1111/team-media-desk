import { resolve } from 'node:path'

const name='team-media-desk'
const pathKey = value => process.platform==='win32' ? resolve(value).toLowerCase() : resolve(value)
const skillName = skill => {
  const slug=skill.name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,36).replace(/-$/,'')
  return ['desk',slug,skill.metadata.materialId.toLowerCase().replace(/[^a-z0-9]/g,'')].filter(Boolean).join('-')
}

export function registerWorkSkills(registry,{teamId,workspacePath,identity,node,request}) {
  if (typeof registry?.registerProvider!=='function' || !workspacePath) return
  const cwd=pathKey(workspacePath)
  const endpoint='/v1/teams/'+encodeURIComponent(teamId)+'/skills/work'
  const dispose=registry.registerProvider(control=>{
    async function read(options) {
      if (!options?.cwd || pathKey(options.cwd)!==cwd || !node.active() || !await identity()) return []
      const signal=AbortSignal.any([control.signal,node.signal,...(options.signal?[options.signal]:[])])
      const response=await request(endpoint,{signal})
      if ([401,403,404].includes(response.status)) return []
      if (!response.ok) throw Error('暂时无法读取团队 Skill 目录')
      const data=await response.json()
      signal.throwIfAborted()
      return node.active() && await identity() ? data.items : []
    }
    function summary(skill) {
      return {name:skillName(skill),description:skill.name+' · '+skill.description,whenToUse:skill.whenToUse.join('、'),
        invocation:{modelInvocable:true,userInvocable:true},provider:name,source:'team-media-desk'}
    }
    return {
      name,
      async list(options) {
        const items=await read(options)
        return {complete:false,candidates:items.map(skill=>({...summary(skill),rank:0,locator:skill.metadata}))}
      },
      async get(candidate,options) {
        const items=await read(options)
        const skill=items.find(item=>item.metadata.materialId===candidate.locator.materialId &&
          item.metadata.version===candidate.locator.version && skillName(item)===candidate.name)
        if (skill) return {...summary(skill),content:skill.content,metadata:skill.metadata}
        control.invalidate()
      }
    }
  })
  const stop=()=>{
    node.signal.removeEventListener('abort',stop)
    dispose()
  }
  if (node.signal.aborted) stop()
  else node.signal.addEventListener('abort',stop,{once:true})
  return ()=>{ if (!node.signal.aborted) stop() }
}
