import { posix } from 'node:path'
import { MODULE, type ImportedName, type ModuleFacts, type Reference, type SymbolFacts } from './parse.ts'
import type { Resolver } from './resolve.ts'

export type Snapshot = { modules: ReadonlyMap<string, ModuleFacts>; resolve: Resolver }
export type Rule = { name: string; from: string; to: string }

export type ChangedSymbol = { path: string; name: string; change: 'added' | 'modified' | 'removed' | 'relinked' }
export type Confidence = 'removed' | 'changed' | 'likely' | 'possible'
export type Impact = {
  kind: 'endpoint' | 'page' | 'test' | 'code'
  name: string
  path: string
  confidence: Confidence
  via: string[]
}
export type ImpactReport = {
  base_sha: string
  head_sha: string
  changed_files: string[]
  changed_symbols: ChangedSymbol[]
  impacted: Impact[]
  rule_violations: { rule: string; path: string; imports: string }[]
  unresolved_imports: { path: string; specifier: string }[]
  partly_parsed: string[]
}

type Target = { id: string; certain: boolean }
type Reached = { certain: boolean; parent?: string }

const idOf = (path: string, name: string): string => `${path}\0${name}`
const partsOf = (id: string): { path: string; name: string } => {
  const split = id.indexOf('\0')
  return { path: id.slice(0, split), name: id.slice(split + 1) }
}

export function analyze(input: {
  baseSha: string
  headSha: string
  changedFiles: string[]
  base: Snapshot
  head: Snapshot
  rules: Rule[]
}): ImpactReport {
  const { base, head, changedFiles } = input
  const edited = editedSymbols(base, head, changedFiles)
  const changed = [...edited, ...relinkedSymbols(base, head, edited)]
  const reached = reach(changed, dependents(base, head), head)

  return {
    base_sha: input.baseSha,
    head_sha: input.headSha,
    changed_files: changedFiles,
    changed_symbols: changed,
    impacted: describe(reached, changed, base, head),
    rule_violations: changedFiles.flatMap((path) => {
      const before = new Set(violations(base, path, input.rules).map((found) => JSON.stringify(found)))
      return violations(head, path, input.rules).filter((found) => !before.has(JSON.stringify(found)))
    }),
    unresolved_imports: [...head.modules.keys()].flatMap((path) => {
      const before = new Set(unresolved(base, path))
      return unresolved(head, path)
        .filter((specifier) => !before.has(specifier))
        .map((specifier) => ({ path, specifier }))
    }),
    partly_parsed: [...head.modules]
      .filter(([path, { parsed }]) => parsed === 'failed' || (parsed === 'partly' && changedFiles.includes(path)))
      .map(([path]) => path),
  }
}

function editedSymbols(base: Snapshot, head: Snapshot, files: string[]): ChangedSymbol[] {
  const changes: (ChangedSymbol & { fingerprint: string })[] = []
  for (const path of files) {
    const before = base.modules.get(path)?.symbols
    const after = head.modules.get(path)?.symbols
    for (const name of new Set([...(before?.keys() ?? []), ...(after?.keys() ?? [])])) {
      const old = before?.get(name)?.fingerprint
      const now = after?.get(name)?.fingerprint
      if (old === now) continue
      const change = old === undefined ? 'added' : now === undefined ? 'removed' : 'modified'
      changes.push({ path, name, change, fingerprint: (now ?? old)! })
    }
  }
  const signature = (item: { name: string; fingerprint: string }) => `${item.name}\0${item.fingerprint}`
  const added = new Set(changes.filter((item) => item.change === 'added').map(signature))
  const removed = new Set(changes.filter((item) => item.change === 'removed').map(signature))
  const moved = (item: (typeof changes)[number]) =>
    item.change !== 'modified' && !isNextFile(item.path) && added.has(signature(item)) && removed.has(signature(item))
  return changes.filter((item) => !moved(item)).map(({ path, name, change }) => ({ path, name, change }))
}

// Finds symbols whose own code is unchanged but whose names now lead to different code.
function relinkedSymbols(base: Snapshot, head: Snapshot, edited: ChangedSymbol[]): ChangedSymbol[] {
  const alreadyChanged = new Set(edited.filter((item) => item.change !== 'added').map((item) => idOf(item.path, item.name)))
  const relinked: ChangedSymbol[] = []
  for (const [path, facts] of head.modules) {
    const before = base.modules.get(path)
    if (!before) continue
    for (const [name, symbol] of facts.symbols) {
      const old = before.symbols.get(name)
      if (old?.fingerprint !== symbol.fingerprint) continue
      const was = linksOf(base, path, before, old)
      const now = linksOf(head, path, facts, symbol)
      const lost = [...was].filter(([id]) => !now.has(id))
      const gained = [...now].filter(([id]) => !was.has(id))
      if (lost.some(([id]) => alreadyChanged.has(id)) || sameCode(lost, gained)) continue
      relinked.push({ path, name, change: 'relinked' })
    }
  }
  return relinked
}

