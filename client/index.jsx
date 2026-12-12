import React from 'react'
import { TeamDesk } from './teamDesk.jsx'
import { host, useResource } from './teamApi.js'
import { tr } from './teamLocale.js'
import { Icon } from './ui.jsx'

export const inject = ['slots']
const panel = 'team-media-desk'

export function apply(ctx) {
  let initialTeam
  const Desk = () => {
    const [teamId] = React.useState(() => {
      const value = initialTeam
      initialTeam = undefined
      return value
    })
    return <TeamDesk ctx={ctx} initialTeam={teamId} />
  }
  const Mark = ({ size }) => <Icon name="scatter" size={size} />
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panel }, Desk))
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: panel,
        order: 5,
        label: () => '团队社媒工作台'
      },
      Mark
    )
  )
  ctx.inject?.(['layout','workspaces'], scope => {
    const list = scope.workspaces.list
    const subscribe = listener => list.subscribe(listener)
    const snapshot = () => list.getSnapshot()
    function OpenCreation({sessionId}) {
      const workspaces = React.useSyncExternalStore(subscribe, snapshot)
      const workspace = workspaces.items.find(item => item.sessionIds.includes(sessionId))
      const query = workspace && new URLSearchParams({workspaceId:workspace.workspaceId,sessionId,offer:'1'})
      const offer = useResource(query ? host+'/navigation?'+query : '', sessionId, 2000)
      const teamId = offer.value?.teamId
      if (!teamId) return null
      return <button type="button" className="md-btn is-small" onClick={()=>{
        initialTeam = teamId
        scope.layout.selectPanel(panel)
      }}>{tr('已为你填好，点此打开团队社媒工作台')}</button>
    }
    scope.slots.inject('conversation.composer.dock', () =>
      scope.slots.register({name:'conversation.composer.dock',id:panel,inject:sessionId=>({sessionId})}, OpenCreation))
  })
  ctx.inject?.(['betterSidebar'], (scope) =>
    scope.effect(() =>
      scope.betterSidebar.registerTab({
        id: panel + ':workbench',
        title: () => '团队社媒工作台',
        icon: (size) => <Mark size={size} />,
        order: 60,
        single: true,
        component: Desk
      })
    )
  )
}
