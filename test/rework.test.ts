import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pastReworkFromGit } from '../src/rework/past-rework.ts'
import { readChanges } from '../src/rework/read-changes.ts'
import { fileHistories, scoreRework } from '../src/rework/score.ts'
import { withEmptyRepo } from './repo.ts'

const lines = (...names: string[]) => names.map((name) => `export const ${name} = '${name}'\n`).join('')
const history = (repo: { read: Parameters<typeof readChanges>[0] }) => readChanges(repo.read, 'main', 90)
const find = <T extends { sha: string }>(changes: T[], sha: string): T => changes.find((change) => change.sha === sha)!

test('counts lines rewritten on day 13 and ignores day 15', async () => {
  for (const [daysLater, rewritten] of [[13, 1], [15, 0]] as const) {
    await withEmptyRepo(async (repo) => {
      const sha = repo.commit({ 'a.ts': lines('one', 'two', 'three') }, { daysAgo: 40 })
      repo.commit({ 'a.ts': lines('one', 'changed', 'three') }, { daysAgo: 40 - daysLater })
      const changes = await history(repo)
      const rework = scoreRework(changes, find(changes, sha), new Date())
      assert.deepEqual([rework.lines_added, rework.lines_rewritten, rework.follow_ups.length], [3, rewritten, rewritten], `${daysLater} days later`)
      assert.equal(rework.state, 'closed')
    })
  }
})

test('adding lines around existing ones is a follow-up but not a rewrite', () =>
  withEmptyRepo(async (repo) => {
    const sha = repo.commit({ 'a.ts': lines('one', 'two') }, { daysAgo: 5 })
    const next = repo.commit({ 'a.ts': lines('zero', 'one', 'two', 'three') }, { daysAgo: 3 })
    const changes = await history(repo)
    const rework = scoreRework(changes, find(changes, sha), new Date())
    assert.equal(rework.lines_rewritten, 0)
    assert.deepEqual(rework.follow_ups, [{ sha: next, files: ['a.ts'] }])
    assert.equal(rework.state, 'open')
  }))

test('moving a file twice does not count its lines as rewritten', () =>
  withEmptyRepo(async (repo) => {
    const content = lines('one', 'two', 'three', 'four', 'five', 'six')
    const sha = repo.commit({ 'a.ts': content }, { daysAgo: 9 })
    repo.commit({ 'a.ts': null, 'b.ts': content }, { daysAgo: 8 })
    repo.commit({ 'b.ts': null, 'lib/c.ts': content.replace("'two'", "'2'") }, { daysAgo: 7 })
    assert.deepEqual(find(await history(repo), sha).files, [{ path: 'a.ts', added: 6, rewritten: 1 }])
  }))

test('deleting a file rewrites all of its lines', () =>
  withEmptyRepo(async (repo) => {
    const sha = repo.commit({ 'a.ts': lines('one', 'two'), 'keep.ts': lines('keep') }, { daysAgo: 9 })
    repo.commit({ 'a.ts': null }, { daysAgo: 8 })
    assert.deepEqual(find(await history(repo), sha).files, [
      { path: 'a.ts', added: 2, rewritten: 2 },
      { path: 'keep.ts', added: 1, rewritten: 0 },
    ])
  }))

test('a merge is one change with its branch, commits and AI trailer', () =>
  withEmptyRepo(async (repo) => {
    repo.commit({ 'a.ts': lines('one') }, { daysAgo: 20 })
    repo.git('switch', '-q', '-c', 'feat/retry')
    const first = repo.commit({ 'b.ts': lines('two') }, { daysAgo: 10 })
    const second = repo.commit({ 'b.ts': lines('two', 'three') }, { daysAgo: 9, message: 'more\n\nCo-Authored-By: Claude <noreply@anthropic.com>' })
    repo.git('switch', '-q', 'main')
    const merge = repo.merge('feat/retry', { daysAgo: 8 })
    const changes = await history(repo)
    assert.equal(changes.length, 2)
    const change = find(changes, merge)
    assert.equal(change.branch, 'feat/retry')
    assert.equal(change.ai_assisted, true)
    assert.deepEqual(new Set(change.commits), new Set([first, second]))
    assert.deepEqual(change.files, [{ path: 'b.ts', added: 2, rewritten: 0 }])
    assert.equal(find(changes, repo.git('rev-parse', `${merge}^1`)).ai_assisted, false)
  }))

test('a revert is named on the change it undoes and counts once per file', () =>
  withEmptyRepo(async (repo) => {
    repo.commit({ 'a.ts': lines('one') }, { daysAgo: 20 })
    const bad = repo.commit({ 'a.ts': lines('one', 'bad') }, { daysAgo: 10 })
    const revert = repo.commit({ 'a.ts': lines('one') }, { daysAgo: 9, message: `Revert "change"\n\nThis reverts commit ${bad}.` })
    const changes = await history(repo)
    assert.equal(scoreRework(changes, find(changes, bad), new Date()).reverted_by, revert)
    assert.equal(scoreRework(changes, find(changes, revert), new Date()).reverted_by, null)
    assert.deepEqual(fileHistories(changes, new Date()), [{ path: 'a.ts', changes: 3, lines_added: 2, lines_rewritten: 1, reverted: 1 }])
  }))

test('lockfiles do not count', () =>
  withEmptyRepo(async (repo) => {
    const sha = repo.commit({ 'package-lock.json': '{\n"a": 1\n}\n', 'a.ts': lines('one') }, { daysAgo: 9 })
    repo.commit({ 'package-lock.json': '{\n"a": 2\n}\n' }, { daysAgo: 8 })
    const changes = await history(repo)
    const rework = scoreRework(changes, find(changes, sha), new Date())
    assert.deepEqual([rework.lines_added, rework.lines_rewritten, rework.follow_ups], [1, 0, []])
    assert.deepEqual(fileHistories(changes, new Date()).map((file) => file.path), ['a.ts'])
  }))

test('past rework read from git leaves out the branch itself and files it did not change', () =>
  withEmptyRepo(async (repo) => {
    repo.commit({ 'a.ts': lines('one', 'two'), 'b.ts': lines('three') }, { daysAgo: 9 })
    repo.commit({ 'a.ts': lines('one', 'changed'), 'b.ts': lines('four') }, { daysAgo: 8 })
    repo.git('switch', '-q', '-c', 'feature')
    repo.commit({ 'a.ts': lines('new') }, { daysAgo: 1 })
    assert.deepEqual(await pastReworkFromGit(repo.read, 'main', ['a.ts']), {
      kind: 'known',
      files: [{ path: 'a.ts', changes: 2, lines_added: 3, lines_rewritten: 1, reverted: 0 }],
    })
  }))
