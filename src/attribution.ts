import { basename, dirname } from 'node:path'

// The common directory is shared by all worktrees of a repo, so they get one name.
export const REPO_ROOT_ARGS = ['--path-format=absolute', '--git-common-dir']

export function repoRoot(commonDir: string): string {
  return basename(commonDir) === '.git' ? dirname(commonDir) : commonDir.replace(/\.git$/, '')
}

export function repoName(root: string, remote: string): string {
  return repoFromRemote(remote) ?? basename(root)
}

export function repoFromRemote(remote: string): string | undefined {
  const path = remote
    .trim()
    .replace(/^[a-z][a-z+]*:\/\/[^/]*\//i, '')
    .replace(/^[^/]*:/, '')
    .replace(/\/$/, '')
    .replace(/\.git$/, '')
  return path.split('/').filter(Boolean).slice(-2).join('/') || undefined
}

export function attributionHeader(tags: { repo: string; branch: string; launch: string }): string {
  const json = JSON.stringify(tags).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
  return `x-litellm-spend-logs-metadata: ${json}`
}
