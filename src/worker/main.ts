import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import postgres from 'postgres'
import { z } from 'zod'
import { runWorker } from './worker.ts'

const { DATABASE_URL } = z.object({ DATABASE_URL: z.string().min(1) }).parse(process.env)
const sql = postgres(DATABASE_URL, { onnotice: () => {}, max: 3, connect_timeout: 5 })
const id = `${hostname()}-${randomUUID().slice(0, 8)}`
const log = (message: string, details: object) => console.log(JSON.stringify({ time: Date.now(), worker: id, msg: message, ...details }))

const stop = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort())

log('worker started', {})
await runWorker({ sql, id, stop: stop.signal, log })
await sql.end({ timeout: 5 })
