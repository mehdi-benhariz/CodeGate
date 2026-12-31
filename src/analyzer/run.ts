import { setImmediate as nextTurn } from 'node:timers/promises'
import { z } from 'zod'
import type { createGit, TreeEntry } from './git.ts'
import { analyze, type ImpactReport, type Snapshot } from './impact.ts'
import { createParser, type ModuleFacts } from './parse.ts'
import { createResolver, isConfigFile, parseJsonc } from './resolve.ts'

const CONFIG_PATH = 'codegate.json'
const FILES_PER_TURN = 50
const MAX_SOURCE_BYTES = 1024 * 1024
const Config = z.strictObject({
  rules: z.array(z.strictObject({ name: z.string(), from: z.string(), to: z.string() })).default([]),
})

const isIgnored = (path: string): boolean => /(^|\/)node_modules\//.test(path)
const isSource = ({ path, size }: TreeEntry): boolean =>
  /\.[cm]?[jt]sx?$/.test(path) && !/\.min\.js$/.test(path) && size <= MAX_SOURCE_BYTES

// The facts of a file depend only on its content and on the grammar that its extension selects.
export type FactsCache = { get(key: string): ModuleFacts | undefined; set(key: string, facts: ModuleFacts): void }
const factsKey = ({ path, blob }: TreeEntry): string => `${/\.[cm]?ts$/.test(path) ? 'ts' : 'tsx'}:${blob}`

let parser: ReturnType<typeof createParser> | undefined

export async function analyzeCommits(
  git: ReturnType<typeof createGit>,
  baseRef: string,
  headRef: string,
  cache: FactsCache = new Map(),
): Promise<ImpactReport> {
  const headSha = git.commit(headRef)
  const baseSha = git.mergeBase(git.commit(baseRef), headSha)
  const [baseTree, headTree] = [baseSha, headSha].map((sha) => git.tree(sha).filter(({ path }) => !isIgnored(path))) as [
    TreeEntry[],
    TreeEntry[],
  ]
  const both = [...baseTree, ...headTree]
  const sources = new Map(both.filter(isSource).map((file) => [factsKey(file), file]))
  const parsed = new Map<string, ModuleFacts>()
  for (const key of sources.keys()) {
    const facts = cache.get(key)
    if (facts) parsed.set(key, facts)
  }
  const unread = [...sources].filter(([key]) => !parsed.has(key))
  const configs = both.filter((file) => isConfigFile(file.path) || file.path === CONFIG_PATH)
  const contents = git.blobs([...new Set([...unread.map(([, file]) => file.blob), ...configs.map((file) => file.blob)])])

  const parse = await (parser ??= createParser())
  for (const [index, [key, file]] of unread.entries()) {
    // Parsing blocks the process, so a worker needs these pauses to send its heartbeat.
    if (index % FILES_PER_TURN === 0) await nextTurn()
    const facts = parse(file.path, contents.get(file.blob)!)
    parsed.set(key, facts)
    cache.set(key, facts)
  }

  const snapshot = (tree: TreeEntry[]): Snapshot => {
    const modules = new Map<string, ModuleFacts>()
    const configs = new Map<string, unknown>()
    for (const file of tree) {
      if (isConfigFile(file.path)) configs.set(file.path, readConfig(contents.get(file.blob)!))
      if (isSource(file)) modules.set(file.path, parsed.get(factsKey(file))!)
    }
    return { modules, resolve: createResolver(new Set(tree.map((file) => file.path)), configs) }
  }

  const blobs = (tree: TreeEntry[]) => new Map(tree.filter(isSource).map((file) => [file.path, file.blob]))
  const [before, after] = [blobs(baseTree), blobs(headTree)]
  const changedFiles = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort()

  const config = headTree.find((file) => file.path === CONFIG_PATH)
  const { rules } = Config.parse(config ? parseJsonc(contents.get(config.blob)!) : {})
  return analyze({ baseSha, headSha, changedFiles, base: snapshot(baseTree), head: snapshot(headTree), rules })
}

function readConfig(text: string): unknown {
  try {
    return parseJsonc(text)
  } catch {
    return null
  }
}
