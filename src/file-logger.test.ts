import { describe, it, expect, afterEach, beforeAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createLogWriter, listLogFiles } from './log-files.js'
import { statSync, symlinkSync } from 'node:fs'

const dirs: string[] = []

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'file-logger-test-'))
  dirs.push(d)
  return d
}

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs.length = 0
})

describe('rotated daemon logs', () => {
  const entry = { time: 123, level: 'log', namespace: 'test', tags: {}, msg: '文'.repeat(10) } as const

  it('creates private files and rotates by byte size without splitting records', () => {
    const dir = join(tmp(), 'nested', 'log')
    const log = createLogWriter(dir, { fileBytes: 195 })
    for (let i = 0; i < 12; i++) log.write(entry)
    log.close()
    const files = listLogFiles(dir)
    expect(files.map(file => file.part)).toEqual(Array.from({ length: 12 }, (_, i) => i))
    expect(files[0]!.filename).toMatch(/Z\.jsonl$/)
    expect(files[1]!.filename).toMatch(/Z\.1\.jsonl$/)
    for (const [i, file] of files.entries()) {
      expect(statSync(file.filename).mode & 0o777).toBe(0o600)
      expect(JSON.parse(readFileSync(file.filename, 'utf8'))).toEqual({ ...entry, seq: i + 1 })
    }
  })

  it('moves past an occupied rotation path without writing through it or losing the entry', () => {
    const dir = tmp()
    const log = createLogWriter(dir, { fileBytes: 120 })
    const other = join(dir, 'keep')
    try {
      log.write(entry)
      writeFileSync(other, 'keep')
      symlinkSync(other, log.logFilePath.replace(/\.jsonl$/, '.1.jsonl'))
      log.write({ ...entry, msg: 'still here' })
    } finally { log.close() }
    const files = listLogFiles(dir)
    expect(files.map(f => f.part)).toEqual([0, 2])
    expect(JSON.parse(readFileSync(files[1]!.filename, 'utf8'))).toEqual({ ...entry, seq: 2, msg: 'still here' })
    expect(readFileSync(other, 'utf8')).toBe('keep')
  })

  it('keeps logging after a 20 MB part fills up', () => {
    const dir = tmp()
    const log = createLogWriter(dir)
    log.write({ ...entry, msg: 'x'.repeat(20_000_000) })
    log.write({ ...entry, msg: 'after rotation' })
    log.close()
    const files = listLogFiles(dir)
    expect(files).toHaveLength(2)
    expect(readFileSync(files[1]!.filename, 'utf8')).toContain('after rotation')
  })

  it('keeps five runs, pruning whole old runs including older text files', () => {
    const dir = tmp()
    for (let i = 0; i < 7; i++) {
      const prefix = '5chan_daemon_2001-04-24T10-0' + i + '-00.000Z'
      for (const suffix of i === 0 ? ['.log'] : ['.jsonl', '.1.jsonl']) writeFileSync(join(dir, prefix + suffix), 'x')
    }
    const log = createLogWriter(dir)
    log.close()
    const files = listLogFiles(dir)
    expect(new Set(files.map(f => f.run)).size).toBe(5)
    expect(files).toHaveLength(9)
    expect(files[0]!.run).toContain('10-03-00')
  })

  it('prunes whole parts by total size without deleting unrelated files or symlinks', () => {
    const dir = tmp()
    const unrelated = join(dir, '5chan_daemon_notes.log')
    const link = join(dir, '5chan_daemon_2001-04-24T10-00-00.000Z.log')
    writeFileSync(unrelated, 'keep')
    symlinkSync(unrelated, link)
    const log = createLogWriter(dir, { fileBytes: 120, totalBytes: 235 })
    for (let i = 0; i < 8; i++) log.write(entry)
    log.close()
    expect(listLogFiles(dir).map(f => f.part)).toEqual([6, 7])
    expect(readFileSync(link, 'utf8')).toBe('keep')
  })
})

