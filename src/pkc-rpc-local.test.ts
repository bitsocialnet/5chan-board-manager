import { createServer } from 'node:net'
import { expect, it } from 'vitest'
import { connectToPkcRpc } from './pkc-rpc.js'

it('returns an Error with the refused address when a real local RPC is offline', async () => {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!address || typeof address === 'string') throw new Error('Missing local port for RPC test')

  const endpoint = `127.0.0.1:${address.port}`
  const error = await connectToPkcRpc(`ws://${endpoint}`).catch((err: unknown) => err)
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject({ message: expect.stringContaining(`ECONNREFUSED ${endpoint}`) })
}, 35_000)
