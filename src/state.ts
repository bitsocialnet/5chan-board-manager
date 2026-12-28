import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, openSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import lockfile from '@pkcprotocol/proper-lock-file'
import type { BoardManagerState, FileLock } from './types.js'

const DEFAULT_STATE: BoardManagerState = {
  signers: {},
  archivedThreads: {},
}

export function loadState(path: string): BoardManagerState {
  try {
    const data = readFileSync(path, 'utf-8')
    const parsed = JSON.parse(data) as Partial<BoardManagerState>
    const state: BoardManagerState = {
      signers: parsed.signers ?? {},
      archivedThreads: parsed.archivedThreads ?? {},
    }
    if (typeof parsed.holdArchivingUntilUpdatedAt === 'number') {
      state.holdArchivingUntilUpdatedAt = parsed.holdArchivingUntilUpdatedAt
    }
    return state
  } catch {
    return structuredClone(DEFAULT_STATE)
  }
}

/**
 * Atomically write the state file. Its directory must exist (acquireLock creates it): a board
 * directory that is gone was removed with `5chan board remove`, and recreating it with only
 * state.json would leave a board directory without config.json, which fails every config load.
 */
export function saveState(path: string, state: BoardManagerState, lock?: FileLock): void {
  if (lock && !lock.isCurrent()) return
  // A concurrent remove/re-add unlinks the staged file. Never rename a
  // replacement manager's temp file if it starts in that same window.
  const tmpPath = lock ? path + '.' + randomUUID() + '.tmp' : path + '.tmp'
  try {
    writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
    if (lock && !lock.isCurrent()) {
      unlinkSync(tmpPath)
      return
    }
    renameSync(tmpPath, path)
  } catch (err) {
    try { unlinkSync(tmpPath) } catch {}
    throw err
  }
}

export async function acquireLock(statePath: string): Promise<FileLock> {
  const lockPath = statePath + '.lock'
  mkdirSync(dirname(lockPath), { recursive: true })

  // Migrate legacy file-format locks left over from the prior PID-based scheme.
  // proper-lockfile uses an mkdir-based directory at the lockfile path; if a
  // regular file is sitting there it would EEXIST. The legacy lock can't be
  // honoured anyway — its owner check (pid+hostname) self-collided after Docker
  // restart, which is the bug we're replacing.
  try {
    if (statSync(lockPath).isFile()) unlinkSync(lockPath)
  } catch { /* not present — fine */ }

  // Keep the original directory open so the filesystem cannot reuse its
  // inode for a replacement. A path existence check alone misses a rapid
  // remove followed by an add of the same public key.
  let descriptor: number | undefined
  function isCurrent(): boolean {
    if (descriptor === undefined) return false
    const held = fstatSync(descriptor, { bigint: true })
    const current = statSync(lockPath, { bigint: true, throwIfNoEntry: false })
    return held.dev === current?.dev && held.ino === current.ino
  }

  const release = await lockfile.lock(statePath, {
    lockfilePath: lockPath,
    onCompromised: (error) => {
      // Removing a board also deletes its lock. Keep failing loudly for
      // genuine lease failures on a directory that is still ours.
      if (isCurrent()) throw error
    },
    realpath: false,             // statePath may not yet exist on first run
    stale: 30_000,               // 30s — well above the 10s update interval
    update: 10_000,              // refresh mtime every 10s as liveness signal
    retries: { retries: 0 },     // fail fast — caller decides whether to retry
  })

  try {
    descriptor = openSync(lockPath, 'r')
  } catch (error) {
    await release().catch(() => {})
    throw error
  }
  return {
    lockPath,
    isCurrent,
    release: async () => {
      if (descriptor === undefined) return
      // Keep the original inode pinned until the library has checked the
      // directory identity and finished releasing its lease.
      const held = descriptor
      descriptor = undefined
      try { await release() } catch { /* already released or compromised — ignore */ }
      finally { closeSync(held) }
    },
  }
}
