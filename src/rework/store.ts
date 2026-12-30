import type { Sql } from 'postgres'
import type { Change } from './change.ts'

export type ChangeStore = {
  replaceAll(repo: string, changes: Change[]): Promise<void>
  list(repo: string): Promise<Change[] | undefined>
}

type Row = Omit<Change, 'landed_at'> & { landed_at: Date }

export function postgresChanges(sql: Sql): ChangeStore {
  return {
    // Replacing everything keeps a repeated sync harmless and drops commits that a force-push removed.
    async replaceAll(repo, changes) {
      await sql.begin(async (tx) => {
        await tx`INSERT INTO repos (repo, synced_at) VALUES (${repo}, now()) ON CONFLICT (repo) DO UPDATE SET synced_at = now()`
        await tx`DELETE FROM changes WHERE repo = ${repo}`
        const rows = JSON.stringify(changes)
        await tx`
          INSERT INTO changes (repo, sha, title, branch, landed_at, ai_assisted, commits, reverts)
          SELECT ${repo}, sha, title, branch, landed_at, ai_assisted, commits, reverts
          FROM jsonb_to_recordset(${rows}::text::jsonb)
            AS c(sha text, title text, branch text, landed_at timestamptz, ai_assisted boolean, commits text[], reverts text[])`
        await tx`
          INSERT INTO change_files (repo, sha, path, added, rewritten)
          SELECT ${repo}, c.sha, f.path, f.added, f.rewritten
          FROM jsonb_to_recordset(${rows}::text::jsonb) AS c(sha text, files jsonb),
            jsonb_to_recordset(c.files) AS f(path text, added integer, rewritten integer)`
      })
    },

    async list(repo) {
      const known = await sql`SELECT 1 FROM repos WHERE repo = ${repo}`
      if (known.length === 0) return undefined
      const rows = await sql<Row[]>`
        SELECT c.sha, c.title, c.branch, c.landed_at, c.ai_assisted, c.commits, c.reverts,
          coalesce(
            jsonb_agg(jsonb_build_object('path', f.path, 'added', f.added, 'rewritten', f.rewritten) ORDER BY f.path)
              FILTER (WHERE f.path IS NOT NULL),
            '[]'
          ) AS files
        FROM changes c LEFT JOIN change_files f USING (repo, sha)
        WHERE c.repo = ${repo}
        GROUP BY c.repo, c.sha
        ORDER BY c.landed_at DESC, c.sha`
      return rows.map((row) => ({ ...row, landed_at: row.landed_at.toISOString() }))
    },
  }
}
