import { spawnSync } from 'node:child_process'
import { REPO_ROOT_ARGS, repoRoot } from '../attribution.ts'

export type TreeEntry = { path: string; blob: string; size: number }

export function createGit(repo: string) {
  const run = (args: string[], input?: string): Buffer => {
    const result = spawnSync('git', ['-C', repo, ...args], { input, maxBuffer: 1024 ** 3 })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`)
    return result.stdout
  }
  const text = (args: string[]): string => run(args).toString().trim()
  const optional = (args: string[]): string => {
    try {
      return text(args)
    } catch {
      return ''
    }
  }

  return {
    root: () => repoRoot(text(['rev-parse', ...REPO_ROOT_ARGS])),
    remote: () => optional(['remote', 'get-url', 'origin']),
    branch: (ref: string) => optional(['rev-parse', '--abbrev-ref', ref]).replace(/^(HEAD$|origin\/)/, ''),
    commit: (ref: string) => {
      const sha = optional(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])
      if (!sha) throw new Error(`no commit found for "${ref}"`)
      return sha
    },
    mergeBase: (a: string, b: string) => text(['merge-base', a, b]),

    tree(sha: string): TreeEntry[] {
      return run(['ls-tree', '-r', '-l', '-z', '--full-tree', sha])
        .toString()
        .split('\0')
        .flatMap((line) => {
          const match = line.match(/^100\d+ blob ([0-9a-f]+) +(\d+)\t(.+)$/s)
          return match ? [{ blob: match[1]!, size: Number(match[2]), path: match[3]! }] : []
        })
    },

    blobs(shas: string[]): Map<string, string> {
      const contents = new Map<string, string>()
      if (shas.length === 0) return contents
      const output = run(['cat-file', '--batch'], shas.join('\n') + '\n')
      let offset = 0
      for (const sha of shas) {
        const end = output.indexOf(10, offset)
        const size = Number(output.toString('utf8', offset, end).split(' ')[2])
        if (!Number.isInteger(size)) throw new Error(`git has no blob ${sha}`)
        contents.set(sha, output.toString('utf8', end + 1, end + 1 + size))
        offset = end + size + 2
      }
      return contents
    },
  }
}
