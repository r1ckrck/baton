// node --test tests/snapshot.node.ts : the snapshot against real git in a temporary repository.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { diffSince, dropOld, isDropped, revert, take, type Io } from '../hooks/snapshot.ts'

const remove = async (p: string) => (statSync(p).isDirectory() ? rmdirSync(p) : unlinkSync(p))

const copy = async (from: string, to: string) => {
  const { atime, mtime } = statSync(from)
  copyFileSync(from, to)
  utimesSync(to, atime, mtime)
}

function ioIn(cwd: string, calls: string[][] = []): Io {
  return {
    git: async (argv, opts) => {
      calls.push(argv)
      const r = spawnSync('git', argv, { cwd, encoding: 'utf8', env: { ...process.env, ...opts?.env }, input: opts?.stdin, maxBuffer: 1 << 26 })
      return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }
    },
    remove,
    copy,
  }
}

function repo(): { dir: string; io: Io; sh: (...a: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'baton-snap-'))
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' })
  sh('init', '-q')
  sh('config', 'user.email', 't@t')
  sh('config', 'user.name', 't')
  sh('config', 'core.autocrlf', 'false') // on by default in Git for Windows; the tests compare bytes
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
  writeFileSync(join(dir, 'dirty-before.txt'), 'changed by axon\n')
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
  sh('commit', '-qam', 'axon committed')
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

// The snapshot's tree against the plain way to build it: HEAD in an empty index, then every file read by `git add -A`.

type Repo = { dir: string; io: Io; sh: (...a: string[]) => string; put: (rel: string, text: string) => void }

function plainTree(dir: string): string {
  const index = join(mkdtempSync(join(tmpdir(), 'baton-plain-')), 'index')
  const git = (...a: string[]) => execFileSync('git', ['-c', 'core.splitIndex=false', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_INDEX_FILE: index } }).trim()
  if (spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: dir }).status === 0) git('read-tree', 'HEAD')
  git('add', '-A', '--', ':/')
  const tree = git('write-tree')
  rmSync(dirname(index), { recursive: true })
  return tree
}

/** Takes a snapshot and checks its tree, that it started from the person's index, and that the git folder kept nothing else. */
async function sameAsPlain(dir: string, name: string, fromIndex = true): Promise<void> {
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: dir, encoding: 'utf8' }).trim()
  const index = join(gitDir, 'index')
  const state = () => ({ files: readdirSync(gitDir).sort(), index: existsSync(index) ? readFileSync(index, 'hex') : null, time: existsSync(index) ? statSync(index).mtimeMs : null })
  const before = state()
  const calls: string[][] = []
  const snap = await take(ioIn(dir, calls), 'same')
  assert.deepEqual(state(), before, `${name}: the person's index and git folder`)
  const tree = execFileSync('git', ['rev-parse', `${snap.commit}^{tree}`], { cwd: dir, encoding: 'utf8' }).trim()
  assert.equal(tree, plainTree(dir), `${name}: the tree`)
  assert.equal(calls.some((c) => c.includes('read-tree') && !c.includes('--reset')), !fromIndex && snap.head !== null, `${name}: which index it started from`)
}

function project(): Repo {
  const { dir, io, sh } = repo()
  const put = (rel: string, text: string) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text) }
  for (let i = 0; i < 6; i++) put(`in/f${i}.txt`, `in ${i}\n`)
  for (let i = 0; i < 6; i++) put(`out/f${i}.txt`, `out ${i}\n`)
  put('kept.ignored', 'ignored, but in HEAD\n')
  put('.gitignore', 'ignored/\n*.ignored\n')
  sh('add', '-A')
  sh('add', '-f', 'kept.ignored')
  sh('commit', '-qm', 'files')
  // git trusts only file times older than the index's, so a repository made just now would always be read in full.
  for (const f of ['a.txt', 'gone.txt', 'in/f0.txt']) utimesSync(join(dir, f), new Date(1e12), new Date(1e12))
  sh('update-index', '-q', '--refresh')
  return { dir, io, sh, put }
}

