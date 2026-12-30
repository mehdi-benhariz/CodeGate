import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createGit } from '../src/analyzer/git.ts'
import type { ImpactReport } from '../src/analyzer/impact.ts'
import { analyzeCommits } from '../src/analyzer/run.ts'

type Files = Record<string, string | null>

type Commit = { message?: string; daysAgo?: number }
type Repo = {
  git(...args: string[]): string
  commit(files: Files, options?: Commit): string
  merge(branch: string, options?: Commit): string
  read: ReturnType<typeof createGit>
}

export async function withEmptyRepo<T>(use: (repo: Repo) => T | Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), 'codegate-'))
  const run = (args: string[], daysAgo = 0): string => {
    const date = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString()
    return execFileSync('git', ['-C', folder, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    }).trim()
  }
  const head = () => run(['rev-parse', 'HEAD'])
  try {
    run(['init', '-q', '-b', 'main'])
    return await use({
      git: (...args) => run(args),
      commit(files, { message = 'change', daysAgo } = {}) {
        for (const [path, content] of Object.entries(files)) {
          const target = join(folder, path)
          mkdirSync(dirname(target), { recursive: true })
          if (content === null) rmSync(target)
          else writeFileSync(target, content)
        }
        run(['add', '-A'])
        run(['commit', '-q', '--no-verify', '-m', message], daysAgo)
        return head()
      },
      merge(branch, { message = `Merge branch '${branch}'`, daysAgo } = {}) {
        run(['merge', '-q', '--no-ff', '--no-verify', '-m', message, branch], daysAgo)
        return head()
      },
      read: createGit(folder),
    })
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

export const withRepo = <T>(before: Files, after: Files, use: (git: ReturnType<typeof createGit>) => T | Promise<T>): Promise<T> =>
  withEmptyRepo((repo) => {
    repo.commit(before)
    repo.git('switch', '-q', '-c', 'feature')
    repo.commit(after)
    return use(repo.read)
  })

export const analyzeChange = (before: Files, after: Files): Promise<ImpactReport> =>
  withRepo(before, after, (git) => analyzeCommits(git, 'main', 'feature'))

export const impacted = (report: ImpactReport) =>
  report.impacted.map(({ confidence, kind, name, path }) => `${confidence} ${kind} ${kind === 'test' ? path : `${path}#${name}`}`)

export const changed = (report: ImpactReport) =>
  report.changed_symbols.map(({ change, name, path }) => `${change} ${path}#${name}`)
