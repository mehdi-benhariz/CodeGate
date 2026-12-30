import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createGit } from '../src/analyzer/git.ts'
import type { ImpactReport } from '../src/analyzer/impact.ts'
import { analyzeCommits } from '../src/analyzer/run.ts'

type Files = Record<string, string | null>

export async function withRepo<T>(before: Files, after: Files, use: (git: ReturnType<typeof createGit>) => T | Promise<T>): Promise<T> {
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

export const analyzeChange = (before: Files, after: Files): Promise<ImpactReport> =>
  withRepo(before, after, (git) => analyzeCommits(git, 'main', 'feature'))

export const impacted = (report: ImpactReport) =>
  report.impacted.map(({ confidence, kind, name, path }) => `${confidence} ${kind} ${kind === 'test' ? path : `${path}#${name}`}`)

export const changed = (report: ImpactReport) =>
  report.changed_symbols.map(({ change, name, path }) => `${change} ${path}#${name}`)
