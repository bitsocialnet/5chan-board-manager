import type { LogEntry, LogLevel } from '@pkcprotocol/pkc-logger'
import { stripVTControlCharacters } from 'node:util'
import { parseLogEntries, type LogStream } from './log-parser.js'

export const levels: LogLevel[] = ['log', 'error', 'trace']

export interface LogOptions {
  since?: number
  until?: number
  stream?: LogStream
  level?: string
  json?: boolean
  color?: boolean
}

function decode(line: string): LogEntry | undefined {
  let entry: LogEntry
  try { entry = JSON.parse(line) as LogEntry } catch { return }
  if (!entry || !Number.isSafeInteger(entry.seq) || typeof entry.time !== 'number' || !Number.isFinite(new Date(entry.time).getTime()) ||
      !levels.includes(entry.level) || typeof entry.namespace !== 'string' || typeof entry.msg !== 'string' ||
      !entry.tags || typeof entry.tags !== 'object' || Array.isArray(entry.tags) ||
      !Object.values(entry.tags).every(tag => typeof tag === 'string')) return
  return entry
}

function format(entry: LogEntry, options: LogOptions, legacy?: string): string | undefined {
  const { time, level, namespace, tags, msg } = entry
  // The text logger historically sent all debug namespaces to stderr.
  const stream = namespace === 'stdout' ? 'stdout' : 'stderr'
  if ((options.since !== undefined && time < options.since) ||
      (options.until !== undefined && time > options.until) ||
      (options.level && level !== options.level) ||
      (options.stream && stream !== options.stream)) return
  if (options.json) return JSON.stringify(entry)
  if (legacy !== undefined) return options.color ? legacy : stripVTControlCharacters(legacy)
  const label = namespace + (level === 'log' || namespace === 'stderr' ? '' : ':' + level)
  const keys = Object.entries(tags).map(([key, value]) => key + '=' + value)
  const context = keys.length ? ' [' + keys.join(', ') + ']' : ''
  const body = stripVTControlCharacters(label + context + ' ' + msg)
  const color = level === 'error' ? 31 : level === 'trace' ? 90 : 36
  return '[' + new Date(time).toISOString() + '] ' + (options.color ? '\x1b[' + color + 'm' + body + '\x1b[0m' : body)
}

// Accept earlier text runs until normal retention ages them out.
export function* formatLogLines(content: string, legacy: boolean, options: LogOptions): Generator<string> {
  if (!content) return
  if (legacy) {
    let seq = 0
    for (const old of parseLogEntries(content.replace(/\n$/, ''))) {
      const text = old.lines.join('\n')
      const entry: LogEntry = {
        seq: ++seq, time: old.timestamp?.getTime() ?? 0, namespace: old.stream ?? 'stderr',
        level: old.stream === 'stdout' ? 'log' : 'error', tags: {},
        msg: stripVTControlCharacters(text.replace(/^\[[^\]]+\] \[(?:stdout|stderr)\] /, '')),
      }
      const result = format(entry, options, text)
      if (result !== undefined) yield result
    }
    return
  }
  for (const line of content.split('\n')) {
    if (!line) continue
    const entry = decode(line)
    if (!entry) continue
    const result = format(entry, options)
    if (result !== undefined) yield result
  }
}
