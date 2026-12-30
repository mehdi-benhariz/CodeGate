import { timingSafeEqual } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { parseBatch, type LlmRequest } from './llm-request.ts'

export type ServerDeps = {
  ingestToken: string
  insert: (rows: LlmRequest[]) => Promise<void>
  logger?: boolean
}

export function buildServer({ ingestToken, insert, logger = false }: ServerDeps): FastifyInstance {
  const app = Fastify({ logger, bodyLimit: 32 * 1024 * 1024 })
  const expected = Buffer.from(`Bearer ${ingestToken}`)

  app.get('/healthz', { logLevel: 'warn' }, async () => ({ ok: true }))

  app.post('/ingest/litellm', async (request, reply) => {
    const given = Buffer.from(request.headers.authorization ?? '')
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return reply.code(401).send({ error: 'invalid ingest token' })
    }
    if (!Array.isArray(request.body)) {
      return reply.code(400).send({ error: 'expected a JSON array of records' })
    }

    const { rows, rejected } = parseBatch(request.body)
    if (rejected.length > 0) request.log.warn({ rejected }, 'rejected malformed records')

    if (rows.length > 0) {
      try {
        await insert(rows)
      } catch (err) {
        request.log.error({ err, lost: rows.map((row) => row.request_id) }, 'could not store records')
        return reply.code(503).send({ error: 'storage unavailable' })
      }
    }
    return { stored: rows.length, rejected: rejected.length }
  })

  return app
}
