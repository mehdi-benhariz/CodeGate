import type { LlmRequest } from './llm-request.ts'

export type ClickHouseConfig = { url: string; user: string; password: string }

export function clickHouseInsert(config: ClickHouseConfig) {
  const url = new URL(config.url)
  url.searchParams.set('query', 'INSERT INTO codegate.llm_requests FORMAT JSONEachRow')
  url.searchParams.set('date_time_input_format', 'best_effort')

  return async (rows: LlmRequest[]): Promise<void> => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'X-ClickHouse-User': config.user, 'X-ClickHouse-Key': config.password },
      body: rows.map((row) => JSON.stringify(row)).join('\n'),
      signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${await response.text()}`)
  }
}
