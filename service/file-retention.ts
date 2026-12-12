import { limits, retention } from '../src/capability-rules.js'
import { deleteFileObject } from './files.ts'
import { transaction } from './jobs.ts'
import { collectDirectFiles } from './direct-files.ts'

const contains=(column)=>"jsonb_path_exists("+column+",'$.** ? (@ == $id)',jsonb_build_object('id',f.id))"

// Current and frozen record data cover ordinary attachments, generated figures and handoff packages;
// makings keep files, the plan and excluded files; live queue rows keep options/results.
// API/WeCom deliveries and imports use desk_deliveries.attachments, desk_import_staging.file_id,
// desk_migration_files.descriptor, and desk_wecom_form_staging.file_id. WeCom's saved entries
// reference a desk_records idea, whose data is checked here. Undo and AI evidence can also name files.
const referencesFile=`EXISTS (
  SELECT 1 FROM desk_records r WHERE r.team_id=f.team_id AND ${contains('r.data')}
  UNION ALL SELECT 1 FROM desk_versions v WHERE v.team_id=f.team_id AND ${contains('v.snapshot')}
  UNION ALL SELECT 1 FROM desk_makings m WHERE m.team_id=f.team_id AND
    (${contains('m.files')} OR ${contains('m.plan')} OR ${contains('m.excluded_files')})
  UNION ALL SELECT 1 FROM generation_queue g WHERE g.team_id=f.team_id AND g.status IN ('queued','running')
    AND (${contains('g.options')} OR ${contains('g.result')})
  UNION ALL SELECT 1 FROM desk_deliveries d WHERE d.team_id=f.team_id AND ${contains('d.attachments')}
  UNION ALL SELECT 1 FROM desk_import_staging i WHERE i.team_id=f.team_id AND i.file_id=f.id
  UNION ALL SELECT 1 FROM desk_migration_files m WHERE m.team_id=f.team_id AND ${contains('m.descriptor')}
  UNION ALL SELECT 1 FROM desk_wecom_form_staging w WHERE w.team_id=f.team_id AND w.file_id=f.id
  UNION ALL SELECT 1 FROM desk_undo u WHERE u.team_id=f.team_id AND NOT u.consumed AND ${contains('u.prior')}
  UNION ALL SELECT 1 FROM desk_ai_runs a WHERE a.team_id=f.team_id AND ${contains('a.evidence')}
)`
const eligible="(f.state='deleting' OR (f.state='ready' AND f.upload_cleanup_at IS NULL AND f.created_at<$2::timestamptz AND NOT ("+referencesFile+")))"

export async function fileReferenced(tx,teamId,fileId) {
  const {rows:[row]}=await tx.query(
    'SELECT ('+referencesFile+') AS used FROM desk_files f WHERE f.team_id=$1 AND f.id=$2',[teamId,fileId])
  return row?.used===true
}

export async function collectOrphanFiles(pool,teamId,now,{guard=async()=>{},remove=deleteFileObject}={}) {
  const temporary=await collectDirectFiles(pool,teamId,now,guard,limits.orphanBatch)
  const cutoff=new Date(now.getTime()-retention.orphanFileDays*86400000).toISOString()
  const args=[teamId,cutoff]
  const {rows:candidates}=await pool.query('SELECT f.id FROM desk_files f WHERE f.team_id=$1 AND '+eligible+
    " ORDER BY (f.state='deleting') DESC,f.created_at,f.id LIMIT $3",[...args,limits.orphanBatch])
  const detail={deleted:0,skipped:0,failed:temporary.failed,remaining:0}
  for (const {id} of candidates) {
    const key=await transaction(pool,async tx=>{
      await guard(tx)
      const {rows:[file]}=await tx.query('SELECT state,object_key,created_at,upload_cleanup_at FROM desk_files WHERE team_id=$1 AND id=$2 FOR UPDATE',
        [teamId,id])
      if (!file||!['ready','deleting'].includes(file.state)||await fileReferenced(tx,teamId,id)) return null
      if (file.state==='ready') {
        if (file.upload_cleanup_at||new Date(file.created_at).toISOString()>=cutoff) return null
        await tx.query("UPDATE desk_files SET state='deleting' WHERE team_id=$1 AND id=$2",[teamId,id])
      }
      return file.object_key
    })
    if (key===null) {
      detail.skipped++
      continue
    }
    try { await remove(key) }
    catch { detail.failed++; continue }
    detail.deleted+=await transaction(pool,async tx=>{
      await guard(tx)
      return (await tx.query("DELETE FROM desk_files WHERE team_id=$1 AND id=$2 AND object_key=$3 AND state='deleting'",
        [teamId,id,key])).rowCount
    })
  }
  detail.remaining=(await pool.query('SELECT count(*)::int AS count FROM desk_files f WHERE f.team_id=$1 AND '+eligible,args)).rows[0].count
  return temporary.uploads||temporary.packages ? {...detail,temporaryUploads:temporary.uploads,temporaryPackages:temporary.packages} : detail
}
