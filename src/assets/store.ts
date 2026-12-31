import { createHash, randomUUID } from 'node:crypto'
import postgres, { type Sql, type TransactionSql } from 'postgres'
import type { Asset, AssetVersion, NewAsset, NewVersion, Search, SearchHit, SharedRole, VersionInfo } from './asset.ts'
import { chunk } from './chunk.ts'
import { checkCompliance } from './compliance.ts'
import type { Embedder } from './embed.ts'
import { Refused } from './errors.ts'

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

const RANKED = 50
// Unrelated queries scored at most 0.26 and right answers at least 0.31 in the search quality test.
const MIN_SIMILARITY = 0.28

type IndexedChunk = { position: number; text: string; embedding: string }

async function indexChunks(embedder: Embedder, name: string, content: string): Promise<IndexedChunk[]> {
  const texts = chunk(content)
  const vectors = await embedder.documents(name, texts)
  return texts.map((text, position) => ({ position, text, embedding: JSON.stringify(vectors[position]) }))
}

async function replaceChunks(tx: TransactionSql, id: string, name: string, chunks: IndexedChunk[]): Promise<void> {
  await tx`DELETE FROM chunks WHERE asset_id = ${id}`
  await tx`
    INSERT INTO chunks (asset_id, position, text, tsv, embedding)
    SELECT ${id}, position, text, setweight(to_tsvector('english', ${name}), 'A') || to_tsvector('english', text), embedding::halfvec
    FROM jsonb_to_recordset(${JSON.stringify(chunks)}::text::jsonb) AS c(position integer, text text, embedding text)`
}

// Needs the owner connection, because it works across all teams.
export async function indexMissing(owner: Sql, embedder: Embedder): Promise<number> {
  const missing = await owner<{ id: string }[]>`SELECT id FROM assets a WHERE NOT EXISTS (SELECT 1 FROM chunks WHERE asset_id = a.id)`
  for (const { id } of missing) {
    await owner.begin(async (tx) => {
      const [asset] = await tx<{ name: string; content: string }[]>`
        SELECT a.name, v.content FROM assets a JOIN asset_versions v ON v.asset_id = a.id AND v.version = a.current_version
        WHERE a.id = ${id} FOR UPDATE OF a`
      if (asset) await replaceChunks(tx, id, asset.name, await indexChunks(embedder, asset.name, asset.content))
    })
  }
  return missing.length
}

export function postgresAssets(sql: Sql, embedder: Embedder): AssetStore {
  return {
    async asUser(token, use) {
      let result: { value: Awaited<ReturnType<typeof use>> } | undefined
      await sql.begin(async (tx) => {
        // The setting ends with the transaction, so a pooled connection never keeps a user.
        const [user] = await tx<{ id: string | null }[]>`SELECT set_config('codegate.user_id', user_for_token(${hashToken(token)}), true) AS id`
        if (!user?.id) throw new Refused(401, 'invalid token')
        result = { value: await use(assetsIn(tx, embedder)) }
      }).catch((err: unknown) => {
        if (err instanceof postgres.PostgresError && err.code === '42501') throw new Refused(403, 'not allowed')
        throw err
      })
      return result!.value
    },
  }
}

function assetsIn(tx: TransactionSql, embedder: Embedder): Assets {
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

  // Checks and embeds before the caller locks a row, because embedding a long text takes seconds.
  const prepare = async (name: string, content: string): Promise<IndexedChunk[]> => {
    const blocked = checkCompliance(content).filter((finding) => finding.blocks)
    if (blocked.length > 0) {
      throw new Refused(422, `not saved: ${blocked.map(({ line, message }) => `line ${line} contains ${message}`).join('; ')}`)
    }
    return indexChunks(embedder, name, content)
  }

  const write = async (id: string, name: string, version: number, content: string, chunks: IndexedChunk[]): Promise<void> => {
    const sha256 = createHash('sha256').update(content).digest('hex')
    await tx`INSERT INTO asset_versions (asset_id, version, content, sha256) VALUES (${id}, ${version}, ${content}, ${sha256})`
    await replaceChunks(tx, id, name, chunks)
  }

  return {
    read,

    // Meaning finds an answer in other words, and exact words find names and codes. Reciprocal rank fusion merges the two lists.
    async search({ q, kind, limit }) {
      const meaning = JSON.stringify(await embedder.query(q))
      const ofKind = kind ? tx`AND c.asset_id IN (SELECT id FROM assets WHERE kind = ${kind})` : tx``
      return tx<SearchHit[]>`
        WITH by_meaning AS (
          SELECT asset_id, position, row_number() OVER (ORDER BY distance, asset_id, position) AS rank
          FROM (SELECT c.asset_id, c.position, c.embedding <=> ${meaning}::halfvec AS distance FROM chunks c WHERE true ${ofKind}) AS near
          WHERE distance <= ${1 - MIN_SIMILARITY}
          ORDER BY rank LIMIT ${RANKED}
        ), by_words AS (
          SELECT c.asset_id, c.position, row_number() OVER (ORDER BY ts_rank_cd(c.tsv, query) DESC, c.asset_id, c.position) AS rank
          FROM chunks c, websearch_to_tsquery('english', ${q}) AS query
          WHERE c.tsv @@ query ${ofKind}
          ORDER BY rank LIMIT ${RANKED}
        ), best AS (
          SELECT asset_id, position, sum(1.0 / (60 + rank)) AS score
          FROM (SELECT * FROM by_meaning UNION ALL SELECT * FROM by_words) AS ranked
          GROUP BY asset_id, position ORDER BY score DESC, asset_id, position LIMIT ${limit}
        )
        SELECT c.asset_id, a.kind, a.name, a.current_version AS version, c.position, c.text
        FROM best JOIN chunks c USING (asset_id, position) JOIN assets a ON a.id = c.asset_id
        ORDER BY best.score DESC, c.asset_id, c.position`
    },

    async versions(id) {
      await find(id)
      const rows = await tx<(Omit<VersionInfo, 'created_at'> & { created_at: Date })[]>`
        SELECT version, sha256, created_by, created_at FROM asset_versions WHERE asset_id = ${id} ORDER BY version DESC`
      return rows.map((row) => ({ ...row, created_at: row.created_at.toISOString() }))
    },

    async create({ team, kind, name, content }, id = randomUUID()) {
      await tx`INSERT INTO assets (id, team_id, kind, name) VALUES (${id}, ${team}, ${kind}, ${name})`
      await write(id, name, 1, content, await prepare(name, content))
      return read(id)
    },

    async addVersion(id, { expected_version, content }) {
      const asset = await find(id)
      if (asset.role === 'viewer') throw new Refused(403, 'not allowed')
      const chunks = await prepare(asset.name, content)
      // Two writers with the same expected version queue on this row, and the second one matches nothing.
      const updated = await tx`
        UPDATE assets SET current_version = current_version + 1
        WHERE id = ${id} AND current_version = ${expected_version}`
      if (updated.count === 0) throw new Refused(409, `the current version is ${(await find(id)).current_version}, not ${expected_version}`)
      await write(id, asset.name, expected_version + 1, content, chunks)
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
