import type { Sql } from 'postgres'
import { z } from 'zod'

const Sha = z.string().regex(/^[0-9a-f]{40,64}$/)

export const NewJob = z.object({
  repo: z.string().min(1).describe('The repo name. Jobs of one repo prefer the same worker.'),
  path: z.string().startsWith('/').describe('The folder of the repo. The workers must see it at the same path.'),
  base_sha: Sha,
  head_sha: Sha,
})
export type NewJob = z.infer<typeof NewJob>

export const Job = z.object({
  id: z.uuid(),
  repo: z.string(),
  state: z.enum(['queued', 'running', 'done', 'failed']),
  owner: z.string().nullable().describe('The worker that has the job, or finished it.'),
  attempts: z.number().int(),
  files_parsed: z.number().int().nullable(),
  files_reused: z.number().int().nullable().describe('Files the worker still had in memory from an earlier job.'),
  error: z.string().nullable(),
  result: z.unknown().describe('The impact report, once the state is done.'),
})
export type Job = z.infer<typeof Job>

export type JobQueue = {
  add(job: NewJob, analyzer: string): Promise<Job>
  get(id: string): Promise<Job | undefined>
}

export type ClaimedJob = { id: string; repo: string; path: string; base_sha: string; head_sha: string; attempts: number }
export type Outcome = { result: unknown; files_parsed: number; files_reused: number } | { error: string }

export const LEASE_SECONDS = 30
export const LIVE_SECONDS = 6
export const MAX_ATTEMPTS = 3
// After this wait any idle worker may take a job, so one busy repo cannot block its owner's queue.
export const STEAL_SECONDS = 2

export function jobQueue(sql: Sql): JobQueue {
  const columns = sql`id, repo, state, owner, attempts, files_parsed, files_reused, error, result`
  return {
    // The same commits and analyzer give the same result, so a repeated request returns the existing job. Only a failed one runs again.
    async add({ repo, path, base_sha, head_sha }, analyzer) {
      await sql`
        INSERT INTO jobs (repo, path, base_sha, head_sha, analyzer) VALUES (${repo}, ${path}, ${base_sha}, ${head_sha}, ${analyzer})
        ON CONFLICT (repo, base_sha, head_sha, analyzer) DO UPDATE
        SET state = 'queued', path = excluded.path, queued_at = now(), attempts = 0, owner = NULL, finished_at = NULL, error = NULL
        WHERE jobs.state = 'failed'`
      const [job] = await sql<Job[]>`
        SELECT ${columns} FROM jobs
        WHERE repo = ${repo} AND base_sha = ${base_sha} AND head_sha = ${head_sha} AND analyzer = ${analyzer}`
      return job!
    },
    async get(id) {
      const [job] = await sql<Job[]>`SELECT ${columns} FROM jobs WHERE id = ${id}`
      return job
    },
  }
}

// Every time comes from Postgres, so the clocks of the workers do not matter.
export function workerQueue(sql: Sql, worker: string) {
  return {
    // Also extends the lease of the job this worker has.
    async beat(): Promise<void> {
      await sql`INSERT INTO workers (id) VALUES (${worker}) ON CONFLICT (id) DO UPDATE SET heartbeat_at = now()`
      await sql`UPDATE jobs SET lease_until = now() + ${LEASE_SECONDS} * interval '1 second' WHERE owner = ${worker} AND state = 'running'`
      await sql`DELETE FROM workers WHERE heartbeat_at < now() - interval '1 minute'`
    },

    async leave(): Promise<void> {
      await sql`DELETE FROM workers WHERE id = ${worker}`
    },

    async waiting(): Promise<{ workers: string[]; repos: string[] }> {
      const [row] = await sql<{ workers: string[]; repos: string[] }[]>`
        SELECT
          ARRAY(SELECT id FROM workers WHERE heartbeat_at > now() - ${LIVE_SECONDS} * interval '1 second' ORDER BY id) AS workers,
          ARRAY(SELECT DISTINCT repo FROM jobs WHERE state IN ('queued', 'running') AND (state = 'queued' OR lease_until < now())) AS repos`
      return row!
    },

    async claim(preferred: string[], warm: string[]): Promise<ClaimedJob | undefined> {
      await sql`
        UPDATE jobs SET state = 'failed', lease_until = NULL, finished_at = now(), error = ${`${MAX_ATTEMPTS} workers stopped while running this job`}
        WHERE state = 'running' AND lease_until < now() AND attempts >= ${MAX_ATTEMPTS}`
      const [job] = await sql<ClaimedJob[]>`
        UPDATE jobs SET state = 'running', owner = ${worker}, attempts = attempts + 1, lease_until = now() + ${LEASE_SECONDS} * interval '1 second'
        WHERE id = (
          SELECT id FROM jobs
          WHERE (state = 'queued' AND (repo = ANY(${preferred}) OR queued_at < now() - ${STEAL_SECONDS} * interval '1 second'))
            OR (state = 'running' AND lease_until < now())
          ORDER BY repo = ANY(${preferred}) DESC, repo = ANY(${warm}) DESC, queued_at, id
          LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        RETURNING id, repo, path, base_sha, head_sha, attempts`
      return job
    },

    // A worker that lost its lease no longer owns the job, so its late answer changes nothing.
    async finish(id: string, outcome: Outcome): Promise<boolean> {
      const stored =
        'error' in outcome
          ? await sql`
              UPDATE jobs SET state = 'failed', error = ${outcome.error}, lease_until = NULL, finished_at = now()
              WHERE id = ${id} AND owner = ${worker} AND state = 'running'`
          : await sql`
              UPDATE jobs SET state = 'done', result = ${JSON.stringify(outcome.result)}::text::jsonb, lease_until = NULL, finished_at = now(),
                files_parsed = ${outcome.files_parsed}, files_reused = ${outcome.files_reused}
              WHERE id = ${id} AND owner = ${worker} AND state = 'running'`
      return stored.count === 1
    },
  }
}
