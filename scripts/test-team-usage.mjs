import assert from 'node:assert/strict'
import { embeddedPool, migrate } from '../service/db.ts'
import { consume, refund } from '../service/usage.ts'

const db = await embeddedPool()
try {
  await migrate(db)
  const args = ['demo', 'team', 'tavily', '2026-12']
  assert.equal(await consume(db, ...args, 1, 2), false)
  assert.equal((await db.query('SELECT count FROM desk_usage')).rowCount, 0)
  const grants = []
  for (let index = 0; index < 20; index++) grants.push(await consume(db, ...args, 10))
  assert.equal(grants.filter(Boolean).length, 10)
  assert.deepEqual((await db.query('SELECT count FROM desk_usage')).rows, [{ count: 10 }])
  await refund(db, ...args)
  assert.equal(await consume(db, ...args, 10), true)
  assert.deepEqual((await db.query('SELECT count FROM desk_usage')).rows, [{ count: 10 }])
  console.log('次数上限：首次超限不写入，20 次申请只通过 10 次，退回可重用。')
} finally {
  await db.end()
}
