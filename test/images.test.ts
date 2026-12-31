import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const pinned = /^\S+:\S+@sha256:[0-9a-f]{64}$/

test('every image that is not built here is pinned by digest', () => {
  const images = [
    ...[...read('docker-compose.yml').matchAll(/^\s*image:\s*(\S+)/gm)].map((match) => match[1]!),
    ...[...read('Dockerfile').matchAll(/^FROM (\S+)/gm)].map((match) => match[1]!),
    ...[...read('scripts/scan.ts').matchAll(/TRIVY = '(\S+)'/g)].map((match) => match[1]!),
  ].filter((image) => image !== 'codegate:local')
  assert.ok(images.length >= 8, `found only ${images.length} images`)
  assert.deepEqual(images.filter((image) => !pinned.test(image)), [])
})

test('every port is open to this computer only', () => {
  const ports = [...read('docker-compose.yml').matchAll(/^\s*ports:\s*(.+)$/gm)].flatMap((match) => JSON.parse(match[1]!) as string[])
  assert.ok(ports.length >= 5, `found only ${ports.length} ports`)
  assert.deepEqual(ports.filter((port) => !port.startsWith('127.0.0.1:')), [])
})

test('every GitHub action is pinned by commit', () => {
  const uses = [...read('.github/workflows/ci.yml').matchAll(/uses:\s*(\S+)/g)].map((match) => match[1]!)
  assert.ok(uses.length >= 6, `found only ${uses.length} actions`)
  assert.deepEqual(uses.filter((action) => !/^[\w./-]+@[0-9a-f]{40}$/.test(action)), [])
})
