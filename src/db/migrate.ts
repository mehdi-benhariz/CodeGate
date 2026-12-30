import { readdirSync, readFileSync } from 'node:fs'
import type { Sql } from 'postgres'

const folder = new URL('./migrations/', import.meta.url)
const LOCK = 7_203_114

export async function migrate(sql: Sql): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${LOCK})`
    await tx`CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`
    const applied = new Set((await tx<{ name: string }[]>`SELECT name FROM migrations`).map((row) => row.name))
    for (const name of readdirSync(folder).sort()) {
      if (applied.has(name)) continue
      await tx.unsafe(readFileSync(new URL(name, folder), 'utf8'))
      await tx`INSERT INTO migrations (name) VALUES (${name})`
    }
  })
}
