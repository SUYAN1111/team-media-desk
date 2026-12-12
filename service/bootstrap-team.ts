export async function bootstrapTeam(pool: any, team: string, user: string, name: string, timezone: string, onCreate?: (db:any) => Promise<void>) {
  new Intl.DateTimeFormat('zh', { timeZone: timezone })
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    const fresh = await c.query(
      'INSERT INTO teams(id,name,timezone) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id',
      [team, name, timezone]
    )
    if (fresh.rowCount)
      await c.query("INSERT INTO team_members(team_id,user_id,role) VALUES($1,$2,'admin')", [team, user])
    if (fresh.rowCount) await onCreate?.(c)
    await c.query('COMMIT')
    return Boolean(fresh.rowCount)
  } catch (error) {
    await c.query('ROLLBACK')
    throw error
  } finally {
    c.release()
  }
}
