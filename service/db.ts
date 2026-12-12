import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { PGlite } from '@electric-sql/pglite'
import { backfillIdeaCopies } from './idea-feed.ts'
import { backfillHotSearch } from './hotspot-search.ts'

// The embedded database uses the PostgreSQL engine and owns one connection.
// Hold that connection until release() so unrelated requests cannot join its transaction.
export async function embeddedPool(directory?: string) {
  const engine = await PGlite.create(directory)
  let waiting = Promise.resolve()
  async function connect() {
    const previous = waiting
    let release!: () => void
    waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    return {
      async query(sql: string, values?: unknown[]) {
        const result = await engine.query(sql, values)
        return { rows: result.rows, rowCount: result.affectedRows || result.rows.length }
      },
      exec: (sql: string) => engine.exec(sql),
      release
    }
  }
  return {
    connect,
    async query(sql: string, values?: unknown[]) {
      const conn = await connect()
      try {
        return await conn.query(sql, values)
      } finally {
        conn.release()
      }
    },
    end: () => engine.close()
  }
}

export function productionPool() {
  if (!process.env.DATABASE_URL) throw new Error('需要 DATABASE_URL')
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ...(process.env.TEAM_MEDIA_CLOUDBASE === '1' ? {
      options: '-c search_path=team_media_desk,pg_catalog',
      max: 5,
      connectionTimeoutMillis: 8000
    } : {})
  })
  pool.on('error', (error: any) => {
    const code = typeof error.code === 'string' && /^[A-Za-z0-9_]{2,40}$/.test(error.code) ? error.code : ''
    console.error('PostgreSQL 空闲连接中断', code)
  })
  return pool
}

export async function migrate(pool: any) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (!client.exec) await client.query('SELECT pg_advisory_xact_lock(722841637)')
    if (!client.exec && process.env.TEAM_MEDIA_CLOUDBASE === '1') {
      const { rows:[target] } = await client.query("SELECT to_regnamespace('team_media_desk') AS schema")
      if (!target.schema) await client.query('CREATE SCHEMA team_media_desk')
      await client.query('REVOKE ALL ON SCHEMA team_media_desk FROM PUBLIC')
      const { rows } = await client.query('SELECT current_schema() AS schema')
      if (rows[0].schema !== 'team_media_desk') throw Error('无法使用工作台专用数据库 schema')
    }
    const migrations = [
      'schema.sql', 'core.sql', 'jobs.sql', 'creation.sql', 'extras.sql', 'calendar.sql',
      'accounts.sql', 'dashboard.sql', 'team-publish-x.sql', 'team-publish-telegram.sql',
      'lifecycle.sql', 'creator-review.sql', 'hotspot-search.sql', 'wecom-forms.sql', 'wecom-worker-sites.sql',
      'plugin-discovery.sql', 'capability.sql', 'invitations.sql'
    ]
    for (const file of migrations) {
      const sql = await readFile(new URL(file, import.meta.url), 'utf8')
      if (client.exec) await client.exec(sql)
      else await client.query(sql)
    }
    await backfillIdeaCopies(client)
    await backfillHotSearch(client)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
