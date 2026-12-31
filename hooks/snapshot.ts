// The working tree as a git commit, untracked files included (`git stash create` leaves them out), built in a
// throwaway index so the person's own index is never touched. Pure: the caller passes the I/O.

export type Run = (argv: string[], opts?: { env?: Record<string, string>; stdin?: string }) => Promise<{ exitCode: number; stdout: string; stderr: string; truncated?: boolean }>
export type Io = {
  git: Run
  remove: (absPath: string) => Promise<void>
  /** Keeps the modification time: git reads a file again when it changed at or after its index's time. */
  copy: (from: string, to: string) => Promise<void>
}

/** `takenAt` (ms) is missing in records older than 0.2.10. */
export type Snapshot = { root: string; commit: string; head: string | null; ref: string; takenAt?: number }

export const KEEP_DAYS = 14
const KEEP_MS = KEEP_DAYS * 24 * 60 * 60_000
const REFS = 'refs/baton/'
const message = (task: string) => `baton snapshot ${task}`

type Opts = { env?: Record<string, string>; stdin?: string }

async function raw(io: Io, args: string[], opts?: Opts): Promise<{ out: string; truncated: boolean }> {
  const r = await io.git(args, opts)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed (exit ${r.exitCode}): ${r.stderr.trim()}`)
  return { out: r.stdout, truncated: !!r.truncated }
}

const ok = async (io: Io, args: string[], opts?: Opts) => (await raw(io, args, opts)).out.trim()

/** NUL-separated paths, untrimmed: a file name may start or end with a space. */
const paths = async (io: Io, args: string[]) => (await raw(io, [...args, '-z'])).out.split('\0').filter(Boolean)

/** The repository's top folder, or null outside git. */
async function repoRoot(io: Io): Promise<string | null> {
  const r = await io.git(['rev-parse', '--show-toplevel'])
  return r.exitCode === 0 ? r.stdout.trim() : null
}

async function head(io: Io): Promise<string | null> {
  const r = await io.git(['rev-parse', '--verify', '-q', 'HEAD'])
  return r.exitCode === 0 ? r.stdout.trim() : null
}

// Off, so a throwaway index is one whole file and git writes no shared part next to it.
const WHOLE = ['-c', 'core.splitIndex=false']

/**
 * Fills the throwaway index with HEAD's files. Starting from a copy of the person's index keeps what git knows about
 * each unchanged file, so `git add` reads only the others; what they staged is set back to HEAD in the copy.
 */
async function fillIndex(io: Io, name: string, index: string, h: string): Promise<void> {
  const env = { GIT_INDEX_FILE: index }
  try {
    await io.copy(`${index.slice(0, -name.length)}index`, index)
    await ok(io, [...WHOLE, 'read-tree', '--reset', '-i', h], { env })
    // Files marked assume-unchanged or skip-worktree would hide their changes from `git add`.
    const { out, truncated } = await raw(io, ['ls-files', '-v', '-z', '--', ':/'], { env })
    if (truncated) throw new Error('too many files to look for marks')
    const marked = out.split('\0').filter((l) => l && !l.startsWith('H ')).map((l) => `${l.slice(2)}\0`).join('')
    if (marked) for (const mark of ['--no-assume-unchanged', '--no-skip-worktree']) await ok(io, [...WHOLE, 'update-index', mark, '-z', '--stdin'], { env, stdin: marked })
  } catch {
    // No index, or one git can't use: HEAD alone gives the same tree, and git reads every file.
    await io.remove(index).catch(() => {})
    await ok(io, [...WHOLE, 'read-tree', h], { env })
  }
}

/** The tree of the working tree as it is now, untracked files included, ignored files left out. */
async function worktreeTree(io: Io, tag: string): Promise<string> {
  const name = `baton-index-${tag}`
  const index = await ok(io, ['rev-parse', '--path-format=absolute', '--git-path', name])
  const env = { GIT_INDEX_FILE: index }
  try {
    const h = await head(io)
    if (h) await fillIndex(io, name, index, h)
    await ok(io, [...WHOLE, 'add', '-A', '--', ':/'], { env })
    return await ok(io, [...WHOLE, 'write-tree'], { env })
  } finally {
    await io.remove(index).catch(() => {})
  }
}

/** Takes the snapshot and keeps it under refs/baton/<task>, so gc never drops it. */
export async function take(io: Io, task: string): Promise<Snapshot> {
  const root = await repoRoot(io)
  if (!root) throw new Error('not a git repository')
  const h = await head(io)
  const tree = await worktreeTree(io, task)
  const commit = await ok(io, ['commit-tree', tree, ...(h ? ['-p', h] : []), '-m', message(task)])
  const ref = `${REFS}${task}`
  await ok(io, ['update-ref', ref, commit])
  return { root, commit, head: h, ref, takenAt: Date.now() }
}

/** Deletes the refs of baton's own snapshots older than KEEP_DAYS, by the snapshot's date; git frees the space in its own time. */
export async function dropOld(io: Io, now = Date.now()): Promise<void> {
  const list = await ok(io, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)%00%(committerdate:unix)%00%(contents)%00', REFS])
  const fields = list.split('\0')
  const old: string[] = []
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const [ref = '', commit, symref, seconds, text] = fields.slice(i, i + 5).map((f) => f.trim())
    const own = !symref && text === message(ref.slice(REFS.length))
    if (own && seconds && Number(seconds) * 1000 < now - KEEP_MS) old.push(`delete ${ref} ${commit}\n`)
  }
  if (old.length) await ok(io, ['update-ref', '--no-deref', '--stdin'], { stdin: old.join('') })
}

/** Whether dropOld deleted this snapshot. Its commit can outlast the ref for a while, so the ref decides. */
export async function isDropped(io: Io, snap: Snapshot, now = Date.now()): Promise<boolean> {
  if (snap.takenAt !== undefined && snap.takenAt >= now - KEEP_MS) return false
  return (await io.git(['show-ref', '--verify', '-q', snap.ref])).exitCode === 1
}

// The whole repository as plain text, whatever folder the handoff runs in and the person's own diff settings say.
const DIFF = ['diff', '--no-relative', '--no-ext-diff', '--no-textconv', '--no-color']

type Diff = { stat: string; patch: string; added: string[]; truncated: boolean }

/** What changed since the snapshot, as a patch and a stat. */
export async function diffSince(io: Io, snap: Snapshot): Promise<Diff> {
  const now = await worktreeTree(io, `${snap.ref.split('/').pop()}-now`)
  const { out, truncated } = await raw(io, [...DIFF, '--binary', snap.commit, now])
  const patch = out.trimEnd()
  const stat = patch ? await ok(io, [...DIFF, '--stat', snap.commit, now]) : ''
  const added = await paths(io, [...DIFF, '--no-renames', '--name-only', '--diff-filter=A', snap.commit, now])
  return { stat, patch: patch ? `${patch}\n` : '', added, truncated }
}

/**
 * Puts the working tree back as the snapshot holds it: changed and deleted files restored, added files removed.
 * Refuses when HEAD moved (axon committed), since files alone can't undo a commit.
 */
export async function revert(io: Io, snap: Snapshot): Promise<{ restored: number; removed: string[] }> {
  const h = await head(io)
  if (h !== snap.head) throw new Error(`HEAD moved from ${snap.head ?? 'none'} to ${h ?? 'none'} during the handoff; reset it yourself, then revert`)
  const d = await diffSince(io, snap)
  for (const rel of d.added) await io.remove(`${snap.root}/${rel}`)
  // Folders the removed files leave empty go too; a folder that still holds anything refuses the remove.
  const dirs = new Set(d.added.flatMap((rel) => rel.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))))
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) await io.remove(`${snap.root}/${dir}`).catch(() => {})
  const changed = await paths(io, [...DIFF, '--no-renames', '--name-only', snap.commit, await worktreeTree(io, 'revert')])
  if (changed.length) await ok(io, ['restore', `--source=${snap.commit}`, '--worktree', '--ignore-skip-worktree-bits', '--', ...changed.map((p) => `:(top,literal)${p}`)])
  return { restored: changed.length, removed: d.added }
}
