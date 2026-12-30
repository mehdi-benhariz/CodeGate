import type { Change, FileHistory, Rework } from './change.ts'

export const WINDOW_DAYS = 14
const WINDOW_MS = WINDOW_DAYS * 24 * 60 * 60 * 1000

type Landed = { landed_at: string }

export const windowEnd = (change: Landed): number => Date.parse(change.landed_at) + WINDOW_MS

export function laterInWindow<T extends Landed>(changes: T[], change: T): T[] {
  const start = Date.parse(change.landed_at)
  return changes.filter((other) => other !== change && Date.parse(other.landed_at) >= start && Date.parse(other.landed_at) <= windowEnd(change))
}

// Generated files are rewritten by tools, so their lines say nothing about quality.
export const isGenerated = (path: string): boolean =>
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/i.test(path)

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0)

export function scoreRework(changes: Change[], change: Change, now: Date): Rework {
  const files = change.files.filter(({ path }) => !isGenerated(path))
  const paths = new Set(files.map(({ path }) => path))
  const own = new Set([change.sha, ...change.commits])
  const later = laterInWindow(changes, change)
  return {
    state: now.getTime() < windowEnd(change) ? 'open' : 'closed',
    window_ends_at: new Date(windowEnd(change)).toISOString(),
    reverted_by: later.find((other) => other.reverts.some((sha) => own.has(sha)))?.sha ?? null,
    follow_ups: later.flatMap(({ sha, files: touched }) => {
      const shared = touched.map(({ path }) => path).filter((path) => paths.has(path))
      return shared.length > 0 ? [{ sha, files: shared }] : []
    }),
    lines_added: sum(files.map(({ added }) => added)),
    lines_rewritten: sum(files.map(({ rewritten }) => rewritten)),
  }
}

export function fileHistories(changes: Change[], now: Date): FileHistory[] {
  const files = new Map<string, FileHistory>()
  for (const change of changes) {
    const reverted = scoreRework(changes, change, now).reverted_by !== null
    for (const { path, added, rewritten } of change.files) {
      if (isGenerated(path)) continue
      const file = files.get(path) ?? { path, changes: 0, lines_added: 0, lines_rewritten: 0, reverted: 0 }
      files.set(path, file)
      file.changes++
      file.lines_added += added
      file.lines_rewritten += rewritten
      if (reverted) file.reverted++
    }
  }
  return [...files.values()].sort((a, b) => b.lines_rewritten - a.lines_rewritten || (a.path < b.path ? -1 : 1))
}
