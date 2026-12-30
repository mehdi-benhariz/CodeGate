import { basename } from 'node:path'

export function repoName(root: string, remote: string): string {
  return repoFromRemote(remote) ?? basename(root)
}

export function repoFromRemote(remote: string): string | undefined {
  return remote.trim().match(/[/:]([^/:]+\/[^/]+?)(?:\.git)?\/?$/)?.[1]
}

export function attributionHeader(repo: string, branch: string): string {
  const json = JSON.stringify({ repo, branch }).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
  return `x-litellm-spend-logs-metadata: ${json}`
}
