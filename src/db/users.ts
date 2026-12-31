import type { Sql } from 'postgres'
import { hashToken } from '../assets/store.ts'

export type User = { id: string; teams: string[]; token: string }

// Sets the user's teams and token to exactly these values, so the old token stops working.
export async function setUser(sql: Sql, user: User): Promise<void> {
  const teams = [...new Set(user.teams)]
  await sql.begin(async (tx) => {
    await tx`INSERT INTO teams (id) SELECT unnest(${teams}::text[]) ON CONFLICT DO NOTHING`
    await tx`
      INSERT INTO users (id, token_hash) VALUES (${user.id}, ${hashToken(user.token)})
      ON CONFLICT (id) DO UPDATE SET token_hash = excluded.token_hash`
    await tx`DELETE FROM memberships WHERE user_id = ${user.id}`
    await tx`INSERT INTO memberships (user_id, team_id) SELECT ${user.id}, unnest(${teams}::text[])`
  })
}
