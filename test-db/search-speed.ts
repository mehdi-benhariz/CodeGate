import { hashToken, postgresAssets } from '../src/assets/store.ts'
import { setUser } from '../src/db/users.ts'
import { withDatabase } from './database.ts'

const LIMIT_MS = 100
const words = 'retry policy payment charge request timeout ledger refund invoice customer browser cache deploy review token queue worker schema index search'.split(' ')

// 1,000 assets with 10 chunks each. The caller owns 300 and can read 200 more. Each chunk has about 1,000 characters.
await withDatabase(async ({ owner, api }) => {
  await setUser(owner, { id: 'ana', teams: ['payments'], token: 'ana' })
  await setUser(owner, { id: 'ben', teams: ['web'], token: 'ben' })
  await owner`SELECT setseed(0.5)`
  await owner`
    INSERT INTO assets (id, team_id, kind, name)
    SELECT gen_random_uuid(), CASE WHEN n <= 300 THEN 'payments' ELSE 'web' END, 'doc', 'Asset ' || n FROM generate_series(1, 1000) n`
  await owner`INSERT INTO grants SELECT id, 'payments', 'viewer' FROM assets WHERE team_id = 'web' LIMIT 200`
  await owner`
    INSERT INTO chunks (asset_id, position, text, tsv)
    SELECT id, position, body, to_tsvector('english', body)
    FROM assets, generate_series(0, 9) position, LATERAL (
      SELECT string_agg(CASE WHEN random() < 0.05 THEN (${words}::text[])[1 + floor(random() * ${words.length})::int]
        ELSE substr(md5(random()::text), 1, 7) END, ' ') AS body
      FROM generate_series(1, 130) WHERE id IS NOT NULL AND position IS NOT NULL
    ) AS generated`
  await owner`ANALYZE`

  const store = postgresAssets(api)
  const times: number[] = []
  let hits = 0
  for (let i = 0; i < 320; i++) {
    const q = i % 2 ? words[i % 20]! : `${words[i % 20]} ${words[(i * 7 + 3) % 20]}`
    const started = performance.now()
    const found = await store.asUser('ana', (assets) => assets.search({ q, limit: 10 }))
    if (i >= 20) times.push(performance.now() - started)
    hits += found.length
  }
  times.sort((a, b) => a - b)
  const at = (share: number) => times[Math.floor(times.length * share)]!
  const [count] = await owner`SELECT count(*)::int AS chunks, avg(length(text))::int AS characters FROM chunks`
  console.log(`${count!.chunks} chunks of ${count!.characters} characters, ${times.length} searches, ${hits} hits`)
  console.log(`p50 ${at(0.5).toFixed(1)} ms, p95 ${at(0.95).toFixed(1)} ms, max ${times.at(-1)!.toFixed(1)} ms`)
  if (process.argv.includes('--plan')) {
    await api.begin(async (tx) => {
      await tx`SELECT set_config('codegate.user_id', user_for_token(${hashToken('ana')}), true)`
      const plan = await tx`EXPLAIN (ANALYZE, COSTS OFF, BUFFERS OFF)
        SELECT c.asset_id FROM chunks c JOIN assets a ON a.id = c.asset_id, websearch_to_tsquery('english', 'retry policy') AS query
        WHERE c.tsv @@ query ORDER BY ts_rank_cd(c.tsv, query) DESC, c.asset_id, c.position LIMIT 10`
      console.log(plan.map((row) => row['QUERY PLAN']).join('\n'))
    })
  }
  if (at(0.95) > LIMIT_MS) {
    console.error(`p95 is above ${LIMIT_MS} ms`)
    process.exitCode = 1
  }
})
