import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chunk, MAX_CHUNK } from '../src/assets/chunk.ts'

test('starts a chunk at each heading and keeps the heading with its text', () => {
  assert.deepEqual(chunk('intro\n\n# One\ntext\n\nmore\n## Two\r\n\r\ntext\n'), ['intro', '# One\ntext\n\nmore', '## Two\n\ntext'])
})

test('no chunk exceeds the limit, and no word or emoji is lost or cut', () => {
  const words = Array.from({ length: 2_000 }, (_, i) => `word${i}`).join(' ')
  const parts = chunk(words)
  assert.ok(parts.length > 1 && parts.every((part) => part.length <= MAX_CHUNK))
  assert.equal(parts.join(' '), words)
  const emoji = 'a' + '😀'.repeat(MAX_CHUNK)
  const pieces = chunk(emoji)
  assert.equal(pieces.join(''), emoji)
  assert.ok(pieces.every((part) => part.length <= MAX_CHUNK && part.isWellFormed()))
})

test('a comment inside a code block is not a heading', () => {
  const content = '# Run\n\n```sh\n# install\n\nnpm ci\n```\n\ndone\n\n# Next'
  assert.deepEqual(chunk(content), [content.slice(0, -'\n\n# Next'.length), '# Next'])
})

test('blank content has no chunks', () => assert.deepEqual(chunk(' \n\n '), []))
