import { createHash, randomUUID } from 'node:crypto'
import { DeskFailure, failure } from './auth.ts'
import { createIdea } from './core.ts'
import { saveFile, discardStagedFile } from './files.ts'
import { transaction } from './jobs.ts'
import { unseal } from './jobs-platform.ts'
import { wecomFormSource } from './wecom-form-source.ts'

export const digestPair = (code: string) => createHash('sha256').update(code).digest('hex')
export const memberScope = (id: string) => 'member:' + id

const counters = () => ({imported:0, skipped:0, unmapped:0, failed:0, error:''})
type Counts = ReturnType<typeof counters>

async function checkLease(db: any, run: any) {
  const row = (await db.query(`SELECT 1 FROM desk_wecom_forms
    WHERE team_id=$1 AND enabled AND revision=$2 AND lease=$3 AND lease_until>now() FOR SHARE`,
    [run.team_id,run.revision,run.lease])).rows[0]
  if (!row) throw failure(409, '收集表设置或同步任务已变更，请重新同步')
}

function pairingCode(record: any) {
  if (record.attachments?.length) return
  const values = [record.title,record.body].map(value => String(value ?? '').trim()).filter(Boolean)
  const [code] = values
  if (code && values.every(value => value === code) && /^绑定工作台 [0-9a-f]{32}$/.test(code)) return code
}

async function pairRecord(pool: any, run: any, record: any, code: string, only: string | null) {
  if (record.pairingAllowed === false || !record.userid || record.userid.length > 256) return
  await transaction(pool, async db => {
    await checkLease(db,run)
    const pending = (await db.query(`SELECT p.member_id,p.userid FROM desk_wecom_form_pairings p JOIN team_members m
      ON m.team_id=p.team_id AND m.user_id=p.member_id AND m.active
      WHERE p.team_id=$1 AND p.revision=$2 AND p.digest=$3 AND p.expires_at>now() AND p.claim_id IS NULL
        AND ($4::text IS NULL OR p.member_id=$4) FOR UPDATE OF m,p`,
      [run.team_id,run.revision,digestPair(code),only])).rows[0]
    if (!pending) return
    if (pending.userid && pending.userid !== record.userid) throw failure(409,'收集表提交人与领取绑定码时填写的 UserID 不符')
    await db.query(`UPDATE desk_wecom_form_pairings SET claim_id=$3,claimed_userid=$4
      WHERE team_id=$1 AND member_id=$2 AND expires_at>now() AND claim_id IS NULL`,
      [run.team_id,pending.member_id,randomUUID(),record.userid])
  })
}

async function cleanup(pool: any, team: string, lease: string) {
  await transaction(pool,async db => {
    const rows = (await db.query(`SELECT file_id FROM desk_wecom_form_staging
      WHERE team_id=$1 AND lease=$2 FOR UPDATE`,[team,lease])).rows
    for (const {file_id} of rows) {
      await discardStagedFile(db,team,file_id)
      await db.query('DELETE FROM desk_wecom_form_staging WHERE file_id=$1',[file_id])
    }
  })
}

async function pendingEntry(pool: any, run: any, record: any, owner: string, state: string, detail='') {
  const {team_id:team,config} = run
  const title = (record.title?.trim() || record.body?.trim() || record.attachments?.[0]?.name || record.id)
    .replace(/\s+/g,' ').slice(0,240)
  return pool.query(`INSERT INTO desk_wecom_form_entries AS e
    (team_id,corp_id,doc_id,sheet_id,record_id,member_id,title,attachment_count,status,detail)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10 FROM desk_wecom_forms f
    JOIN desk_wecom_form_members w ON w.team_id=f.team_id JOIN team_members m ON m.team_id=w.team_id AND m.user_id=w.member_id
    WHERE f.team_id=$1 AND f.lease=$11 AND f.lease_until>now() AND f.enabled AND w.corp_id=$2 AND w.userid=$12 AND w.member_id=$6 AND m.active
    ON CONFLICT(team_id,corp_id,doc_id,sheet_id,record_id) DO UPDATE SET
      member_id=excluded.member_id,title=excluded.title,attachment_count=excluded.attachment_count,
      status=excluded.status,detail=excluded.detail,updated_at=now()
    WHERE e.status<>'saved' RETURNING record_id`,
    [team,config.corpId,config.docId,config.sheetId,record.id,owner,title,record.attachments?.length || 0,
      state,detail,run.lease,record.userid])
}

