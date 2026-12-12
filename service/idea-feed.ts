import { createHash } from 'node:crypto'

// Only work done by the author makes a collected copy a separate team idea.
// Automatic summaries, canvas coordinates, labels and file display names are excluded.
function contentKey(row: any, source: any) {
  const text = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/gu, '') : ''
  const authorText = (field: 'summary' | 'outline') => text(
    Array.isArray(row.data?.reviewedFields) && row.data.reviewedFields.includes(field)
      ? row.data[field] : source.data?.[field]
  )
  const files = Array.isArray(row.data?.attachments) ? row.data.attachments : []
  const media = files.map((file: any) => typeof file === 'string' ? file : file?.id).filter(Boolean)
  const fields = [text(row.title), text(row.body), authorText('summary'), authorText('outline'), media.sort()]
  return 'v2:' + createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

export async function updateIdeaCopyFeed(tx: any, current: any) {
  if (current.entityType !== 'idea' || !current.data?.origin) return
  const { id, version, authorId } = current.data.origin
  const { rows: parents } = await tx.query(
    `SELECT v.snapshot FROM desk_versions v JOIN desk_records r USING(team_id,id)
     WHERE v.team_id=$1 AND v.id=$2 AND v.version=$3 AND r.kind='idea' AND r.author_id=$4`,
    [current.teamId, typeof id === 'string' ? id : null, Number.isSafeInteger(version) && version > 0 && version <= 2147483647 ? version : null, typeof authorId === 'string' ? authorId : null])
  const source = parents[0]?.snapshot
  const args = [current.teamId, current.id]
  const existing = (await tx.query('SELECT * FROM desk_idea_copy_feed WHERE team_id=$1 AND id=$2', args)).rows[0]
  let known = Boolean(source && source.entityType === 'idea' && source.authorId === authorId)
  let key = '', since = null, changed = null
  if (known) {
    const baseline = contentKey(source, source)
    let history
    if (existing?.verified && existing.version === current.version - 1 && existing.content_key.startsWith('v2:')) {
      key = existing.content_key
      since = existing.visible_since
      changed = existing.content_changed_at
      history = [current]
    } else {
      history = (await tx.query('SELECT snapshot FROM desk_versions WHERE team_id=$1 AND id=$2 ORDER BY version', args)).rows.map((r: any) => r.snapshot)
      known = history.length === current.version && history.every((r: any, i: number) => r.version === i+1)
    }
    for (const row of history) {
      const next = contentKey(row, source)
      if (next !== key) {
        const time = row.modifiedAt || row.firstPublishedAt || row.createdAt
        changed = time
        since = next === baseline ? null : since || time
        key = next
      }
    }
  }
  // Unverified legacy copies stay visible. No source card or personal record is rewritten.
  await tx.query(
    `INSERT INTO desk_idea_copy_feed(team_id,id,version,verified,content_key,visible_since,content_changed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT(team_id,id) DO UPDATE SET version=excluded.version,verified=excluded.verified,
       content_key=excluded.content_key,visible_since=excluded.visible_since,content_changed_at=excluded.content_changed_at`,
    [...args,current.version,known,key,since,changed])
}

export async function backfillIdeaCopies(tx: any) {
  const { rows } = await tx.query(
    `SELECT v.snapshot FROM desk_records d JOIN desk_versions v USING(team_id,id,version)
     LEFT JOIN desk_idea_copy_feed f USING(team_id,id)
     WHERE d.kind='idea' AND d.data ? 'origin'
       AND (d.version IS DISTINCT FROM f.version OR (f.verified AND f.content_key NOT LIKE 'v2:%'))`)
  for (const row of rows) await updateIdeaCopyFeed(tx,row.snapshot)
}
