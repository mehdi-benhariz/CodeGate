import { z } from 'zod'
import { clickHouseInsert } from './clickhouse.ts'
import { buildServer } from './server.ts'

const env = z
  .object({
    PORT: z.coerce.number().int().default(8080),
    INGEST_TOKEN: z.string().min(1),
    CLICKHOUSE_URL: z.url(),
    CLICKHOUSE_USER: z.string().min(1),
    CLICKHOUSE_PASSWORD: z.string().min(1),
  })
  .parse(process.env)

const app = buildServer({
  ingestToken: env.INGEST_TOKEN,
  insert: clickHouseInsert({
    url: env.CLICKHOUSE_URL,
    user: env.CLICKHOUSE_USER,
    password: env.CLICKHOUSE_PASSWORD,
  }),
  logger: true,
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void app.close())
await app.listen({ host: '0.0.0.0', port: env.PORT })