async function importRecord(pool: any, run: any, source: any, record: any, owner: string, actor: any, options: any) {
  const {team_id:team,config} = run
  if (!record.id || record.id.length > 1024) throw failure(422,'表单记录缺少有效编号')
  const key = [team,config.corpId,config.docId,config.sheetId,record.id]
  const entry = await pendingEntry(pool,run,record,owner,record.attachments?.length ? 'pending_attachment' : 'pending')
  if (!entry.rows.length) return 'skipped'
  if (record.error) throw failure(422,'记录字段或附件无法读取，请核对表单内容')
  if (!record.title?.trim() && !record.body?.trim() && !record.attachments?.length)
    throw failure(422,'未读到文字或附件，请核对收集表字段')
  const ownerActor = {teamId:team,id:owner}
  async function authorizeOwner() {
    if (actor?.id === owner) return
    if (!options.verifyActor) throw failure(403,'该成员需要启用 Work 后台任务授权')
    try { await options.verifyActor(ownerActor) }
    catch { throw failure(403,'该成员的 Work 后台任务授权不可用') }
  }
  await authorizeOwner()
  const files = []
  try {
    for (const item of record.attachments || []) {
      const id = randomUUID()
      let stream
      try {
        stream = await source.download(item)
        await pool.query('INSERT INTO desk_wecom_form_staging(file_id,team_id,lease) VALUES($1,$2,$3)',[id,team,run.lease])
        files.push(await saveFile(pool,team,owner,stream.fileName || item.name,stream,id))
      } catch (error) {
        throw Object.assign(failure(error?.statusCode || 502,reason(error)), {attachment:true})
      } finally { stream?.destroy() }
    }
    if (files.length) await authorizeOwner()
    return await transaction(pool, async db => {
      await checkLease(db,run)
      const membership = (await db.query(`SELECT 1 FROM team_members m JOIN desk_wecom_form_members w
        ON m.team_id=w.team_id AND m.user_id=w.member_id
        WHERE w.team_id=$1 AND w.corp_id=$2 AND w.userid=$3 AND w.member_id=$4 AND m.active FOR UPDATE OF m,w`,
        [team,config.corpId,record.userid,owner])).rows
      if (!membership.length) throw failure(409,'成员准入或企微身份绑定已变更')
      if (actor?.id !== owner) {
        const delegated = await db.query('SELECT ciphertext IS NOT NULL AS enabled FROM desk_delegations WHERE team_id=$1 AND user_id=$2 FOR SHARE',[team,owner])
        if (delegated.rows[0]?.enabled === false) throw failure(403,'该成员已撤回 Work 后台任务授权')
      }
      const pending = await db.query(`SELECT 1 FROM desk_wecom_form_entries WHERE
        team_id=$1 AND corp_id=$2 AND doc_id=$3 AND sheet_id=$4 AND record_id=$5 AND status<>'saved' FOR UPDATE`,key)
      if (!pending.rows.length) return 'skipped'
      // A quoted code can appear in an ordinary idea. Expire it before sharing the original text.
      const codes = (record.title + '\n' + record.body).match(/绑定工作台 [0-9a-f]{32}/g)
      if (codes) await db.query('DELETE FROM desk_wecom_form_pairings WHERE team_id=$1 AND digest=ANY($2::text[])',
        [team,[...new Set<string>(codes)].map(digestPair)])
      const idea = await createIdea(db,ownerActor,{title:record.title || '',body:record.body || '',data:{attachments:files},
        source:{type:'wecom', channel:'form', recordId:record.id, docId:config.docId, sheetId:config.sheetId,
          submittedAt:record.submittedAt || undefined}})
      await db.query(`UPDATE desk_wecom_form_entries SET status='saved',idea_id=$6,detail='',updated_at=now()
        WHERE team_id=$1 AND corp_id=$2 AND doc_id=$3 AND sheet_id=$4 AND record_id=$5`,[...key,idea.id])
      if (files.length) await db.query('DELETE FROM desk_wecom_form_staging WHERE team_id=$1 AND lease=$2 AND file_id=ANY($3::text[])',
        [team,run.lease,files.map(file=>file.id)])
      return 'imported'
    })
  } finally {
    // Successful attachments were released atomically with the idea, even if the COMMIT reply was lost.
    // Failed cleanup remains registered for the worker.
    if (record.attachments?.length) await cleanup(pool,team,run.lease).catch(() => {})
  }
}