const cases: Record<string, (r: Repo) => string | void> = {
  clean: () => {},
  'staged, unstaged, both, untracked, ignored': ({ sh, put }) => {
    put('a.txt', 'staged\n'); sh('add', 'a.txt')
    put('in/f1.txt', 'unstaged\n')
    put('in/f2.txt', 'staged\n'); sh('add', 'in/f2.txt'); put('in/f2.txt', 'then changed\n')
    put('in/f3.txt', 'staged\n'); sh('add', 'in/f3.txt'); put('in/f3.txt', 'in 3\n')
    put('new/untracked file.txt', 'x\n'); put('new/staged.txt', 'x\n'); sh('add', 'new/staged.txt')
    put('ignored/x', 'x\n')
  },
  'ignored files staged by force, and dropped from the index': ({ sh, put }) => {
    put('forced.ignored', 'x\n'); sh('add', '-f', 'forced.ignored')
    sh('rm', '-q', '--cached', 'kept.ignored', 'in/f1.txt')
  },
  'intent to add': ({ sh, put }) => { put('n.txt', 'x\n'); put('n.ignored', 'x\n'); sh('add', '-N', 'n.txt'); sh('add', '-fN', 'n.ignored') },
  'deletions, staged and not, and one staged as new but gone': ({ dir, sh, put }) => {
    unlinkSync(join(dir, 'gone.txt')); sh('rm', '-q', 'in/f1.txt')
    put('brief.txt', 'x\n'); sh('add', 'brief.txt'); unlinkSync(join(dir, 'brief.txt'))
  },
  'renames, staged and not': ({ dir, sh }) => { sh('mv', 'a.txt', 'moved.txt'); renameSync(join(dir, 'in/f1.txt'), join(dir, 'in/moved.txt')) },
  'mode, link, file to folder, folder to file': ({ dir, put }) => {
    chmodSync(join(dir, 'a.txt'), 0o755); if (process.platform !== 'win32') symlinkSync('a.txt', join(dir, 'link')) // needs a right there
    unlinkSync(join(dir, 'gone.txt')); put('gone.txt/inner', 'x\n')
    rmSync(join(dir, 'out'), { recursive: true }); put('out', 'x\n')
  },
  'a merge in progress with conflicts': ({ dir, sh, put }) => {
    sh('checkout', '-qb', 'other'); put('a.txt', 'theirs\n'); put('in/f1.txt', 'theirs\n'); sh('rm', '-q', 'in/f4.txt'); put('theirs.txt', 'x\n'); sh('add', '-A'); sh('commit', '-qm', 'theirs')
    sh('checkout', '-q', '-'); put('a.txt', 'ours\n'); put('in/f4.txt', 'ours\n'); sh('commit', '-qam', 'ours')
    assert.notEqual(spawnSync('git', ['merge', 'other'], { cwd: dir }).status, 0)
    assert.match(sh('status', '--short'), /UU a\.txt/)
  },
  'a worktree': ({ dir, sh }) => {
    const tree = join(dir, 'ignored', 'tree'); sh('worktree', 'add', '-q', tree)
    writeFileSync(join(tree, 'a.txt'), 'in the worktree\n'); writeFileSync(join(tree, 'n.txt'), 'x\n')
    execFileSync('git', ['add', 'a.txt'], { cwd: tree })
    return tree
  },
  'a submodule with a new commit and changes, and a repository inside': ({ dir, sh, put }) => {
    const src = repo().dir
    sh('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', src, 'sub'); sh('commit', '-qm', 'sub')
    const inSub = (...a: string[]) => execFileSync('git', a, { cwd: join(dir, 'sub') })
    put('sub/a.txt', 'two\n'); inSub('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'two'); put('sub/a.txt', 'three\n')
    sh('clone', '-q', src, 'inside')
    rmSync(src, { recursive: true })
  },
  'a sparse checkout': ({ sh, put }) => { sh('sparse-checkout', 'set', 'in'); put('in/f1.txt', 'two\n'); put('in/n.txt', 'x\n'); put('out/f1.txt', 'outside\n') },
  'a sparse checkout with a sparse index': ({ sh, put }) => { sh('sparse-checkout', 'set', '--cone', '--sparse-index', 'in'); put('in/f1.txt', 'two\n'); put('in/n.txt', 'x\n') },
  'a split index': ({ sh, put }) => { sh('config', 'core.splitIndex', 'true'); sh('update-index', '--split-index'); for (let i = 0; i < 6; i++) put(`in/f${i}.txt`, 'two\n'); sh('add', 'in/f1.txt'); put('n.txt', 'x\n') },
  'an untracked cache': ({ sh, put }) => { sh('update-index', '--force-untracked-cache'); sh('status'); put('n.txt', 'x\n'); put('in/f1.txt', 'two\n') },
  'assume-unchanged and skip-worktree': ({ dir, sh, put }) => {
    sh('update-index', '--assume-unchanged', 'a.txt', 'in/f1.txt', 'in/f5.txt'); sh('update-index', '--skip-worktree', 'in/f2.txt', 'in/f3.txt', 'in/f5.txt')
    for (const f of ['a.txt', 'in/f2.txt', 'in/f5.txt']) put(f, 'local\n')
    unlinkSync(join(dir, 'in/f1.txt')); unlinkSync(join(dir, 'in/f3.txt'))
  },
  'staged and marked': ({ sh, put }) => { put('a.txt', 'staged\n'); sh('add', 'a.txt'); sh('update-index', '--assume-unchanged', 'a.txt'); put('a.txt', 'local\n') },
}

for (const [name, change] of Object.entries(cases)) {
  test(`same tree as reading everything: ${name}`, async () => {
    const r = project()
    const dir = change(r) || r.dir
    await sameAsPlain(dir, name)
    rmSync(r.dir, { recursive: true, force: true })
  })
}

test('same tree as reading everything: an fsmonitor', async (t) => {
  const { dir, sh, put } = project()
  sh('config', 'core.fsmonitor', 'true')
  if (spawnSync('git', ['fsmonitor--daemon', 'start'], { cwd: dir }).status !== 0) { rmSync(dir, { recursive: true, force: true }); t.skip('this git has none'); return }
  try {
    sh('status'); put('in/f1.txt', 'two\n'); put('n.txt', 'x\n'); sh('add', 'n.txt'); put('n.txt', 'y\n'); unlinkSync(join(dir, 'gone.txt'))
    assert.match(sh('ls-files', '-f', 'a.txt', 'in'), /^h /m, 'git uses the monitor')
    await sameAsPlain(dir, 'fsmonitor')
  } finally {
    spawnSync('git', ['fsmonitor--daemon', 'stop'], { cwd: dir })
    rmSync(dir, { recursive: true, force: true })
  }
})

test('same tree as reading everything: no index, a broken index, no commit yet', async () => {
  const { dir, sh: git, put } = project()
  git('config', 'core.splitIndex', 'true') // git would leave a shared part next to an index it builds from nothing
  put('in/f1.txt', 'two\n')
  writeFileSync(join(dir, '.git', 'index'), 'not an index')
  await sameAsPlain(dir, 'broken', false)
  unlinkSync(join(dir, '.git', 'index'))
  await sameAsPlain(dir, 'none', false)
  rmSync(dir, { recursive: true, force: true })
  const fresh = mkdtempSync(join(tmpdir(), 'baton-snap-'))
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: fresh })
  sh('init', '-q'); writeFileSync(join(fresh, '.gitignore'), '*.ignored\n'); writeFileSync(join(fresh, 'x.ignored'), 'x\n'); sh('add', '-fA'); writeFileSync(join(fresh, 'a.txt'), 'a\n')
  await sameAsPlain(fresh, 'no commit', false)
  rmSync(fresh, { recursive: true, force: true })
})

