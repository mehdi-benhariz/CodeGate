import assert from 'node:assert/strict'
import { test } from 'node:test'
import { attributionHeader, repoFromRemote } from '../src/attribution.ts'

test('reads owner and name from every common remote form', () => {
  for (const remote of [
    'git@github.com:acme/pay.git',
    'https://github.com/acme/pay.git',
    'https://github.com/acme/pay',
    'https://user:secret@github.com/acme/pay.git',
    'ssh://git@github.com:22/acme/pay.git\n',
  ]) {
    assert.equal(repoFromRemote(remote), 'acme/pay', remote)
  }
  assert.equal(repoFromRemote(''), undefined)
})

test('never puts credentials from a remote URL into the repo name', () => {
  assert.equal(repoFromRemote('https://user:TOKEN@host.example/pay.git'), 'pay')
  assert.equal(repoFromRemote('https://TOKEN@host.example/acme/pay.git'), 'acme/pay')
  assert.equal(repoFromRemote('git@host.example:pay.git'), 'pay')
})

test('header survives branch names with commas, quotes and accents', () => {
  const header = attributionHeader({ repo: 'acme/pay', branch: 'feat/a,b"é', launch: 'l1' })
  const [name, value] = header.split(/: (.*)/s)
  assert.equal(name, 'x-litellm-spend-logs-metadata')
  assert.match(value!, /^[\x20-\x7e]+$/)
  assert.deepEqual(JSON.parse(value!), { repo: 'acme/pay', branch: 'feat/a,b"é', launch: 'l1' })
})
