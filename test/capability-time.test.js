import assert from 'node:assert/strict'
import test from 'node:test'
import { periodKey, periodRange, previousPeriod, teamDay } from '../service/team-time.ts'

test('用团队日期计数，跨上海午夜和洛杉矶夏令时', () => {
  const time = new Date('2026-12-31T17:00:00Z')
  assert.equal(teamDay('Asia/Shanghai', time), '2027-01-01')
  assert.equal(teamDay('UTC', time), '2026-12-31')
  for (const instant of ['2026-03-08T09:59:59Z', '2026-03-08T10:00:00Z'])
    assert.equal(teamDay('America/Los_Angeles', new Date(instant)), '2026-03-08')
})
test('周从周一开始，跨年期别与区间正确，结束日包含在内', () => {
  assert.equal(periodKey('week', '2027-01-01'), 'W2026-12-28')
  assert.deepEqual(periodRange('week', 'W2026-12-28'), { from: '2026-12-28', to: '2027-01-03' })
  assert.deepEqual(previousPeriod('month', '2026-01-05'), { key: '2025-12', from: '2025-12-01', to: '2025-12-31' })
  assert.deepEqual(periodRange('month', '2028-02'), { from: '2028-02-01', to: '2028-02-29' })
  assert.throws(() => periodKey('day', '2026-02-30'), RangeError)
})
