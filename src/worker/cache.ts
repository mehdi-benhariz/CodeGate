import type { FactsCache } from '../analyzer/run.ts'
import type { ModuleFacts } from '../analyzer/parse.ts'

// Keeps the files used last. A Map remembers insertion order, so its first key is the oldest.
export function factsCache(maxFiles: number): FactsCache & { hits: number; misses: number } {
  const files = new Map<string, ModuleFacts>()
  return {
    hits: 0,
    misses: 0,
    get(key) {
      const facts = files.get(key)
      if (!facts) {
        this.misses++
        return undefined
      }
      this.hits++
      files.delete(key)
      files.set(key, facts)
      return facts
    },
    set(key, facts) {
      files.set(key, facts)
      if (files.size > maxFiles) files.delete(files.keys().next().value!)
    },
  }
}
