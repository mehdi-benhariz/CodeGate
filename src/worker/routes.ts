import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { unavailable } from '../api/errors.ts'
import { Job, NewJob, type JobQueue } from './jobs.ts'

// Changes whenever the analyzer or its parser does, so an old result is never returned for new code.
function analyzerVersion(): string {
  const hash = createHash('sha256').update(readFileSync(new URL('../../package-lock.json', import.meta.url)))
  const folder = new URL('../analyzer/', import.meta.url)
  for (const file of readdirSync(folder).sort()) hash.update(readFileSync(new URL(file, folder)))
  return hash.digest('hex').slice(0, 16)
}

export function jobRoutes(app: FastifyInstance, jobs: JobQueue): void {
  const typed = app.withTypeProvider<ZodTypeProvider>()
  const analyzer = analyzerVersion()

  typed.post(
    '/jobs',
    { schema: { summary: 'Queue an impact analysis. The same commits give the same job', body: NewJob, response: { 202: Job } } },
    async (request, reply) => reply.code(202).send(await jobs.add(request.body, analyzer).catch(unavailable)),
  )

  typed.get(
    '/jobs/:id',
    { schema: { summary: 'Read a job and its result', params: z.object({ id: z.uuid() }), response: { 200: Job, 404: z.object({ error: z.string() }) } } },
    async (request, reply) => (await jobs.get(request.params.id).catch(unavailable)) ?? reply.code(404).send({ error: 'job not found' }),
  )
}
