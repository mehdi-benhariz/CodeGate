export type Proxy = { url: string; masterKey: string }

// Gives the user exactly this LiteLLM key, so the old key stops working. LiteLLM records every request under the owner of its key.
export async function setProxyKey(proxy: Proxy, user: { id: string; token: string }): Promise<void> {
  const call = (path: string, body: object): Promise<Response> =>
    fetch(`${proxy.url}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${proxy.masterKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
  const deleted = await call('/key/delete', { key_aliases: [user.id] })
  if (!deleted.ok && deleted.status !== 404) throw new Error(`LiteLLM could not delete the old key: ${await deleted.text()}`)
  // The key type lets the key call models but not manage keys.
  const added = await call('/key/generate', { key: user.token, key_alias: user.id, user_id: user.id, key_type: 'llm_api' })
  if (!added.ok) throw new Error(`LiteLLM could not add the key: ${await added.text()}`)
}
