import { z } from 'zod'
import type { BranchCost } from './report.ts'

const Result = z.object({
  data: z.tuple([z.object({ cost_usd: z.number(), requests: z.coerce.number(), unpriced: z.coerce.number() })]),
})

export async function branchCost(repo: string, branch: string): Promise<BranchCost> {
  if (!branch) return { kind: 'unavailable', reason: 'no branch name for this commit' }
  const url = new URL(process.env.CLICKHOUSE_URL ?? 'http://127.0.0.1:8123')
  url.searchParams.set('param_repo', repo)
  url.searchParams.set('param_branch', branch)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'X-ClickHouse-User': 'grafana', 'X-ClickHouse-Key': 'grafana-read-only' },
      body: `SELECT sum(cost_usd) AS cost_usd, count() AS requests, countIf(status = 'success' AND NOT cost_known) AS unpriced
             FROM codegate.llm_requests FINAL
             WHERE repo = {repo:String} AND branch = {branch:String} FORMAT JSON`,
      signal: AbortSignal.timeout(2_000),
    })
    if (!response.ok) throw new Error(`ClickHouse answered ${response.status}`)
    return { kind: 'known', ...Result.parse(await response.json()).data[0] }
  } catch (err) {
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err
    return { kind: 'unavailable', reason: cause instanceof Error ? cause.message || cause.name : String(cause) }
  }
}
