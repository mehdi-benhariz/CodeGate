import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import type { UsageStore } from '../api/clickhouse.ts'
import { AiCost, Change, FileHistory, Rework } from './change.ts'
import { fileHistories, scoreRework } from './score.ts'
import type { ChangeStore } from './store.ts'

const Repo = z.object({ repo: z.string().min(1).describe('For example "acme/pay", with the slash encoded as %2F.') })
const NotFound = z.object({ error: z.string() })
const ScoredChange = Change.omit({ files: true }).extend({
  rework: Rework,
  ai_cost: AiCost.nullable().describe('Requests on the branch since its previous merge. Null when none are recorded or ClickHouse is down.'),
})
export type ScoredChange = z.infer<typeof ScoredChange>

// Fastify logs the cause and sends only the status and the message.
const unavailable = (cause: unknown): never => {
  throw Object.assign(new Error('storage unavailable', { cause }), { statusCode: 503 })
}

export function reworkRoutes(app: FastifyInstance, changes: ChangeStore, usage: UsageStore): void {
  const typed = app.withTypeProvider<ZodTypeProvider>()

  typed.put(
    '/repos/:repo/changes',
    { schema: { summary: 'Replace the recorded history of a repo', params: Repo, body: z.array(Change), response: { 204: z.null() } } },
    async (request, reply) => {
      await changes.replaceAll(request.params.repo, request.body).catch(unavailable)
      return reply.code(204).send(null)
    },
  )

  typed.get(
    '/repos/:repo/changes',
    { schema: { summary: 'List changes with their rework and AI cost, newest first', params: Repo, response: { 200: z.array(ScoredChange), 404: NotFound } } },
    async (request, reply) => {
      const { repo } = request.params
      const all = await changes.list(repo).catch(unavailable)
      if (!all) return reply.code(404).send({ error: `no history for ${repo}, run codegate sync` })
      const costs = await usage.costOfLandings(repo, all).catch((err: unknown) => {
        request.log.error({ err }, 'could not read costs')
        return undefined
      })
      const now = new Date()
      return all.map(({ files, ...change }) => ({
        ...change,
        rework: scoreRework(all, { ...change, files }, now),
        ai_cost: costs?.get(change.sha) ?? null,
      }))
    },
  )

  typed.get(
    '/repos/:repo/files',
    { schema: { summary: 'List files with their past rework, most rewritten first', params: Repo, response: { 200: z.array(FileHistory), 404: NotFound } } },
    async (request, reply) => {
      const all = await changes.list(request.params.repo).catch(unavailable)
      if (!all) return reply.code(404).send({ error: `no history for ${request.params.repo}, run codegate sync` })
      return fileHistories(all, new Date())
    },
  )
}