const sameCode = (a: [string, string][], b: [string, string][]): boolean => {
  const codes = (links: [string, string][]) => links.map(([, code]) => code).sort().join('\n')
  return codes(a) === codes(b)
}

function linksOf(view: Snapshot, path: string, facts: ModuleFacts, symbol: SymbolFacts): Map<string, string> {
  const links = new Map<string, string>()
  for (const ref of symbol.references) {
    for (const { id, certain } of targetsOf(view, path, facts, ref)) {
      const target = partsOf(id)
      if (certain) links.set(id, `${target.name}\0${view.modules.get(target.path)?.symbols.get(target.name)?.fingerprint}`)
    }
    const imported = ref.kind === 'name' && !ref.shadowed ? facts.imports.get(ref.name) : undefined
    const source = imported && view.resolve(path, imported.specifier)
    if (source?.kind !== 'package') continue
    const external = `package ${source.name}\0${imported!.imported}`
    links.set(external, external)
  }
  return links
}

function dependents(base: Snapshot, head: Snapshot): Map<string, Target[]> {
  const reverse = new Map<string, Target[]>()
  const link = (from: string, targets: Target[]) => {
    for (const { id, certain } of targets) {
      if (id === from) continue
      const list = reverse.get(id)
      if (list) list.push({ id: from, certain })
      else reverse.set(id, [{ id: from, certain }])
    }
  }

  for (const [path, facts] of head.modules) {
    for (const [name, symbol] of facts.symbols) {
      const from = idOf(path, name)
      if (symbol.within) link(idOf(path, symbol.within), [{ id: from, certain: true }])
      for (const ref of symbol.references) {
        const now = targetsOf(head, path, facts, ref)
        const before = now.some((target) => target.certain) ? [] : targetsOf(base, path, facts, ref)
        const targets = before.length > 0 ? before : now
        const shadowed = ref.kind === 'name' && ref.shadowed
        link(from, shadowed ? targets.map(({ id }) => ({ id, certain: false })) : targets)
      }
    }
    for (const specifier of facts.sideEffectImports) {
      const target = head.resolve(path, specifier)
      if (target.kind === 'file') link(idOf(path, MODULE), [{ id: idOf(target.path, MODULE), certain: true }])
    }
  }
  return reverse
}

function targetsOf(view: Snapshot, path: string, facts: ModuleFacts, ref: Reference): Target[] {
  if (ref.kind === 'dynamic-import') return findExport(view, path, { specifier: ref.specifier, imported: '*' })
  const imported = facts.imports.get(ref.name)
  if (imported) {
    const direct = imported.imported === '*' && ref.member !== undefined
    return findExport(view, path, direct ? { ...imported, imported: ref.member! } : imported)
  }
  return view.modules.get(path)?.symbols.has(ref.name) ? [{ id: idOf(path, ref.name), certain: true }] : []
}

function findExport(view: Snapshot, from: string, wanted: ImportedName, seen = new Set<string>()): Target[] {
  const resolved = view.resolve(from, wanted.specifier)
  if (resolved.kind !== 'file') return []
  const { path } = resolved
  const facts = view.modules.get(path)
  const visit = `${path}\0${wanted.imported}`
  if (!facts || seen.has(visit)) return []
  seen.add(visit)

  if (wanted.imported === '*') {
    const names = [...facts.exports.keys()]
    const all = [
      ...names.flatMap((imported) => findExport(view, from, { ...wanted, imported }, seen)),
      ...facts.starExports.flatMap((specifier) => findExport(view, path, { specifier, imported: '*' }, seen)),
      { id: idOf(path, MODULE), certain: false },
    ]
    return all.map(({ id }) => ({ id, certain: false }))
  }

  const target = facts.exports.get(wanted.imported)
  if (target && 'specifier' in target) return findExport(view, path, target, seen)
  if (target) {
    const imported = facts.imports.get(target.local)
    return imported ? findExport(view, path, imported, seen) : [{ id: idOf(path, target.local), certain: true }]
  }
  for (const specifier of facts.starExports) {
    const found = findExport(view, path, { specifier, imported: wanted.imported }, seen)
    if (found.some((candidate) => candidate.certain)) return found
  }
  return [{ id: idOf(path, MODULE), certain: false }]
}

