import { z } from 'zod'
import type { createGit } from '../analyzer/git.ts'
import { callApi, reasonOf } from '../client.ts'
import { FileHistory } from './change.ts'
import { readChanges } from './read-changes.ts'
import { fileHistories } from './score.ts'

export const HISTORY_DAYS = 90

export type PastRework = { kind: 'known'; files: FileHistory[] } | { kind: 'unavailable'; reason: string }

export async function pastRework(repo: string, paths: string[]): Promise<PastRework> {
  try {
    const files = z.array(FileHistory).parse(await callApi('GET', `/repos/${encodeURIComponent(repo)}/files`, { timeoutMs: 5_000 }))
    return { kind: 'known', files: only(files, paths) }
  } catch (err) {
    return { kind: 'unavailable', reason: reasonOf(err) }
  }
}

// Reads the history of `base` directly, for places that cannot reach the API, such as a CI job.
export async function pastReworkFromGit(git: ReturnType<typeof createGit>, base: string, paths: string[]): Promise<PastRework> {
  return { kind: 'known', files: only(fileHistories(await readChanges(git, base, HISTORY_DAYS), new Date()), paths) }
}

function only(files: FileHistory[], paths: string[]): FileHistory[] {
  const wanted = new Set(paths)
  return files.filter((file) => wanted.has(file.path))
}
