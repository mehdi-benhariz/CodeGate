import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { REPO_ROOT_ARGS, repoRoot } from '../attribution.ts'

const execFileAsync = promisify(execFile)

export type LandedFile = { path: string; added: number; movedFrom?: string }
export type Landing = { sha: string; parents: string[]; committedAt: number; message: string; files: LandedFile[] }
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
    mergeBase: (a: string, b: string) => {
      const sha = optional(['merge-base', a, b])
      if (!sha) throw new Error(`${a.slice(0, 8)} and ${b.slice(0, 8)} share no history`)
      return sha
    },

    tree(sha: string): TreeEntry[] {
      return run(['ls-tree', '-r', '-l', '-z', '--full-tree', sha])
        .toString()
        .split('\0')
        .flatMap((line) => {
          const match = line.match(/^100\d+ blob ([0-9a-f]+) +(\d+)\t(.+)$/s)
          return match ? [{ blob: match[1]!, size: Number(match[2]), path: match[3]! }] : []
        })
    },

    // Each entry is one step of the branch itself. A merge counts once, with everything it brought in.
    landings(ref: string, sinceDays: number): Landing[] {
      const format = '%x01%H%x00%P%x00%ct%x00%B%x00'
      const args = ['log', '--first-parent', '--diff-merges=first-parent', '--numstat', '-z', '--find-renames', `--since=${sinceDays}.days`, `--format=${format}`]
      return run([...args, '--end-of-options', ref])
        .toString()
        .split('\x01')
        .slice(1)
        .map((entry) => {
          const [sha, parents, committedAt, message, ...files] = entry.split('\0') as [string, string, string, string, ...string[]]
          return {
            sha,
            parents: parents.split(' ').filter(Boolean),
            committedAt: Number(committedAt),
            message,
            files: parseNumstat(files),
          }
        })
    },

    // Counts the lines of a file at `ref` that were last written by one of `authors`.
    async linesFrom(ref: string, path: string, authors: ReadonlySet<string>, after: string | undefined): Promise<number> {
      const range = after ? `${after}..${ref}` : ref
      let blame: string
      try {
        blame = (await execFileAsync('git', ['-C', repo, 'blame', '--porcelain', range, '--', path], { maxBuffer: 1024 ** 3 })).stdout
      } catch (err) {
        if (String(err).includes('no such path')) return 0
        throw err
      }
      let lines = 0
      for (const [, sha, count] of blame.matchAll(/^([0-9a-f]{40,64}) \d+ \d+ (\d+)$/gm)) {
        if (authors.has(sha!)) lines += Number(count)
      }
      return lines
    },

    messages(range: string): { sha: string; message: string }[] {
      return run(['log', '-z', '--format=%H%n%B', '--end-of-options', range])
        .toString()
        .split('\0')
        .filter(Boolean)
        .map((entry) => ({ sha: entry.slice(0, entry.indexOf('\n')), message: entry.slice(entry.indexOf('\n') + 1) }))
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

// A moved file is printed as "added, deleted, nothing" followed by its old and new path.
function parseNumstat(fields: string[]): LandedFile[] {
  const files: LandedFile[] = []
  for (let at = 0; at < fields.length; at++) {
    const match = fields[at]!.match(/^\n?(\d+|-)\t(?:\d+|-)\t(.*)$/s)
    if (!match) continue
    // Git prints "-" for binary files, which have no lines.
    const added = Number(match[1]) || 0
    if (match[2]) files.push({ path: match[2], added })
    else files.push({ movedFrom: fields[++at]!, path: fields[++at]!, added })
  }
  return files
}
