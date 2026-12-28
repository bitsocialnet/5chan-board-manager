import { Flags, Command } from '@oclif/core'
import fs from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { LOG_PATH } from '../defaults.js'
import { parseTimestamp } from '../log-parser.js'
import { compareFiles, listLogFiles, type LogFile } from '../log-files.js'
import { formatLogLines, levels, type LogOptions } from '../daemon-log-format.js'

async function print(line: string): Promise<void> {
  if (!process.stdout.write(line + '\n')) await once(process.stdout, 'drain')
}

// Return only complete records in follow mode. Advance by the bytes actually
// consumed so a concurrent write or partial UTF-8 character is read next time.
function readPart(file: LogFile, offset: number, follow: boolean): Buffer {
  const descriptor = fs.openSync(file.filename, 'r')
  try {
    const size = fs.fstatSync(descriptor).size
    const data = Buffer.allocUnsafe(Math.max(0, size - offset))
    let used = 0
    while (used < data.length) {
      const bytes = fs.readSync(descriptor, data, used, data.length - used, offset + used)
      if (!bytes) break
      used += bytes
    }
    const read = data.subarray(0, used)
    return follow ? read.subarray(0, read.lastIndexOf(10) + 1) : read
  } finally { fs.closeSync(descriptor) }
}

export default class Logs extends Command {
  static override description = 'Read the latest 5chan daemon run, including rotated files. Use --follow to stream new entries.'

  static override flags = {
    follow: Flags.boolean({ char: 'f', description: 'Follow new entries across rotation and restarts' }),
    tail: Flags.string({ char: 'n', description: 'Show the last N matching entries or "all"', default: 'all' }),
    since: Flags.string({ description: 'Include entries since an ISO timestamp or relative time such as 30s, 5m, 2h or 1d' }),
    until: Flags.string({ description: 'Include entries up to an ISO timestamp or relative time' }),
    level: Flags.string({ options: levels, description: 'Show only entries at this level' }),
    json: Flags.boolean({ description: 'Print one JSON object per line' }),
    color: Flags.boolean({ allowNo: true, description: 'Color human-readable output (automatic on terminals)' }),
    logPath: Flags.directory({ description: 'Specify the directory containing log files' }),
    stdout: Flags.boolean({ description: 'Only standard output', exclusive: ['stderr'] }),
    stderr: Flags.boolean({ description: 'Only standard error and logger entries', exclusive: ['stdout'] }),
  }

  static override examples = [
    '5chan logs',
    '5chan logs -f --level error',
    '5chan logs -n 50 --json',
    '5chan logs --since 5m --no-color',
    '5chan logs --since 2026-01-02T13:23:37Z --until 2026-01-02T14:00:00Z',
    '5chan logs --stdout -f',
  ]

  async run(): Promise<void> {
    const { flags } = await this.parse(Logs)
    const dir = flags.logPath ?? LOG_PATH
    const options: LogOptions = {
      level: flags.level,
      json: flags.json,
      color: flags.color ?? Boolean(process.stdout.isTTY && !process.env.NO_COLOR),
      stream: flags.stdout ? 'stdout' : flags.stderr ? 'stderr' : undefined,
    }
    try {
      if (flags.since !== undefined) options.since = parseTimestamp(flags.since).getTime()
      if (flags.until !== undefined) options.until = parseTimestamp(flags.until).getTime()
    } catch (error) {
      this.error(error instanceof Error ? error.message : String(error))
    }
    const limit = flags.tail === 'all' ? undefined : Number(flags.tail)
    if (limit !== undefined && (!/^\d+$/.test(flags.tail) || !Number.isSafeInteger(limit))) {
      this.error('Invalid --tail value. Use a non-negative integer or "all".')
    }

    let files: LogFile[]
    try { files = listLogFiles(dir) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') this.error('Log directory does not exist: ' + dir)
      throw error
    }
    const latest = files.at(-1)
    if (!latest) this.error('No log files found in ' + dir + '\nHave you started the daemon yet?')
    files = files.filter(file => file.run === latest.run)

    let initial = true
    let current: LogFile | undefined
    let offset = 0
    const tail: string[] = []
    let matches = 0
    for (;;) {
      for (const file of files) {
        if (current && compareFiles(file, current) < 0) continue
        if (current?.filename !== file.filename) {
          if (!initial) process.stderr.write('--- switched to new log file: ' + path.basename(file.filename) + ' ---\n')
          current = file
          offset = 0
        }
        let bytes: Buffer
        try {
          bytes = readPart(file, offset, flags.follow)
        } catch (error) {
          // Retention can delete a part after readdir and before open.
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        offset += bytes.length
        const legacy = file.filename.endsWith('.log')
        for (const line of formatLogLines(bytes.toString('utf8'), legacy, options)) {
          if (initial && limit !== undefined) {
            if (limit > 0) tail[matches++ % limit] = line
          } else await print(line)
        }
      }
      if (initial) {
        for (let i = 0; i < tail.length; i++) await print(tail[(matches + i) % tail.length]!)
        tail.length = 0
        initial = false
      }
      if (!flags.follow) return
      // A single polling loop drains every intermediate part in order.
      await sleep(300)
      files = listLogFiles(dir)
    }
  }
}
