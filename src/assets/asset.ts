import { z } from 'zod'

export const AssetKind = z.enum(['prompt', 'policy', 'doc'])
export const Role = z.enum(['viewer', 'editor', 'owner'])
export const SharedRole = Role.exclude(['owner'])
export type SharedRole = z.infer<typeof SharedRole>

const text = (max: number) => z.string().trim().min(1).max(max).refine((value) => !value.includes('\0'), 'must not contain a NUL character')
const Version = z.number().int().positive()

export const Asset = z.object({
  id: z.uuid(),
  team: z.string().describe('The team that owns the asset. Only this team can share it.'),
  kind: AssetKind,
  name: z.string(),
  current_version: Version,
  role: Role.describe('What the caller may do. Editors add versions, owners also share.'),
})
export type Asset = z.infer<typeof Asset>

export const VersionInfo = z.object({ version: Version, sha256: z.string(), created_by: z.string(), created_at: z.iso.datetime() })
export type VersionInfo = z.infer<typeof VersionInfo>

export const AssetVersion = Asset.extend({ ...VersionInfo.shape, content: z.string() })
export type AssetVersion = z.infer<typeof AssetVersion>

export const NewAsset = z.object({ team: z.string().min(1), kind: AssetKind, name: text(200), content: text(1_000_000) })
export type NewAsset = z.infer<typeof NewAsset>

export const NewVersion = z.object({
  expected_version: Version.describe('The version the new content is based on. The update fails if the asset has moved on.'),
  content: text(1_000_000),
})
export type NewVersion = z.infer<typeof NewVersion>

export const Search = z.object({
  q: text(500).describe('Every word must match. Use "or", quotes and a leading minus as in a web search.'),
  kind: AssetKind.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
})
export type Search = z.infer<typeof Search>

export const SearchHit = z.object({
  asset_id: z.uuid(),
  kind: AssetKind,
  name: z.string(),
  version: Version,
  position: z.number().int().describe('Which part of the asset this is, counted from 0.'),
  text: z.string(),
})
export type SearchHit = z.infer<typeof SearchHit>
