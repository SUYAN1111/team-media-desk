import React from 'react'
import { tr } from './teamLocale.js'

export const percent = value => value == null ? '—' :
  new Intl.NumberFormat('zh-CN',{style:'percent',maximumFractionDigits:1}).format(value)
export const number = value => value == null ? '—' : value.toLocaleString('zh-CN')

export function Select({ name, value, onChange, choices }) {
  return <label>{tr(name)}<select aria-label={tr(name)} value={value} onChange={event=>onChange(event.target.value)}>
    {choices.map(([id,title]) => <option key={id} value={id}>{tr(title)}</option>)}
  </select></label>
}

export function Pick({ name, options, chosen, set }) {
  const labels=new Map(options)
  return <fieldset><legend>{tr(name)}</legend>
    {options.map(([id,label]) => <label key={id}>
      <input type="checkbox" checked={chosen.includes(id)} onChange={event=>
        set(event.target.checked?[...chosen,id]:chosen.filter(item=>item!==id))} />{tr(label)}
    </label>)}
    {chosen.length>1 && <div>{tr('显示顺序')} {chosen.map((id,index)=><button type="button" className="md-btn" key={id}
      disabled={!index} title={tr('前移')+tr(labels.get(id))} onClick={()=>{
        const next=[...chosen]
        next.splice(index-1,2,id,next[index-1])
        set(next)
      }}>{tr(labels.get(id))} ↑</button>)}</div>}
  </fieldset>
}

const colors=['#3565ad','#7e5da0','#45866e','#b87633','#a14d63','#518090','#77704a']
const chartSize={w:720,h:130,left:22,right:25,top:8,bottom:22}
const axes = (count, max) => {
  const {w,h,left,right,top,bottom}=chartSize
  const width=w-left-right, baseline=h-bottom, height=baseline-top
  const slot=width/Math.max(1,count)
  return {baseline,slot,x:index=>left+slot*(index+.5), y:value=>baseline-height*(value/max)}
}

function Plot({ points, label, axis, children }) {
  const {w,h,left,right}=chartSize
  return <div className="md-chart" style={{height:h,width:'100%',minHeight:h}}>
    <svg role="img" aria-label={tr(label)} viewBox={'0 0 '+w+' '+h} preserveAspectRatio="none"
      style={{width:'100%',height:'100%'}}>
      <line className="md-chart-grid" x1={left} x2={w-right} y1={axis.baseline} y2={axis.baseline} />
      {children}
      {points.map((point,index)=><text className="md-chart-axis" key={point.key} x={axis.x(index)}
        y={h-5} textAnchor="middle">{point.from.slice(5)}</text>)}
    </svg>
  </div>
}

function Line({ points, axis, series }) {
  const values=points.map(point=>series.value(point.values))
  const parts=[]
  for (const [index,value] of values.entries()) {
    if (value==null) continue
    parts.push((values[index-1]==null?'M':'L')+axis.x(index)+' '+axis.y(value))
  }
  return <g>
    {parts.length>0 && <path d={parts.join(' ')} fill="none" stroke={series.color} strokeWidth="2" />}
    {points.map((point,index)=>values[index]!=null && <circle key={point.key} r="3" cx={axis.x(index)}
      cy={axis.y(values[index])} fill={series.color}>
      <title>{point.from} · {tr(series.label)} {series.format ? series.format(values[index]) : number(values[index])}</title>
    </circle>)}
  </g>
}

function SeriesData({ points, tracks, rate }) {
  return <><div className="tm-tools">
    {[...tracks,...(rate?[rate]:[])].map(series=><small key={series.id}>
      <span aria-hidden="true" style={{color:series.color}}>●</span> {tr(series.label)}
    </small>)}
  </div>
  <details><summary>{tr('展开趋势数字')}</summary>
    <div className="md-table-wrap tm-scroll"><table className="md-table is-plain">
      <thead><tr><th>{tr('时间段')}</th>{[...tracks,...(rate?[rate]:[])].map(series=>
        <th key={series.id}>{tr(series.label)}</th>)}</tr></thead>
      <tbody>{points.map(point=><tr key={point.key}><th>{point.from} {tr('至')} {point.to}</th>
        {[...tracks,...(rate?[rate]:[])].map(series=><td key={series.id}>
          {(series.format||number)(series.value(point.values))}
        </td>)}
      </tr>)}</tbody>
    </table></div>
  </details></>
}

const palette = tracks => tracks.map((track,index)=>({...track,color:track.color||colors[index%colors.length]}))

export function TrendLines({ points, label, tracks }) {
  const series=palette(tracks)
  const max=Math.max(1,...points.flatMap(point=>series.map(track=>track.value(point.values)??0)))
  const axis=axes(points.length,max)
  return <>
    <Plot {...{points,label,axis}}>
      {series.map(track=><Line key={track.id} points={points} axis={axis} series={track} />)}
    </Plot>
    <SeriesData points={points} tracks={series} />
  </>
}

export function StackBars({ points, label, tracks, grouped=false, rate=null }) {
  const series=palette(tracks)
  const max=Math.max(1,...points.map(point=>{
    const values=series.map(track=>track.value(point.values)??0)
    return grouped ? Math.max(0,...values) : values.reduce((total,value)=>total+value,0)
  }))
  const axis=axes(points.length,max)
  const width=Math.min(axis.slot*.75,84)
  const bar=grouped?width/Math.max(1,series.length):width
  const percentAxis=rate?axes(points.length,1):null
  return <>
    <Plot {...{points,label,axis}}>
      {points.map((point,index)=>{
        let total=0
        return <g key={point.key}>{series.map((track,i)=>{
          const value=track.value(point.values)??0
          const start=grouped?0:total
          total+=value
          return value>0 && <rect key={track.id} x={axis.x(index)-width/2+(grouped?i*bar:0)}
            y={axis.y(start+value)} width={bar} height={axis.y(start)-axis.y(start+value)} fill={track.color}>
            <title>{point.from} · {tr(track.label)} {number(value)}</title>
          </rect>
        })}</g>
      })}
      {rate && <Line points={points} axis={percentAxis} series={rate} />}
    </Plot>
    <SeriesData points={points} tracks={series} rate={rate} />
  </>
}
