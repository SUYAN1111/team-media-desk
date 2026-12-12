function checkAmount(amount: number) {
  if (!Number.isInteger(amount) || amount < 1 || amount > 2147483647)
    throw new RangeError('用量必须为正整数')
}

export async function usedQuota(db, teamId, subject, kind, period) {
  const {rows:[row]}=await db.query(
    'SELECT count FROM desk_usage WHERE team_id=$1 AND subject=$2 AND kind=$3 AND period=$4',
    [teamId,subject,kind,period])
  return row?.count??0
}

/** Reserves quota atomically. Pass the same transaction as the operation registration. */
export async function consume(tx, teamId, subject, kind, period, limit: number, amount = 1) {
  checkAmount(amount)
  if (!Number.isInteger(limit) || limit < 0 || limit > 2147483647) throw new RangeError('额度无效')
  const { rowCount } = await tx.query(
    "INSERT INTO desk_usage(team_id,subject,kind,period,count) " +
    "SELECT $1,$2,$3,$4,$5::integer WHERE $5::integer <= $6::integer " +
    "ON CONFLICT (team_id,subject,kind,period) DO UPDATE SET count=desk_usage.count+EXCLUDED.count " +
    "WHERE desk_usage.count <= $6::integer-EXCLUDED.count RETURNING count",
    [teamId, subject, kind, period, amount, limit]
  )
  return rowCount > 0
}

/** Refunds a reservation. The caller owns idempotency for the related external operation. */
export async function refund(tx, teamId, subject, kind, period, amount = 1) {
  checkAmount(amount)
  await tx.query(
    'UPDATE desk_usage SET count=greatest(count-$5::integer,0) WHERE team_id=$1 AND subject=$2 AND kind=$3 AND period=$4',
    [teamId, subject, kind, period, amount]
  )
}
