import type { BranchSwitch } from './branch-switch.ts'
import type { LlmRequest } from './llm-request.ts'

export type ClickHouseConfig = { url: string; user: string; password: string }

export type UsageStore = {
  addRequests(rows: LlmRequest[]): Promise<void>
  addBranchSwitch(row: BranchSwitch): Promise<void>
}

export function clickHouseStore(config: ClickHouseConfig): UsageStore {
  const insert = async (table: string, rows: object[]): Promise<void> => {
    const url = new URL(config.url)
    url.searchParams.set('query', `INSERT INTO codegate.${table} FORMAT JSONEachRow`)
    url.searchParams.set('date_time_input_format', 'best_effort')
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'X-ClickHouse-User': config.user, 'X-ClickHouse-Key': config.password },
      body: rows.map((row) => JSON.stringify(row)).join('\n'),
      signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${await response.text()}`)
  }
  return {
    addRequests: (rows) => insert('llm_requests', rows),
    addBranchSwitch: (row) => insert('branch_switches', [row]),
  }
}
