import { isModelFailure, registerPersonalModels } from './personal-model.ts'
import { registerHotChinese } from './hot-chinese.ts'
import { randomUUID } from 'node:crypto'
import { transaction as requestTransaction, writeCoreVersion } from './core.ts'
import { produceMaking, queueMakingGeneration, readGenerationMaking, writeGenerationStage } from './making-generation.ts'
import { discardStagedFile } from './files.ts'
import { DeskFailure, failure } from './auth.ts'
import { transaction } from './jobs.ts'
import { runTask } from './task-runner.ts'

const endpoint = (path: string) => '/v1/teams/:teamId/' + path
const pickJob = (j: any) => ({
  id: j.id,
  status: j.status,
  detail: j.detail || (j.status === 'queued' ? '等待本人模型上线处理' : ''),
  result: j.result,
  recordId: j.record_id,
  recordVersion: j.record_version
})
const rowsOne = async (db: any, sql: string, args: any[] = []) => (await db.query(sql, args)).rows[0]
async function member(db: any, team: string, user: string) {
  if (
    !(await rowsOne(
      db,
      'SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR SHARE',
      [team, user]
    ))
  )
    throw failure(403, '成员没有编辑权限')
}
async function queue(db: any, actor: any, draft: any, kind: string, options: any) {
  const args = [
    randomUUID(),
    actor.teamId,
    actor.id,
    draft.id,
    draft.version,
    kind,
    JSON.stringify(options)
  ]
  const queued = await rowsOne(
    db,
    `INSERT INTO generation_queue(id,team_id,owner_id,record_id,record_version,kind,options) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT DO NOTHING RETURNING *`,
    args
  )
  if (queued) return pickJob(queued)
  const existing = await rowsOne(
    db,
    "SELECT * FROM generation_queue WHERE team_id=$1 AND record_id=$2 AND record_version=$3 AND kind=$4 AND status IN('queued','running') FOR UPDATE",
    [actor.teamId, draft.id, draft.version, kind]
  )
  if (!existing) throw failure(409, '任务状态已改变，请重试')
  if (existing.options?.target !== options.target || existing.options?.withImages !== options.withImages)
    throw failure(409, '此版本正在按另一组要求生成，请在任务结束后重试')
  return pickJob(existing)
}
export function registerCreation(app: any, pool: any, verify?: any) {
  registerPersonalModels(app,pool,verify,tickCreation)
  registerHotChinese(app,pool)
  app.get(endpoint('drafts/:id/generation'), async (req: any) => {
    const job = await rowsOne(pool, `
      SELECT latest.* FROM desk_records d
      LEFT JOIN LATERAL (
        SELECT q.* FROM generation_queue q
        WHERE q.team_id=d.team_id AND q.owner_id=d.author_id AND q.record_id=d.id
          AND q.kind IN ('generate','redraw')
        ORDER BY q.created_at DESC, q.id DESC LIMIT 1
      ) latest ON true
      WHERE d.team_id=$1 AND d.author_id=$2 AND d.id=$3 AND d.kind='draft'`,
      [req.actor.teamId, req.actor.id, req.params.id])
    if (!job) throw failure(404, '工作稿不存在')
    return job.id ? pickJob(job) : { status: 'idle' }
  })
  app.post(endpoint('makings/:id/generate'), req =>
    requestTransaction(pool,req,true,(db,actor)=>queueMakingGeneration(db,actor,req.params.id,req.body,queue)))
  app.post(endpoint('drafts/:id/generate'), req =>
    requestTransaction(pool,req,true,async(db,actor)=>{
      const draft=await rowsOne(db,"SELECT * FROM desk_records WHERE team_id=$1 AND id=$2 AND kind='draft' AND author_id=$3",
        [actor.teamId,req.params.id,actor.id])
      if (!draft) throw failure(404,'工作稿不存在')
      if (!draft.data.making?.artifactId) throw failure(410,'请从一键创作开始生成')
      if (!Number.isSafeInteger(req.body?.version)) throw failure(409,'请刷新稿件版本')
      return queueMakingGeneration(db,actor,draft.data.making.artifactId,
        {allowImage:req.body.allowImage??req.body.withImages},queue,req.body.version)
    }))
  app.get(endpoint('records/:id/enrichment'), async (req: any) => {
    const job = await rowsOne(
      pool,
      "SELECT * FROM generation_queue WHERE team_id=$1 AND owner_id=$2 AND record_id=$3 AND kind='enrich' ORDER BY created_at DESC LIMIT 1",
      [req.actor.teamId, req.actor.id, req.params.id]
    )
    return job ? pickJob(job) : { status: 'idle' }
  })
  app.post(endpoint('records/:id/enrichment'), async (req: any) =>
    transaction(pool, async (db) => {
      const a = req.actor
      await member(db, a.teamId, a.id)
      const row = await rowsOne(
        db,
        "SELECT * FROM desk_records WHERE team_id=$1 AND author_id=$2 AND id=$3 AND kind IN ('idea','material','artifact') FOR UPDATE",
        [a.teamId, a.id, req.params.id]
      )
      if (!row) throw failure(404, '无法整理此记录')
      if (row.kind !== 'idea') throw failure(422, '只有灵感支持自动整理')
      if (req.body?.version !== row.version) throw failure(409, '请刷新后再整理')
      return queue(db, a, row, 'enrich', {})
    })
  )
  const jobFor = async (db: any, req: any) => {
    const j = await rowsOne(
      db,
      'SELECT * FROM generation_queue WHERE team_id=$1 AND owner_id=$2 AND id=$3',
      [req.actor.teamId, req.actor.id, req.params.id]
    )
    if (!j) throw failure(404, '任务不存在')
    return j
  }
  app.get(endpoint('generations/:id'), async (req: any) => pickJob(await jobFor(pool, req)))
  app.post(endpoint('generations/:id/cancel'), req =>
    requestTransaction(pool,req,true,async(db,actor)=>{
      const old=await jobFor(db,req)
      const changed=await rowsOne(db,
        "UPDATE generation_queue SET status='cancelled',lease=NULL WHERE team_id=$1 AND owner_id=$2 AND id=$3 AND status IN ('queued','running') RETURNING *",
        [actor.teamId,actor.id,old.id])
      if (changed) await writeGenerationStage(db,actor,old,'generation-failed')
      return pickJob(changed??await jobFor(db,req))
    }))
  app.post(endpoint('generations/:id/regenerate'), req =>
    requestTransaction(pool,req,true,async(db,actor)=>{
      const old=await jobFor(db,req)
      const current=await rowsOne(db,"SELECT data FROM desk_records WHERE team_id=$1 AND id=$2 AND author_id=$3 AND kind='draft'",
        [actor.teamId,old.record_id,actor.id])
      if (current?.data.making?.artifactId) {
        const flow=await rowsOne(db,'SELECT entry FROM desk_makings WHERE team_id=$1 AND id=$2 AND author_id=$3',
          [actor.teamId,current.data.making.artifactId,actor.id])
        if (flow?.entry==='blank') throw failure(409,'空白开始不调用 AI')
      }
      if (old.options?.card!=='T5') throw failure(410,'请从一键创作生成配图')
      await readGenerationMaking(db,actor,{...old,kind:'redraw'},true)
      const draft=await rowsOne(db,"SELECT * FROM desk_records WHERE team_id=$1 AND id=$2 AND author_id=$3 AND kind='draft' FOR UPDATE",
        [actor.teamId,old.record_id,actor.id])
      if (!draft?.data.production?.assets?.some(asset=>asset.target===req.body?.target && asset.status!=='original'))
        throw failure(400,'指定画面不存在')
      if (req.body.version!==draft.version) throw failure(409,'工作稿版本已变化，请重新读取')
      return queue(db,actor,draft,'redraw',{...old.options,target:req.body.target})
    }))
}
const generationLeaseLive="status='running' AND lease_until>clock_timestamp()"

