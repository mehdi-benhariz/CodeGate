import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { UsageStore } from '../src/api/clickhouse.ts'
import { buildServer } from '../src/api/server.ts'
import type { Change } from '../src/rework/change.ts'
import type { ChangeStore } from '../src/rework/store.ts'

const change = (digit: string, fields: Partial<Change> = {}): Change => ({
  sha: digit.repeat(40),
  title: `change ${digit}`,
  branch: 'feat/a',
  landed_at: '2026-01-01T00:00:00.000Z',
  ai_assisted: true,
  commits: [],
  reverts: [],
  files: [{ path: 'src/a.ts', added: 10, rewritten: 4 }],
  ...fields,
})

function setup(over: { changes?: Partial<ChangeStore>; costOfLandings?: UsageStore['costOfLandings'] } = {}) {
  const repos = new Map<string, Change[]>()
  const app = buildServer({
    ingestToken: 'right',
    usage: {
      addRequests: async () => {},
      addBranchSwitch: async () => {},
      costOfLandings: over.costOfLandings ?? (async () => new Map([['a'.repeat(40), { usd: 0.5, requests: 3, unpriced: 1 }]])),
    },
    assets: { asUser: async () => assert.fail('not used here') },
    jobs: { add: async () => assert.fail('not used here'), get: async () => assert.fail('not used here') },
    changes: { replaceAll: async (repo, changes) => void repos.set(repo, changes), list: async (repo) => repos.get(repo), ...over.changes },
  })
  return async (method: 'GET' | 'PUT', url: string, payload?: unknown, token = 'right') => {
    const response = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, ...(payload !== undefined && { 'content-type': 'application/json' }) },
      ...(payload !== undefined && { payload: JSON.stringify(payload) }),
    })
    return { status: response.statusCode, body: response.body ? response.json() : undefined }
  }
}

test('recorded changes come back with rework and cost', async () => {
  const call = setup()
  assert.equal((await call('PUT', '/repos/acme%2Fpay/changes', [change('a'), change('b', { branch: null })])).status, 204)
  const { status, body } = await call('GET', '/repos/acme%2Fpay/changes')
  assert.equal(status, 200)
  assert.deepEqual(body.map((row: any) => [row.title, row.rework.state, row.rework.lines_rewritten, row.ai_cost]), [
    ['change a', 'closed', 4, { usd: 0.5, requests: 3, unpriced: 1 }],
    ['change b', 'closed', 4, null],
  ])
  const files = await call('GET', '/repos/acme%2Fpay/files')
  assert.deepEqual(files.body, [{ path: 'src/a.ts', changes: 2, lines_added: 20, lines_rewritten: 8, reverted: 0 }])
})

test('rework is still served when the cost store is down', async () => {
  const call = setup({ costOfLandings: async () => Promise.reject(new Error('down')) })
  await call('PUT', '/repos/pay/changes', [change('a')])
  const { status, body } = await call('GET', '/repos/pay/changes')
  assert.deepEqual([status, body[0].ai_cost, body[0].rework.lines_added], [200, null, 10])
})

test('an unknown repo, a bad token, bad data and a storage failure each get their own status', async () => {
  const call = setup()
  assert.equal((await call('GET', '/repos/nope/changes')).status, 404)
  assert.equal((await call('GET', '/repos/nope/files')).status, 404)
  assert.equal((await call('GET', '/repos/nope/changes', undefined, 'wrong')).status, 401)
  assert.equal((await call('PUT', '/repos/pay/changes', [change('a', { files: [{ path: 'a.ts', added: 1, rewritten: 2 }] })])).status, 400)

  const down = async () => Promise.reject(new Error('password for db.internal'))
  const broken = setup({ changes: { replaceAll: down, list: down } })
  for (const response of [await broken('GET', '/repos/pay/changes'), await broken('GET', '/repos/pay/files'), await broken('PUT', '/repos/pay/changes', [])]) {
    assert.equal(response.status, 503)
    assert.doesNotMatch(JSON.stringify(response.body), /password/)
  }
})

test('the OpenAPI document lists every route a client can call', async () => {
  const app = buildServer({
    ingestToken: 'right',
    usage: { addRequests: async () => {}, addBranchSwitch: async () => {}, costOfLandings: async () => new Map() },
    changes: { replaceAll: async () => {}, list: async () => undefined },
    assets: { asUser: async () => assert.fail('not used here') },
    jobs: { add: async () => assert.fail('not used here'), get: async () => assert.fail('not used here') },
  })
  const { paths } = (await app.inject('/openapi.json')).json()
  assert.deepEqual(Object.keys(paths).sort(), [
    '/assets',
    '/assets/{id}',
    '/assets/{id}/shares/{team}',
    '/assets/{id}/versions',
    '/assets/{id}/versions/{version}',
    '/healthz',
    '/ingest/branch-switch',
    '/ingest/litellm',
    '/jobs',
    '/jobs/{id}',
    '/repos/{repo}/changes',
    '/repos/{repo}/files',
  ])
})
