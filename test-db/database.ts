import { randomBytes } from 'node:crypto'
import postgres, { type Sql } from 'postgres'
import { migrate } from '../src/db/migrate.ts'

const server = 'postgres://127.0.0.1:5433'
const owner = { username: 'codegate', password: process.env.POSTGRES_PASSWORD || 'codegate-local', onnotice: () => {} }
const apiPassword = process.env.API_DB_PASSWORD || 'codegate-api-local'

// Uses the running Postgres, but never the real database.
export async function withDatabase(use: (db: { owner: Sql; api: Sql }) => Promise<void>): Promise<void> {
  const name = `test_${randomBytes(6).toString('hex')}`
  const admin = postgres(`${server}/codegate`, owner)
  await admin`CREATE DATABASE ${admin(name)}`
  const db = {
    owner: postgres(`${server}/${name}`, owner),
    api: postgres(`${server}/${name}`, { username: 'codegate_api', password: apiPassword, onnotice: () => {} }),
  }
  try {
    await migrate(db.owner, apiPassword)
    await use(db)
  } finally {
    await Promise.all([db.owner.end({ timeout: 5 }), db.api.end({ timeout: 5 })])
    await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`
    await admin.end()
  }
}
