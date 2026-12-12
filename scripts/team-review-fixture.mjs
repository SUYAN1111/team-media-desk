import { fullCard } from './material-fixtures.mjs'

export const privateQuote='只有指定作者才能看见的核对意见。'
export const problems=['右侧的流程图过时。','下载的示例用不了。']
export const requests=['缺少 PPT 模板','缺少PPT模板。']
export const issueTitle=quote=>'请核对：'+quote
export const materialRef=material=>({id:material.id,version:material.version,usage:'instruction'})
export const score=(material,rating,reasons=[])=>({materialId:material.id,materialVersion:material.version,rating,reasons})
export const evaluationPath=work=>'/artifacts/'+work.id+'/evaluation'

export const publishReviewMaterial=(user,title)=>user.call('POST','/materials',fullCard('experience',{
  title,data:{card:{formats:['copy'],defaultUsage:'instruction'}}
}))

export function reviewReply(_task,input) {
  const {system,evidence,payload}=input
  if (system.includes('{points:[{textId,')) {
    const points=evidence.flatMap(row=>{
      const text=payload.texts.find(item=>item.id===row.id)
      const quotes=problems.filter(quote=>row.text.includes(quote))
      const target=text.materials[0]?{kind:'material',id:text.materials[0].id}:{kind:'workflow',id:''}
      return (quotes.length?quotes:[row.text]).map(quote=>({textId:row.id,target,
        type:requests.includes(quote)?'missing':'problem',quote,specific:true}))
    })
    points.push({...points[0],quote:'模型捏造的引文'})
    return {points}
  }
  if (system.includes('issues:[{title,pointIds')) {
    const groups=JSON.parse(evidence[1].text)
    const issues=groups.flatMap(group=>group.points.map(point=>({title:issueTitle(point.quote),pointIds:[point.id],
      action:group.type==='missing'?'record-missing':'remind-author'})))
    return {summary:'核对团队反馈中的具体问题。',digest:'查看当前处理建议。',issues}
  }
  if (system.includes('personalIssues:')) return {summary:'本期复盘小结。',digest:'继续核对原始记录。',proposals:[],personalIssues:[]}
  if (system.includes('{instructions,prohibitions,changes:')) return {instructions:'继续保持事实准确。',prohibitions:'禁止猜测来源。',
    changes:[{before:'整理优先。',after:'先核对事实。',reason:'明确核对环节。'}]}
  throw new Error('出现非预期的复盘任务')
}
