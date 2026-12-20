// The working tree as a git commit, untracked files included (`git stash create` leaves them out), built in a
// throwaway index so the person's own index is never touched. Pure: the caller passes the I/O.

export type Run = (argv: string[], opts?: { env?: Record<string, string> }) => Promise<{ exitCode: number; stdout: string; stderr: string; truncated?: boolean }>
export type Io = { git: Run; remove: (absPath: string) => Promise<void> }

export type Snapshot = { root: string; commit: string; head: string | null; ref: string }

async function raw(io: Io, args: string[], env?: Record<string, string>): Promise<{ out: string; truncated: boolean }> {
  const r = await io.git(args, env ? { env } : undefined)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed (exit ${r.exitCode}): ${r.stderr.trim()}`)
  return { out: r.stdout, truncated: !!r.truncated }
}

const ok = async (io: Io, args: string[], env?: Record<string, string>) => (await raw(io, args, env)).out.trim()

/** NUL-separated paths, untrimmed: a file name may start or end with a space. */
const paths = async (io: Io, args: string[]) => (await raw(io, [...args, '-z'])).out.split('\0').filter(Boolean)

/** The repository's top folder, or null outside git. */
export async function repoRoot(io: Io): Promise<string | null> {
  const r = await io.git(['rev-parse', '--show-toplevel'])
  return r.exitCode === 0 ? r.stdout.trim() : null
}

async function head(io: Io): Promise<string | null> {
  const r = await io.git(['rev-parse', '--verify', '-q', 'HEAD'])
  return r.exitCode === 0 ? r.stdout.trim() : null
}

/** The tree of the working tree as it is now, untracked files included, ignored files left out. */
async function worktreeTree(io: Io, tag: string): Promise<string> {
  const index = await ok(io, ['rev-parse', '--path-format=absolute', '--git-path', `baton-index-${tag}`])
  const env = { GIT_INDEX_FILE: index }
  try {
    const h = await head(io)
    if (h) await ok(io, ['read-tree', h], env)
    await ok(io, ['add', '-A', '--', ':/'], env)
    return await ok(io, ['write-tree'], env)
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
  const commit = await ok(io, ['commit-tree', tree, ...(h ? ['-p', h] : []), '-m', `baton snapshot ${task}`])
  const ref = `refs/baton/${task}`
  await ok(io, ['update-ref', ref, commit])
  return { root, commit, head: h, ref }
}

export type Diff = { stat: string; patch: string; added: string[]; truncated: boolean }

/** What changed since the snapshot, as a patch and a stat. */
export async function diffSince(io: Io, snap: Snapshot): Promise<Diff> {
  const now = await worktreeTree(io, `${snap.ref.split('/').pop()}-now`)
  const { out, truncated } = await raw(io, ['diff', '--binary', snap.commit, now])
  const patch = out.trimEnd()
  const stat = patch ? await ok(io, ['diff', '--stat', snap.commit, now]) : ''
  const added = await paths(io, ['diff', '--name-only', '--diff-filter=A', snap.commit, now])
  return { stat, patch: patch ? `${patch}\n` : '', added, truncated }
}

/**
 * Puts the working tree back as the snapshot holds it: changed and deleted files restored, added files removed.
 * Refuses when HEAD moved (Pi committed), since files alone can't undo a commit.
 */
export async function revert(io: Io, snap: Snapshot): Promise<{ restored: number; removed: string[] }> {
  const h = await head(io)
  if (h !== snap.head) throw new Error(`HEAD moved from ${snap.head ?? 'none'} to ${h ?? 'none'} during the handoff; reset it yourself, then revert`)
  const d = await diffSince(io, snap)
  for (const rel of d.added) await io.remove(`${snap.root}/${rel}`)
  // Folders the removed files leave empty go too; a folder that still holds anything refuses the remove.
  const dirs = new Set(d.added.flatMap((rel) => rel.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))))
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) await io.remove(`${snap.root}/${dir}`).catch(() => {})
  const changed = await paths(io, ['diff', '--name-only', snap.commit, await worktreeTree(io, 'revert')])
  if (changed.length) await ok(io, ['restore', `--source=${snap.commit}`, '--worktree', '--', ...changed.map((p) => `:/${p}`)])
  return { restored: changed.length, removed: d.added }
}