test('a change of the same length, in the second the index was written, is seen', async () => {
  const { dir, sh, put } = project()
  put('a.txt', 'aaa\n'); sh('commit', '-qam', 'aaa')
  const second = new Date(1_700_000_000_000)
  utimesSync(join(dir, 'a.txt'), second, second); sh('update-index', '-q', '--refresh')
  put('a.txt', 'bbb\n')
  // Same inode, size and time; only the index's own time tells git to look again. ctime can't be set, so it is left out.
  sh('config', 'core.trustctime', 'false')
  for (const f of ['a.txt', '.git/index']) utimesSync(join(dir, f), second, second)
  await sameAsPlain(dir, 'same second')
  rmSync(dir, { recursive: true, force: true })
})

test('a git command holding the index neither stops the snapshot nor is stopped by it', async () => {
  const { dir, put } = project()
  put('in/f1.txt', 'two\n')
  put('.git/index.lock', '')
  await sameAsPlain(dir, 'locked')
  assert.equal(existsSync(join(dir, '.git', 'index.lock')), true)
  rmSync(dir, { recursive: true, force: true })
})

test('same tree as reading everything, after random changes', async () => {
  let seed = 7
  const pick = (n: number) => Math.floor((seed = (seed * 48271) % 2147483647) / 2147483647 * n)
  const { dir, sh, put } = project()
  const git = (...a: string[]) => spawnSync('git', a, { cwd: dir })
  const files = ['a.txt', 'gone.txt', 'kept.ignored', 'in/f0.txt', 'in/f1.txt', 'out/f0.txt', 'n.txt', 'n.ignored', 'deep/er/n.txt']
  const ops: ((f: string) => void)[] = [
    (f) => put(f, `${pick(3)}\n`), (f) => put(f, `${pick(3)}\n`), (f) => rmSync(join(dir, f), { force: true }),
    (f) => git('add', '-f', f), (f) => git('add', '-A'), (f) => git('rm', '-q', '--cached', f), (f) => git('reset', '-q', '--', f),
    (f) => git('update-index', '--assume-unchanged', f), (f) => git('update-index', '--skip-worktree', f),
    (f) => git('update-index', '--no-skip-worktree', '--no-assume-unchanged', f), () => git('commit', '-qm', 'c'), () => git('stash', '-q'),
  ]
  for (let round = 0; round < 40; round++) {
    const did: string[] = []
    for (let i = 0; i < 6; i++) { const o = pick(ops.length); const f = files[pick(files.length)]; ops[o](f); did.push(`${o} ${f}`) }
    await sameAsPlain(dir, `round ${round}: ${did.join(', ')}`)
  }
  sh('status')
  rmSync(dir, { recursive: true, force: true })
})

