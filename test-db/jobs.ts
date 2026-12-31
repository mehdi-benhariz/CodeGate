import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Sql } from 'postgres'
import { withEmptyRepo } from '../test/repo.ts'
import { analyzeCommits } from '../src/analyzer/run.ts'
import { jobQueue, MAX_ATTEMPTS, workerQueue, type NewJob } from '../src/worker/jobs.ts'
import { runWorker } from '../src/worker/worker.ts'
import { withDatabase } from './database.ts'

const job = (repo: string, digit = 'a'): NewJob => ({ repo, path: `/none/${repo}`, base_sha: 'b'.repeat(40), head_sha: digit.repeat(40) })
const done = { result: { ok: true }, files_parsed: 1, files_reused: 0 }
const expireLeases = (owner: Sql) => owner`UPDATE jobs SET lease_until = now() - interval '1 second' WHERE state = 'running'`
const age = (owner: Sql) => owner`UPDATE jobs SET queued_at = queued_at - interval '1 minute'`

test('the same commits give one job, and only a failed job runs again', () =>
  withDatabase(async ({ api, worker }) => {
    const queue = jobQueue(api)
    const added = await Promise.all(Array.from({ length: 10 }, () => queue.add(job('pay'), 'v1')))
    assert.equal(new Set(added.map(({ id }) => id)).size, 1)
    assert.notEqual((await queue.add(job('pay'), 'v2')).id, added[0]!.id, 'a new analyzer version is a new job')

    const w = workerQueue(worker, 'w')
    const claimed = (await w.claim(['pay'], []))!
    await w.finish(claimed.id, { error: 'broken' })
    assert.deepEqual([(await queue.get(claimed.id))!.state, (await queue.get(claimed.id))!.error], ['failed', 'broken'])
    const again = await queue.add(job('pay'), claimed.id === added[0]!.id ? 'v1' : 'v2')
    assert.deepEqual([again.id, again.state, again.attempts], [claimed.id, 'queued', 0])

    const second = (await w.claim(['pay'], []))!
    await w.finish(second.id, done)
    assert.equal((await queue.get(second.id))!.state, 'done')
  }))

test('fifty workers claiming at once never share a job', () =>
  withDatabase(async ({ api, worker }) => {
    const queue = jobQueue(api)
    await Promise.all(Array.from({ length: 30 }, (_, i) => queue.add(job(`repo-${i}`), 'v1')))
    const repos = Array.from({ length: 30 }, (_, i) => `repo-${i}`)
    const claims = await Promise.all(Array.from({ length: 50 }, (_, i) => workerQueue(worker, `w${i}`).claim(repos, [])))
    const ids = claims.flatMap((claim) => (claim ? [claim.id] : []))
    assert.deepEqual([ids.length, new Set(ids).size], [30, 30])
  }))

test('another worker waits before it takes a job, and prefers a repo it already knows', () =>
  withDatabase(async ({ owner, api, worker }) => {
    const queue = jobQueue(api)
    await queue.add(job('cold'), 'v1')
    await queue.add(job('warm'), 'v1')
    const other = workerQueue(worker, 'other')
    assert.equal(await other.claim([], ['warm']), undefined)
    await age(owner)
    assert.equal((await other.claim([], ['warm']))?.repo, 'warm')
    assert.equal((await other.claim([], ['warm']))?.repo, 'cold')
  }))

test('a job of a dead worker moves on, and its late answer is ignored', () =>
  withDatabase(async ({ owner, api, worker }) => {
    const { id } = await jobQueue(api).add(job('pay'), 'v1')
    const [dead, next] = [workerQueue(worker, 'dead'), workerQueue(worker, 'next')]
    await dead.claim(['pay'], [])
    assert.equal(await next.claim(['pay'], []), undefined, 'the lease still holds')
    await expireLeases(owner)
    assert.equal((await next.claim([], []))?.id, id)
    assert.equal(await dead.finish(id, { ...done, result: 'late' }), false)
    assert.equal(await next.finish(id, { ...done, result: 'right' }), true)
    assert.equal(await dead.finish(id, { error: 'late' }), false)
    const stored = await jobQueue(api).get(id)
    assert.deepEqual([stored!.state, stored!.result, stored!.owner, stored!.attempts], ['done', 'right', 'next', 2])
  }))

test('a heartbeat keeps the lease, and a job that keeps stopping workers fails', () =>
  withDatabase(async ({ owner, api, worker }) => {
    const { id } = await jobQueue(api).add(job('pay'), 'v1')
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const w = workerQueue(worker, `w${i}`)
      assert.equal((await w.claim(['pay'], []))?.id, id)
      await expireLeases(owner)
      await w.beat()
      assert.equal(await workerQueue(worker, 'thief').claim(['pay'], []), undefined)
      await expireLeases(owner)
    }
    assert.equal(await workerQueue(worker, 'last').claim(['pay'], []), undefined)
    assert.match((await jobQueue(api).get(id))!.error!, /3 workers stopped/)
  }))

test('workers cannot read assets, users or cost history', () =>
  withDatabase(async ({ worker }) => {
    for (const table of ['assets', 'asset_versions', 'chunks', 'users', 'changes']) {
      await assert.rejects(worker`SELECT * FROM ${worker(table)}`, /permission denied/, table)
    }
    await assert.rejects(worker`SELECT user_for_token('x')`, /permission denied/)
  }))

test('a worker gives the same report as a local run, and reuses files for the next job', () =>
  withDatabase(async ({ api, worker }) =>
    withEmptyRepo(async (repo) => {
      const base_sha = repo.commit({ 'a.ts': 'export const a = 1', 'app.ts': "import { a } from './a'\napp.get('/x', () => a)" })
      const first = repo.commit({ 'a.ts': 'export const a = 2' })
      const second = repo.commit({ 'a.ts': 'export const a = 3' })
      const queue = jobQueue(api)
      const path = repo.read.root()
      const ids = [await queue.add({ repo: 'pay', path, base_sha, head_sha: first }, 'v1'), await queue.add({ repo: 'pay', path, base_sha, head_sha: second }, 'v1'), await queue.add(job('missing'), 'v1')].map(({ id }) => id)
      const stop = new AbortController()
      const running = runWorker({ sql: worker, id: 'w', stop: stop.signal, log: () => {} })
      const finished = async () => (await Promise.all(ids.map((id) => queue.get(id)))).map((found) => found!)
      while ((await finished()).some(({ state }) => state === 'queued' || state === 'running')) await new Promise((next) => setTimeout(next, 50))
      stop.abort()
      await running
      const [one, two, missing] = await finished()
      assert.deepEqual(one!.result, JSON.parse(JSON.stringify(await analyzeCommits(repo.read, base_sha, first))))
      assert.deepEqual([one!.files_parsed, one!.files_reused, two!.files_parsed, two!.files_reused], [3, 0, 1, 2])
      assert.match(missing!.error!, /Set REPOS_DIR/)
      assert.equal((await worker`SELECT * FROM workers`).length, 0, 'a stopped worker leaves the ring')
    }),
  ))
