import { retention } from '../src/capability-rules.js'
import { transaction } from './jobs.ts'
import { retainedDraft } from './material-references.ts'

const before=(now,days)=>new Date(now.getTime()-days*86400000).toISOString()
const staleDraft="r.kind='material' AND r.first_published_at IS NULL AND r.data#>>'{card,state}'='draft' "+
  'AND coalesce(r.modified_at,r.created_at)<$2::timestamptz'
export async function trimTeamRetention(pool,teamId,now,{guard=async()=>{}}={}) {
  const auditBefore=before(now,retention.aiRunFullDays), draftBefore=before(now,retention.materialDraftDays)
  const detail=await transaction(pool,async tx=>{
    await guard(tx)
    const runs=await tx.query("UPDATE desk_ai_runs SET input=NULL,output=NULL,trimmed_at=coalesce(trimmed_at,now()) "+
      "WHERE team_id=$1 AND created_at<$2 AND (input IS NOT NULL OR output IS NOT NULL OR trimmed_at IS NULL)",[teamId,auditBefore])
    const operations=await tx.query("UPDATE desk_operations SET result=NULL,trimmed_at=coalesce(trimmed_at,now()) "+
      "WHERE team_id=$1 AND created_at<$2 AND status<>'running' AND (result IS NOT NULL OR trimmed_at IS NULL)",[teamId,auditBefore])
    const replays=await tx.query(`UPDATE desk_requests q SET response=jsonb_build_object('operationId',o.id)
      FROM desk_operations o WHERE o.team_id=$1 AND q.team_id=o.team_id AND q.user_id=o.owner_id AND q.key=o.request_key
        AND q.response IS DISTINCT FROM jsonb_build_object('operationId',o.id)`,[teamId])
    return {runs:runs.rowCount,operations:operations.rowCount,replays:replays.rowCount,drafts:0,referenced:0}
  })
  const {rows}=await pool.query('SELECT r.id FROM desk_records r WHERE r.team_id=$1 AND '+staleDraft+
    ' ORDER BY coalesce(r.modified_at,r.created_at),r.id',[teamId,draftBefore])
  for (const {id} of rows) {
    const outcome=await transaction(pool,async tx=>{
      await guard(tx)
      const {rowCount}=await tx.query('SELECT id FROM desk_records r WHERE r.team_id=$1 AND '+staleDraft+
        ' AND r.id=$3 FOR UPDATE',[teamId,draftBefore,id])
      if (!rowCount) return null
      const {rows:[result]}=await tx.query('SELECT '+retainedDraft+' AS used FROM desk_records r WHERE team_id=$1 AND id=$2',
        [teamId,id])
      // Candidate facts are historical metric inputs, independent of a draft's lifecycle.
      if (result.used) return 'referenced'
      await tx.query('DELETE FROM desk_versions WHERE team_id=$1 AND id=$2',[teamId,id])
      await tx.query('DELETE FROM desk_records WHERE team_id=$1 AND id=$2',[teamId,id])
      return 'drafts'
    })
    if (outcome) detail[outcome]++
  }
  return detail
}
