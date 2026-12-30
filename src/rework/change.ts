import { z } from 'zod'

const Sha = z.string().regex(/^[0-9a-f]{40,64}$/)

export const Change = z.object({
  sha: Sha,
  title: z.string(),
  branch: z.string().nullable().describe('Taken from the merge message. Null when the change was not merged from a named branch.'),
  landed_at: z.iso.datetime(),
  ai_assisted: z.boolean().describe('True when a commit names an AI tool in a trailer.'),
  commits: z.array(Sha),
  reverts: z.array(Sha).describe('Commits that this change says it reverts.'),
  files: z.array(
    z.object({
      path: z.string(),
      added: z.number().int().nonnegative(),
      rewritten: z.number().int().nonnegative().describe('Added lines that were changed or deleted within 14 days.'),
    }).refine((file) => file.rewritten <= file.added, 'rewritten cannot exceed added'),
  ),
})
export type Change = z.infer<typeof Change>

export const AiCost = z.object({
  usd: z.number(),
  requests: z.number().int(),
  unpriced: z.number().int().describe('Successful requests with no known price. The real cost is higher when this is above 0.'),
})
export type AiCost = z.infer<typeof AiCost>

export const Rework = z.object({
  state: z.enum(['open', 'closed']).describe('Open until the 14-day window has passed.'),
  window_ends_at: z.iso.datetime(),
  reverted_by: Sha.nullable(),
  follow_ups: z.array(z.object({ sha: Sha, files: z.array(z.string()) })).describe('Later changes in the window that touch the same files.'),
  lines_added: z.number().int(),
  lines_rewritten: z.number().int(),
})
export type Rework = z.infer<typeof Rework>

export const FileHistory = z.object({
  path: z.string(),
  changes: z.number().int(),
  lines_added: z.number().int(),
  lines_rewritten: z.number().int(),
  reverted: z.number().int(),
})
export type FileHistory = z.infer<typeof FileHistory>
