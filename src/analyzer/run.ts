import { z } from 'zod'
import type { createGit, TreeEntry } from './git.ts'
import { analyze, type ImpactReport, type Snapshot } from './impact.ts'
import { createParser, type ModuleFacts } from './parse.ts'
import { createResolver, isConfigFile, parseJsonc } from './resolve.ts'

const CONFIG_PATH = 'codegate.json'
const MAX_SOURCE_BYTES = 1024 * 1024
const Config = z.strictObject({
  rules: z.array(z.strictObject({ name: z.string(), from: z.string(), to: z.string() })).default([]),
})

const isIgnored = (path: string): boolean => /(^|\/)node_modules\//.test(path)
const isSource = ({ path, size }: TreeEntry): boolean =>
  /\.[cm]?[jt]sx?$/.test(path) && !/\.min\.js$/.test(path) && size <= MAX_SOURCE_BYTES

export async function analyzeCommits(
  git: ReturnType<typeof createGit>,
  baseRef: string,
  headRef: string,
): Promise<ImpactReport> {
  const headSha = git.commit(headRef)
  const baseSha = git.mergeBase(git.commit(baseRef), headSha)
  const [baseTree, headTree] = [baseSha, headSha].map((sha) => git.tree(sha).filter(({ path }) => !isIgnored(path))) as [
    TreeEntry[],
    TreeEntry[],
  ]
  const wanted = [...baseTree, ...headTree].filter((file) => isSource(file) || isConfigFile(file.path) || file.path === CONFIG_PATH)
  const contents = git.blobs([...new Set(wanted.map((file) => file.blob))])

  const parse = await createParser()
  const parsed = new Map<string, ModuleFacts>()
  const snapshot = (tree: TreeEntry[]): Snapshot => {
    const modules = new Map<string, ModuleFacts>()
    const configs = new Map<string, unknown>()
    for (const file of tree) {
      if (isConfigFile(file.path)) configs.set(file.path, readConfig(contents.get(file.blob)!))
      if (!isSource(file)) continue
      const key = `${file.path}\0${file.blob}`
      const facts = parsed.get(key) ?? parse(file.path, contents.get(file.blob)!)
      parsed.set(key, facts)
      modules.set(file.path, facts)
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
