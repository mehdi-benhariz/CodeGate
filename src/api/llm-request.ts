import { z } from 'zod'

const count = z.number().int().nonnegative()

const LiteLlmRecord = z.object({
  litellm_call_id: z.string().min(1),
  status: z.enum(['success', 'failure']),
  model: z.string(),
  startTime: z.number().positive(),
  endTime: z.number().positive(),
  prompt_tokens: count,
  completion_tokens: count,
  response_cost: z.number().nonnegative().nullish(),
  response_cost_failure_debug_info: z.unknown(),
  metadata: z.object({
    user_api_key_user_id: z.string().nullish(),
    user_api_key_team_id: z.string().nullish(),
    spend_logs_metadata: z
      .object({ repo: z.string().optional(), branch: z.string().optional(), launch: z.string().optional() })
      .nullish()
      .catch(null),
    requester_custom_headers: z
      .object({ 'x-claude-code-session-id': z.string().optional() })
      .nullish(),
    usage_object: z
      .object({
        cache_read_input_tokens: count.nullish(),
        cache_creation_input_tokens: count.nullish(),
      })
      .nullish(),
  }),
})

export type LlmRequest = {
  request_id: string
  ts: Date
  session_id: string
  launch_id: string
  user_id: string
  team_id: string
  repo: string
  branch: string
  model: string
  status: 'success' | 'failure'
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  cost_usd: number
  cost_known: boolean
  latency_ms: number
}

export type ParsedBatch = {
  rows: LlmRequest[]
  rejected: { index: number; reason: string }[]
}

export function parseBatch(records: unknown[]): ParsedBatch {
  const batch: ParsedBatch = { rows: [], rejected: [] }
  records.forEach((record, index) => {
    const parsed = LiteLlmRecord.safeParse(record)
    if (parsed.success) batch.rows.push(toRow(parsed.data))
    else batch.rejected.push({ index, reason: z.prettifyError(parsed.error) })
  })
  return batch
}

function toRow(record: z.infer<typeof LiteLlmRecord>): LlmRequest {
  const { metadata } = record
  const cacheRead = metadata.usage_object?.cache_read_input_tokens ?? 0
  const cacheWrite = metadata.usage_object?.cache_creation_input_tokens ?? 0
  return {
    request_id: record.litellm_call_id,
    ts: new Date(record.startTime * 1000),
    session_id: metadata.requester_custom_headers?.['x-claude-code-session-id'] ?? '',
    launch_id: metadata.spend_logs_metadata?.launch ?? '',
    user_id: metadata.user_api_key_user_id ?? '',
    team_id: metadata.user_api_key_team_id ?? '',
    repo: metadata.spend_logs_metadata?.repo ?? '',
    branch: metadata.spend_logs_metadata?.branch ?? '',
    model: record.model,
    status: record.status,
    // LiteLLM counts cached tokens inside prompt_tokens.
    input_tokens: Math.max(0, record.prompt_tokens - cacheRead - cacheWrite),
    output_tokens: record.completion_tokens,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    cost_usd: record.response_cost ?? 0,
    // LiteLLM reports a cost of 0 when it has no price for the model.
    cost_known: record.response_cost != null && record.response_cost_failure_debug_info == null,
    latency_ms: Math.max(0, Math.round((record.endTime - record.startTime) * 1000)),
  }
}
