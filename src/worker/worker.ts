import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Sql } from 'postgres'
import { createGit } from '../analyzer/git.ts'
import { analyzeCommits } from '../analyzer/run.ts'
import { reasonOf } from '../client.ts'
import { factsCache } from './cache.ts'
import { workerQueue, type ClaimedJob, type Outcome } from './jobs.ts'
import { createRing } from './ring.ts'

const POLL_MS = 250
const BEAT_MS = 2_000
const MAX_CACHED_FILES = 20_000

// Decides which waiting repos a worker takes at once, and whether it favours repos it has in memory.
export type Policy = { takes(repo: string, worker: string, live: string[]): boolean; favoursWarm: boolean }
export const ring: Policy = { takes: (repo, worker, live) => createRing(live)(repo) === worker, favoursWarm: true }

export async function runWorker(options: { sql: Sql; id: string; stop: AbortSignal; policy?: Policy; log(message: string, details: object): void }): Promise<void> {
  const { sql, id, stop, policy = ring, log } = options
  const queue = workerQueue(sql, id)
  const cache = factsCache(MAX_CACHED_FILES)
  const warm = new Set<string>()

  const run = async ({ path, base_sha, head_sha }: ClaimedJob): Promise<Outcome> => {
    const [hits, misses] = [cache.hits, cache.misses]
    if (!existsSync(path)) return { error: `the workers cannot see ${path}. Set REPOS_DIR to a folder that contains it and run make up` }
    try {
      const result = await analyzeCommits(createGit(path), base_sha, head_sha, cache)
      return { result, files_parsed: cache.misses - misses, files_reused: cache.hits - hits }
    } catch (err) {
      return { error: reasonOf(err) }
    }
  }

  const beat = () => queue.beat().catch((err: unknown) => log('heartbeat failed', { reason: reasonOf(err) }))
  await beat()
  const timer = setInterval(beat, BEAT_MS)
  try {
    while (!stop.aborted) {
      try {
        const { workers, repos } = await queue.waiting()
        const job = repos.length > 0 ? await queue.claim(repos.filter((repo) => policy.takes(repo, id, workers)), policy.favoursWarm ? [...warm] : []) : undefined
        if (job) {
          const outcome = await run(job)
          warm.add(job.repo)
          const stored = await queue.finish(job.id, outcome)
          log(stored ? 'job finished' : 'job was taken over by another worker', { job: job.id, repo: job.repo, ...('error' in outcome ? outcome : { parsed: outcome.files_parsed, reused: outcome.files_reused }) })
          continue
        }
      } catch (err) {
        // Postgres is away. The lease returns an unfinished job to the queue.
        log('queue not reachable', { reason: reasonOf(err) })
      }
      await sleep(POLL_MS, undefined, { signal: stop }).catch(() => {})
    }
  } finally {
    clearInterval(timer)
    await queue.leave().catch(() => {})
  }
}
