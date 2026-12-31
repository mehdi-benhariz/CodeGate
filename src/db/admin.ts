import { randomBytes } from 'node:crypto'
import postgres from 'postgres'
import { z } from 'zod'
import { ollama, pullModel } from '../assets/embed.ts'
import { indexMissing } from '../assets/store.ts'
import { reasonOf } from '../client.ts'
import { createProxyDatabase, migrate, setRoles } from './migrate.ts'
import { setProxyKey } from './proxy-key.ts'
import { demoUsers, seedAssets } from './seed.ts'
import { setUser, type User } from './users.ts'

const env = z
  .object({
    OWNER_DATABASE_URL: z.string().min(1),
    API_DB_PASSWORD: z.string().min(1),
    WORKER_DB_PASSWORD: z.string().min(1),
    LITELLM_DB_PASSWORD: z.string().min(1),
    LITELLM_URL: z.url(),
    LITELLM_MASTER_KEY: z.string().min(1),
    OLLAMA_URL: z.url(),
  })
  .parse(process.env)
const [command, ...args] = process.argv.slice(2)
const sql = postgres(env.OWNER_DATABASE_URL, { onnotice: () => {}, max: 1 })

// The proxy comes first, so nothing changes when it is down. A rerun repairs a half-finished change.
async function addUser(user: User): Promise<void> {
  await setProxyKey({ url: env.LITELLM_URL, masterKey: env.LITELLM_MASTER_KEY }, user)
  await setUser(sql, user)
}

try {
  if (command === 'migrate') {
    await setRoles(sql, { codegate_api: env.API_DB_PASSWORD, codegate_worker: env.WORKER_DB_PASSWORD, litellm: env.LITELLM_DB_PASSWORD })
    await createProxyDatabase(sql)
    await migrate(sql)
  } else if (command === 'index') {
    await pullModel(env.OLLAMA_URL)
    console.log(`Indexed ${await indexMissing(sql, ollama(env.OLLAMA_URL))} assets.`)
  } else if (command === 'seed') {
    for (const user of demoUsers) await addUser(user)
    await seedAssets(sql, ollama(env.OLLAMA_URL))
    console.log(`Demo users: ${demoUsers.map((user) => `${user.id} (team ${user.teams.join(', ')}, token ${user.token})`).join(' and ')}.`)
  } else if (command === 'user') {
    const [id, teams] = args
    if (!id || !teams) throw new Error('usage: make user NAME=sam TEAMS=payments,web')
    // LiteLLM only accepts keys that start with sk-.
    const token = `sk-cg_${randomBytes(32).toString('base64url')}`
    await addUser({ id, teams: teams.split(',').map((team) => team.trim()).filter(Boolean), token })
    console.log(`Token for ${id}: ${token}\nIt is shown only now. Any earlier token for ${id} no longer works.`)
  } else throw new Error('usage: admin migrate | index | seed | user <name> <team,team>')
} catch (err) {
  console.error(reasonOf(err))
  process.exitCode = 1
} finally {
  await sql.end({ timeout: 5 })
}
