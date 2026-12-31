import postgres from 'postgres'
import { z } from 'zod'
import { ollama } from '../assets/embed.ts'
import { postgresAssets } from '../assets/store.ts'
import { postgresChanges } from '../rework/store.ts'
import { jobQueue } from '../worker/jobs.ts'
import { clickHouseStore } from './clickhouse.ts'
import { buildServer } from './server.ts'

const env = z
  .object({
    PORT: z.coerce.number().int().default(8080),
    INGEST_TOKEN: z.string().min(1),
    CLICKHOUSE_URL: z.url(),
    DATABASE_URL: z.string().min(1),
    OLLAMA_URL: z.url(),
    CLICKHOUSE_USER: z.string().min(1),
    CLICKHOUSE_PASSWORD: z.string().min(1),
  })
  .parse(process.env)

const sql = postgres(env.DATABASE_URL, { onnotice: () => {}, connect_timeout: 5 })

const app = buildServer({
  changes: postgresChanges(sql),
  jobs: jobQueue(sql),
  assets: postgresAssets(sql, ollama(env.OLLAMA_URL)),
  ingestToken: env.INGEST_TOKEN,
  usage: clickHouseStore({
    url: env.CLICKHOUSE_URL,
    user: env.CLICKHOUSE_USER,
    password: env.CLICKHOUSE_PASSWORD,
  }),
  logger: true,
})

app.addHook('onClose', () => sql.end({ timeout: 5 }))
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void app.close())
await app.listen({ host: '0.0.0.0', port: env.PORT })
