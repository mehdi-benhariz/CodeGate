import { z } from 'zod'
import type { AiCost } from '../rework/change.ts'
import type { BranchSwitch } from './branch-switch.ts'
import type { LlmRequest } from './llm-request.ts'

export type ClickHouseConfig = { url: string; user: string; password: string }

export type UsageStore = {
  addRequests(rows: LlmRequest[]): Promise<void>
  addBranchSwitch(row: BranchSwitch): Promise<void>
  costOfLandings(repo: string, landings: Landing[]): Promise<Map<string, AiCost>>
}

type Landing = { sha: string; branch: string | null; landed_at: string }

const Costs = z.object({ data: z.array(z.object({ sha: z.string(), usd: z.number(), requests: z.coerce.number(), unpriced: z.coerce.number() })) })
const quote = (text: string): string => `'${text.replace(/[\\']/g, (char) => `\\${char}`)}'`

export function clickHouseStore(config: ClickHouseConfig): UsageStore {
  const send = async (params: Record<string, string>, body: string): Promise<string> => {
    const url = new URL(config.url)
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value)
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'X-ClickHouse-User': config.user, 'X-ClickHouse-Key': config.password },
      body,
      signal: AbortSignal.timeout(5_000),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${text}`)
    return text
  }
  const insert = async (table: string, rows: object[]): Promise<void> => {
    await send(
      { query: `INSERT INTO codegate.${table} FORMAT JSONEachRow`, date_time_input_format: 'best_effort' },
      rows.map((row) => JSON.stringify(row)).join('\n'),
    )
  }
  return {
    addRequests: (rows) => insert('llm_requests', rows),
    addBranchSwitch: (row) => insert('branch_switches', [row]),

    // Each request counts towards the next landing of its branch, so a reused branch name does not mix costs.
    async costOfLandings(repo, landings) {
      const named = landings.filter((landing) => landing.branch !== null)
      if (named.length === 0) return new Map()
      const text = await send(
        {
          param_repo: repo,
          param_shas: `[${named.map((landing) => quote(landing.sha)).join(',')}]`,
          param_branches: `[${named.map((landing) => quote(landing.branch!)).join(',')}]`,
          param_times: `[${named.map((landing) => Date.parse(landing.landed_at)).join(',')}]`,
        },
        `SELECT l.sha AS sha, sum(r.cost_usd) AS usd, count() AS requests, countIf(r.status = 'success' AND NOT r.cost_known) AS unpriced
         FROM (SELECT branch, ts, cost_usd, status, cost_known FROM codegate.requests WHERE repo = {repo:String}) AS r
         ASOF JOIN (
           SELECT sha, branch, fromUnixTimestamp64Milli(time, 'UTC') AS landed_at
           FROM (SELECT {shas:Array(String)} AS shas, {branches:Array(String)} AS branches, {times:Array(Int64)} AS times)
           ARRAY JOIN shas AS sha, branches AS branch, times AS time
         ) AS l ON r.branch = l.branch AND r.ts <= l.landed_at
         GROUP BY sha FORMAT JSON`,
      )
      return new Map(Costs.parse(JSON.parse(text)).data.map(({ sha, ...cost }) => [sha, cost]))
    },
  }
}