test('old snapshots go, by their own date, and only those baton made', async () => {
  const { dir, io, sh } = repo()
  const now = Date.now()
  const day = 86_400_000
  const commit = (text: string, days: number) => execFileSync('git', ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', text], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: `${Math.floor((now - days * day) / 1000)} +0000` } }).trim()
  const kept = { root: dir, head: sh('rev-parse', 'HEAD').trim() }
  const refs: Record<string, string> = {
    'refs/baton/old': commit('baton snapshot old', 14.1), 'refs/baton/older': commit('baton snapshot older', 400),
    'refs/baton/young': commit('baton snapshot young', 13.9), 'refs/baton/mine': commit('my own', 400),
    'refs/baton/other': commit('baton snapshot old', 400), 'refs/heads/old': commit('baton snapshot old', 400), 'refs/batons/old': commit('baton snapshot old', 400),
  }
  for (const [ref, c] of Object.entries(refs)) sh('update-ref', ref, c)
  sh('symbolic-ref', 'refs/baton/link', 'refs/baton/young')
  const all = () => sh('for-each-ref', '--format=%(refname)').trim().split('\n')
  const before = all()
  await dropOld(io, now)
  assert.deepEqual(before.filter((r) => !all().includes(r)), ['refs/baton/old', 'refs/baton/older'])
  await dropOld(io, now)

  const snapOf = (task: string, days?: number) => ({ ...kept, commit: refs[`refs/baton/${task}`], ref: `refs/baton/${task}`, ...(days === undefined ? {} : { takenAt: now - days * day }) })
  assert.equal(await isDropped(io, snapOf('old', 14.1), now), true)
  assert.equal(await isDropped(io, snapOf('old'), now), true, 'a record without a date')
  assert.equal(await isDropped(io, snapOf('young', 13.9), now), false)
  assert.equal(await isDropped(io, snapOf('mine', 400), now), false, 'old, but still there')
  assert.equal(await isDropped(io, snapOf('nowhere', 3), now), false, 'baton deletes none this young')
  rmSync(dir, { recursive: true, force: true })
})

for (const mark of ['--skip-worktree', '--assume-unchanged']) {
  test(`from a subfolder, a file marked ${mark} elsewhere is in the snapshot, the diff and the revert`, async () => {
    const { dir, sh, put } = project()
    sh('update-index', mark, 'a.txt')
    put('a.txt', 'the person\'s edit\n')
    await sameAsPlain(join(dir, 'in'), mark)
    const io = ioIn(join(dir, 'in'))
    const snap = await take(io, 'marked')
    assert.equal(sh('show', `${snap.commit}:a.txt`), 'the person\'s edit\n')
    put('a.txt', 'changed by axon\n')
    assert.match((await diffSince(io, snap)).patch, /-the person's edit\n\+changed by axon/)
    await revert(io, snap)
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'the person\'s edit\n')
    put('a.txt', 'one\n') // as in HEAD, so only axon changes it
    const clean = await take(io, 'clean')
    put('a.txt', 'changed by axon\n')
    await revert(io, clean)
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\n')
    rmSync(dir, { recursive: true, force: true })
  })
}

test('revert undoes a rename', async () => {
  const { dir, io, put } = project()
  put('b.txt', 'a file long enough to be seen as renamed\n')
  const snap = await take(io, 'rename')
  renameSync(join(dir, 'b.txt'), join(dir, 'z.txt'))
  assert.deepEqual((await diffSince(io, snap)).added, ['z.txt'])
  await revert(io, snap)
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'a file long enough to be seen as renamed\n')
  assert.equal(existsSync(join(dir, 'z.txt')), false)
  rmSync(dir, { recursive: true, force: true })
})

