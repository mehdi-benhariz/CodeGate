import type { Sql } from 'postgres'
import type { NewAsset, SharedRole } from '../assets/asset.ts'
import type { Embedder } from '../assets/embed.ts'
import { postgresAssets } from '../assets/store.ts'
import type { User } from './users.ts'

export const demoUsers: User[] = [
  { id: 'ana', teams: ['payments'], token: 'sk-demo-ana-local' },
  { id: 'ben', teams: ['web'], token: 'sk-demo-ben-local' },
]

type SeedAsset = NewAsset & { id: string; token: string; share?: [team: string, role: SharedRole] }

const assets: SeedAsset[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    token: 'sk-demo-ana-local',
    team: 'payments',
    kind: 'policy',
    name: 'Payments retry policy',
    content: `# Payments retry policy

Retry a failed charge at most 3 times, after 1, 5 and 25 seconds.

## Idempotency

Send the same idempotency key on every retry, so a customer is never charged twice.

## When not to retry

Do not retry a declined card or an invalid request. Return the error to the caller.`,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    token: 'sk-demo-ben-local',
    team: 'web',
    kind: 'doc',
    name: 'Web request guide',
    content: `# Web request guide

The browser may retry a failed GET request once. Never retry a POST request from the browser.

## Timeouts

Cancel a request after 10 seconds and show a message with a button to try again.`,
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    token: 'sk-demo-ana-local',
    team: 'payments',
    kind: 'prompt',
    name: 'Code review prompt',
    content: 'Review the diff for correctness first. Check error handling, retry behaviour and missing tests. Quote the line for each finding.',
    share: ['web', 'viewer'],
  },
]

export async function seedAssets(sql: Sql, embedder: Embedder): Promise<void> {
  const store = postgresAssets(sql, embedder)
  for (const { id, token, share, ...asset } of assets) {
    const existing = await sql`SELECT 1 FROM assets WHERE id = ${id}`
    if (existing.length > 0) continue
    await store.asUser(token, async (as) => {
      await as.create(asset, id)
      if (share) await as.share(id, ...share)
    })
  }
}
