import React from 'react'
import { useResource } from './teamApi.js'
import { tr } from './teamLocale.js'
import { PostCards } from './teamPosts.jsx'
import { InsightsBoard } from './teamInsightsBoard.jsx'

export function Dashboard(props) {
  const pref=useResource(props.base+'/preferences',0)
  const catalog=useResource(props.base+'/metrics/catalog',props.revision)
  if (pref.error || catalog.error) return <p role="alert">{pref.error || catalog.error}</p>
  if (!pref.value || !catalog.value) return <p role="status">{tr('正在读取数据台…')}</p>
  return <InsightsBoard key={props.base+'/'+props.me.id} {...props}
    initial={pref.value.data?.dashboard} catalog={catalog.value}
    external={({range,person}) => <ExternalMetrics base={props.base} revision={props.revision}
      zone={props.team.timezone || 'Asia/Shanghai'} range={range} person={person} />} />
}

function ExternalMetrics({ base, revision, zone, range, person }) {
  const posts=useResource(base+'/posts?'+new URLSearchParams({...range,owner:person,cards:'only'}),revision)
  return <section aria-label={tr('外部数据（帖子）')}>
    <h2>{tr('外部数据（帖子）')}</h2>
    {posts.error && <p role="alert">{posts.error}</p>}
    {posts.value && <PostCards cards={posts.value.cards} zone={zone} />}
  </section>
}
