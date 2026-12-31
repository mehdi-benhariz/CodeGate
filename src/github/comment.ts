import { z } from 'zod'
import { REPORT_MARKER } from '../analyzer/report.ts'

const PAGE_SIZE = 100
const MAX_COMMENT = 65_000
const Comment = z.object({
  id: z.number(),
  body: z.string().nullish(),
  user: z.object({ login: z.string() }).nullish(),
})
const Saved = z.object({ html_url: z.string() })

export type CommentTarget = { apiUrl: string; token: string; repo: string; pullRequest: number; author: string }

export async function upsertReport(target: CommentTarget, markdown: string): Promise<{ created: boolean; url: string }> {
  if (!markdown.startsWith(REPORT_MARKER)) throw new Error('the report has no CodeGate marker')
  const body = markdown.length > MAX_COMMENT ? `${markdown.slice(0, MAX_COMMENT)}\n\nThe report was cut to fit a comment.` : markdown

  const call = async (method: string, path: string, payload?: object): Promise<unknown> => {
    const response = await fetch(`${target.apiUrl}/repos/${target.repo}/issues/${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${target.token}`,
        'x-github-api-version': '2022-11-28',
      },
      ...(payload && { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to ${method} ${path}: ${await response.text()}`)
    return response.json()
  }

  const findExisting = async (): Promise<number | undefined> => {
    for (let page = 1; ; page++) {
      const comments = z
        .array(Comment)
        .parse(await call('GET', `${target.pullRequest}/comments?per_page=${PAGE_SIZE}&page=${page}`))
      const own = comments.find((item) => item.user?.login === target.author && item.body?.startsWith(REPORT_MARKER))
      if (own) return own.id
      if (comments.length < PAGE_SIZE) return undefined
    }
  }

  const existing = await findExisting()
  const saved =
    existing === undefined
      ? await call('POST', `${target.pullRequest}/comments`, { body })
      : await call('PATCH', `comments/${existing}`, { body })
  return { created: existing === undefined, url: Saved.parse(saved).html_url }
}
