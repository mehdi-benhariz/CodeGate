import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { LlmRequest } from '../src/api/llm-request.ts'
import { buildServer } from '../src/api/server.ts'

const record = () => JSON.parse(readFileSync(new URL('./fixtures/litellm-record.json', import.meta.url), 'utf8'))

async function ingest(payload: unknown, options: { token?: string; addRequests?: () => Promise<void> } = {}) {
  const stored: LlmRequest[] = []
  const app = buildServer({
    ingestToken: 'right',
    usage: {
      addRequests: options.addRequests ?? (async (rows) => void stored.push(...rows)),
      addBranchSwitch: async () => {},
      costOfLandings: async () => new Map(),
    },
    assets: { asUser: async () => assert.fail('not used here') },
    jobs: { add: async () => assert.fail('not used here'), get: async () => assert.fail('not used here') },
    changes: { replaceAll: async () => {}, list: async () => undefined },
  })
  const response = await app.inject({
    method: 'POST',
    url: '/ingest/litellm',
    headers: { authorization: `Bearer ${options.token ?? 'right'}`, 'content-type': 'application/json' },
    payload: JSON.stringify(payload),
  })
  return { status: response.statusCode, body: response.json(), stored }
}

test('stores a real LiteLLM record as one row', async () => {
  const { status, stored } = await ingest([record()])
  assert.equal(status, 200)
  assert.equal(stored.length, 1)
  const { request_id, ts, latency_ms, ...rest } = stored[0]!
  assert.equal(request_id, record().litellm_call_id)
  assert.equal(ts.getTime(), Math.trunc(record().startTime * 1000))
  assert.ok(latency_ms > 0 && latency_ms < 5_000)
  assert.deepEqual(rest, {
    session_id: '11111111-2222-3333-4444-555555555555',
    launch_id: '',
    user_id: 'default_user_id',
    team_id: '',
    repo: 'acme/pay',
    branch: 'feat/a',
    model: 'anthropic/claude-sonnet-5-6',
    status: 'success',
    input_tokens: 100,
    output_tokens: 50,
    cache_read_tokens: 1000,
    cache_write_tokens: 200,
    cost_usd: 0.0013,
    cost_known: true,
  })
})

test('marks the cost as unknown when LiteLLM could not price the model', async () => {
  const unpriced = { ...record(), response_cost: 0, response_cost_failure_debug_info: { error_str: 'no price' } }
  const { stored } = await ingest([unpriced])
  assert.equal(stored[0]?.cost_known, false)
})

test('stores requests that carry no repo header', async () => {
  const untagged = record()
  untagged.metadata.spend_logs_metadata = null
  const { stored } = await ingest([untagged])
  assert.deepEqual([stored[0]?.repo, stored[0]?.branch], ['', ''])
})

test('one malformed record does not lose the rest of the batch', async () => {
  const { status, body, stored } = await ingest([{ nonsense: true }, record()])
  assert.equal(status, 200)
  assert.deepEqual(body, { stored: 1, rejected: 1 })
  assert.equal(stored.length, 1)
})

test('refuses a wrong token and stores nothing', async () => {
  const { status, stored } = await ingest([record()], { token: 'wrong' })
  assert.equal(status, 401)
  assert.equal(stored.length, 0)
})

test('reports 503 when storage fails', async () => {
  const { status } = await ingest([record()], { addRequests: async () => { throw new Error('down') } })
  assert.equal(status, 503)
})
