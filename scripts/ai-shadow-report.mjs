// Summarise a TEAM_AI_SHADOW_REPORT file: one line per card stage, then each failure's reason.
import { readFileSync } from 'node:fs'

const rows = readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
const groups = new Map()
for (const row of rows) groups.set(row.label, [...(groups.get(row.label) ?? []), row])
const order = label => label.replace(/^T(\d+)/, (_, n) => 'T' + n.padStart(2, '0'))
for (const label of [...groups.keys()].sort((a, b) => order(a).localeCompare(order(b)))) {
  const list = groups.get(label)
  const ok = list.filter(row => row.ok).length
  const retried = list.filter(row => row.ok && row.retried).length
  const slowest = Math.max(...list.flatMap(row => row.calls.map(call => call.ms)))
  console.log(`${ok === list.length ? '通过' : '失败'}  ${label.padEnd(18)} ${ok}/${list.length}` +
    (retried ? `（${retried} 次靠重试）` : '') + `  最慢 ${(slowest / 1000).toFixed(0)} 秒`)
}
const failed = rows.filter(row => !row.ok)
for (const row of failed) {
  console.log('\n--- ' + row.label + '（' + row.script + '）原因：' + row.reason + (row.error ? ' ' + row.error : ''))
  for (const call of row.calls) console.log(`  [${call.maxTokens} tokens, ${call.finish}] ` + (call.text ?? '').slice(0, 800))
}
console.log(`\n合计 ${rows.length - failed.length}/${rows.length} 通过`)
