import React from 'react'
import { createRoot } from 'react-dom/client'
import { api, useResource } from '../client/teamApi.js'
import { TeamAccounts } from '../client/teamAccounts.jsx'
import { RecordEditor } from '../client/teamEditor.jsx'
import { useWecomIdeaSync, WecomIdeaDialog } from '../client/teamWecomIdeas.jsx'
import styles from '../client/styles.css'
import teamStyles from '../client/team.css'
import shellStyles from '../client/teamShell.css'

function LegacySurfaces({kind,artifact}) {
  const [view,setView]=React.useState(kind)
  const [revision,refresh]=React.useReducer(count=>count+1,0)
  const {value:me}=useResource(api+'/me')
  const team=me?.teams.find(row=>row.id==='demo')
  const base=api+'/teams/demo'
  const {value:members}=useResource(team ? base+'/members' : '')
  useWecomIdeaSync(Boolean(team)&&kind==='idea-sync',base,refresh)
  if (!team||!members) return null
  const common={base,me,team,revision,refresh,people:members.items}
  return <div className="md-root tm-desk tm-standalone tm-palette-fallback">
    <style>{styles+teamStyles+shellStyles}</style>
    {view==='accounts' && <TeamAccounts {...common}/>}
    {view==='publish' && <RecordEditor {...common} target={{type:'artifacts',row:artifact}} legacyPublishing
      close={()=>setView('')} navigate={setView} open={()=>{}} tell={()=>{}}/>}
    {view==='wecom' && <WecomIdeaDialog {...common} close={()=>setView('')} open={()=>{}}/>}
  </div>
}

window.mountLegacyDeskFixture=props=>createRoot(document.querySelector('#app')).render(<LegacySurfaces {...props}/>)
