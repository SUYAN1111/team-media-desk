import { createHash } from 'node:crypto'
import { httpError } from './jobs-feed.ts'
import { transaction } from './jobs.ts'
import { saveManualReading } from './jobs-metrics.ts'

// Preserve empty cells; quoted commas, doubled quotes and embedded newlines are common in exports.
function cells(input: string) {
  const first = input.split(/\r?\n/).find(row => row.trim()) || ''
  const delimiter = first.includes('\t')
    ? '\t'
    : first.includes('，')
      ? '，'
      : ','
  const rows = [],
    out = []
  let line = 1, startLine = 1
  let field = '',
    quoted = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === '"' && (quoted || !field.length)) {
      if (quoted && input[i + 1] === '"') {
        field += '"'
        i++
      } else quoted = !quoted
    } else if (!quoted && ch === delimiter) {
      out.push(field.trim())
      field = ''
    } else if (!quoted && ch === '\n') {
      out.push(field.trim())
      rows.push({ values: out.splice(0), line: startLine })
      startLine = line + 1
      field = ''
    } else field += ch
    if (ch === '\n') line++
  }
  if (quoted) throw httpError(400, 'CSV 引号没有配对')
  if (field || out.length) {
    out.push(field.trim())
    rows.push({ values: out, line: startLine })
  }
  return rows.filter(row => row.values.some(Boolean))
}
const legacy = ['日期', '平台', '阅读', '点赞', '评论', '转发', '收藏']
export async function importMetrics(pool, actor, csv) {
  if (typeof csv !== 'string' || !csv.trim() || csv.length > 150000)
    throw httpError(400, '请提供不超过 150000 字符的 CSV')
  const grid = cells(csv.replace(/^\uFEFF/, ''))
  const headerRow = grid.shift()
  let headers = headerRow?.values
  if (!headers?.length) throw httpError(400, 'CSV 缺少列名')
  const headerless = /^\d{4}-\d{2}-\d{2}/.test(headers[0])
  if (headerless) {
    grid.unshift(headerRow)
    headers = legacy
  }
  if (headers.some(h => !h) || new Set(headers).size !== headers.length)
    throw httpError(400, 'CSV 列名不能为空或重复')
  if (grid.length > 1000) throw httpError(400, '单次最多导入 1000 行')
  const errors = [],
    pending = []
  let saved = 0, alreadyClaimed = 0, unchanged = 0
  await transaction(pool, async (tx) => {
    for (const {line, values} of grid) {
      if (values.length !== headers.length) {
        errors.push({ line, reason: '列数与表头不同' })
        continue
      }
      const row = Object.fromEntries(headers.map((name, j) => [name, values[j]]))
      const key = createHash('sha256').update(JSON.stringify([actor.teamId, actor.id, row])).digest('hex')
      let id = row.deliveryId
      if (!id && row.platform && row.postId) {
        const { rows } = await tx.query(
          `SELECT d.id FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
          WHERE d.team_id=$1 AND d.owner_id=$2 AND d.status='sent' AND c.platform=$3
          AND ($3='x' OR c.target_id=$5)
          AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(d.receipt->'ids') v WHERE v=$4)`,
          [actor.teamId, actor.id, row.platform, row.postId, row.targetId || null]
        )
        if (rows.length === 1) id = rows[0].id
      }
      const owned = id
        ? (
            await tx.query(
              "SELECT actual_at FROM desk_deliveries WHERE team_id=$1 AND owner_id=$2 AND id=$3 AND status='sent'",
              [actor.teamId, actor.id, id]
            )
          ).rows[0]
        : null
      const complete =
        /^\d+$/.test(row.value || '') &&
        Number.isSafeInteger(Number(row.value)) &&
        row.metric &&
        row.metric.length <= 80 &&
        /(?:Z|[+-]\d\d:\d\d)$/i.test(row.observedAt || '') &&
        Number.isFinite(Date.parse(row.observedAt)) &&
        Date.parse(row.observedAt) <= Date.now() + 60000 &&
        (!owned || Date.parse(row.observedAt) >= new Date(owned.actual_at).getTime())
      if (!owned || !complete) {
        const reason = !owned ? '缺少可核实的本人平台投递' : '需要指标、实际值和发布后带时区的取数时间'
        const check = await tx.query(
          `INSERT INTO desk_metric_imports(id,team_id,owner_id,row_data,reason) VALUES($1,$2,$3,$4::jsonb,$5)
           ON CONFLICT(id) DO UPDATE SET reason=EXCLUDED.reason WHERE desk_metric_imports.resolved_at IS NULL RETURNING id`,
          [key, actor.teamId, actor.id, JSON.stringify(row), reason]
        )
        if (check.rowCount) pending.push({ id: key, line, reason, row })
        else alreadyClaimed++
        continue
      }
      const firstImport = await tx.query(
        `INSERT INTO desk_metric_imports(id,team_id,owner_id,row_data,reason,resolved_at) VALUES($1,$2,$3,'{}','',now())
         ON CONFLICT(id) DO UPDATE SET row_data='{}',reason='',resolved_at=now() WHERE desk_metric_imports.resolved_at IS NULL RETURNING id`,
        [key, actor.teamId, actor.id]
      )
      if (!firstImport.rowCount) { unchanged++; continue }
      await saveManualReading(
        tx,
        actor,
        { deliveryId: id, observedAt: row.observedAt, metric: row.metric, value: Number(row.value) },
        'csv'
      )
      saved++
    }
  })
  return { saved, pending, errors, alreadyClaimed, unchanged }
}
export function addImportRoutes(app, pool, base) {
  app.post(base + '/metrics/import', (req) => importMetrics(pool, req.actor, req.body?.csv))
  app.get(base + '/metrics/pending', async (req) => ({
    items: (
      await pool.query(
        `SELECT id,row_data AS row,reason FROM desk_metric_imports
    WHERE team_id=$1 AND owner_id=$2 AND resolved_at IS NULL ORDER BY created_at`,
        [req.actor.teamId, req.actor.id]
      )
    ).rows
  }))
  app.post(base + '/metrics/pending/:id', (req) =>
    transaction(pool, async (tx) => {
      const {
        rows: [item]
      } = await tx.query(
        'SELECT row_data FROM desk_metric_imports WHERE id=$1 AND team_id=$2 AND owner_id=$3 AND resolved_at IS NULL FOR UPDATE',
        [req.params.id, req.actor.teamId, req.actor.id]
      )
      if (!item) throw httpError(404, '未找到待认领行')
      const payload = { ...item.row_data, ...req.body }
      if (payload.value !== null && payload.value !== undefined && /^\d+$/.test(String(payload.value)))
        payload.value = Number(payload.value)
      const result = await saveManualReading(tx, req.actor, payload, 'csv')
      await tx.query("UPDATE desk_metric_imports SET resolved_at=now(),row_data='{}'::jsonb WHERE id=$1", [req.params.id])
      return result
    })
  )
}
