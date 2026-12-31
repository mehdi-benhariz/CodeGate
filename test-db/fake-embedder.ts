import { createHash } from 'node:crypto'
import type { Embedder } from '../src/assets/embed.ts'

// Texts are similar when they share words. That is enough to test everything except search quality.
function embed(text: string): number[] {
  const vector = Array<number>(768).fill(0)
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) vector[createHash('md5').update(word).digest().readUInt16BE() % 768]! += 1
  const length = Math.hypot(...vector) || 1
  return vector.map((value) => value / length)
}

export const fakeEmbedder: Embedder = {
  documents: async (name, texts) => texts.map((text) => embed(`${name} ${text}`)),
  query: async (text) => embed(text),
}
