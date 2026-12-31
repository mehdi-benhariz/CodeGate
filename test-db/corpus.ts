import { readdirSync, readFileSync } from 'node:fs'
import { chunk } from '../src/assets/chunk.ts'

const folder = new URL('../node_modules/fastify/docs/', import.meta.url)

export type Doc = { path: string; name: string; content: string }

export const docs: Doc[] = readdirSync(folder, { recursive: true, encoding: 'utf8' })
  .filter((path) => path.endsWith('.md'))
  .sort()
  .map((path) => {
    const content = readFileSync(new URL(path, folder), 'utf8')
    return { path, name: content.match(/^#+ (.+)/m)?.[1]?.replace(/<.*>/, '').trim() || path, content }
  })

// Names the section of each chunk as "file#heading". A chunk without a heading continues the section before it.
export function sections({ path, content }: Doc): string[] {
  let heading = ''
  return chunk(content).map((text) => {
    heading = text.match(/^#{1,6} (.+)/)?.[1]?.replace(/<.*>/, '').trim() ?? heading
    return `${path}#${heading}`
  })
}

// "file#" accepts any section of the file. Otherwise the heading must contain the given words.
export function answers(section: string, accepted: string[]): boolean {
  return accepted.some((answer) => {
    const split = answer.indexOf('#') + 1
    return section.startsWith(answer.slice(0, split)) && section.slice(split).includes(answer.slice(split))
  })
}
