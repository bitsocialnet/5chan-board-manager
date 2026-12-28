import { expect, it } from 'vitest'
import { asRpcError } from './rpc-error.js'

it('keeps an ordinary error intact and handles circular events with no useful fields', () => {
  const error = new Error('RPC startup timed out')
  expect(asRpcError(error)).toBe(error)
  const event: { error?: unknown, secret: string } = { secret: 'private' }
  event.error = event
  expect(asRpcError(event).message).toBe('Unknown RPC error')
  expect(asRpcError(event).cause).toBe(event)
})

it('preserves the useful part of a structured cause and redacts URLs in nested errors', () => {
  expect(asRpcError({ cause: { code: 404 } }).message).toBe('404')
  const error = { error: new AggregateError([new Error('failed wss://rpc.example/private')]) }
  expect(asRpcError(error).message).toBe('failed rpc.example')
})
