import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ModuleFacts } from '../src/analyzer/parse.ts'
import { factsCache } from '../src/worker/cache.ts'
import { createRing } from '../src/worker/ring.ts'

const keys = Array.from({ length: 10_000 }, (_, i) => `acme/repo-${i}`)

test('a fourth worker takes about a quarter of the keys, and no key moves between the others', () => {
  const [three, four] = [createRing(['a', 'b', 'c']), createRing(['a', 'b', 'c', 'd'])]
  const moved = keys.filter((key) => three(key) !== four(key))
  assert.ok(moved.every((key) => four(key) === 'd'))
  assert.ok(moved.length > 2_000 && moved.length < 3_000, `${moved.length} keys moved`)
})

test('a worker that leaves gives up only its own keys, and every worker has a fair share', () => {
  const [three, two] = [createRing(['a', 'b', 'c']), createRing(['a', 'c'])]
  assert.ok(keys.every((key) => three(key) === 'b' || three(key) === two(key)))
  for (const node of ['a', 'b', 'c']) {
    const share = keys.filter((key) => three(key) === node).length / keys.length
    assert.ok(share > 0.25 && share < 0.42, `${node} has ${share}`)
  }
})

test('the order of the workers does not matter, and an empty ring has no owner', () => {
  const [one, other] = [createRing(['a', 'b', 'c']), createRing(['c', 'a', 'b', 'a'])]
  assert.ok(keys.every((key) => one(key) === other(key)))
  assert.equal(createRing([])('x'), undefined)
})

test('the cache drops the file that was used longest ago', () => {
  const cache = factsCache(2)
  const facts = {} as ModuleFacts
  cache.set('a', facts)
  cache.set('b', facts)
  cache.get('a')
  cache.set('c', facts)
  assert.deepEqual(['a', 'b', 'c'].map((key) => cache.get(key) !== undefined), [true, false, true])
})
