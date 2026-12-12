import { materialState } from '../src/material-library.js'
import { transaction } from './core.ts'
import { capabilitySetting } from './team-settings.ts'
import { canReadMaterialVersion } from './visibility.ts'

export function registerWorkSkillRoutes(app,pool) {
  app.get('/v1/teams/:teamId/skills/work',req=>transaction(pool,req,false,async(tx,actor)=>{
    const {rows}=await tx.query("SELECT * FROM desk_records WHERE team_id=$1 AND kind='material' AND subtype='skill' " +
      "AND archived_at IS NULL AND data#>>'{card,fields,callable}'='work' ORDER BY title,id",[actor.teamId])
    const {value:sceneTags}=await capabilitySetting(tx,actor.teamId,'sceneTags')
    return {items:rows.filter(row=>canReadMaterialVersion(actor,row,row) && materialState(row,{sceneTags})==='published')
      .map(row=>({name:row.title,description:row.data.summary,whenToUse:row.data.card.scenes,
        content:row.data.card.fields.skillBody,metadata:{materialId:row.id,version:row.version}}))}
  }))
}
