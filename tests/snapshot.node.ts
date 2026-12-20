// node --test tests/snapshot.node.ts : the snapshot against real git in a temporary repository.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diffSince, revert, take, type Io } from '../hooks/snapshot.ts'

const remove = async (p: string) => (statSync(p).isDirectory() ? rmdirSync(p) : unlinkSync(p))

function ioIn(cwd: string): Io {
  return {
    git: async (argv, opts) => {
      const r = spawnSync('git', argv, { cwd, encoding: 'utf8', env: { ...process.env, ...opts?.env } })
      return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }
    },
    remove,
  }
}

function repo(): { dir: string; io: Io; sh: (...a: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'baton-snap-'))
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' })
  sh('init', '-q')
  sh('config', 'user.email', 't@t')
  sh('config', 'user.name', 't')
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  writeFileSync(join(dir, 'gone.txt'), 'bye\n')
  writeFileSync(join(dir, '.gitignore'), 'ignored/\n')
  sh('add', '-A')
  sh('commit', '-qm', 'base')
  return { dir, io: ioIn(dir), sh }
}

test('the diff holds edits, deletions and untracked files made after the snapshot, and nothing ignored', async () => {
  const { dir, io, sh } = repo()
  writeFileSync(join(dir, 'dirty-before.txt'), 'was here before\n') // untracked before the handoff: in the snapshot, not in the diff
  sh('add', 'a.txt')
  const indexBefore = sh('diff', '--cached', '--name-only')
  const snap = await take(io, 't1')
  assert.equal(sh('rev-parse', 'refs/baton/t1').trim(), snap.commit)
  assert.equal(sh('diff', '--cached', '--name-only'), indexBefore, 'the person\'s index is untouched')

  writeFileSync(join(dir, 'a.txt'), 'two\n')
  unlinkSync(join(dir, 'gone.txt'))
  mkdirSync(join(dir, 'new'))
  writeFileSync(join(dir, 'new', 'b.txt'), 'new file\n')
  mkdirSync(join(dir, 'ignored'))
  writeFileSync(join(dir, 'ignored', 'x.txt'), 'ignored\n')
  const d = await diffSince(io, snap)
  assert.match(d.patch, /-one\n\+two/)
  assert.match(d.patch, /deleted file mode/)
  assert.match(d.patch, /new\/b\.txt/)
  assert.doesNotMatch(d.patch, /dirty-before|ignored\/x/)
  assert.deepEqual(d.added, ['new/b.txt'])
  assert.match(d.stat, /3 files changed/)
  rmSync(dir, { recursive: true, force: true })
})

test('revert puts the tree back as the snapshot held it', async () => {
  const { dir, io } = repo()
  writeFileSync(join(dir, 'dirty-before.txt'), 'keep me\n')
  const snap = await take(io, 't2')
  writeFileSync(join(dir, 'a.txt'), 'two\n')
  unlinkSync(join(dir, 'gone.txt'))
  writeFileSync(join(dir, 'added.txt'), 'x\n')
  writeFileSync(join(dir, 'dirty-before.txt'), 'changed by pi\n')
  const r = await revert(io, snap)
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\n')
  assert.equal(readFileSync(join(dir, 'gone.txt'), 'utf8'), 'bye\n')
  assert.equal(readFileSync(join(dir, 'dirty-before.txt'), 'utf8'), 'keep me\n')
  assert.equal(existsSync(join(dir, 'added.txt')), false)
  assert.deepEqual(r.removed, ['added.txt'])
  assert.equal((await diffSince(io, snap)).patch, '')
  rmSync(dir, { recursive: true, force: true })
})

test('revert refuses once HEAD has moved', async () => {
  const { dir, io, sh } = repo()
  const snap = await take(io, 't3')
  writeFileSync(join(dir, 'a.txt'), 'two\n')
  sh('commit', '-qam', 'pi committed')
  await assert.rejects(revert(io, snap), /HEAD moved/)
  rmSync(dir, { recursive: true, force: true })
})

test('a repository with no commit yet still snapshots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-snap-'))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  const io = ioIn(dir)
  const snap = await take(io, 't4')
  assert.equal(snap.head, null)
  writeFileSync(join(dir, 'b.txt'), 'two\n')
  assert.deepEqual((await diffSince(io, snap)).added, ['b.txt'])
  rmSync(dir, { recursive: true, force: true })
})

test('works from a subfolder of the repository, with odd file names, and removes the folders it emptied', async () => {
  const { dir } = repo()
  mkdirSync(join(dir, 'pkg', 'app'), { recursive: true })
  writeFileSync(join(dir, 'pkg', 'app', 'keep.txt'), 'k\n')
  const io = ioIn(join(dir, 'pkg', 'app'))
  const snap = await take(io, 't5')
  writeFileSync(join(dir, ' spaced name.txt'), 'x\n')
  mkdirSync(join(dir, 'pkg', 'app', 'deep', 'er'), { recursive: true })
  writeFileSync(join(dir, 'pkg', 'app', 'deep', 'er', 'f.txt'), 'y\n')
  writeFileSync(join(dir, 'a.txt'), 'two\n')
  const d = await diffSince(io, snap)
  assert.deepEqual(d.added.sort(), [' spaced name.txt', 'pkg/app/deep/er/f.txt'])
  const r = await revert(io, snap)
  assert.equal(r.restored, 1)
  assert.equal(existsSync(join(dir, ' spaced name.txt')), false)
  assert.equal(existsSync(join(dir, 'pkg', 'app', 'deep')), false)
  assert.equal(existsSync(join(dir, 'pkg', 'app', 'keep.txt')), true)
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\n')
  rmSync(dir, { recursive: true, force: true })
})