test('from a subfolder with diff.relative on, the diff and the revert cover the whole repository', async () => {
  const { dir, sh, put } = project()
  sh('config', 'diff.relative', 'true')
  const io = ioIn(join(dir, 'in'))
  const snap = await take(io, 'relative')
  put('a.txt', 'two\n'); put('n.txt', 'x\n'); put('in/n.txt', 'x\n')
  const d = await diffSince(io, snap)
  assert.deepEqual(d.added.sort(), ['in/n.txt', 'n.txt'])
  assert.match(d.patch, /a\/a\.txt/)
  assert.match(d.stat, /3 files changed/)
  await revert(io, snap)
  assert.deepEqual([readFileSync(join(dir, 'a.txt'), 'utf8'), existsSync(join(dir, 'n.txt')), existsSync(join(dir, 'in/n.txt'))], ['one\n', false, false])
  rmSync(dir, { recursive: true, force: true })
})

test('revert restores files whose names git could read as a pattern', async () => {
  const { dir, sh, put } = project()
  const names = ['_app.txt', '!x.txt', '(group)/page.txt', '[id].txt']
  for (const n of names) put(n, 'one\n')
  sh('add', '-A'); sh('commit', '-qm', 'names')
  const io = ioIn(join(dir, 'in'))
  const snap = await take(io, 'names')
  for (const n of names) put(n, 'changed by axon\n')
  await revert(io, snap)
  for (const n of names) assert.equal(readFileSync(join(dir, n), 'utf8'), 'one\n', n)
  rmSync(dir, { recursive: true, force: true })
})

test('the person\'s own diff settings stay out of the patch and can\'t break the diff or the revert', async () => {
  const { dir, io, sh, put } = project()
  const snap = await take(io, 'settings')
  put('a.txt', 'two\n')
  const plain = await diffSince(io, snap)
  assert.match(plain.patch, /-one\n\+two/)
  for (const [key, value] of [['color.ui', 'always'], ['diff.external', 'false'], ['diff.broken.textconv', 'false']] as const) {
    sh('config', key, value)
    if (key.endsWith('textconv')) put('.git/info/attributes', '*.txt diff=broken\n')
    assert.deepEqual(await diffSince(io, snap), plain, key)
  }
  await revert(io, snap)
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\n')
  rmSync(dir, { recursive: true, force: true })
})
