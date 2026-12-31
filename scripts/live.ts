import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { attributionHeader } from '../src/attribution.ts'
import { demoUsers } from '../src/db/seed.ts'
import type { Change } from '../src/rework/change.ts'

const env = (name: string, fallback: string) => process.env[name] || fallback
const proxyKey = env('LITELLM_MASTER_KEY', 'sk-codegate-local')
const ingestToken = env('INGEST_TOKEN', 'ingest-local')
const clickhousePassword = env('CLICKHOUSE_PASSWORD', 'codegate-local')
const repo = `verify/run-${Date.now()}`
const tempUser = `verify-${Date.now()}`
const [ana, ben] = demoUsers.map((user) => user.token) as [string, string]

const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

async function sendMock(branch: string, key: string, launch = ''): Promise<{ status: number; body: string }> {
  const [name, value] = attributionHeader({ repo, branch, launch }).split(/: (.*)/s) as [string, string]
  const response = await fetch('http://127.0.0.1:4000/v1/messages', {
    method: 'POST',
    headers: { connection: 'close', authorization: `Bearer ${key}`, 'content-type': 'application/json', [name]: value },
    body: JSON.stringify({
      model: 'mock-sonnet',
      max_tokens: 50,
      messages: [{ role: 'user', content: 'What does a retry policy do?' }],
    }),
    signal: AbortSignal.timeout(20_000),
  })
  return { status: response.status, body: await response.text() }
}

async function askMock(branch: string, launch = '', key = proxyKey): Promise<string> {
  const { status, body } = await sendMock(branch, key, launch)
  assert.equal(status, 200, body)
  return body
}

