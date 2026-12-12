/** Calendar days for shared limits and reporting are always local to the team. */
export function teamDay(zone: string, at: Date) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
}
export async function teamClock(db, teamId: string, now?: Date) {
  const { rows: [team] } = await db.query('SELECT timezone, now() AS now FROM teams WHERE id=$1', [teamId])
  if (!team) throw Error('团队不存在')
  const at = now ?? new Date(team.now)
  return { zone: team.timezone, today: teamDay(team.timezone, at), now: at }
}

export type PeriodLevel = 'day'|'week'|'month'|'year'
const iso = (date: Date) => date.toISOString().slice(0, 10)
function dateAt(day: string) {
  const date = new Date(day + 'T00:00:00Z')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) || iso(date) !== day)
    throw new RangeError('日期格式无效')
  return date
}
export function calendarDaysBetween(from: string, to: string) {
  return (dateAt(to).getTime()-dateAt(from).getTime()) / 86400000
}
function shiftDays(date: Date, days: number) {
  date.setUTCDate(date.getUTCDate() + days)
  return date
}
export function periodKey(level: PeriodLevel, isoDay: string): string {
  const date = dateAt(isoDay)
  switch (level) {
    case 'day': return isoDay
    case 'week': return 'W' + iso(shiftDays(date, -((date.getUTCDay() + 6) % 7)))
    case 'month': return isoDay.slice(0, 7)
    case 'year': return isoDay.slice(0, 4)
  }
}
export function periodRange(level: PeriodLevel, key: string) {
  const from = level === 'week' ? key.slice(1) : level === 'month' ? key + '-01' : level === 'year' ? key + '-01-01' : key
  const end = dateAt(from)
  if (periodKey(level, from) !== key) throw new RangeError('期别格式无效')
  switch (level) {
    case 'week': shiftDays(end, 6); break
    case 'month': end.setUTCMonth(end.getUTCMonth() + 1, 0); break
    case 'year': end.setUTCMonth(12, 0); break
  }
  return { from, to: iso(end) }
}
export function previousPeriod(level: PeriodLevel, isoDay: string) {
  const current = periodRange(level, periodKey(level, isoDay))
  const key = periodKey(level, iso(shiftDays(dateAt(current.from), -1)))
  return { key, ...periodRange(level, key) }
}
