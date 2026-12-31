import { createHash } from 'node:crypto'
import { callApi, reasonOf } from '../src/client.ts'
import type { Change } from '../src/rework/change.ts'

// Made-up usage and history for the last 28 days. Everything follows from the calendar day, so a rerun only adds what is new.
const DAY = 24 * 60 * 60 * 1000
const DAYS = 28
const REQUESTS_PER_DAY = 6
const now = Date.now()
const today = Math.floor(now / DAY)

const work = [
  { branch: 'feat/checkout', path: 'src/checkout/cart.ts' },
  { branch: 'fix/tax-rounding', path: 'src/checkout/tax.ts' },
  { branch: 'feat/search-filters', path: 'src/search/filters.ts' },
  { branch: 'feat/refunds', path: 'src/payments/refund.ts' },
  { branch: 'fix/login-timeout', path: 'src/auth/session.ts' },
  { branch: 'feat/invoices', path: 'src/payments/invoice.ts' },
]
const sha = (text: string): string => createHash('sha1').update(text).digest('hex')
const pick = (text: string, below: number): number => Number.parseInt(sha(text).slice(0, 8), 16) % below

function requests(repo: string): unknown[] {
  return Array.from({ length: DAYS * REQUESTS_PER_DAY }, (_, i) => {
    const day = today - Math.floor(i / REQUESTS_PER_DAY)
    const id = `${repo}-${day}-${i % REQUESTS_PER_DAY}`
    const start = day * DAY + (8 + (i % REQUESTS_PER_DAY)) * 60 * 60 * 1000 + pick(`${id} minute`, 60) * 60_000
    const [fresh, cached, output] = [500 + pick(`${id} in`, 4_000), 10_000 + pick(`${id} cache`, 60_000), 300 + pick(`${id} out`, 3_000)]
    const failed = pick(`${id} failed`, 25) === 0
    return {
      litellm_call_id: id,
      status: failed ? 'failure' : 'success',
      model: 'anthropic/claude-sonnet-5-6',
      startTime: start / 1000,
      endTime: start / 1000 + 2 + pick(`${id} latency`, 20),
      prompt_tokens: failed ? 0 : fresh + cached,
      completion_tokens: failed ? 0 : output,
      response_cost: failed ? 0 : (fresh * 2 + cached * 0.2 + output * 10) / 1e6,
      response_cost_failure_debug_info: null,
      metadata: {
        user_api_key_user_id: pick(`${id} user`, 2) === 0 ? 'ana' : 'ben',
        spend_logs_metadata: { repo, branch: work[Math.floor(day / 2) % work.length]!.branch },
        usage_object: { cache_read_input_tokens: failed ? 0 : cached, cache_creation_input_tokens: 0 },
      },
    }
  }).filter((record) => record.endTime * 1000 < now)
}

// A branch takes two days, and the same files come up again 12 days later. Only then do its lines count as rewritten.
const landedAt = (step: number): number => (step * 2 + 1) * DAY + 18 * 60 * 60 * 1000

function history(repo: string): Change[] {
  const steps = Array.from({ length: DAYS / 2 }, (_, i) => Math.floor(today / 2) - i).filter((step) => landedAt(step) < now)
  return steps.map((step) => {
    const { branch, path } = work[step % work.length]!
    const added = 20 + pick(`${repo} ${step} added`, 180)
    const rewritten = landedAt(step + work.length) < now ? pick(`${repo} ${step} rewritten`, Math.ceil(added / 2)) : 0
    return {
      sha: sha(`${repo} ${step}`),
      title: `Merge branch '${branch}'`,
      branch,
      landed_at: new Date(landedAt(step)).toISOString(),
      ai_assisted: true,
      commits: [sha(`${repo} ${step} commit`)],
      reverts: [],
      files: [{ path, added, rewritten }],
    }
  })
}

try {
  for (const repo of ['demo/shop', 'demo/app']) {
    const [usage, changes] = [requests(repo), history(repo)]
    await callApi('POST', '/ingest/litellm', { body: usage })
    await callApi('PUT', `/repos/${encodeURIComponent(repo)}/changes`, { body: changes })
    console.log(`${repo}: ${usage.length} AI requests and ${changes.length} changes`)
  }
} catch (err) {
  console.error(`demo: ${reasonOf(err)}`)
  process.exitCode = 1
}