export async function tickCreation(pool: any, verifyActor: any = async () => {}, runner?: any) {
  if (!runner?.actor || !runner?.model) return false
  const model = runner.model
  const lease = randomUUID()
  const j = await transaction(pool, async (db) =>
    rowsOne(
      db,
      `UPDATE generation_queue SET status='running',lease=$1,lease_until=now()+interval '3 minutes'
    WHERE id=(SELECT id FROM generation_queue WHERE team_id=$2 AND owner_id=$3 AND ($4::boolean OR kind='redraw') AND (status='queued' OR (status='running' AND lease_until<=clock_timestamp())) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,
      [lease,runner.actor.teamId,runner.actor.id,Boolean(model.capabilities.text)]
    )
  )
  if (!j) return false
  const abort = new AbortController(),
    actor = { id: j.owner_id, teamId: j.team_id }
  const progress = async (detail: string) => {
    await verifyActor(actor)
    await member(pool, j.team_id, j.owner_id)
    const current = await pool.query(
      "UPDATE generation_queue SET detail=$1,lease_until=clock_timestamp()+interval '3 minutes' WHERE id=$2 AND lease=$3 AND " + generationLeaseLive + " RETURNING id",
      [detail, j.id, lease]
    )
    if (!current.rows.length) {
      abort.abort()
      throw failure(409, '任务已取消')
    }
  }
  let updating = false
  const timer = setInterval(async () => {
    if (updating) return
    updating = true
    try {
      const r = await pool.query(
        "UPDATE generation_queue SET lease_until=clock_timestamp()+interval '3 minutes' WHERE id=$1 AND lease=$2 AND " + generationLeaseLive + " RETURNING id",
        [j.id, lease]
      )
      if (!r.rows.length) abort.abort()
    } catch {
      abort.abort()
    } finally {
      updating = false
    }
  }, 10000)
  const staged = []
  let committed = false
  try {
    await progress('读取指定版本')
    if (j.kind === 'enrich') {
      const linked = await rowsOne(pool, 'SELECT kind FROM desk_records WHERE team_id=$1 AND id=$2 AND author_id=$3',
        [j.team_id, j.record_id, j.owner_id])
      if (linked && linked.kind !== 'idea') {
        await pool.query("UPDATE generation_queue SET status='done',detail=$3,result='{}',lease=NULL " +
          "WHERE id=$1 AND lease=$2 AND " + generationLeaseLive,
          [j.id, lease, '素材与成品不再自动整理'])
        return true
      }
    }
    const row = await rowsOne(
      pool,
      'SELECT * FROM desk_records WHERE team_id=$1 AND id=$2 AND author_id=$3 AND version=$4',
      [j.team_id, j.record_id, j.owner_id, j.record_version]
    )
    if (!row) throw failure(409, '源记录已修改，请重新运行')
    let patch: any
    if (j.kind === 'enrich') {
      const source = row.data.source
      const excerpt = typeof source?.excerpt === 'string' ? source.excerpt.slice(0, 2000) : ''
      const { value: enriched } = await runTask(pool, actor, 'T17', 'main', {
        evidence: [
          ['标题', row.title], ['正文', row.body],
          ['来源', [source?.originalTitle, source?.originalSummary, excerpt].filter(Boolean).join('\n')]
        ].map(([label, text], index) => ({ id: 'E' + (index + 1), label, text,
          source: { kind: 'idea', id: row.id, version: row.version, field: label } })),
        subject: { kind: 'idea', id: row.id }, signal: abort.signal
      })
      const reviewed = row.data.reviewedFields || []
      patch = {
        title: row.title,
        body: row.body,
        tags:
          reviewed.includes('tags') || row.tags.length
            ? row.tags
            : enriched.tags,
        data: {
          ...row.data,
          summary: reviewed.includes('summary')
            ? row.data.summary
            : row.data.summary || String(enriched.summary || ''),
          outline: reviewed.includes('outline')
            ? row.data.outline
            : row.data.outline || String(enriched.outline || '')
        }
      }
    } else if (j.options?.card==='T5') {
      patch=await produceMaking(pool,actor,j,row,abort.signal,progress,model,staged)
    } else throw failure(410, '旧生成任务已停用，请从一键创作重新开始')
    await verifyActor(actor)
    await transaction(pool, async (db) => {
      await member(db, j.team_id, j.owner_id)
      const current = await rowsOne(
        db,
        "SELECT id FROM generation_queue WHERE id=$1 AND lease=$2 AND " + generationLeaseLive + " FOR UPDATE",
        [j.id, lease]
      )
      if (!current) throw failure(409, '任务已取消')
      if (j.options?.card==='T5') await readGenerationMaking(db,actor,j,true)
      const changed = await rowsOne(
        db,
        `UPDATE desk_records SET title=$1,body=$2,data=$3,tags=$4,version=version+1
        WHERE team_id=$5 AND id=$6 AND author_id=$7 AND version=$8 RETURNING *`,
        [
          patch.title,
          patch.body,
          JSON.stringify(patch.data),
          patch.tags ?? row.tags,
          j.team_id,
          j.record_id,
          j.owner_id,
          j.record_version
        ]
      )
      if (!changed) throw failure(409, '作者已修改，已保留较新的内容')
      await writeCoreVersion(db, changed)
      await writeGenerationStage(db,actor,j,'generated',patch.runIds)
      const saved=await db.query(
        "UPDATE generation_queue SET status='done',result=$2,detail=$3,lease=NULL WHERE id=$1 AND lease=$4 AND " + generationLeaseLive,
        [j.id, JSON.stringify({ version: changed.version }), patch.data.production?.notice || '已保存', lease]
      )
      if (!saved.rowCount) throw failure(409,'任务认领已过期')
    })
    committed = true
  } catch (e: any) {
    console.warn('生成任务失败', { taskId: j.id, stage: 'generation', code: isModelFailure(e) ? e.code : 'GENERATION_FAILED' })
    const problem=e instanceof DeskFailure ? e.message : '任务处理失败，请重试'
    await transaction(pool,async db=>{
      const changed=await db.query(
        "UPDATE generation_queue SET status=$4,detail=$3,lease=NULL WHERE id=$1 AND lease=$2 AND " + generationLeaseLive + " RETURNING id",
        [j.id,lease,problem,e.offline && j.options?.card!=='T5'?'queued':'failed'])
      if (changed.rowCount) await writeGenerationStage(db,actor,j,'generation-failed',{},problem)
    })
  } finally {
    clearInterval(timer)
    if (!committed) for (const id of staged) {
      try { await discardStagedFile(pool,actor.teamId,id) }
      catch { console.warn('生成附件清理失败',{taskId:j.id,code:'GENERATION_FILE_CLEANUP_FAILED'}) }
    }
  }
  return true
}
