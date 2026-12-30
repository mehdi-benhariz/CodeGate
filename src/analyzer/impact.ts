import { posix } from 'node:path'
import { MODULE, type ImportedName, type ModuleFacts, type Reference } from './parse.ts'
import type { Resolver } from './resolve.ts'

export type Snapshot = { modules: ReadonlyMap<string, ModuleFacts>; resolve: Resolver }
export type Rule = { name: string; from: string; to: string }

export type ChangedSymbol = { path: string; name: string; change: 'added' | 'modified' | 'removed' }
export type Confidence = 'changed' | 'likely' | 'possible'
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

const idOf = (path: string, name: string): string => `${path}#${name}`
const partsOf = (id: string): { path: string; name: string } => {
  const split = id.indexOf('#')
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
  const changed = changedSymbols(base, head, changedFiles)
  const reached = reach(changed, dependents(base, head), head)

  return {
    base_sha: input.baseSha,
    head_sha: input.headSha,
    changed_files: changedFiles,
    changed_symbols: changed,
    impacted: describe(reached, changed, head),
    rule_violations: changedFiles.flatMap((path) => {
      const before = new Set(violations(base, path, input.rules).map((found) => JSON.stringify(found)))
      return violations(head, path, input.rules).filter((found) => !before.has(JSON.stringify(found)))
    }),
    unresolved_imports: changedFiles.flatMap((path) => {
      const before = new Set(unresolved(base, path))
      return unresolved(head, path)
        .filter((specifier) => !before.has(specifier))
        .map((specifier) => ({ path, specifier }))
    }),
    partly_parsed: changedFiles.filter((path) => head.modules.get(path)?.hasSyntaxError),
  }
}

function changedSymbols(base: Snapshot, head: Snapshot, files: string[]): ChangedSymbol[] {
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
    item.change !== 'modified' && added.has(signature(item)) && removed.has(signature(item))
  return changes.filter((item) => !moved(item)).map(({ path, name, change }) => ({ path, name, change }))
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
  const find = (path: string, wanted: ImportedName): Target[] => {
    const now = findExport(head, path, wanted)
    if (now.some((target) => target.certain)) return now
    const before = findExport(base, path, wanted)
    return before.length > 0 ? before : now
  }

  for (const [path, facts] of head.modules) {
    for (const [name, symbol] of facts.symbols) {
      const from = idOf(path, name)
      if (symbol.within) link(idOf(path, symbol.within), [{ id: from, certain: true }])
      for (const ref of symbol.references) link(from, targetsOf(ref, path, facts, base, find))
    }
    for (const specifier of facts.sideEffectImports) {
      const target = head.resolve(path, specifier)
      if (target.kind === 'file') link(idOf(path, MODULE), [{ id: idOf(target.path, MODULE), certain: true }])
    }
  }
  return reverse
}

function targetsOf(
  ref: Reference,
  path: string,
  facts: ModuleFacts,
  base: Snapshot,
  find: (path: string, wanted: ImportedName) => Target[],
): Target[] {
  if (ref.kind === 'dynamic-import') return find(path, { specifier: ref.specifier, imported: '*' })
  const weaken = (targets: Target[]) => (ref.shadowed ? targets.map(({ id }) => ({ id, certain: false })) : targets)
  const imported = facts.imports.get(ref.name)
  if (imported) {
    const direct = imported.imported === '*' && ref.member !== undefined
    return weaken(find(path, direct ? { ...imported, imported: ref.member! } : imported))
  }
  const declared = facts.symbols.has(ref.name) || base.modules.get(path)?.symbols.has(ref.name)
  return declared ? weaken([{ id: idOf(path, ref.name), certain: true }]) : []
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

  for (const root of roots) {
    reached.set(root, { certain: true })
    const { path, name } = partsOf(root)
    for (const [candidate, facts] of head.modules.get(path)?.symbols ?? []) {
      if (facts.within === name) uncertain.push({ id: idOf(path, candidate), parent: root })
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

const RANK: Record<Confidence, number> = { changed: 0, likely: 1, possible: 2 }

function describe(reached: Map<string, Reached>, changed: ChangedSymbol[], head: Snapshot): Impact[] {
  const best = new Map<string, Impact>()
  const add = (id: string, confidence: Confidence, via: string[]) => {
    const { path, name } = partsOf(id)
    const symbol = head.modules.get(path)?.symbols.get(name)
    if (!symbol) return
    const impact: Impact = { ...classify(path, name, symbol.kind), path, confidence, via }
    if (impact.kind === 'code' && confidence === 'changed') return
    const key = `${impact.kind}\0${path}\0${impact.name}`
    const known = best.get(key)
    if (!known || RANK[confidence] < RANK[known.confidence]) best.set(key, impact)
  }

  for (const symbol of changed) add(idOf(symbol.path, symbol.name), 'changed', [])
  for (const [id, { certain, parent }] of reached) {
    if (!parent) continue
    const via: string[] = []
    for (let step: string | undefined = parent; step; step = reached.get(step)?.parent) via.unshift(partsOf(step).name)
    add(id, certain ? 'likely' : 'possible', via)
  }
  return [...best.values()].sort(
    (a, b) => RANK[a.confidence] - RANK[b.confidence] || compare(a.path, b.path) || compare(a.name, b.name),
  )
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

function classify(path: string, name: string, kind: string): Pick<Impact, 'kind' | 'name'> {
  if (/(^|\/)(__tests__|tests?|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(path)) return { kind: 'test', name: path }
  if (kind === 'endpoint') return { kind: 'endpoint', name }
  const next = path.match(/(?:^|\/)app\/(?:(.*)\/)?(route|page|layout)\.[jt]sx?$/)
  if (next) {
    const segments = (next[1] ?? '').split('/').filter((segment) => segment && !/^(\(.*\)|@.*)$/.test(segment))
    const url = `/${segments.join('/')}`
    if (next[2] !== 'route') return { kind: 'page', name: next[2] === 'layout' ? `${url} (layout)` : url }
    if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(name)) return { kind: 'endpoint', name: `${name} ${url}` }
  }
  return { kind: 'code', name }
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
