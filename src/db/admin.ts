import { randomBytes } from 'node:crypto'
import postgres from 'postgres'
import { z } from 'zod'
import { ollama, pullModel } from '../assets/embed.ts'
import { indexMissing } from '../assets/store.ts'
import { migrate, setRoles } from './migrate.ts'
import { seed } from './seed.ts'
import { setUser } from './users.ts'

const env = z.object({ OWNER_DATABASE_URL: z.string().min(1), API_DB_PASSWORD: z.string().min(1), WORKER_DB_PASSWORD: z.string().min(1), OLLAMA_URL: z.url() }).parse(process.env)
const [command, ...args] = process.argv.slice(2)
const sql = postgres(env.OWNER_DATABASE_URL, { onnotice: () => {}, max: 1 })

try {
  if (command === 'migrate') {
    await setRoles(sql, { codegate_api: env.API_DB_PASSWORD, codegate_worker: env.WORKER_DB_PASSWORD })
    await migrate(sql)
  } else if (command === 'index') {
    await pullModel(env.OLLAMA_URL)
    console.log(`Indexed ${await indexMissing(sql, ollama(env.OLLAMA_URL))} assets.`)
  } else if (command === 'seed') {
    await seed(sql, ollama(env.OLLAMA_URL))
    console.log('Demo users: ana (team payments, token ana-local) and ben (team web, token ben-local).')
  } else if (command === 'user') {
    const [id, teams] = args
    if (!id || !teams) throw new Error('usage: make user NAME=sam TEAMS=payments,web')
    const token = `cg_${randomBytes(32).toString('base64url')}`
    await setUser(sql, { id, teams: teams.split(',').map((team) => team.trim()).filter(Boolean), token })
    console.log(`Token for ${id}: ${token}\nIt is shown only now. Any earlier token for ${id} no longer works.`)
  } else throw new Error('usage: admin migrate | index | seed | user <name> <team,team>')
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  process.exitCode = 1
} finally {
  await sql.end({ timeout: 5 })
}
