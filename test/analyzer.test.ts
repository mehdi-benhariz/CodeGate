import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createGit } from '../src/analyzer/git.ts'
import type { ImpactReport } from '../src/analyzer/impact.ts'
import { renderMarkdown } from '../src/analyzer/report.ts'
import { analyzeCommits } from '../src/analyzer/run.ts'

type Files = Record<string, string | null>

async function withRepo<T>(before: Files, after: Files, use: (git: ReturnType<typeof createGit>) => T | Promise<T>): Promise<T> {
  const repo = mkdtempSync(join(tmpdir(), 'codegate-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args])
  const commit = (files: Files) => {
    for (const [path, content] of Object.entries(files)) {
      const target = join(repo, path)
      mkdirSync(dirname(target), { recursive: true })
      if (content === null) rmSync(target)
      else writeFileSync(target, content)
    }
    git('add', '-A')
    git('commit', '-q', '--no-verify', '-m', 'change')
  }
  try {
    git('init', '-q', '-b', 'main')
    commit(before)
    git('switch', '-q', '-c', 'feature')
    commit(after)
    return await use(createGit(repo))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

const analyzeChange = (before: Files, after: Files): Promise<ImpactReport> =>
  withRepo(before, after, (git) => analyzeCommits(git, 'main', 'feature'))

const impacted = (report: ImpactReport) =>
  report.impacted.map(({ confidence, kind, name, path }) => `${confidence} ${kind} ${kind === 'test' ? path : `${path}#${name}`}`)

test('follows a change through a re-export and a path alias to the endpoint and test that use it', async () => {
  const report = await analyzeChange(
    {
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"], }, }, } // comment',
      'src/price/tax.ts': 'export const tax = (n: number) => n * 0.2\nexport const unrelated = 1',
      'src/price/index.ts': "export * from './tax'",
      'src/server.ts': `import { tax, unrelated } from '@/price'
        export function build(app: any) {
          app.get('/total', async () => tax(100))
          app.get('/other', async () => unrelated)
        }`,
      'test/server.test.ts': "import { build } from '../src/server.js'\nbuild({})",
      'test/other.test.ts': "import { unrelated } from '../src/price'\nunrelated",
    },
    { 'src/price/tax.ts': 'export const tax = (n: number) => n * 0.25\nexport const unrelated = 1' },
  )
  assert.deepEqual(report.changed_symbols, [{ path: 'src/price/tax.ts', name: 'tax', change: 'modified' }])
  assert.deepEqual(impacted(report), [
    'likely endpoint src/server.ts#GET /total',
    'likely code src/server.ts#build',
    'likely test test/server.test.ts',
  ])
  assert.deepEqual(report.impacted[0]?.via, ['tax'])
})

test('a renamed function affects callers that still use the old name', async () => {
  const report = await analyzeChange(
    { 'a.ts': 'export function old() { return 1 }', 'b.ts': "import { old } from './a'\nexport const b = () => old()" },
    { 'a.ts': 'export function renamed() { return 1 }' },
  )
  assert.deepEqual(report.changed_symbols, [
    { path: 'a.ts', name: 'old', change: 'removed' },
    { path: 'a.ts', name: 'renamed', change: 'added' },
  ])
  assert.deepEqual(impacted(report), ['likely code b.ts#b'])
})

test('a deleted file affects its importers and leaves an unresolved import only where one is new', async () => {
  const report = await analyzeChange(
    { 'a.ts': 'export const a = 1', 'b.ts': "import { a } from './a'\nexport const b = a" },
    { 'a.ts': null, 'c.ts': "import { x } from './missing'\nexport const c = x" },
  )
  assert.deepEqual(impacted(report), ['likely code b.ts#b'])
  assert.deepEqual(report.unresolved_imports, [{ path: 'c.ts', specifier: './missing' }])
})

test('an import cycle terminates and reports each side once', async () => {
  const report = await analyzeChange(
    {
      'a.ts': "import { b } from './b'\nexport const a = (n: number): number => (n ? b(n - 1) : 0)",
      'b.ts': "import { a } from './a'\nexport const b = (n: number): number => (n ? a(n - 1) : 0)",
    },
    { 'a.ts': "import { b } from './b'\nexport const a = (n: number): number => (n ? b(n - 1) : 1)" },
  )
  assert.deepEqual(impacted(report), ['likely code b.ts#b'])
})

test('formatting, comments and moving a file unchanged are not changes', async () => {
  const report = await analyzeChange(
    { 'a.ts': 'export const a = (n: number) => { return n }', 'old.ts': 'export const m = 1', 'use.ts': "import { m } from './old'\nexport const u = m" },
    {
      'a.ts': '// note\nexport const a = (n: number) => {\n  // why\n  return n\n}\n',
      'old.ts': null,
      'new.ts': 'export const m = 1',
      'use.ts': "import { m } from './new'\nexport const u = m",
    },
  )
  assert.deepEqual(report.changed_symbols, [])
  assert.deepEqual(report.impacted, [])
})

test('guesses are marked possible, never likely', async () => {
  const report = await analyzeChange(
    {
      'a.ts': 'export const a = 1\nexport const z = 2',
      'exact.ts': "import * as ns from './a'\nexport const exact = ns.a",
      'untouched.ts': "import * as ns from './a'\nexport const untouched = ns.z",
      'escapes.ts': "import * as ns from './a'\nexport const escapes = Object.keys(ns)",
      'lazy.ts': "export const lazy = () => import('./a')",
      'shadow.ts': "import { a } from './a'\nexport const shadow = (a: number) => a",
    },
    { 'a.ts': 'export const a = 3\nexport const z = 2' },
  )
  assert.deepEqual(impacted(report), [
    'likely code exact.ts#exact',
    'possible code escapes.ts#escapes',
    'possible code lazy.ts#lazy',
    'possible code shadow.ts#shadow',
  ])
})

test('changing one endpoint does not flag its neighbours, but changing the shared setup may', async () => {
  const server = (setup: string, first: string) => `export function build(app: any) {
    ${setup}
    app.get('/a', async () => ${first})
    app.post('/b', async () => 2)
  }`
  const handler = await analyzeChange({ 's.ts': server('', '1') }, { 's.ts': server('', '9') })
  assert.deepEqual(impacted(handler), ['changed endpoint s.ts#GET /a', 'likely code s.ts#build'])
  const setup = await analyzeChange({ 's.ts': server('', '1') }, { 's.ts': server('app.auth()', '1') })
  assert.deepEqual(impacted(setup), ['possible endpoint s.ts#GET /a', 'possible endpoint s.ts#POST /b'])
})

test('a route registered on an exported router reaches everything that imports the router', async () => {
  const files = {
    'run.ts': 'export const run = () => 1',
    'battle.ts': "import { Router } from 'express'\nimport { run } from './run'\nconst Battle = Router()\nBattle.post('/', wrap(run))\nexport { Battle }",
    'app.ts': "import express from 'express'\nimport { Battle } from './battle'\nexport const app = express()\napp.use('/battle', Battle)\napp.get('/health', () => 1)",
    'app.test.ts': "import { app } from './app'\napp.listen(0)",
  }
  const report = await analyzeChange(files, { 'run.ts': 'export const run = () => 2' })
  assert.deepEqual(impacted(report), [
    'likely test app.test.ts',
    'likely code app.ts#app',
    'likely code battle.ts#Battle',
    'likely endpoint battle.ts#POST /',
  ])

  const auth = await analyzeChange(files, { 'app.ts': files['app.ts'].replace("app.use('/battle'", "app.use(auth)\napp.use('/battle'") })
  assert.deepEqual(impacted(auth), ['likely test app.test.ts', 'possible endpoint app.ts#GET /health'])
})

test('a script that calls its own main function is affected by it', async () => {
  const script = (n: number) => `async function main() { return ${n} }\nmain().catch(() => {})`
  const report = await analyzeChange({ 'cli.ts': script(1) }, { 'cli.ts': script(2) })
  assert.deepEqual(impacted(report), ['likely code cli.ts#<module>'])
})

test('recognises Next.js pages and routes, and ignores HTTP client calls', async () => {
  const report = await analyzeChange(
    {
      'lib/data.ts': 'export const data = 1',
      'app/(site)/blog/[slug]/page.tsx': "import { data } from '../../../../lib/data'\nexport default function Post() { return <p>{data}</p> }",
      'app/api/items/route.ts': "import { data } from '../../../lib/data'\nexport async function GET() { return data }",
      'client.ts': "import { data } from './lib/data'\nexport const load = (axios: any) => axios.get('/items', { data })",
    },
    { 'lib/data.ts': 'export const data = 2' },
  )
  assert.deepEqual(impacted(report), [
    'likely page app/(site)/blog/[slug]/page.tsx#/blog/[slug]',
    'likely endpoint app/api/items/route.ts#GET /api/items',
    'likely code client.ts#load',
  ])
})

test('flags only new undeclared packages', async () => {
  const report = await analyzeChange(
    {
      'package.json': '{ "dependencies": { "zod": "1", "@scope/pkg": "1" }, "devDependencies": { "@types/estree": "1" } }',
      'a.ts': "import 'already-missing'\nexport const a = 1",
    },
    {
      'a.ts': `import 'already-missing'
        import { z } from 'zod/v4'
        import fs from 'node:fs'
        import path from 'path'
        import type { Node } from 'estree'
        import s from '@scope/pkg/deep'
        import { magic } from 'left-padder-pro'
        export const a = [z, fs, path, s, magic]`,
    },
  )
  assert.deepEqual(report.unresolved_imports, [{ path: 'a.ts', specifier: 'left-padder-pro' }])
})

test('reports a new forbidden import but not an existing one', async () => {
  const report = await analyzeChange(
    {
      'codegate.json': '{ "rules": [{ "name": "UI must not touch the database", "from": "ui/**", "to": "db/**" }] }',
      'db/client.ts': 'export const db = 1',
      'ui/old.ts': "import { db } from '../db/client'\nexport const old = db",
      'ui/new.ts': 'export const fresh = 1',
    },
    { 'ui/old.ts': "import { db } from '../db/client'\nexport const old = db + 1", 'ui/new.ts': "import { db } from '../db/client'\nexport const fresh = db" },
  )
  assert.deepEqual(report.rule_violations, [
    { rule: 'UI must not touch the database', path: 'ui/new.ts', imports: 'db/client.ts' },
  ])
})

test('reads the branch name that cost is recorded under', async () => {
  const names = await withRepo({ 'a.ts': '1' }, { 'a.ts': '2' }, (git) => [
    git.branch('HEAD'),
    git.branch('main'),
    git.branch(git.commit('HEAD')),
  ])
  assert.deepEqual(names, ['feature', 'main', ''])
})

test('the Markdown names the affected endpoint, the reason and the cost', async () => {
  const report = await analyzeChange(
    { 'a.ts': 'export const a = 1', 'app.ts': "import { a } from './a'\napp.get('/x', () => a)" },
    { 'a.ts': 'export const a = 2' },
  )
  const markdown = renderMarkdown(report, { kind: 'known', cost_usd: 0.0026, requests: 2, unpriced: 1 })
  assert.match(markdown, /- \*\*likely\*\* `GET \/x` in `app\.ts`, through `a`/)
  assert.match(markdown, /\$0\.0026 over 2 requests, proxied traffic only\. 1 request had no known price\./)
  assert.equal(markdown, renderMarkdown(report, { kind: 'known', cost_usd: 0.0026, requests: 2, unpriced: 1 }))
})
