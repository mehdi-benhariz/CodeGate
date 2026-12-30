import { z } from 'zod'
import { callApi, reasonOf } from '../client.ts'
import { FileHistory } from './change.ts'

export type PastRework = { kind: 'known'; files: FileHistory[] } | { kind: 'unavailable'; reason: string }

export async function pastRework(repo: string, paths: string[]): Promise<PastRework> {
  try {
    const files = z.array(FileHistory).parse(await callApi('GET', `/repos/${encodeURIComponent(repo)}/files`, { timeoutMs: 5_000 }))
    const wanted = new Set(paths)
    return { kind: 'known', files: files.filter((file) => wanted.has(file.path)) }
  } catch (err) {
    return { kind: 'unavailable', reason: reasonOf(err) }
  }
}
