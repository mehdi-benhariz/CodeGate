import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyzeChange, changed, impacted } from './repo.ts'

const tax = (rate: number) => `export const tax = (n: number) => n * ${rate}`
const use = "import { tax } from './tax'\nexport const use = () => tax(1)"

test('an import pointed at different code changes the symbol that uses it', async () => {
  const report = await analyzeChange(
    { 'v1.ts': tax(1), 'v2.ts': tax(2), 'use.ts': use.replace('./tax', './v1'), 'use.test.ts': "import { use } from './use'\nuse()" },
    { 'use.ts': use.replace('./tax', './v2') },
  )
  assert.deepEqual(changed(report), ['relinked use.ts#use'])
  assert.deepEqual(impacted(report), ['likely test use.test.ts'])
})

test('a re-export pointed at different code changes its importers', async () => {
  const report = await analyzeChange(
    { 'v1.ts': tax(1), 'v2.ts': tax(2), 'index.ts': "export * from './v1'", 'use.ts': use.replace('./tax', './index') },
    { 'index.ts': "export * from './v2'" },
  )
  assert.deepEqual(changed(report), ['relinked use.ts#use'])
})

test('swapping one package for another changes the symbol that uses it', async () => {
  const report = await analyzeChange(
    { 'package.json': '{ "dependencies": { "a": "1", "b": "1" } }', 'u.ts': "import { f } from 'a'\nexport const u = () => f()" },
    { 'u.ts': "import { f } from 'b'\nexport const u = () => f()" },
  )
  assert.deepEqual(changed(report), ['relinked u.ts#u'])
})

test('removing an export or moving a file breaks importers that were not updated', async () => {
  const unexported = await analyzeChange({ 'tax.ts': tax(1), 'use.ts': use }, { 'tax.ts': tax(1).replace('export ', '') })
  assert.deepEqual(changed(unexported), ['relinked use.ts#use'])
  const moved = await analyzeChange({ 'tax.ts': tax(1), 'use.ts': use }, { 'tax.ts': null, 'lib/tax.ts': tax(1) })
  assert.deepEqual(changed(moved), ['relinked use.ts#use'])
  assert.deepEqual(moved.unresolved_imports, [{ path: 'use.ts', specifier: './tax' }])
})

test('moving a Next.js route removes one endpoint and adds another', async () => {
  const route = 'export function GET() { return 1 }'
  const report = await analyzeChange({ 'app/a/route.ts': route }, { 'app/a/route.ts': null, 'app/b/route.ts': route })
  assert.deepEqual(impacted(report), ['removed endpoint app/a/route.ts#GET /a', 'changed endpoint app/b/route.ts#GET /b'])
})

test('sees edits to optional chaining and to spaces inside strings, but not JSX indentation', async () => {
  for (const [before, after] of [
    ['u.name', 'u?.name'],
    ["u.join(', ')", "u.join(',')"],
    ['`${u} ${u}`', '`${u}${u}`'],
  ]) {
    const report = await analyzeChange({ 'a.ts': `export const f = (u: any) => ${before}` }, { 'a.ts': `export const f = (u: any) => ${after}` })
    assert.deepEqual(changed(report), ['modified a.ts#f'], after)
  }
  const indented = await analyzeChange(
    { 'p.tsx': 'export const P = () => <p>Hello <b>you</b></p>' },
    { 'p.tsx': 'export const P = () => (\n  <p>\n    Hello <b>you</b>\n  </p>\n)'.replace('(\n', '').replace('\n)', '') },
  )
  assert.deepEqual(changed(indented), [])
})

test('changed middleware may affect every endpoint behind it, but one handler does not affect its neighbours', async () => {
  const files = {
    'auth.ts': 'export const auth = () => 1',
    'pay.ts': 'export const pay = () => 1',
    'app.ts': "import express from 'express'\nimport { auth } from './auth'\nimport { pay } from './pay'\nexport const app = express()\napp.use(auth)\napp.get('/health', () => 1)\napp.post('/pay', () => pay())",
  }
  const middleware = await analyzeChange(files, { 'auth.ts': 'export const auth = () => 2' })
  assert.deepEqual(impacted(middleware), ['likely code app.ts#app', 'possible endpoint app.ts#GET /health', 'possible endpoint app.ts#POST /pay'])
  const handler = await analyzeChange(files, { 'pay.ts': 'export const pay = () => 2' })
  assert.deepEqual(impacted(handler), ['likely endpoint app.ts#POST /pay', 'likely code app.ts#app'])
})

