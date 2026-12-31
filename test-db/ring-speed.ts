import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { jobQueue } from '../src/worker/jobs.ts'
import { ring, runWorker, type Policy } from '../src/worker/worker.ts'
import { passwords, withDatabase } from './database.ts'

const [WORKERS, REPOS, JOBS, FILES] = [3, 12, 96, 150]
const RUNS = 2
const policies = {
  plain: { takes: () => true, favoursWarm: false },
  warm: { takes: () => true, favoursWarm: true },
  ring,
} satisfies Record<string, Policy>
type Mode = keyof typeof policies

// This file also is the worker process, so each worker has its own memory and CPU as in Docker.
if (process.argv[2]) {
  const [, , url, id, mode] = process.argv as [string, string, string, string, Mode]
  const sql = postgres(url, { username: 'codegate_worker', password: passwords.codegate_worker, max: 3, onnotice: () => {} })
  const stop = new AbortController()
  process.once('SIGTERM', () => stop.abort())
  await runWorker({ sql, id, stop: stop.signal, log: () => {}, policy: policies[mode] })
  await sql.end()
  process.exit()
}

// Real source files of this project's dependencies, renamed per repo so that no two repos share a file.
function createRepos(folder: string): { path: string; commits: string[] }[] {
  const source = fileURLToPath(new URL('../node_modules/fastify/', import.meta.url))
  const files = readdirSync(source, { recursive: true, encoding: 'utf8' })
    .filter((path) => /\.(js|ts)$/.test(path))
    .map((path) => readFileSync(join(source, path), 'utf8'))
    .filter((text) => text.length > 2_000 && text.length < 30_000)
    .slice(0, FILES)
  return Array.from({ length: REPOS }, (_, r) => {
    const path = join(folder, `repo-${r}`)
    mkdirSync(path)
    const git = (...args: string[]) => execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim()
    git('init', '-q')
    files.forEach((text, i) => writeFileSync(join(path, `f${i}.js`), `// repo ${r}\n${text}`))
    const commits = Array.from({ length: JOBS / REPOS + 1 }, (_, c) => {
      writeFileSync(join(path, 'f0.js'), `export const version = ${c}\n`)
      git('add', '-A')
      git('commit', '-q', '--no-verify', '-m', `c${c}`)
      return git('rev-parse', 'HEAD')
    })
    return { path, commits }
  })
}

async function measure(mode: Mode, repos: ReturnType<typeof createRepos>, arrival: 'burst' | 'steady') {
  let result = { seconds: 0, reused: 0, perJob: 0 }
  await withDatabase(async ({ owner, api }) => {
    const url = `postgres://127.0.0.1:5433/${api.options.database}`
    const workers = Array.from({ length: WORKERS }, (_, i) => spawn(process.execPath, [fileURLToPath(import.meta.url), url, `worker-${i}`, mode], { stdio: 'inherit' }))
    try {
      while ((await owner`SELECT 1 FROM workers`).length < WORKERS) await sleep(50)
      const queue = jobQueue(api)
      const started = performance.now()
      for (let c = 1; c <= JOBS / REPOS; c++) {
        for (const [r, { path, commits }] of repos.entries()) {
          await queue.add({ repo: `repo-${r}`, path, base_sha: commits[c - 1]!, head_sha: commits[c]! }, 'bench')
          if (arrival === 'steady') await sleep(60)
        }
      }
      while ((await owner`SELECT 1 FROM jobs WHERE state IN ('queued', 'running') LIMIT 1`).length > 0) await sleep(50)
      const [row] = await owner`
        SELECT count(*) FILTER (WHERE state = 'done')::int AS done, sum(files_reused)::float / sum(files_reused + files_parsed) AS reused,
          extract(epoch FROM avg(finished_at - queued_at))::float AS wait FROM jobs`
      if (row!.done !== JOBS) throw new Error(`${row!.done} of ${JOBS} jobs finished`)
      result = { seconds: (performance.now() - started) / 1000, reused: row!.reused, perJob: row!.wait }
    } finally {
      await Promise.all(workers.map((child) => new Promise((ended) => (child.once('exit', ended), child.kill('SIGTERM')))))
    }
  })
  return result
}

const folder = mkdtempSync(join(tmpdir(), 'codegate-ring-'))
try {
  const repos = createRepos(folder)
  const modes = Object.keys(policies) as Mode[]
  console.log(`${JOBS} jobs over ${REPOS} repos, ${WORKERS} workers`)
  for (const arrival of ['burst', 'steady'] as const) {
    for (let run = 0; run < RUNS; run++) {
      // Alternate the order, so a warm disk cache does not favour one side.
      for (const mode of run % 2 ? modes.toReversed() : modes) {
        const { seconds, reused, perJob } = await measure(mode, repos, arrival)
        console.log(`${arrival.padEnd(6)} ${mode.padEnd(5)} total ${seconds.toFixed(1)} s, average per job ${perJob.toFixed(2)} s, files reused ${(100 * reused).toFixed(0)}%`)
      }
    }
  }
} finally {
  rmSync(folder, { recursive: true, force: true })
}
