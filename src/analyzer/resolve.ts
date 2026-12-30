import { builtinModules } from 'node:module'
import { posix } from 'node:path'
import { z } from 'zod'

export type Resolution = { kind: 'file'; path: string } | { kind: 'package'; name: string } | { kind: 'unresolved' }
export type Resolver = (from: string, specifier: string) => Resolution

const Dependencies = z.record(z.string(), z.unknown()).optional().catch(undefined)
const Targets = z.record(z.string(), z.unknown())
const PackageJson = z.object({
  name: z.string().optional().catch(undefined),
  main: z.string().optional().catch(undefined),
  imports: Targets.optional().catch(undefined),
  exports: z.union([z.string().transform((path) => ({ '.': path })), Targets]).optional().catch(undefined),
  dependencies: Dependencies,
  devDependencies: Dependencies,
  peerDependencies: Dependencies,
  optionalDependencies: Dependencies,
})
const TsConfig = z.object({
  extends: z.union([z.string(), z.array(z.string())]).optional().catch(undefined),
  compilerOptions: z
    .object({
      baseUrl: z.string().optional().catch(undefined),
      paths: z.record(z.string(), z.array(z.string()).catch([])).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
})
type PackageJson = z.infer<typeof PackageJson>
type Alias = { pattern: string; targets: string[] }

const EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']
const BUILTINS = new Set(builtinModules)

export const isConfigFile = (path: string): boolean => /^(package|[tj]sconfig(\..+)?)\.json$/.test(posix.basename(path))

export function parseJsonc(text: string): unknown {
  const bare = text
    .replace(/^\uFEFF/, '')
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string?: string) => string ?? '')
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string?: string) => string ?? '')
  return JSON.parse(bare)
}

export function createResolver(files: ReadonlySet<string>, configs: ReadonlyMap<string, unknown>): Resolver {
  const packages = new Map<string, { dir: string; json: PackageJson }>()
  const aliasesByDir = new Map<string, Alias[]>()
  for (const [path, json] of configs) {
    if (json === null || typeof json !== 'object') continue
    const dir = posix.dirname(path)
    if (posix.basename(path) === 'package.json') {
      const parsed = PackageJson.safeParse(json)
      if (parsed.success) packages.set(dir, { dir, json: parsed.data })
    } else {
      const aliases = readAliases(path, configs)
      aliasesByDir.set(dir, [...(aliasesByDir.get(dir) ?? []), ...aliases])
    }
  }
  const workspaces = new Map([...packages.values()].flatMap((pkg) => (pkg.json.name ? [[pkg.json.name, pkg]] : [])))

  const findFile = (path: string): string | undefined => {
    const base = posix.normalize(path).replace(/\/$/, '')
    const typed = base.replace(/\.([cm]?)js(x?)$/, '.$1ts$2')
    const candidates = [base, typed, typed.replace(/\.ts$/, '.tsx')]
    for (const extension of EXTENSIONS) candidates.push(base + extension)
    for (const extension of EXTENSIONS) candidates.push(posix.join(base, `index${extension}`))
    return candidates.find((candidate) => files.has(candidate))
  }
  const asFile = (path: string | undefined): Resolution => (path ? { kind: 'file', path } : { kind: 'unresolved' })

  const resolveAlias = (from: string, specifier: string): string | undefined => {
    for (const dir of ancestors(from)) {
      for (const { pattern, targets } of aliasesByDir.get(dir) ?? []) {
        const wildcard = matchPattern(pattern, specifier)
        if (wildcard === undefined) continue
        for (const target of targets) {
          const file = findFile(target.replace('*', () => wildcard))
          if (file) return file
        }
      }
    }
    return undefined
  }

  const resolveMap = (map: Record<string, unknown> | undefined, dir: string, wanted: string): string | undefined => {
    for (const [pattern, target] of Object.entries(map ?? {})) {
      const wildcard = matchPattern(pattern, wanted)
      if (wildcard === undefined) continue
      for (const path of stringsIn(target)) {
        const file = findFile(posix.join(dir, path.replaceAll('*', () => wildcard)))
        if (file) return file
      }
    }
    return undefined
  }

  const isDeclared = (from: string, name: string): boolean =>
    ancestors(from).some((dir) => {
      const json = packages.get(dir)?.json
      return (
        json !== undefined &&
        [json.dependencies, json.devDependencies, json.peerDependencies, json.optionalDependencies].some(
          (group) => group && (name in group || typesPackage(name) in group),
        )
      )
    })

  return (from, rawSpecifier) => {
    const specifier = rawSpecifier.replace(/\?.*$/, '')
    if (/^\.{1,2}(\/|$)/.test(specifier)) return asFile(findFile(posix.join(posix.dirname(from), specifier)))
    const alias = resolveAlias(from, specifier)
    if (alias) return { kind: 'file', path: alias }
    if (/^[a-z][a-z-]*:/.test(specifier) || BUILTINS.has(specifier)) return { kind: 'package', name: specifier }
    if (specifier.startsWith('#')) {
      const owner = ancestors(from).map((dir) => packages.get(dir)).find((pkg) => pkg?.json.imports)
      const file = owner && resolveMap(owner.json.imports, owner.dir, specifier)
      if (file) return { kind: 'file', path: file }
      return owner ? { kind: 'package', name: specifier } : { kind: 'unresolved' }
    }

    const parts = specifier.split('/')
    const name = parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
    const workspace = workspaces.get(name)
    if (workspace) {
      const rest = specifier.slice(name.length + 1)
      const { exports } = workspace.json
      const conditionsOnly = exports && !Object.keys(exports).some((key) => key.startsWith('.'))
      const exported = resolveMap(conditionsOnly ? { '.': exports } : exports, workspace.dir, rest ? `./${rest}` : '.')
      if (exported) return { kind: 'file', path: exported }
      const entries = rest ? [rest, `src/${rest}`] : ['src/index', workspace.json.main ?? 'index', 'index']
      for (const entry of entries) {
        const file = findFile(posix.join(workspace.dir, entry))
        if (file) return { kind: 'file', path: file }
      }
      return { kind: 'package', name }
    }
    return isDeclared(from, name) ? { kind: 'package', name } : { kind: 'unresolved' }
  }
}