test('decorators belong to the exported class they decorate', async () => {
  const report = await analyzeChange(
    { 's.ts': 'export class Svc { a = 1 }', 'm.ts': "import { Svc } from './s'\n@Module({ providers: [Svc] })\nexport class AppModule {}" },
    { 's.ts': 'export class Svc { a = 2 }' },
  )
  assert.deepEqual(impacted(report), ['likely code m.ts#AppModule'])
})

test('one unreadable file is named and does not stop the report', async () => {
  const report = await analyzeChange(
    {
      'generated.js': `export const s = ${Array(6000).fill("'a'").join(' +\n')}`,
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": "src/*" } } }',
      'fixture/package.json': '{ "name": "x", "main": ["a.js"] }',
      'tax.ts': `import 'x'\n${tax(1)}`,
      'use.ts': use,
    },
    { 'tax.ts': `import 'x'\n${tax(2)}` },
  )
  assert.deepEqual(impacted(report), ['likely code use.ts#use'])
  assert.deepEqual(report.partly_parsed, ['generated.js'])
})

test('follows package.json imports and workspace exports', async () => {
  const report = await analyzeChange(
    {
      'package.json': '{ "name": "root", "imports": { "#lib/*": "./src/lib/*.ts" } }',
      'src/lib/tax.ts': tax(1),
      'src/hash.ts': "import { tax } from '#lib/tax'\nexport const hash = tax",
      'p/a/package.json': '{ "name": "@r/a", "exports": { ".": { "types": "./dist/main.d.ts", "default": "./lib/main.ts" }, "./tax": "./lib/money.ts" } }',
      'p/a/lib/main.ts': tax(1),
      'p/a/lib/money.ts': tax(1),
      'p/b/u.ts': "import { tax } from '@r/a'\nimport { tax as other } from '@r/a/tax'\nexport const u = tax\nexport const v = other",
    },
    { 'src/lib/tax.ts': tax(2), 'p/a/lib/main.ts': tax(2), 'p/a/lib/money.ts': tax(2) },
  )
  assert.deepEqual(impacted(report), ['likely code p/b/u.ts#u', 'likely code p/b/u.ts#v', 'likely code src/hash.ts#hash'])
})

test('HTML tags and names that only declare something are not references', async () => {
  const report = await analyzeChange(
    {
      'a.ts': 'export const form = 1\nexport const key = 1\nexport const cb = 1\nexport type Opt = 1',
      'b.tsx': `import { form, key, cb, type Opt } from './a'
        export const Page = () => <form><p>hi</p></form>
        export interface D { [key: string]: number }
        export type M = { [key in 'a']: 1 }
        export type Tup = [key: string]
        export const h = () => function cb() { return 1 }
        export const real = [form, key, cb]`,
    },
    { 'a.ts': 'export const form = 2\nexport const key = 2\nexport const cb = 2\nexport type Opt = 2' },
  )
  assert.deepEqual(impacted(report), ['likely code b.tsx#real'])
})

test('a handler exported under a method name is an endpoint', async () => {
  const route = (n: number) => `const handler = () => ${n}\nexport { handler as GET, handler as POST }`
  const report = await analyzeChange({ 'app/x/route.ts': route(1) }, { 'app/x/route.ts': route(2) })
  assert.deepEqual(impacted(report), ['changed endpoint app/x/route.ts#GET /x', 'changed endpoint app/x/route.ts#POST /x'])
})

test('two routers in one file with the same route stay separate', async () => {
  const files = (n: number) => ({
    'r.ts': `import { Router } from 'express'\nexport const a = Router()\nexport const b = Router()\na.get('/', () => 1)\nb.get('/', () => ${n})`,
  })
  const report = await analyzeChange({ ...files(2), 'b.test.ts': "import { b } from './r'\nb" }, files(3))
  assert.deepEqual(impacted(report), ['changed endpoint r.ts#GET / (b)', 'likely test b.test.ts', 'likely code r.ts#b'])
})

test('a # in a path does not lose impacts', async () => {
  const report = await analyzeChange({ 'c#/tax.ts': tax(1), 'c#/use.ts': use }, { 'c#/tax.ts': tax(2) })
  assert.deepEqual(impacted(report), ['likely code c#/use.ts#use'])
})
