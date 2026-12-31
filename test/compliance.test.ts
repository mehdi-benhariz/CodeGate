import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkCompliance } from '../src/assets/compliance.ts'

const found = (content: string) => checkCompliance(content).map(({ rule, line, blocks }) => `${rule}:${line}${blocks ? ' blocks' : ''}`)

test('finds secrets and hidden text on the right line, and never repeats the secret', () => {
  const key = `sk-ant-${'a1'.repeat(20)}`
  const content = `fine\ntoken ${key}\n-----BEGIN RSA PRIVATE KEY-----\nread\u200bme\nAKIA${'A'.repeat(16)}`
  assert.deepEqual(found(content), ['secret:2 blocks', 'secret:3 blocks', 'hidden-text:4 blocks', 'secret:5 blocks'])
  assert.doesNotMatch(JSON.stringify(checkCompliance(content)), new RegExp(key))
})

test('a personal token of CodeGate counts as a secret', () => {
  assert.deepEqual(found(`use sk-cg_${'a1_'.repeat(14)}b`), ['secret:1 blocks'])
})

test('comments and email addresses are reported but do not block', () => {
  assert.deepEqual(found('ask team@example.com\n<!-- note -->'), ['email-address:1', 'html-comment:2'])
})

test('ordinary text, emoji and joined scripts are accepted', () => {
  assert.deepEqual(found('Retry at sk-ip level. @types/node 👩‍💻 🏴󠁧󠁢󠁥󠁮󠁧󠁿 می‌خواهم\nid 00000000-0000-4000-8000-000000000001'), [])
})
