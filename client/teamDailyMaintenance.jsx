import React from 'react'
import { retention } from '../src/capability-rules.js'
import { useResource } from './teamApi.js'

const titles={boards:'固定榜单',retention:'数据保留','orphan-files':'未引用文件清理'}
const statusNames={done:'已完成',pending:'待开始',running:'进行中',failed:'未完成'}
const boardNames={aihot:'AIHOT 事件','aihot-news':'AIHOT 资讯','github-day':'GitHub 日榜','github-week':'GitHub 周榜',
  'dsh-stars':'DSH 周涨势','dsh-popular':'DSH 近期热门','dsh-discover':'DSH 新发现',hn:'Hacker News'}
const boardStatuses={fetched:'已刷新','not-due':'未到刷新时间',busy:'其他刷新在运行',failed:'未更新'}
const size=bytes=>(bytes/(1024*1024)).toLocaleString('zh-CN',{maximumFractionDigits:1})

export function DailyMaintenance({base,revision}) {
  const capacity=useResource(base+'/dashboard/capacity',revision)
  const jobs=useResource(base+'/daily/status',revision,6000)
  const databaseBytes=capacity.value?.databaseBytes
  return <section aria-label="数据库容量">
    <h3>数据库容量</h3>
    {(capacity.error||jobs.error) && <p role="alert">{capacity.error||jobs.error}</p>}
    {databaseBytes===undefined&&!capacity.error && <p>正在读取容量…</p>}
    {databaseBytes!==undefined && <p>数据库已用 {size(databaseBytes)} MB / {size(capacity.value.databaseLimitBytes ?? retention.databaseLimitBytes)} MB</p>}
    <h4>当天任务</h4>
    {jobs.value?.items.map(({kind,day,status,detail})=><details key={kind}>
      <summary>{titles[kind]} · {statusNames[status]} · {day}</summary>
      {detail.message && <p>{detail.message}</p>}
      {detail.boards && <ul>{Object.entries(detail.boards).map(([board,value])=>
        <li key={board}>{boardNames[board]} · {boardStatuses[value]}
          {detail.acquisitions?.[board]?.via==='member' && ' · 由成员宿主获取'}
          {detail.acquisitions?.[board]?.via==='server' && ' · 由服务器获取'}</li>)}</ul>}
      {kind==='retention' && typeof detail.runs==='number' && <p>裁剪运行记录 {detail.runs} 条 · 清理旧草稿 {detail.drafts} 条</p>}
      {kind==='orphan-files' && typeof detail.deleted==='number' &&
        <p>已清理 {detail.deleted} 个 · 失败 {detail.failed} 个 · 剩余 {detail.remaining} 个</p>}
    </details>)}
  </section>
}
