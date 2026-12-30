import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { attributionHeader } from '../src/attribution.ts'

const env = (name: string, fallback: string) => process.env[name] || fallback
const proxyKey = env('LITELLM_MASTER_KEY', 'sk-codegate-local')
const ingestToken = env('INGEST_TOKEN', 'ingest-local')
const clickhousePassword = env('CLICKHOUSE_PASSWORD', 'codegate-local')
const repo = `verify/run-${Date.now()}`

const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

async function askMock(branch: string, launch = ''): Promise<string> {
  const [name, value] = attributionHeader({ repo, branch, launch }).split(/: (.*)/s) as [string, string]
  const response = await fetch('http://127.0.0.1:4000/v1/messages', {
    method: 'POST',
    headers: { connection: 'close', authorization: `Bearer ${proxyKey}`, 'content-type': 'application/json', [name]: value },
    body: JSON.stringify({
      model: 'mock-sonnet',
      max_tokens: 50,
      messages: [{ role: 'user', content: 'What does a retry policy do?' }],
    }),
    signal: AbortSignal.timeout(20_000),
  })
  const body = await response.text()
  assert.equal(response.status, 200, body)
  return body
}

async function sql(query: string): Promise<string> {
  const response = await fetch('http://127.0.0.1:8123/', {
    method: 'POST',
    headers: { 'X-ClickHouse-User': 'codegate', 'X-ClickHouse-Key': clickhousePassword },
    body: query,
  })
  const body = await response.text()
  assert.ok(response.ok, body)
  return body.trim()
}

type DashboardRow = { branch: string; requests: number; cost: number }

async function dashboardRows(): Promise<DashboardRow[]> {
  const dashboard = JSON.parse(readFileSync('infra/grafana/dashboards/cost.json', 'utf8'))
  const table = dashboard.panels.find((panel: { type: string }) => panel.type === 'table')
  const response = await fetch('http://127.0.0.1:3000/api/ds/query', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ queries: table.targets, from: 'now-1h', to: 'now' }),
  })
  const text = await response.text()
  assert.ok(response.ok, text)
  const { schema, data } = JSON.parse(text).results.A.frames[0]
  const column = (name: string) =>
    data.values[schema.fields.findIndex((field: { name: string }) => field.name === name)]
  return ((column('repo_name') ?? []) as string[]).flatMap((name, i) =>
    name === repo
      ? [{ branch: column('branch_name')[i], requests: Number(column('requests')[i]), cost: column('cost_usd')[i] }]
      : [],
  )
}

async function eventually(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if (await check()) return
    await sleep(500)
  }
  assert.fail(`timed out waiting for: ${what}`)
}

const total = (rows: DashboardRow[]) => rows.reduce((sum, row) => sum + row.requests, 0)

try {
  await Promise.all([askMock('feat/a'), askMock('feat/a'), askMock('fix/b')])
  await eventually('3 requests on the dashboard', async () => total(await dashboardRows()) >= 3)
  await sleep(3_000)
  const rows = await dashboardRows()
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.branch, row.requests])), { 'feat/a': 2, 'fix/b': 1 })
  assert.ok(rows.every((row) => row.cost > 0), 'every row has a cost')
  console.log('ok  3 requests appear under the right branches, with a cost', rows)

  const record = JSON.parse(readFileSync('test/fixtures/litellm-record.json', 'utf8'))
  const now = Date.now() / 1000
  Object.assign(record, { litellm_call_id: `${repo}-dup`, startTime: now - 1, endTime: now })
  record.metadata.spend_logs_metadata = { repo, branch: 'dup' }
  for (let i = 0; i < 2; i++) {
    const response = await fetch('http://127.0.0.1:8080/ingest/litellm', {
      method: 'POST',
      headers: { authorization: `Bearer ${ingestToken}`, 'content-type': 'application/json' },
      body: JSON.stringify([record]),
    })
    assert.equal(response.status, 200)
  }
  assert.equal((await dashboardRows()).find((row) => row.branch === 'dup')?.requests, 1)
  console.log('ok  the same batch posted twice counts once')

  const launch = randomUUID()
  await askMock('before-switch', launch)
  await sleep(50)
  const switched = await fetch('http://127.0.0.1:8080/ingest/branch-switch', {
    method: 'POST',
    headers: { authorization: `Bearer ${ingestToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ launch_id: launch, at: new Date().toISOString(), branch: 'after-switch' }),
  })
  assert.equal(switched.status, 204)
  await sleep(50)
  await askMock('before-switch', launch)
  await eventually('both requests', async () => (await dashboardRows()).filter((row) => row.branch.endsWith('-switch')).length === 2)
  assert.deepEqual(
    Object.fromEntries((await dashboardRows()).filter((row) => row.branch.endsWith('-switch')).map((row) => [row.branch, row.requests])),
    { 'before-switch': 1, 'after-switch': 1 },
  )
  await sql(`DELETE FROM codegate.branch_switches WHERE launch_id = '${launch}'`)
  console.log('ok  cost follows a branch switch inside one session')

  const since = new Date().toISOString()
  compose('stop', 'clickhouse')
  try {
    const reply = await askMock('outage')
    let logged = ''
    await eventually('the lost request in the API log', async () => {
      logged = compose('logs', '--since', since, '--no-log-prefix', 'api')
      return logged.includes('could not store records')
    })
    const lost = logged
      .split('\n')
      .filter((line) => line.includes('could not store records'))
      .flatMap((line) => JSON.parse(line).lost as string[])
    assert.equal(lost.length > 0, true)
    console.log('ok  the AI reply succeeds during an outage, and the log names the lost request', { reply: JSON.parse(reply).id, lost })
  } finally {
    compose('up', '-d', '--wait', 'clickhouse')
  }
  await sleep(6_000)
  console.log('info rows for the outage request after recovery:', await sql(`SELECT count() FROM codegate.llm_requests FINAL WHERE repo = '${repo}' AND branch = 'outage'`))
} finally {
  await sql(`DELETE FROM codegate.llm_requests WHERE repo = '${repo}'`)
}
