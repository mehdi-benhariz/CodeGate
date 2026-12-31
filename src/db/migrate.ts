import { readdirSync, readFileSync } from 'node:fs'
import type { Sql } from 'postgres'

const folder = new URL('./migrations/', import.meta.url)
const LOCK = 7_203_114

// The API and the workers own nothing here, so row-level security applies to them. LiteLLM gets no rights in this database.
// Roles belong to the whole server, not to one database. Only the stack itself sets them up.
export async function setRoles(owner: Sql, passwords: { codegate_api: string; codegate_worker: string; litellm: string }): Promise<void> {
  await owner.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${LOCK})`
    for (const [name, password] of Object.entries(passwords)) {
      const [role] = await tx`SELECT 1 FROM pg_roles WHERE rolname = ${name}`
      if (!role) await tx`CREATE ROLE ${tx(name)} LOGIN`
      const [quoted] = await tx<{ literal: string }[]>`SELECT quote_literal(${password}::text) AS literal`
      await tx.unsafe(`ALTER ROLE ${name} PASSWORD ${quoted!.literal}`)
    }
  })
}

// LiteLLM keeps its keys in a database of its own. Postgres cannot create one inside a transaction.
export async function createProxyDatabase(owner: Sql): Promise<void> {
  const [existing] = await owner`SELECT 1 FROM pg_database WHERE datname = 'litellm'`
  if (!existing) await owner`CREATE DATABASE litellm OWNER litellm`
}

// The roles must exist, because the migrations grant rights to them.
export async function migrate(owner: Sql): Promise<void> {
  await owner.begin(async (tx) => {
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
