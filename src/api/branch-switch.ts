import { z } from 'zod'

export const BranchSwitch = z.object({
  launch_id: z.uuid(),
  at: z.iso.datetime(),
  branch: z.string(),
})
export type BranchSwitch = z.infer<typeof BranchSwitch>
