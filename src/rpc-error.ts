// The RPC can reject with a WebSocket ErrorEvent whose own message is empty.
// Only describe known error fields. Serializing the event also dumps the client,
// including its RPC credentials, and can follow circular references.
function describe(value: unknown, seen: Set<object>): string {
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object' || seen.has(value) || seen.size >= 16) return ''
  seen.add(value)
  const { message, error, errors, code, address, port, cause } = value as Record<string, unknown>
  if (typeof message === 'string' && message.trim()) return message.trim()
  const inner = describe(error, seen)
  if (inner) return inner
  if (Array.isArray(errors)) {
    const messages = errors.slice(0, 8).map((child: unknown) => describe(child, seen)).filter(Boolean)
    if (messages.length) return messages.join(', ')
  }
  const label = typeof code === 'string' || typeof code === 'number' ? String(code) : ''
  const endpoint = typeof address === 'string' ? address + (typeof port === 'number' ? `:${port}` : '') : ''
  return [label, endpoint].filter(Boolean).join(' ') || describe(cause, seen)
}

export function asRpcError(value: unknown): Error {
  const summary = describe(value, new Set()) || 'Unknown RPC error'
  const message = summary.replace(/\b(?:wss?|https?):\/\/[^\s"'<>]+/gi, (url) => {
    try { return new URL(url).host } catch { return '[RPC endpoint]' }
  })
  if (value instanceof Error && value.message === message) return value
  return new Error(message, { cause: value })
}
