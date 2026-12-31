import { randomBytes } from 'node:crypto'
import postgres, { type Sql } from 'postgres'
import { migrate } from '../src/db/migrate.ts'

const server = 'postgres://127.0.0.1:5433'
const owner = { username: 'codegate', password: process.env.POSTGRES_PASSWORD || 'codegate-local', onnotice: () => {} }
export const passwords = {
  codegate_api: process.env.API_DB_PASSWORD || 'codegate-api-local',
  codegate_worker: process.env.WORKER_DB_PASSWORD || 'codegate-worker-local',
}

// Uses the running Postgres, but never the real database.
export async function withDatabase(use: (db: { owner: Sql; api: Sql; worker: Sql }) => Promise<void>): Promise<void> {
  const name = `test_${randomBytes(6).toString('hex')}`
  const admin = postgres(`${server}/codegate`, owner)
  await admin`CREATE DATABASE ${admin(name)}`
  const connect = (role: keyof typeof passwords) => postgres(`${server}/${name}`, { username: role, password: passwords[role], onnotice: () => {} })
  const db = {
    owner: postgres(`${server}/${name}`, owner),
    api: connect('codegate_api'),
    worker: connect('codegate_worker'),
  }
  try {
    await migrate(db.owner)
    await use(db)
  } finally {
    await Promise.all([db.owner.end({ timeout: 5 }), db.api.end({ timeout: 5 }), db.worker.end({ timeout: 5 })])
    await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`
    await admin.end()
  }
}
