type CallOptions = { body?: unknown; timeoutMs?: number }

export async function callApi(method: 'GET' | 'PUT' | 'POST', path: string, { body, timeoutMs = 30_000 }: CallOptions = {}): Promise<unknown> {
  const base = process.env.CODEGATE_API_URL ?? 'http://127.0.0.1:8080'
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${process.env.INGEST_TOKEN ?? 'ingest-local'}`,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`the CodeGate API answered ${response.status}: ${text}`)
  return text ? JSON.parse(text) : undefined
}

// A failed fetch only says "fetch failed". Its cause says why.
export function reasonOf(err: unknown): string {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err
  if (!(cause instanceof Error)) return String(cause)
  return cause.message || ('code' in cause ? String(cause.code) : cause.name)
}
