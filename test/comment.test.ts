import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { REPORT_MARKER } from '../src/analyzer/report.ts'
import { upsertReport } from '../src/github/comment.ts'

type Stored = { id: number; body: string; user: { login: string }; html_url: string }
const BOT = 'github-actions[bot]'
const report = (text: string) => `${REPORT_MARKER}\n${text}`

async function withGitHub(existing: { body: string; login: string }[], use: (send: (body: string) => ReturnType<typeof upsertReport>, comments: Stored[]) => Promise<void>, token = 'good') {
  const comments: Stored[] = existing.map(({ body, login }, i) => ({ id: i + 1, body, user: { login }, html_url: `u/${i + 1}` }))
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://x')
    let text = ''
    for await (const chunk of request) text += chunk
    const reply = (status: number, body: unknown) => response.writeHead(status).end(JSON.stringify(body))
    if (request.headers.authorization !== 'Bearer good') return reply(403, { message: 'Resource not accessible' })
    if (request.method === 'GET' && url.pathname === '/repos/o/r/issues/7/comments') {
      const size = Number(url.searchParams.get('per_page'))
      const start = (Number(url.searchParams.get('page')) - 1) * size
      return reply(200, comments.slice(start, start + size))
    }
    if (request.method === 'POST' && url.pathname === '/repos/o/r/issues/7/comments') {
      const id = comments.length + 1
      comments.push({ id, body: JSON.parse(text).body, user: { login: BOT }, html_url: `u/${id}` })
      return reply(201, comments.at(-1))
    }
    const id = Number(url.pathname.match(/^\/repos\/o\/r\/issues\/comments\/(\d+)$/)?.[1])
    const found = comments.find((item) => item.id === id)
    if (request.method !== 'PATCH' || !found) return reply(404, {})
    found.body = JSON.parse(text).body
    return reply(200, found)
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    await use((body) => upsertReport({ apiUrl, token, repo: 'o/r', pullRequest: 7, author: BOT }, body), comments)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

test('a second run edits the first comment', () =>
  withGitHub([], async (send, comments) => {
    assert.equal((await send(report('one'))).created, true)
    assert.equal((await send(report('two'))).created, false)
    assert.deepEqual(comments.map((item) => item.body), [report('two')])
  }))

test('finds its comment beyond the first page', () =>
  withGitHub([...Array.from({ length: 130 }, () => ({ body: 'chat', login: 'ana' })), { body: report('old'), login: BOT }], async (send, comments) => {
    assert.equal((await send(report('new'))).created, false)
    assert.equal(comments.length, 131)
    assert.equal(comments.at(-1)?.body, report('new'))
  }))

test("never edits another person's comment, even one that copies the marker", () =>
  withGitHub([{ body: report('copied'), login: 'ana' }], async (send, comments) => {
    assert.equal((await send(report('real'))).created, true)
    assert.deepEqual(comments.map((item) => item.body), [report('copied'), report('real')])
  }))

test('fails loudly when GitHub refuses the token', () =>
  withGitHub([], async (send) => assert.rejects(send(report('x')), /403/), 'bad'))