const manageKeys = (path: string, key: string, body: object): Promise<Response> =>
  fetch(`http://127.0.0.1:4000${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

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

async function panel(title: string): Promise<(column: string) => any[]> {
  const dashboard = JSON.parse(readFileSync('infra/grafana/dashboards/cost.json', 'utf8'))
  const table = dashboard.panels.find((item: { title: string }) => item.title === title)
  const response = await fetch('http://127.0.0.1:3000/api/ds/query', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ queries: table.targets, from: 'now-1h', to: 'now' }),
  })
  const text = await response.text()
  assert.ok(response.ok, text)
  const { schema, data } = JSON.parse(text).results.A.frames[0]
  return (name) => data.values[schema.fields.findIndex((field: { name: string }) => field.name === name)] ?? []
}

async function dashboardRows(): Promise<DashboardRow[]> {
  const column = await panel('Cost by repo, branch and model')
  return (column('repo_name') as string[]).flatMap((name, i) =>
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

async function api(method: string, path: string, body?: unknown, token = ingestToken): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:8080${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : undefined }
}

function litellmRecord(id: string, branch: string, at: Date): unknown {
  const record = JSON.parse(readFileSync('test/fixtures/litellm-record.json', 'utf8'))
  Object.assign(record, { litellm_call_id: `${repo}-${id}`, startTime: at.getTime() / 1000, endTime: at.getTime() / 1000 + 1 })
  record.metadata.spend_logs_metadata = { repo, branch }
  return record
}

const total = (rows: DashboardRow[]) => rows.reduce((sum, row) => sum + row.requests, 0)

try {
  const locked = ['api', 'worker', 'mock-provider', 'litellm', 'grafana']
  for (const service of locked) {
    const state = compose('exec', '-T', service, 'sh', '-c', 'id -u; grep -E "^(CapBnd|NoNewPrivs)" /proc/1/status; grep " / " /proc/mounts')
    assert.match(state, /^[1-9]\d*\nCapBnd:\s0+\nNoNewPrivs:\s1\n\S+ \/ \S+ ro,/, `${service} is not locked down: ${state}`)
  }
  console.log(`ok  ${locked.join(', ')} run as a normal user, with no special rights and a read-only filesystem`)

  await Promise.all([askMock('feat/a'), askMock('feat/a'), askMock('fix/b')])
  await eventually('3 requests on the dashboard', async () => total(await dashboardRows()) >= 3)
  await sleep(3_000)
  const rows = await dashboardRows()
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.branch, row.requests])), { 'feat/a': 2, 'fix/b': 1 })
  assert.ok(rows.every((row) => row.cost > 0), 'every row has a cost')
  console.log('ok  3 requests appear under the right branches, with a cost', rows)

  const duplicate = [litellmRecord('dup', 'dup', new Date(Date.now() - 1_000))]
  for (let i = 0; i < 2; i++) assert.equal((await api('POST', '/ingest/litellm', duplicate)).status, 200)
  assert.equal((await dashboardRows()).find((row) => row.branch === 'dup')?.requests, 1)
  console.log('ok  the same batch posted twice counts once')

  const launch = randomUUID()
  await askMock('before-switch', launch)
  await sleep(50)
  const switched = await api('POST', '/ingest/branch-switch', { launch_id: launch, at: new Date().toISOString(), branch: 'after-switch' })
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

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000)
  const landing = (digit: string, minutes: number, added: number, rewritten: number): Change => ({
    sha: digit.repeat(40),
    title: `it's "change" ${digit}`,
    branch: "it's\\reused",
    landed_at: minutesAgo(minutes).toISOString(),
    ai_assisted: false,
    commits: ['c'.repeat(40)],
    reverts: [],
    files: [{ path: 'src/a.ts', added, rewritten }],
  })
  const history = [landing('b', 10, 5, 0), landing('a', 30, 8, 3)]
  const usage = [35, 20, 15, 5].map((minutes, i) => litellmRecord(`reused-${i}`, "it's\\reused", minutesAgo(minutes)))
  assert.equal((await api('POST', '/ingest/litellm', usage)).status, 200)
  const path = `/repos/${encodeURIComponent(repo)}/changes`
  const answers = []
  for (let i = 0; i < 2; i++) {
    assert.equal((await api('PUT', path, history)).status, 204)
    answers.push((await api('GET', path)).body)
  }
  assert.deepEqual(answers[0], answers[1])
  assert.deepEqual(answers[0].map((row: any) => [row.sha[0], row.ai_cost.requests, row.rework.lines_rewritten]), [['b', 2, 0], ['a', 1, 3]])
  console.log('ok  recording a history twice changes nothing, and a reused branch name keeps its costs apart')

  compose('run', '--rm', '--no-deps', 'migrate', 'node', 'src/db/admin.ts', 'seed')
  const requestsOf = async (): Promise<Record<string, number>> => {
    const column = await panel('Cost by person')
    return Object.fromEntries((column('person') as string[]).map((person, i) => [person, Number(column('requests')[i])]))
  }
  const before = await requestsOf()
  await Promise.all([askMock('people', '', ana), askMock('people', '', ana), askMock('people', '', ben)])
  const people = () => sql(`SELECT user_id, count(), sum(cost_usd) > 0 FROM codegate.requests WHERE repo = '${repo}' AND branch = 'people' GROUP BY user_id ORDER BY user_id FORMAT TSV`)
  await eventually('the requests of Ana and Ben', async () => (await people()) === 'ana\t2\t1\nben\t1\t1')
  const after = await requestsOf()
  assert.deepEqual([after.ana! - (before.ana ?? 0), after.ben! - (before.ben ?? 0)], [2, 1])
  console.log('ok  the cost of two users is kept apart on the dashboard')

  const newKey = () => /sk-cg_[\w-]{43}/.exec(compose('run', '--rm', '--no-deps', 'migrate', 'node', 'src/db/admin.ts', 'user', tempUser, 'web'))![0]
  const oldKey = newKey()
  assert.equal((await sendMock('people', oldKey)).status, 200)
  const replaced = newKey()
  assert.deepEqual([(await sendMock('people', oldKey)).status, (await sendMock('people', replaced)).status], [401, 200])
  assert.equal((await manageKeys('/key/generate', replaced, { user_id: 'ana' })).status, 403)
  console.log('ok  a new token replaces the old one at the proxy, and a user cannot create keys')

  const search = async (token: string, q: string): Promise<string[]> =>
    (await api('GET', `/assets?q=${encodeURIComponent(q)}`, undefined, token)).body.map((hit: any) => hit.asset_id)
  assert.notDeepEqual(await search(ana, 'retry'), await search(ben, 'retry'))
  const word = `verify${Date.now()}`
  const created = await api('POST', '/assets', { team: 'payments', kind: 'doc', name: repo, content: `Only ${word}.` }, ana)
  assert.equal(created.status, 201)
  const share = `/assets/${created.body.id}/shares/web`
  const finds = async (token: string) => (await search(token, word)).includes(created.body.id)
  assert.deepEqual([await finds(ana), await finds(ben)], [true, false])
  assert.equal((await api('PUT', share, { role: 'viewer' }, ana)).status, 204)
  assert.equal(await finds(ben), true)
  assert.equal((await api('DELETE', share, undefined, ana)).status, 204)
  assert.equal(await finds(ben), false)
  console.log('ok  two users get different results, and a removed share disappears from the next search')

  const ask = async (token: string): Promise<string[]> => {
    const client = new Client({ name: 'live', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8080/mcp'), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
    const result: any = await client.callTool({ name: 'search_assets', arguments: { q: 'How often may we try to charge a card again?' } })
    await client.close()
    return result.structuredContent.hits.map((hit: any) => hit.name)
  }
  const [forAna, forBen] = [await ask(ana), await ask(ben)]
  assert.equal(forAna[0], 'Payments retry policy')
  assert.ok(!forBen.includes('Payments retry policy'))
  console.log('ok  over MCP, a question in other words finds the policy for Ana and not for Ben')

  compose('stop', 'ollama')
  try {
    assert.equal((await api('GET', '/assets?q=retry', undefined, ana)).status, 503)
    assert.equal((await api('GET', '/assets/00000000-0000-4000-8000-000000000001', undefined, ana)).status, 200)
    console.log('ok  without the embedding model, search answers 503 and reading still works')
  } finally {
    compose('up', '-d', '--no-deps', '--wait', 'ollama')
  }

  compose('stop', 'postgres')
  try {
    const started = Date.now()
    assert.equal((await api('GET', path)).status, 503)
    assert.equal((await api('GET', '/assets?q=retry', undefined, ana)).status, 503)
    assert.equal((await api('POST', '/ingest/litellm', duplicate)).status, 200)
    console.log(`ok  without Postgres the API answers 503 after ${Date.now() - started} ms and still records cost`)
  } finally {
    compose('up', '-d', '--no-deps', '--wait', 'postgres')
  }
  await eventually('the recorded history after a Postgres restart', async () => (await api('GET', path)).status === 200)
  assert.deepEqual((await api('GET', path)).body, answers[0])
  console.log('ok  the history survives a Postgres restart')

  // Ordered pairs of commits of this repo, spread over five made-up repo names.
  const commits = execFileSync('git', ['log', '--format=%H', '-12'], { encoding: 'utf8' }).trim().split('\n')
  const pairs = commits.flatMap((base) => commits.flatMap((head) => (base === head ? [] : [{ base_sha: base, head_sha: head }]))).slice(0, 100)
  assert.equal(pairs.length, 100, 'the live check needs at least 11 commits')
  const jobs = await Promise.all(pairs.map((pair, i) => api('POST', '/jobs', { ...pair, repo: `${repo}-${i % 5}`, path: process.cwd() })))
  assert.ok(jobs.every((job) => job.status === 202))
  const psql = (query: string) => compose('exec', '-T', 'postgres', 'psql', '-U', 'codegate', '-At', '-c', query).trim()
  let victim = ''
  await eventually('a worker with a job', async () => (victim = psql(`SELECT owner FROM jobs WHERE repo LIKE '${repo}%' AND state = 'running' LIMIT 1`)) !== '')
  // A worker id starts with the host name of its container, which is the container id.
  execFileSync('docker', ['kill', victim.split('-')[0]!], { stdio: 'ignore' })
  const killed = Date.now()
  for (let left = '1'; left !== '0'; await sleep(1_000)) {
    left = psql(`SELECT count(*) FROM jobs WHERE repo LIKE '${repo}%' AND state IN ('queued', 'running')`)
    assert.ok(Date.now() - killed < 90_000, `${left} jobs are not finished`)
  }
  const [stored, taken, others] = psql(`SELECT count(*) FILTER (WHERE state = 'done'), count(*) FILTER (WHERE attempts > 1), count(DISTINCT owner) FROM jobs WHERE repo LIKE '${repo}%'`).split('|')
  assert.equal(stored, '100')
  console.log(`ok  100 jobs have one result each after a worker was killed (${taken} taken over, ${others} workers seen, ${Math.round((Date.now() - killed) / 1000)} s)`)
  compose('up', '-d', '--no-deps', '--wait', 'worker')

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
    compose('up', '-d', '--no-deps', '--wait', 'clickhouse')
  }
  await sleep(6_000)
  console.log('info rows for the outage request after recovery:', await sql(`SELECT count() FROM codegate.llm_requests FINAL WHERE repo = '${repo}' AND branch = 'outage'`))
} finally {
  await manageKeys('/key/delete', proxyKey, { key_aliases: [tempUser] })
  await manageKeys('/user/delete', proxyKey, { user_ids: [tempUser] })
  await sql(`DELETE FROM codegate.llm_requests WHERE repo = '${repo}'`)
  compose('exec', '-T', 'postgres', 'psql', '-U', 'codegate', '-c', `DELETE FROM repos WHERE repo = '${repo}'`, '-c', `DELETE FROM assets WHERE name = '${repo}'`, '-c', `DELETE FROM jobs WHERE repo LIKE '${repo}%'`, '-c', `DELETE FROM users WHERE id = '${tempUser}'`)
}
