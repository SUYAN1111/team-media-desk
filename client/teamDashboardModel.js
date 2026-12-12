export const labels={
  published:'成功发帖',ideas:'公开灵感',ideaUses:'灵感被采用',materials:'公开素材',materialUses:'素材被采用',
  draftsSaved:'当日保存过的不同草稿',artifacts:'完成成品',
  'x.impression_count':'X 曝光','x.like_count':'X 点赞','x.reply_count':'X 回复','x.retweet_count':'X 转帖',
  'x.quote_count':'X 引用帖','x.bookmark_count':'X 收藏','telegram.views':'Telegram 浏览','telegram.forwards':'Telegram 转发'
}
export const defaults={
  owner:'',platform:'',target:'',media:'',period:'today',month:'',from:'',to:'',mode:'change',chart:'month',progressing:false,
  cards:['published','ideas','ideaUses','artifacts','x.impression_count','x.like_count','telegram.views','telegram.forwards'],
  charts:['published','artifacts'],publishedFrom:'',publishedTo:'',artifactId:'',postId:'',minValue:'',postMetric:'x.impression_count'
}
const iso=d=>d.toISOString().slice(0,10)
export function periodRange(period,month,from,to,today) {
  const m=month||today.slice(0,7)
  let start=today,end=today
  if (period==='month') start=today.slice(0,7)+'-01'
  if (period==='year') start=today.slice(0,4)+'-01-01'
  if (period==='fixed'||period==='chartMonth') {
    start=m+'-01';end=iso(new Date(Date.UTC(Number(m.slice(0,4)),Number(m.slice(5)),0)))
  }
  if (period==='chartYear') {start=m.slice(0,4)+'-01-01';end=m.slice(0,4)+'-12-31'}
  if (period==='custom') {start=from||today;end=to||today}
  return {from:start,to:end>today?today:end}
}
export function ticks(range,unit,today,progressing) {
  const keys=[]
  for(let d=new Date(range.from+'T00:00:00Z');iso(d)<=range.to;) {
    const key=iso(d)
    if(unit==='day'||key.slice(0,7)<today.slice(0,7)||progressing) keys.push(key)
    if(unit==='month')d.setUTCMonth(d.getUTCMonth()+1)
    else d.setUTCDate(d.getUTCDate()+1)
  }
  return keys
}
export function measure(metric,items,mode,end,startedDay,platform) {
  const rows=items.filter(r=>r.metric===metric)
  if(!metric.includes('.')){
    if(['ideaUses','materialUses','draftsSaved'].includes(metric)&&end<startedDay)
      return {value:null,note:'尚未启用该事件统计'}
    return {value:rows.reduce((n,r)=>n+r.value,0),note:metric==='draftsSaved'?'按成员、稿件和团队日去重':'工作台记录'}
  }
  if(platform&&!metric.startsWith(platform+'.'))return {value:null,note:'此平台不适用'}
  const last=rows.at(-1),comparisons=rows.reduce((n,r)=>n+r.comparisons,0)
  if(mode==='total') {
    if(!last||last.day!==end||!last.known)return {value:null,note:'截至这天还没有读到数据',at:last?.observedAt}
    return {value:last.value,note:'已读到 '+last.known+'/'+last.expected+' 篇',at:last.observedAt}
  }
  return {value:comparisons?rows.reduce((n,r)=>n+(r.change??0),0):null,
    note:comparisons?(rows.length===1?'有 '+comparisons+'/'+last.expected+' 篇可以比较':'存档中有 '+comparisons+' 次可比较的记录')
      :'这段时间读数不足，暂时算不出变化',at:last?.observedAt}
}