function ancestors(path: string): string[] {
  const dirs: string[] = []
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    dirs.push(dir)
    if (dir === '.') return dirs
  }
}

const typesPackage = (name: string): string => `@types/${name.replace(/^@/, '').replace('/', '__')}`

const stringsIn = (value: unknown): string[] => {
  if (typeof value === 'string') return [value]
  return value !== null && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : []
}

function matchPattern(pattern: string, specifier: string): string | undefined {
  const [prefix, suffix] = pattern.split('*') as [string, string?]
  if (suffix === undefined) return pattern === specifier ? '' : undefined
  const fits = specifier.length >= prefix.length + suffix.length && specifier.startsWith(prefix) && specifier.endsWith(suffix)
  return fits ? specifier.slice(prefix.length, specifier.length - suffix.length) : undefined
}

function readAliases(path: string, configs: ReadonlyMap<string, unknown>, seen = new Set<string>()): Alias[] {
  if (seen.has(path)) return []
  seen.add(path)
  const parsed = TsConfig.safeParse(configs.get(path))
  if (!parsed.success) return []
  const config = parsed.data
  const dir = posix.dirname(path)
  const { baseUrl, paths } = config.compilerOptions ?? {}
  const root = posix.join(dir, baseUrl ?? '.')
  const own = Object.entries(paths ?? {}).map(([pattern, targets]) => ({
    pattern,
    targets: targets.map((target) => posix.join(root, target)),
  }))
  if (baseUrl !== undefined) own.push({ pattern: '*', targets: [posix.join(root, '*')] })
  const inherited = [config.extends ?? []].flat().flatMap((parent) => {
    if (!parent.startsWith('.')) return []
    const target = posix.join(dir, parent)
    return readAliases(target.endsWith('.json') ? target : `${target}.json`, configs, seen)
  })
  return [...own, ...inherited]
}