function reach(changed: ChangedSymbol[], reverse: Map<string, Target[]>, head: Snapshot): Map<string, Reached> {
  const reached = new Map<string, Reached>()
  const roots = changed.filter((symbol) => symbol.change !== 'added').map((symbol) => idOf(symbol.path, symbol.name))
  const uncertain: { id: string; parent: string }[] = []

  for (const root of roots) reached.set(root, { certain: true })

  // A change to a router's setup may affect its endpoints. A change inside one endpoint does not affect the others.
  const setup = new Set(roots)
  for (const id of setup) {
    const { path, name } = partsOf(id)
    const symbols = head.modules.get(path)?.symbols
    for (const [candidate, facts] of symbols ?? []) {
      if (facts.within === name) uncertain.push({ id: idOf(path, candidate), parent: id })
    }
    const router = symbols?.get(name)?.within
    for (const next of reverse.get(id) ?? []) {
      if (router === undefined || next.id !== idOf(path, router)) setup.add(next.id)
    }
  }

  const certainQueue = [...roots]
  for (const id of certainQueue) {
    for (const next of reverse.get(id) ?? []) {
      if (!next.certain) uncertain.push({ id: next.id, parent: id })
      else if (!reached.has(next.id)) {
        reached.set(next.id, { certain: true, parent: id })
        certainQueue.push(next.id)
      }
    }
  }
  for (const { id, parent } of uncertain) {
    if (reached.has(id)) continue
    reached.set(id, { certain: false, parent })
    for (const next of reverse.get(id) ?? []) uncertain.push({ id: next.id, parent: id })
  }
  return reached
}

const RANK: Record<Confidence, number> = { removed: 0, changed: 1, likely: 2, possible: 3 }

function describe(reached: Map<string, Reached>, changed: ChangedSymbol[], base: Snapshot, head: Snapshot): Impact[] {
  const best = new Map<string, Impact>()
  const add = (view: Snapshot, id: string, confidence: Confidence, via: string[]) => {
    const { path, name } = partsOf(id)
    const facts = view.modules.get(path)
    const symbol = facts?.symbols.get(name)
    if (!facts || !symbol) return
    const exportedAs = [...facts.exports].flatMap(([exported, target]) => ('local' in target && target.local === name ? [exported] : []))
    for (const found of classify(path, name, symbol.kind, exportedAs)) {
      const direct = confidence === 'removed' || confidence === 'changed'
      if (found.kind === 'code' && direct) continue
      if (found.kind === 'test' && confidence === 'removed') continue
      const key = `${found.kind}\0${path}\0${found.name}`
      const known = best.get(key)
      if (!known || RANK[confidence] < RANK[known.confidence]) best.set(key, { ...found, path, confidence, via })
    }
  }

  for (const { path, name, change } of changed) {
    if (change === 'removed') add(base, idOf(path, name), 'removed', [])
    else add(head, idOf(path, name), 'changed', [])
  }
  for (const [id, { certain, parent }] of reached) {
    if (!parent) continue
    const via: string[] = []
    for (let step: string | undefined = parent; step; step = reached.get(step)?.parent) via.unshift(partsOf(step).name)
    add(head, id, certain ? 'likely' : 'possible', via)
  }
  return [...best.values()].sort(
    (a, b) => RANK[a.confidence] - RANK[b.confidence] || compare(a.path, b.path) || compare(a.name, b.name),
  )
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const NEXT_FILE = /(?:^|\/)app\/(?:(.*)\/)?(route|page|layout)\.[jt]sx?$/
const NEXT_METHOD = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/

// Moving one of these files changes its URL.
const isNextFile = (path: string): boolean => NEXT_FILE.test(path)

function classify(path: string, name: string, kind: SymbolFacts['kind'], exportedAs: string[]): Pick<Impact, 'kind' | 'name'>[] {
  if (/(^|\/)(__tests__|tests?|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(path)) return [{ kind: 'test', name: path }]
  if (kind === 'endpoint') return [{ kind: 'endpoint', name }]
  const next = path.match(NEXT_FILE)
  if (next) {
    const segments = (next[1] ?? '').split('/').filter((segment) => segment && !/^(\(.*\)|@.*)$/.test(segment))
    const url = `/${segments.join('/')}`
    if (next[2] !== 'route') return [{ kind: 'page', name: next[2] === 'layout' ? `${url} (layout)` : url }]
    const methods = exportedAs.filter((exported) => NEXT_METHOD.test(exported))
    if (methods.length > 0) return methods.map((method) => ({ kind: 'endpoint', name: `${method} ${url}` }))
  }
  return [{ kind: 'code', name }]
}

function violations(view: Snapshot, path: string, rules: Rule[]): ImpactReport['rule_violations'] {
  return [...(view.modules.get(path)?.specifiers ?? [])].flatMap((specifier) => {
    const target = view.resolve(path, specifier)
    if (target.kind === 'unresolved') return []
    const imports = target.kind === 'file' ? target.path : target.name
    return rules
      .filter((rule) => posix.matchesGlob(path, rule.from) && posix.matchesGlob(imports, rule.to))
      .map((rule) => ({ rule: rule.name, path, imports }))
  })
}

function unresolved(view: Snapshot, path: string): string[] {
  const specifiers = [...(view.modules.get(path)?.specifiers ?? [])]
  return specifiers.filter((specifier) => view.resolve(path, specifier).kind === 'unresolved')
}
