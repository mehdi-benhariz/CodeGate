import { createHash, randomUUID } from 'node:crypto'
import postgres, { type Sql, type TransactionSql } from 'postgres'
import type { Asset, AssetVersion, NewAsset, NewVersion, Search, SearchHit, SharedRole, VersionInfo } from './asset.ts'
import { chunk } from './chunk.ts'

export class Refused extends Error {
  readonly statusCode: 401 | 403 | 404 | 409
  constructor(statusCode: Refused['statusCode'], message: string) {
    super(message)
    this.statusCode = statusCode
  }
}

// An asset the caller may not see must look exactly like one that does not exist.
const notFound = () => new Refused(404, 'asset not found')

export type Assets = {
  search(input: Search): Promise<SearchHit[]>
  read(id: string, version?: number): Promise<AssetVersion>
  versions(id: string): Promise<VersionInfo[]>
  create(input: NewAsset, id?: string): Promise<AssetVersion>
  addVersion(id: string, input: NewVersion): Promise<AssetVersion>
  share(id: string, team: string, role: SharedRole): Promise<void>
  unshare(id: string, team: string): Promise<void>
}

export type AssetStore = {
  asUser<T>(token: string, use: (assets: Assets) => Promise<T>): Promise<T>
}

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')

export function postgresAssets(sql: Sql): AssetStore {
  return {
    async asUser(token, use) {
      let result: { value: Awaited<ReturnType<typeof use>> } | undefined
      await sql.begin(async (tx) => {
        // The setting ends with the transaction, so a pooled connection never keeps a user.
        const [user] = await tx<{ id: string | null }[]>`SELECT set_config('codegate.user_id', user_for_token(${hashToken(token)}), true) AS id`
        if (!user?.id) throw new Refused(401, 'invalid token')
        result = { value: await use(assetsIn(tx)) }
      }).catch((err: unknown) => {
        if (err instanceof postgres.PostgresError && err.code === '42501') throw new Refused(403, 'not allowed')
        throw err
      })
      return result!.value
    },
  }
}

function assetsIn(tx: TransactionSql): Assets {
  const find = async (id: string): Promise<Asset> => {
    const [asset] = await tx<Asset[]>`
      SELECT a.id, a.team_id AS team, a.kind, a.name, a.current_version, mine.role
      FROM assets a JOIN my_assets() mine ON mine.asset_id = a.id
      WHERE a.id = ${id}`
    if (!asset) throw notFound()
    return asset
  }

  const read = async (id: string, version?: number): Promise<AssetVersion> => {
    const asset = await find(id)
    const [found] = await tx<(Omit<VersionInfo, 'created_at'> & { created_at: Date; content: string })[]>`
      SELECT version, sha256, created_by, created_at, content
      FROM asset_versions WHERE asset_id = ${id} AND version = ${version ?? asset.current_version}`
    if (!found) throw notFound()
    return { ...asset, ...found, created_at: found.created_at.toISOString() }
  }

  const write = async (id: string, name: string, version: number, content: string): Promise<void> => {
    const sha256 = createHash('sha256').update(content).digest('hex')
    await tx`INSERT INTO asset_versions (asset_id, version, content, sha256) VALUES (${id}, ${version}, ${content}, ${sha256})`
    await tx`DELETE FROM chunks WHERE asset_id = ${id}`
    await tx`
      INSERT INTO chunks (asset_id, position, text, tsv)
      SELECT ${id}, position - 1, text, setweight(to_tsvector('english', ${name}), 'A') || to_tsvector('english', text)
      FROM unnest(${chunk(content)}::text[]) WITH ORDINALITY AS parts(text, position)`
  }

  return {
    read,

    async search({ q, kind, limit }) {
      return tx<SearchHit[]>`
        SELECT c.asset_id, a.kind, a.name, a.current_version AS version, c.position, c.text
        FROM chunks c JOIN assets a ON a.id = c.asset_id, websearch_to_tsquery('english', ${q}) AS query
        WHERE c.tsv @@ query ${kind ? tx`AND a.kind = ${kind}` : tx``}
        ORDER BY ts_rank_cd(c.tsv, query) DESC, c.asset_id, c.position
        LIMIT ${limit}`
    },

    async versions(id) {
      await find(id)
      const rows = await tx<(Omit<VersionInfo, 'created_at'> & { created_at: Date })[]>`
        SELECT version, sha256, created_by, created_at FROM asset_versions WHERE asset_id = ${id} ORDER BY version DESC`
      return rows.map((row) => ({ ...row, created_at: row.created_at.toISOString() }))
    },

    async create({ team, kind, name, content }, id = randomUUID()) {
      await tx`INSERT INTO assets (id, team_id, kind, name) VALUES (${id}, ${team}, ${kind}, ${name})`
      await write(id, name, 1, content)
      return read(id)
    },

    async addVersion(id, { expected_version, content }) {
      const asset = await find(id)
      if (asset.role === 'viewer') throw new Refused(403, 'not allowed')
      // Two writers with the same expected version queue on this row, and the second one matches nothing.
      const updated = await tx`
        UPDATE assets SET current_version = current_version + 1
        WHERE id = ${id} AND current_version = ${expected_version}`
      if (updated.count === 0) throw new Refused(409, `the current version is ${(await find(id)).current_version}, not ${expected_version}`)
      await write(id, asset.name, expected_version + 1, content)
      return read(id)
    },

    async share(id, team, role) {
      if ((await find(id)).role !== 'owner') throw new Refused(403, 'not allowed')
      await tx`
        INSERT INTO grants (asset_id, team_id, role) VALUES (${id}, ${team}, ${role})
        ON CONFLICT (asset_id, team_id) DO UPDATE SET role = excluded.role`.catch((err: unknown) => {
        if (err instanceof postgres.PostgresError && err.code === '23503') throw new Refused(404, `no team named ${team}`)
        throw err
      })
    },

    async unshare(id, team) {
      if ((await find(id)).role !== 'owner') throw new Refused(403, 'not allowed')
      await tx`DELETE FROM grants WHERE asset_id = ${id} AND team_id = ${team}`
    },
  }
}
