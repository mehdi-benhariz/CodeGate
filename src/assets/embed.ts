import { availableParallelism } from 'node:os'
import { z } from 'zod'
import { Refused } from './errors.ts'

// The 8-bit build, because Docker has no GPU on a Mac and the default build is many times slower there.
// The chunks table fixes the vector size. Another model needs a migration that empties the table.
export const MODEL = { name: 'embeddinggemma:300m-qat-q8_0', digest: 'e84a7acc23943b7a589852cf6da122f0b925631b7884f297a001303dff54ffe6' }
const DIMENSIONS = 768
const BATCH = 32
// With a thread on every core, one busy core delays all threads and one query can take seconds.
const THREADS = Math.max(1, Math.floor(availableParallelism() / 2))

export type Embedder = {
  documents(name: string, texts: string[]): Promise<number[][]>
  query(text: string): Promise<number[]>
}

const Embeddings = z.object({ embeddings: z.array(z.array(z.number()).length(DIMENSIONS)) })

async function request(baseUrl: string, path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(new URL(path, baseUrl), init)
  if (!response.ok) throw new Error(`Ollama answered ${response.status}: ${await response.text()}`)
  return response
}

export function ollama(baseUrl: string): Embedder {
  const embed = async (input: string[], timeoutMs: number): Promise<number[][]> => {
    try {
      const response = await request(baseUrl, '/api/embed', {
        method: 'POST',
        body: JSON.stringify({ model: MODEL.name, input, options: { num_thread: THREADS } }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      return Embeddings.parse(await response.json()).embeddings
    } catch (cause) {
      throw new Refused(503, 'the embedding model is not available', { cause })
    }
  }
  // The prompt forms come from the EmbeddingGemma model card.
  return {
    async documents(name, texts) {
      const vectors: number[][] = []
      for (let i = 0; i < texts.length; i += BATCH) {
        vectors.push(...(await embed(texts.slice(i, i + BATCH).map((text) => `title: ${name} | text: ${text}`), 60_000)))
      }
      return vectors
    },
    query: async (text) => (await embed([`task: search result | query: ${text}`], 15_000))[0]!,
  }
}

// Downloads the model once. A changed model would no longer match the stored vectors, so it is refused.
export async function pullModel(baseUrl: string): Promise<void> {
  const Tags = z.object({ models: z.array(z.object({ name: z.string(), digest: z.string() })) })
  const installed = async () => Tags.parse(await (await request(baseUrl, '/api/tags')).json()).models.find((model) => model.name === MODEL.name)
  if (!(await installed())) {
    console.log(`Downloading ${MODEL.name}, about 340 MB. This happens once.`)
    const response = await request(baseUrl, '/api/pull', { method: 'POST', body: JSON.stringify({ model: MODEL.name }) })
    // Ollama streams progress lines, and reports a failure as a line with status 200.
    const lines = (await response.text()).trim().split('\n')
    if (!lines.at(-1)?.includes('"success"')) throw new Error(`could not download ${MODEL.name}: ${lines.at(-1)}`)
  }
  const digest = (await installed())?.digest
  if (digest !== MODEL.digest) throw new Error(`${MODEL.name} has digest ${digest}, expected ${MODEL.digest}`)
}
