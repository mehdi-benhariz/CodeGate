import type { createGit, Landing } from '../analyzer/git.ts'
import type { Change } from './change.ts'
import { isGenerated, laterInWindow } from './score.ts'

const AI_TRAILER = /^(co-authored-by|assisted-by|generated-by):.*\b(claude|anthropic|copilot|cursor|codex|gemini|aider)\b|generated with \[?claude code/im
const MERGED_BRANCH = [/^Merge branch '([^']+)'/, /^Merge remote-tracking branch '[^/']+\/([^']+)'/, /^Merge pull request #\d+ from [^/\s]+\/(\S+)/]

type Step = Landing & { landed_at: string }

const PARALLEL_BLAMES = 8

// Finds the last step that touched the file, and the name it had by then.
function followFile(path: string, laterNewestFirst: Step[]): { sha: string; path: string } | undefined {
  let last: { sha: string; path: string } | undefined
  for (const step of laterNewestFirst.toReversed()) {
    const current: string = last?.path ?? path
    const moved = step.files.find((file) => file.movedFrom === current)
    if (moved || step.files.some((file) => file.path === current)) last = { sha: step.sha, path: moved?.path ?? current }
  }
  return last
}

export async function readChanges(git: ReturnType<typeof createGit>, ref: string, sinceDays: number): Promise<Change[]> {
  // Git lists the newest first.
  const steps: Step[] = git
    .landings(ref, sinceDays)
    .map((landing) => ({ ...landing, landed_at: new Date(landing.committedAt * 1000).toISOString() }))
  const blames: (() => Promise<void>)[] = []

  const changes = steps.map((step, position): Change => {
    const { sha, parents, message } = step
    const merged = parents.length > 1 ? git.messages(`${parents[0]}..${sha}`) : [{ sha, message }]
    const text = merged.map((commit) => commit.message).join('\n')
    const authors = new Set([sha, ...merged.map((commit) => commit.sha)])
    const later = laterInWindow(steps.slice(0, position), step)

    const files = step.files.map(({ path, added }) => ({ path, added, rewritten: 0 }))
    for (const file of files) {
      if (file.added === 0 || isGenerated(file.path)) continue
      const last = followFile(file.path, later)
      if (!last) continue
      blames.push(async () => {
        file.rewritten = Math.max(0, file.added - (await git.linesFrom(last.sha, last.path, authors, parents[0])))
      })
    }
    return {
      sha,
      title: message.split('\n')[0]!,
      branch: MERGED_BRANCH.map((pattern) => message.match(pattern)?.[1]).find(Boolean) ?? null,
      landed_at: step.landed_at,
      ai_assisted: AI_TRAILER.test(text),
      commits: [...authors].filter((commit) => commit !== sha),
      reverts: [...text.matchAll(/This reverts commit ([0-9a-f]{40,64})/g)].map((match) => match[1]!),
      files,
    }
  })

  const queue = blames.values()
  await Promise.all(Array.from({ length: PARALLEL_BLAMES }, async () => { for (const blame of queue) await blame() }))
  return changes
}
