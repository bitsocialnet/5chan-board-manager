import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { saveGlobalConfig } from '../src/config-manager.js'
import { layoutMarkerPath } from '../src/layout-migration.js'
import {
  RPC_URL,
  createPkcRpc,
  createTestCommunity,
  publishThread,
  readStateFile,
  waitForArchivedInState,
  waitForThreadArchived,
  waitForThreadInPages,
} from './helpers.js'

function startDaemon(configDir: string) {
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../bin/run.js', import.meta.url)), 'start',
    '--config-dir', configDir, '--log-path', configDir,
  ], { env: { ...process.env, VITEST: 'true', DEBUG: '', FORCE_COLOR: '0' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  const capture = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-20_000) }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  return { child, output: () => output }
}

async function stopDaemon(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 12_000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
    child.kill('SIGTERM')
  })
}

// A config directory written by a version from before boards/<publicKey>/: the daemon must convert
// it on start, through the real RPC node, and keep moderating with the signer the board already
// had. A new signer would hold no moderator role and every archive would be rejected.
//
// The test community has no name, so its legacy directory is already named after its key and
// this covers the config rewrite and the signer, not the directory rename. The rename, for a
// board stored under a name, is covered in src/layout-migration.test.ts.
it('converts a legacy config directory on start and archives with the pre-migration signer', async () => {
  const pkc = await createPkcRpc()
  const { sub, address } = await createTestCommunity(pkc)
  const dir = mkdtempSync(join(tmpdir(), 'board-manager-layout-migration-'))
  const boardDir = join(dir, 'boards', address)
  const statePath = join(boardDir, 'state.json')
  let daemon: ReturnType<typeof startDaemon> | undefined
  try {
    // The signer a previous run created and was granted the moderator role with
    const signer = await pkc.createSigner()
    await sub.edit({ roles: { ...sub.roles, [signer.address]: { role: 'moderator' } } })
    const rolesBefore = Object.keys(sub.roles ?? {}).sort()

    saveGlobalConfig(dir, { rpcUrl: RPC_URL })
    mkdirSync(boardDir, { recursive: true })
    writeFileSync(join(boardDir, 'config.json'), JSON.stringify({ address, perPage: 1, pages: 1 }))
    writeFileSync(statePath, JSON.stringify({ signers: { [address]: { privateKey: signer.privateKey } }, archivedThreads: {} }))

    const first = await publishThread(pkc, address, 'Before migration 1')
    await waitForThreadInPages(sub, first.cid)
    const second = await publishThread(pkc, address, 'Before migration 2')
    await waitForThreadInPages(sub, second.cid)

    daemon = startDaemon(dir)
    await vi.waitFor(() => expect(daemon!.output()).toContain('Started 1 board manager(s)'), { timeout: 60_000 })

    expect(readFileSync(layoutMarkerPath(dir), 'utf-8')).toBe('2\n')
    expect(readdirSync(join(dir, 'boards'))).toEqual([sub.publicKey])
    expect(JSON.parse(readFileSync(join(boardDir, 'config.json'), 'utf-8'))).toEqual({ publicKey: sub.publicKey, perPage: 1, pages: 1 })

    await waitForArchivedInState(statePath, first.cid)
    await waitForThreadArchived(sub, first.cid)
    expect(readStateFile(statePath).signers).toEqual({ [sub.publicKey!]: { privateKey: signer.privateKey } })
    expect(Object.keys(sub.roles ?? {}).sort()).toEqual(rolesBefore)
    expect(existsSync(join(boardDir, 'state.json.lock'))).toBe(true)
  } finally {
    if (daemon) await stopDaemon(daemon.child)
    await sub.stop()
    await pkc.destroy()
    rmSync(dir, { recursive: true, force: true })
  }
})
