import { timingSafeEqual } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { BranchSwitch } from './branch-switch.ts'
import type { UsageStore } from './clickhouse.ts'
import { parseBatch } from './llm-request.ts'

export type ServerDeps = { ingestToken: string; usage: UsageStore; logger?: boolean }

export function buildServer({ ingestToken, usage, logger = false }: ServerDeps): FastifyInstance {
  const app = Fastify({ logger, bodyLimit: 32 * 1024 * 1024 })
  const expected = Buffer.from(`Bearer ${ingestToken}`)

  app.get('/healthz', { logLevel: 'warn' }, async () => ({ ok: true }))

  app.register(async (secured) => {
    secured.addHook('onRequest', async (request, reply) => {
      const given = Buffer.from(request.headers.authorization ?? '')
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return reply.code(401).send({ error: 'invalid token' })
      }
    })

    secured.post('/ingest/litellm', async (request, reply) => {
      if (!Array.isArray(request.body)) {
        return reply.code(400).send({ error: 'expected a JSON array of records' })
      }
      const { rows, rejected } = parseBatch(request.body)
      if (rejected.length > 0) request.log.warn({ rejected }, 'rejected malformed records')
      if (rows.length > 0) {
        try {
          await usage.addRequests(rows)
        } catch (err) {
          request.log.error({ err, lost: rows.map((row) => row.request_id) }, 'could not store records')
          return reply.code(503).send({ error: 'storage unavailable' })
        }
      }
      return { stored: rows.length, rejected: rejected.length }
    })

    secured.post('/ingest/branch-switch', async (request, reply) => {
      const parsed = BranchSwitch.safeParse(request.body)
      if (!parsed.success) return reply.code(400).send({ error: 'invalid branch switch' })
      try {
        await usage.addBranchSwitch(parsed.data)
      } catch (err) {
        request.log.error({ err }, 'could not store branch switch')
        return reply.code(503).send({ error: 'storage unavailable' })
      }
      return reply.code(204).send()
    })
  })

  return app
}
