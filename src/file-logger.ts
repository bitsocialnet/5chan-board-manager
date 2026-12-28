import { createRequire } from 'node:module'
import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'
import type { LogEntry } from '@pkcprotocol/pkc-logger'
import { daemonLogger } from './daemon-logger.js'
import { createLogWriter } from './log-files.js'

interface DebugModule {
  log: (...args: unknown[]) => void
}

export async function pipeDebugLogsToLogFile(logPath: string) {
  const writer = createLogWriter(logPath)
  const originalOut = process.stdout.write
  const originalErr = process.stderr.write
  const stdoutWrite = originalOut.bind(process.stdout)
  const stderrWrite = originalErr.bind(process.stderr)
  let reported = false

  const write = (entry: Omit<LogEntry, 'seq'>): void => {
    try {
      writer.write(entry)
      reported = false
    } catch (error) {
      // Do not feed write failures back into the captured streams.
      if (!reported) stderrWrite('Cannot write daemon log: ' + String(error) + '\n')
      reported = true
    }
  }

  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
  const capture = (namespace: 'stdout' | 'stderr', chunk: string | Uint8Array): void => {
    // A code point can span writes, independently on each stream.
    const decoder = decoders[namespace]
    const text = typeof chunk === 'string' ? decoder.end() + chunk : decoder.write(chunk)
    const msg = stripVTControlCharacters(text).replace(/\r?\n$/, '')
    if (msg.trim()) write({ time: Date.now(), level: namespace === 'stdout' ? 'log' : 'error', namespace, msg, tags: {} })
  }

  // pkc-logger calls debug immediately before notifying its root listeners.
  // Hold just that write until delivery. Debug calls from unrelated libraries
  // have no matching listener and still reach the stderr capture.
  const debug = createRequire(createRequire(import.meta.url).resolve('@pkcprotocol/pkc-logger'))('debug') as DebugModule
  const originalLog = debug.log
  let deferred: (() => void) | undefined
  function flushDebug(): void {
    const flush = deferred
    deferred = undefined
    flush?.()
  }
  debug.log = function (...args: unknown[]) {
    flushDebug()
    deferred = () => originalLog.apply(this, args)
    queueMicrotask(flushDebug)
  }
  const unsubscribe = daemonLogger.addListener(({ time, level, namespace, msg, tags }) => {
    deferred = undefined
    write({ time, level, namespace, msg, tags })
  })

  process.stdout.write = ((...args: Parameters<typeof process.stdout.write>) => {
    flushDebug()
    capture('stdout', args[0])
    return stdoutWrite(...args)
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | (() => void), cb?: () => void) => {
    flushDebug()
    capture('stderr', chunk)
    const callback = typeof encoding === 'function' ? encoding : cb
    if (callback) process.nextTick(callback)
    return true
  }) as typeof process.stderr.write

  const reportFailure = (err: unknown): void => {
    const message = err instanceof Error ? err.stack ?? err.message : String(err)
    stderrWrite(message + '\n')
    capture('stderr', message)
  }
  process.on('uncaughtException', reportFailure)
  process.on('unhandledRejection', reportFailure)

  let restored = false
  const restore = (): void => {
    if (restored) return
    restored = true
    flushDebug()
    capture('stdout', '')
    capture('stderr', '')
    unsubscribe()
    debug.log = originalLog
    process.stdout.write = originalOut
    process.stderr.write = originalErr
    process.off('uncaughtException', reportFailure)
    process.off('unhandledRejection', reportFailure)
  }
  const close = (): void => {
    restore()
    process.off('exit', close)
    writer.close()
  }
  process.on('exit', close)
  return {
    get logFilePath() { return writer.logFilePath },
    close,
    stdoutWrite,
  }
}