describe('pipeDebugLogsToLogFile (subprocess)', () => {
  // The pipe globally hijacks process.stdout/stderr.write, so we run it in a
  // child process to avoid polluting the test runner. The subprocess imports
  // from the compiled dist/, which `prepare` builds on install.

  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const fileLoggerJs = join(projectRoot, 'dist', 'file-logger.js')

  beforeAll(() => {
    if (!existsSync(fileLoggerJs)) {
      const result = spawnSync('npm', ['run', 'build'], { cwd: projectRoot, encoding: 'utf-8' })
      if (result.status !== 0) {
        throw new Error(`Failed to build dist: ${result.stderr || result.stdout}`)
      }
    }
  }, 120_000)

  function runChildScript(script: string, logPath: string, extraEnv: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
    const prepared = script
      .replace('__FILE_LOGGER__', fileLoggerJs)
      .replace('__LOG_PATH__', logPath)
    const result = spawnSync('node', ['--input-type=module', '-e', prepared], {
      encoding: 'utf-8',
      env: { ...process.env, ...extraEnv },
      cwd: projectRoot,
    })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  }

  it('records stdout in JSONL and tees to terminal', async () => {
    const logPath = tmp()
    const script = `
      import { pipeDebugLogsToLogFile } from 'file://__FILE_LOGGER__'
      const { close } = await pipeDebugLogsToLogFile('__LOG_PATH__')
      process.stdout.write('hello stdout\\n')
      close()
    `
    const result = runChildScript(script, logPath)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('hello stdout')
    const files = readdirSync(logPath).filter(n => n.startsWith('5chan_daemon_'))
    expect(files.length).toBe(1)
    const content = readFileSync(join(logPath, files[0]!), 'utf-8')
    expect(JSON.parse(content)).toMatchObject({ seq: 1, level: 'log', namespace: 'stdout', msg: 'hello stdout' })
  })

  it('writes stderr to log file only (not to terminal)', async () => {
    const logPath = tmp()
    const script = `
      import { pipeDebugLogsToLogFile } from 'file://__FILE_LOGGER__'
      const { close } = await pipeDebugLogsToLogFile('__LOG_PATH__')
      process.stderr.write('hidden stderr\\n')
      close()
    `
    const result = runChildScript(script, logPath)
    expect(result.status).toBe(0)
    expect(result.stderr).not.toContain('hidden stderr')
    const files = readdirSync(logPath).filter(n => n.startsWith('5chan_daemon_'))
    const content = readFileSync(join(logPath, files[0]!), 'utf-8')
    expect(JSON.parse(content)).toMatchObject({ seq: 1, level: 'error', namespace: 'stderr', msg: 'hidden stderr' })
  })

  it('captures one structured logger entry with tags and no duplicate debug line', async () => {
    const logPath = tmp()
    const script = `
      import { pipeDebugLogsToLogFile } from 'file://__FILE_LOGGER__'
      import { daemonLogger } from './dist/daemon-logger.js'
      const { close } = await pipeDebugLogsToLogFile('__LOG_PATH__')
      const log = daemonLogger.child({ namespace: '5chan:test', tags: { publicKey: 'board' } })
      log('marker-pkc-event-xyz')
      // Give the debug line a tick to flush
      await new Promise((r) => setTimeout(r, 50))
      close()
    `
    const result = runChildScript(script, logPath, { DEBUG: '5chan:*' })
    expect(result.status).toBe(0)
    const files = readdirSync(logPath).filter(n => n.startsWith('5chan_daemon_'))
    const content = readFileSync(join(logPath, files[0]!), 'utf-8')
    expect(content).toContain('marker-pkc-event-xyz')
    expect(JSON.parse(content)).toMatchObject({ namespace: '5chan:test', tags: { publicKey: 'board' }, msg: 'marker-pkc-event-xyz' })
  })

  it('keeps unrelated debug writes in order and restores both streams on close', () => {
    const dir = tmp()
    const result = runChildScript(`
      import { createRequire } from 'node:module'
      import { daemonLogger } from './dist/daemon-logger.js'
      import { pipeDebugLogsToLogFile } from 'file://__FILE_LOGGER__'
      const debug = createRequire(createRequire(import.meta.url).resolve('@pkcprotocol/pkc-logger'))('debug')
      const external = debug('fixture:external')
      const original = [process.stdout.write, process.stderr.write, debug.log]
      const capture = await pipeDebugLogsToLogFile('__LOG_PATH__')
      external('before')
      daemonLogger.child({ namespace: 'fixture:board' }).error('failed')
      external('after')
      capture.close()
      capture.close()
      if (original.some((fn, i) => fn !== [process.stdout.write, process.stderr.write, debug.log][i])) process.exitCode = 1
      process.stderr.write('restored')
    `, dir, { DEBUG: 'fixture:*' })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('restored')
    const records = readFileSync(listLogFiles(dir)[0]!.filename, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { namespace: string; msg: string })
    expect(records.map(entry => entry.namespace)).toEqual(['stderr', 'fixture:board', 'stderr'])
    expect(records[0]?.msg).toContain('before')
    expect(records[1]?.msg).toBe('failed')
    expect(records[2]?.msg).toContain('after')
  })

  it('retains the preceding external debug output when a daemon namespace is disabled', () => {
    const dir = tmp()
    const result = runChildScript(`
      import { createRequire } from 'node:module'
      import { daemonLogger } from './dist/daemon-logger.js'
      import { pipeDebugLogsToLogFile } from 'file://__FILE_LOGGER__'
      const debug = createRequire(createRequire(import.meta.url).resolve('@pkcprotocol/pkc-logger'))('debug')
      const capture = await pipeDebugLogsToLogFile('__LOG_PATH__')
      debug('fixture:external')('external diagnostic')
      daemonLogger.child({ namespace: 'disabled:board' }).error('hidden')
      capture.close()
    `, dir, { DEBUG: 'fixture:external' })
    expect(result.status).toBe(0)
    const onlyEntry = JSON.parse(readFileSync(listLogFiles(dir)[0]!.filename, 'utf8')) as { namespace: string; msg: string }
    expect(onlyEntry.namespace).toBe('stderr')
    expect(onlyEntry.msg).toContain('external diagnostic')
  })

  it('keeps split UTF-8 bytes independent for stdout and stderr', () => {
    const dir = tmp()
    const result = runChildScript(`
      import { pipeDebugLogsToLogFile } from 'file://__FILE_LOGGER__'
      const { close } = await pipeDebugLogsToLogFile('__LOG_PATH__')
      const out = Buffer.from('文')
      const err = Buffer.from('🌻')
      process.stdout.write(out.subarray(0, 1))
      process.stderr.write(err.subarray(0, 2))
      process.stdout.write(out.subarray(1))
      process.stderr.write(err.subarray(2))
      close()
    `, dir)
    expect(result.status).toBe(0)
    const records = readFileSync(listLogFiles(dir)[0]!.filename, 'utf8').trim().split('\n').map(line => JSON.parse(line) as unknown)
    expect(records).toMatchObject([{ namespace: 'stdout', msg: '文' }, { namespace: 'stderr', msg: '🌻' }])
  })

  it('does not double-timestamp continuation lines', async () => {
    const logPath = tmp()
    const script = `
      import { pipeDebugLogsToLogFile } from 'file://__FILE_LOGGER__'
      const { close } = await pipeDebugLogsToLogFile('__LOG_PATH__')
      process.stdout.write('line1\\nline2\\nline3\\n')
      close()
    `
    const result = runChildScript(script, logPath)
    expect(result.status).toBe(0)
    const files = readdirSync(logPath).filter(n => n.startsWith('5chan_daemon_'))
    const content = readFileSync(join(logPath, files[0]!), 'utf-8')
    const matches = content.trim().split('\n')
    expect(matches.length).toBe(1)
    expect(content).toContain('line1')
    expect(content).toContain('line2')
    expect(content).toContain('line3')
  })

  it('skips empty/whitespace-only writes', async () => {
    const logPath = tmp()
    const script = `
      import { pipeDebugLogsToLogFile } from 'file://__FILE_LOGGER__'
      const { close } = await pipeDebugLogsToLogFile('__LOG_PATH__')
      process.stdout.write('')
      process.stdout.write('   \\n')
      process.stdout.write('real content\\n')
      close()
    `
    const result = runChildScript(script, logPath)
    expect(result.status).toBe(0)
    const files = readdirSync(logPath).filter(n => n.startsWith('5chan_daemon_'))
    const content = readFileSync(join(logPath, files[0]!), 'utf-8')
    const stdoutPrefixes = content.match(/\"namespace\":\"stdout\"/g) ?? []
    expect(stdoutPrefixes.length).toBe(1)
    expect(content).toContain('real content')
  })
})
