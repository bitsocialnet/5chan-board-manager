import fs from 'node:fs'
import path from 'node:path'
import type { LogEntry } from '@pkcprotocol/pkc-logger'
import { LOG_FILE_PREFIX, LOG_FILE_SUFFIX, LOG_FILE_CAPACITY, LOG_FILE_MAX_BYTES, LOG_TOTAL_MAX_BYTES } from './defaults.js'

export interface LogFile {
  run: string
  part: number
  filename: string
}

// Only files named by this daemon are eligible for retention. Older text
// runs can still be read and count towards the same retention budget.
const pattern = /^(5chan_daemon_\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z)(?:\.log|(?:\.(\d+))?\.jsonl)$/

export function compareFiles(a: LogFile, b: LogFile): number {
  return a.run.localeCompare(b.run) || a.part - b.part
}

export function listLogFiles(dir: string): LogFile[] {
  const files: LogFile[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const match = pattern.exec(entry.name)
    if (entry.isFile() && match) {
      files.push({ run: match[1]!, part: Number(match[2] ?? 0), filename: path.join(dir, entry.name) })
    }
  }
  return files.sort(compareFiles)
}

interface Limits {
  fileBytes?: number
  totalBytes?: number
  runs?: number
}

// The daemon has one writer. Count encoded bytes as entries are written,
// not the amount an asynchronous stream has managed to flush so far.
export function createLogWriter(dir: string, limits: Limits = {}) {
  const { fileBytes = LOG_FILE_MAX_BYTES, totalBytes = LOG_TOTAL_MAX_BYTES, runs = LOG_FILE_CAPACITY } = limits
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const prior = listLogFiles(dir).map(file => ({ ...file, size: fs.statSync(file.filename).size }))
  let total = prior.reduce((sum, file) => sum + file.size, 0)
  let part = 0
  let size = 0
  let seq = 0
  let clock = Date.now()
  let run: string
  let filename: string
  let fd: number
  // A second start in the same millisecond must never append to an old run.
  for (;;) {
    run = LOG_FILE_PREFIX + new Date(clock++).toISOString().replaceAll(':', '-')
    filename = path.join(dir, run + LOG_FILE_SUFFIX)
    if (prior.some(file => file.run === run)) continue
    try {
      fd = fs.openSync(filename, 'wx', 0o600)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  const oldRuns = new Set(prior.map(file => file.run))
  function prune(): void {
    while (prior.length && (total > totalBytes || oldRuns.size >= runs)) {
      const oldest = prior[0]!
      fs.rmSync(oldest.filename, { force: true })
      prior.shift()
      total -= oldest.size
      if (prior[0]?.run !== oldest.run) oldRuns.delete(oldest.run)
    }
  }
  try { prune() } catch (err) { fs.closeSync(fd); throw err }

  return {
    get logFilePath(): string { return filename },
    write(entry: Omit<LogEntry, 'seq'>): void {
      if (fd < 0) return
      const record = JSON.stringify({ seq: ++seq, ...entry }) + '\n'
      const bytes = Buffer.byteLength(record)
      // Never split an entry. An oversized line occupies a part of its own.
      if (size > 0 && size + bytes > fileBytes) {
        let next: string
        let nextFd: number
        let nextPart = part
        // A file or symlink may have appeared since the run began. Reserve
        // the next available part exclusively, just as for the first part.
        for (;;) {
          next = path.join(dir, run + '.' + (++nextPart) + LOG_FILE_SUFFIX)
          try {
            nextFd = fs.openSync(next, 'wx', 0o600)
            break
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          }
        }
        const oldFd = fd
        fd = nextFd
        prior.push({ run, part, filename, size })
        filename = next
        part = nextPart
        size = 0
        fs.closeSync(oldFd)
      }
      fs.appendFileSync(fd, record)
      size += bytes
      total += bytes
      if (total > totalBytes) prune()
    },
    close(): void {
      if (fd < 0) return
      const open = fd
      fd = -1
      fs.closeSync(open)
    },
  }
}
