import { ollama } from '../src/assets/embed.ts'
import { postgresAssets } from '../src/assets/store.ts'
import { setUser } from '../src/db/users.ts'
import { answers, docs, sections } from './corpus.ts'
import { withDatabase } from './database.ts'
import { questions } from './questions.ts'

const names = ['FST_ERR_CTP_BODY_TOO_LARGE', 'FST_ERR_DUPLICATED_ROUTE', 'FST_ERR_HOOK_TIMEOUT', 'FST_ERR_REP_ALREADY_SENT', 'FST_ERR_PLUGIN_TIMEOUT', 'FST_ERR_BAD_URL', 'maxRequestsPerSocket', 'keepAliveTimeout', 'return503OnClosing', 'attachValidation', 'serializerCompiler', 'printRoutes', 'addConstraintStrategy', 'preSerialization', 'fast-json-stringify']
const unrelated = ['How do I bake sourdough bread?', 'Best hiking trails near Munich', 'What is the capital of Peru?', 'How do I water a cactus?', 'Which wine goes with fish?', 'Symptoms of a cold', 'How do I file my taxes?', 'vacation approval process']

// Runs the real search over the 41 Markdown files that ship with Fastify.
await withDatabase(async ({ owner, api }) => {
  await setUser(owner, { id: 'ana', teams: ['docs'], token: 'ana' })
  const store = postgresAssets(api, ollama(process.env.OLLAMA_URL || 'http://127.0.0.1:11435'))
  const started = performance.now()
  const section = new Map<string, string[]>()
  await store.asUser('ana', async (assets) => {
    for (const doc of docs) section.set((await assets.create({ team: 'docs', kind: 'doc', name: doc.name, content: doc.content })).id, sections(doc))
  })
  console.log(`stored ${docs.length} documents, ${[...section.values()].flat().length} chunks, in ${((performance.now() - started) / 1000).toFixed(1)} s`)

  const times: number[] = []
  const top5 = async (q: string) => {
    const begin = performance.now()
    const hits = await store.asUser('ana', (assets) => assets.search({ q, limit: 5 }))
    times.push(performance.now() - begin)
    return hits
  }
  await top5('warm up')
  times.length = 0

  const missed: string[] = []
  for (const { q, answers: accepted } of questions) {
    const found = (await top5(q)).some((hit) => answers(section.get(hit.asset_id)![hit.position]!, accepted))
    if (!found) missed.push(q)
  }
  let named = 0
  for (const name of names) if ((await top5(name))[0]?.text.includes(name)) named++
  const noise: string[] = []
  for (const q of unrelated) if ((await top5(q)).length > 0) noise.push(q)

  times.sort((a, b) => a - b)
  const answered = questions.length - missed.length
  console.log(`questions answered in the top 5: ${answered} of ${questions.length}. Missed: ${missed.join(' | ') || 'none'}`)
  console.log(`exact names found first: ${named} of ${names.length}`)
  console.log(`unrelated queries with a result: ${noise.length} of ${unrelated.length}${noise.length ? `: ${noise.join(' | ')}` : ''}`)
  console.log(`search time with embedding: p50 ${times[Math.floor(times.length / 2)]!.toFixed(0)} ms, max ${times.at(-1)!.toFixed(0)} ms`)
  if (answered < 26 || named < 13 || noise.length > 0) {
    console.error('search quality is below the limit: 26 questions, 13 names, 0 unrelated results')
    process.exitCode = 1
  }
})
