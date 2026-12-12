import { randomUUID } from 'node:crypto'
import { existingHotIdea, find, transaction } from './core.ts'
import { httpError } from './jobs-feed.ts'

const prefix = '/v1/teams/:teamId'

export function noteBody(value: unknown) {
  if (typeof value !== 'string' || value.length > 12000) throw httpError(400, '笔记最多 12000 字')
  return value
}

export async function insertHotNote(tx, actor, ideaId: string, draft: string) {
  if (!draft.trim()) throw httpError(422, '先写一点笔记再保存')
  const { rows } = await tx.query(
    'INSERT INTO desk_hot_idea_notes(team_id,idea_id,id,author_id,draft) VALUES($1,$2,$3,$4,$5) RETURNING id,version,draft',
    [actor.teamId, ideaId, randomUUID(), actor.id, draft])
  return rows[0]
}

function visibility(value: unknown = 'public') {
  if (value !== 'public' && value !== 'private') throw httpError(400, '请选择公开或仅自己可见')
  return value
}

async function visibleNotes(tx: any, actor: any, ideaId: string) {
  await find(tx, actor, 'idea', ideaId)
  const { rows } = await tx.query(
    'SELECT id,idea_id AS "ideaId",author_id AS "authorId",body,visibility,version,modified_at AS "modifiedAt", CASE WHEN author_id=$3 THEN draft END AS draft FROM desk_hot_idea_notes WHERE team_id=$1 AND idea_id=$2 AND (author_id=$3 OR (visibility=\'public\' AND body<>\'\')) ORDER BY created_at,id',
    [actor.teamId, ideaId, actor.id]
  )
  return { items: rows }
}

export function registerHotIdeaNotes(app: any, pool: any) {
  app.get(prefix + '/ideas/:id/hot-notes', req => transaction(pool, req, false,
    (tx, actor) => visibleNotes(tx, actor, req.params.id)))

  app.get(prefix + '/hotspots/idea-notes', req => transaction(pool, req, false, async (tx, actor) => {
    const idea = await existingHotIdea(tx, actor, req.query)
    if (!idea) return { ideaId: null, items: [] }
    return { ideaId: idea.id, ...await visibleNotes(tx, actor, idea.id) }
  }))

  app.post(prefix + '/ideas/:id/hot-notes', req => transaction(pool, req, true, async (tx, actor) => {
    const idea = await find(tx, actor, 'idea', req.params.id, { lock: true })
    if (idea.data?.source?.type !== 'hot') throw httpError(422, '此灵感没有热点来源')
    const draft = noteBody(req.body?.draft)
    return { ideaId: idea.id, ...await insertHotNote(tx, actor, idea.id, draft) }
  }))

  app.patch(prefix + '/ideas/:id/hot-notes/:noteId', req => transaction(pool, req, true, async (tx, actor) => {
    const idea = await find(tx, actor, 'idea', req.params.id, { lock: true })
    const { noteId } = req.params
    const key = [actor.teamId, idea.id, noteId, actor.id]
    const { rows: [note] } = await tx.query(
      'SELECT * FROM desk_hot_idea_notes WHERE team_id=$1 AND idea_id=$2 AND id=$3 AND author_id=$4 FOR UPDATE', key
    )
    if (!note) throw httpError(404, '笔记不存在或不可编辑')
    if (req.body?.version !== note.version) throw httpError(409, '笔记有新版本，请重新打开')
    let { draft, body, visibility: audience } = note
    if (req.body.draft !== undefined) draft = noteBody(req.body.draft)
    if (req.body.finish === true) {
      if (!draft.trim()) throw httpError(422, '请填写要完成的笔记')
      body = draft
      draft = ''
      audience = visibility(req.body.visibility)
    } else if (req.body.visibility !== undefined) {
      if (!body) throw httpError(422, '先完成笔记，再切换公开范围')
      audience = visibility(req.body.visibility)
    }
    const { rows: [saved] } = await tx.query(
      "UPDATE desk_hot_idea_notes SET draft=$5,body=$6,visibility=$7,version=version+1,modified_at=now()," +
      "first_public_at=CASE WHEN $7='public' AND $6<>'' THEN coalesce(first_public_at,now()) ELSE first_public_at END " +
      'WHERE team_id=$1 AND idea_id=$2 AND id=$3 AND author_id=$4 RETURNING id,idea_id AS "ideaId",author_id AS "authorId",version,draft,body,visibility',
      [...key, draft, body, audience]
    )
    return saved
  }))
}
