import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { upsertReport } from './comment.ts'

const env = z
  .object({
    GITHUB_API_URL: z.url().default('https://api.github.com'),
    GITHUB_TOKEN: z.string().min(1),
    GITHUB_REPOSITORY: z.string().regex(/^[^/]+\/[^/]+$/),
    PR_NUMBER: z.coerce.number().int().positive(),
    REPORT_FILE: z.string().min(1),
  })
  .parse(process.env)

const { created, url } = await upsertReport(
  {
    apiUrl: env.GITHUB_API_URL,
    token: env.GITHUB_TOKEN,
    repo: env.GITHUB_REPOSITORY,
    pullRequest: env.PR_NUMBER,
    author: 'github-actions[bot]',
  },
  readFileSync(env.REPORT_FILE, 'utf8'),
)
console.log(`${created ? 'created' : 'updated'} ${url}`)