export function reason(error: any) {
  return error instanceof DeskFailure
    ? String(error.message).slice(0,240) : '无法读取企微记录或保存附件，请检查连接和私有文件存储'
}

export async function runWecomForm(pool: any, team: string, options: any = {}, actor?: any, mine=false) {
  const only = actor && (mine || actor.role !== 'admin') ? actor.id : null
  const scope = only ? memberScope(only) : 'team'
  const run = await transaction(pool, async db => {
    const live = (await db.query('SELECT *,lease_until>now() AS busy,next_sync<=now() AS due FROM desk_wecom_forms WHERE team_id=$1 FOR UPDATE',[team])).rows[0]
    if (!live?.enabled) throw failure(409, '收集表未连接或同步已暂停')
    if (actor && !(await db.query(`SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active
      AND (role='admin' OR $3::boolean) FOR SHARE`,[team,actor.id,!!only])).rows.length) throw failure(403, '成员权限已变更')
    if (live.busy) throw failure(409,'收集表正在同步，请稍后查看')
    if (!actor && !live.due) return null
    if (only) {
      const auth = await db.query(`SELECT 1 FROM desk_wecom_form_members WHERE team_id=$1 AND corp_id=$2 AND member_id=$3
        UNION ALL SELECT 1 FROM desk_wecom_form_pairings WHERE team_id=$1 AND member_id=$3 AND revision=$4 AND expires_at>now()`,
        [team,live.config.corpId,only,live.revision])
      if (!auth.rows.length) throw failure(409,'请先领取并提交本人的绑定码')
    }
    const lease = randomUUID()
    await db.query("UPDATE desk_wecom_forms SET lease=$2,lease_until=now()+interval '10 minutes' WHERE team_id=$1",[team,lease])
    const progress = (await db.query('SELECT cursor FROM desk_wecom_form_progress WHERE team_id=$1 AND scope=$2',[team,scope])).rows[0]
    return {...live,lease,cursor:progress?.cursor || undefined}
  })
  if (!run) return
  const total = counters(), members = new Map<string,Counts>()
  let cursor = run.cursor, pageError = false
  let renewal: Promise<void> | undefined, lostLease = false
  const timer = setInterval(() => {
    if (renewal || lostLease) return
    renewal = pool.query(`UPDATE desk_wecom_forms SET lease_until=now()+interval '10 minutes'
      WHERE team_id=$1 AND lease=$2 AND lease_until>now() RETURNING team_id`,[team,run.lease])
      .then(result => { lostLease = !result.rows.length })
      .catch(() => { lostLease = true })
      .finally(() => { renewal = undefined })
  },60_000)
  try {
    const source = (options.source || wecomFormSource)({...run.config,...unseal(run.secret)})
    const candidates = (await pool.query(`SELECT w.userid FROM desk_wecom_form_members w JOIN team_members m
      ON m.team_id=w.team_id AND m.user_id=w.member_id AND m.active
      WHERE w.team_id=$1 AND w.corp_id=$2 AND ($3::text IS NULL OR w.member_id=$3)
      UNION SELECT p.userid FROM desk_wecom_form_pairings p JOIN team_members m
      ON m.team_id=p.team_id AND m.user_id=p.member_id AND m.active
      WHERE p.team_id=$1 AND p.revision=$4 AND p.expires_at>now() AND p.userid IS NOT NULL
        AND ($3::text IS NULL OR p.member_id=$3)`,[team,run.config.corpId,only,run.revision])).rows.map(row=>row.userid)
    const seen = new Set<string | undefined>()
    for (let page=0; page<5; page++) {
      if (seen.has(cursor)) throw failure(502,'企微返回了重复的分页位置')
      seen.add(cursor)
      const next = await source.list(cursor,candidates)
      if (!Array.isArray(next.records)) throw failure(502,'企微未返回有效记录列表')
      for (const record of next.records) {
        const code = pairingCode(record)
        if (code) {
          try { await pairRecord(pool,run,record,code,only) }
          catch (error) { total.failed++; total.error=reason(error) }
        }
      }
      const mappings = (await pool.query(`SELECT w.userid,w.member_id FROM desk_wecom_form_members w JOIN team_members m
        ON m.user_id=w.member_id AND m.team_id=w.team_id AND m.active
        WHERE w.team_id=$1 AND w.corp_id=$2 AND ($3::text IS NULL OR w.member_id=$3)`,[team,run.config.corpId,only])).rows
      const owners = new Map<string,string>(mappings.map((m: any) => [m.userid,m.member_id]))
      for (const member of owners.values()) if (!members.has(member)) members.set(member,counters())
      for (const record of next.records) {
        if (lostLease) throw failure(409,'同步任务已过期，请重试')
        if (pairingCode(record)) continue
        const owner = owners.get(record.userid)
        if (!owner) { if (!only) total.unmapped++; continue }
        const individual = members.get(owner)!
        try {
          const result = await importRecord(pool,run,source,record,owner,actor,options)
          individual[result]++; total[result]++
        } catch (error) {
          individual.failed++; total.failed++
          individual.error = total.error = reason(error)
          if (record.id && record.id.length <= 1024) {
            await pendingEntry(pool,run,record,owner,error?.attachment ? 'pending_attachment' : 'pending',individual.error)
          }
        }
      }
      cursor = next.nextCursor || undefined
      if (!cursor) break
    }
  } catch (error) {
    // Tencent sheet versions may expire between runs. Re-enumerate the current version safely.
    cursor=undefined; pageError=true; total.failed++; total.error=reason(error)
  } finally { clearInterval(timer); await renewal }
  await transaction(pool,async db => {
    await checkLease(db,run)
    const at = new Date().toISOString(), more=!!cursor
    const result = {...total,at,more}
    await db.query(`INSERT INTO desk_wecom_form_progress(team_id,scope,cursor,last_run) VALUES ($1,$2,$3,$4::jsonb)
      ON CONFLICT(team_id,scope) DO UPDATE SET cursor=excluded.cursor,last_run=excluded.last_run`,
      [team,scope,cursor || null,JSON.stringify(result)])
    if (!only) for (const [id,counts] of members) {
      const individual = {...counts,at,more}
      if (pageError) {individual.error='读取表单分页失败，请稍后重试'; individual.failed++}
      await db.query(`INSERT INTO desk_wecom_form_progress(team_id,scope,last_run) VALUES($1,$2,$3::jsonb)
        ON CONFLICT(team_id,scope) DO UPDATE SET last_run=excluded.last_run`,[team,memberScope(id),JSON.stringify(individual)])
    }
    await db.query(`UPDATE desk_wecom_forms SET lease=NULL,lease_until=NULL,next_sync=CASE
      WHEN $3::boolean THEN next_sync WHEN $4::boolean THEN now() ELSE now()+interval '3 minutes' END
      WHERE team_id=$1 AND lease=$2`,[team,run.lease,!!only,more && !pageError])
  })
}

export async function syncDueWecomForms(pool: any, options: any = {}) {
  const abandoned = await pool.query(`SELECT DISTINCT s.team_id,s.lease FROM desk_wecom_form_staging s
    LEFT JOIN desk_wecom_forms f ON f.team_id=s.team_id AND f.lease=s.lease AND f.lease_until>now()
    WHERE f.team_id IS NULL AND s.created_at<now()-interval '1 day' LIMIT 20`)
  for (const row of abandoned.rows) {
    if (options.canRunTeam && !await options.canRunTeam(row.team_id)) continue
    try { await cleanup(pool,row.team_id,row.lease) }
    catch { console.error('企微暂存附件清理失败，将在下次同步时重试') }
  }
  const due = await pool.query(`SELECT team_id FROM desk_wecom_forms WHERE enabled AND next_sync<=now()
    AND (lease_until IS NULL OR lease_until<=now()) ORDER BY next_sync`)
  for (const {team_id} of due.rows) {
    if (options.canRunTeam && !await options.canRunTeam(team_id)) continue
    try { await runWecomForm(pool,team_id,options) } catch (error) {
      if (error?.statusCode !== 409) throw error
    }
  }
}
