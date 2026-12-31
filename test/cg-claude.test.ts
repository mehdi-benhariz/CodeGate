import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('cg-claude signs in to the proxy with the personal token, or with the shared key when there is none', () => {
  const folder = mkdtempSync(join(tmpdir(), 'cg-claude-'))
  const claude = join(folder, 'claude')
  writeFileSync(claude, '#!/bin/sh\nprintf %s "$ANTHROPIC_AUTH_TOKEN"\n', { mode: 0o755 })
  const keyFor = (token: string): string =>
    execFileSync(new URL('../bin/cg-claude', import.meta.url).pathname, {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, CLAUDE_BIN: claude, LITELLM_MASTER_KEY: 'sk-shared', CODEGATE_TOKEN: token },
    })
  try {
    assert.deepEqual([keyFor('sk-cg_mine'), keyFor('')], ['sk-cg_mine', 'sk-shared'])
  } finally {
    rmSync(folder, { recursive: true })
  }
})
