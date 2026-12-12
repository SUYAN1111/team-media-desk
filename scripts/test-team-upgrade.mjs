import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { embeddedPool, migrate } from '../service/db.ts'

async function seed(db) {
  const tx = await db.connect()
  try {
    for (const name of ['schema.sql', 'data.sql']) {
      const sql = await readFile(new URL('../test/fixtures/legacy-64027ef/' + name, import.meta.url), 'utf8')
      if (tx.exec) await tx.exec(sql)
      else await tx.query(sql)
    }
  } finally { tx.release() }
}

const original = {
  desk_records: ['id', ['first_published_at']],
  desk_versions: ['id,version', []],
  desk_files: ['id', ['created_at','upload_id','upload_cleanup_at']],
  desk_makings: ['id', ['entry', 'stage', 'need', 'draft_id', 'idea', 'package_reason', 'plan_confirmed_version',
    'run_ids', 'link_prompt', 'updated_at', 'plan_version', 'package_received_at']],
  desk_activity: ['metric,source_id', []],
  desk_connections: ['id', []],
  desk_deliveries: ['id', []],
  desk_observations: ['delivery_id,metric', []]
}
async function take(db) {
  const state = {}
  for (const [table, [order, added]] of Object.entries(original)) {
    state[table] = (await db.query('SELECT to_jsonb(t)-$1::text[] AS value FROM ' + table + ' t ORDER BY ' + order, [added]))
      .rows.map(row => row.value)
  }
  return state
}

export async function checkLegacyUpgrade(db, concurrent = false) {
  await seed(db)
  const before = await take(db)
  if (concurrent) await Promise.all([migrate(db), migrate(db)])
  else await migrate(db)
  assert.deepEqual(await take(db), before, '旧库的记录和原有字段应完整保留')
  const posts = async () => (await db.query(
    "SELECT id,platform_name,url,published_on::text,origin FROM desk_posts WHERE team_id='legacy' ORDER BY id")).rows
  const expected = [
    { id: 'link-one', platform_name: 'X', url: 'https://example.test/post', published_on: '2026-01-02', origin: 'legacy-link' },
    { id: 'link-two', platform_name: 'X', url: 'https://example.test/post', published_on: '2026-01-02', origin: 'legacy-link' }
  ]
  assert.deepEqual(await posts(), expected)
  const newer = async () => ({
    first: (await db.query("SELECT first_published_at::text AS value FROM desk_records WHERE id='old-material'")).rows[0].value,
    file: (await db.query("SELECT created_at::text AS value,upload_id,upload_cleanup_at FROM desk_files WHERE id='history-file'")).rows[0],
    stage: (await db.query("SELECT stage FROM desk_makings WHERE id='old-artifact'")).rows[0].stage
  })
  const migrated = await newer()
  assert.match(migrated.first, /2026-01-01/)
  assert.ok(migrated.file.value)
  assert.equal(migrated.file.upload_id,null)
  assert.equal(migrated.file.upload_cleanup_at,null)
  assert.equal((await db.query('SELECT count(*)::int AS n FROM desk_package_downloads')).rows[0].n,0)
  assert.equal(migrated.stage, 'done')
  await migrate(db)
  assert.deepEqual(await take(db), before)
  assert.deepEqual(await posts(), expected)
  assert.deepEqual(await newer(), migrated)
  console.log('冻结旧库：两条重复链接保留、空平台跳过，归档、附件、制作、API 投递和读数保持原值，重复迁移无变化。')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const db = await embeddedPool()
  try { await checkLegacyUpgrade(db) }
  finally { await db.end() }
}
