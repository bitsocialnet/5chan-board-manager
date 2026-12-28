import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { saveBoardConfig, saveGlobalConfig } from '../src/config-manager.js'
import {
  RPC_URL,
  createPkcRpc,
  createTestCommunity,
  publishThread,
  registerName,
  waitForArchivedInState,
  waitForThreadInPages,
} from './helpers.js'

// Unlike the other daemon tests this one leaves VITEST unset in the child, so the daemon writes
// its log file, and enables the board manager's namespaces as the example compose files do.
function startDaemon(configDir: string, logDir: string) {
  const env = { ...process.env, DEBUG: 'bitsocial:5chan-board-manager*', FORCE_COLOR: '0' }
  delete env.VITEST
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../bin/run.js', import.meta.url)), 'start',
    '--config-dir', configDir, '--log-path', logDir,
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] })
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

/** The lines of every daemon log file in the directory, without color escapes. */
function logLines(logDir: string): string[] {
  return readdirSync(logDir)
    .filter((name) => name.startsWith('5chan_daemon_'))
    .sort()
    .flatMap((name) => readFileSync(join(logDir, name), 'utf-8').split('\n'))
    // eslint-disable-next-line no-control-regex
    .map((line) => line.replace(/\u001b\[[0-9;]*m/g, ''))
}

// The tags have to survive the daemon's own log writer, which replaces the logger's output
// function, so this reads them back from the file `5chan logs` reads.
it.skipIf(!process.env.E2E_NAME_REGISTRY)('writes the board tags into the daemon log file', async () => {
  const pkc = await createPkcRpc()
  const { sub } = await createTestCommunity(pkc)
  const publicKey = sub.publicKey!
  const dir = mkdtempSync(join(tmpdir(), 'board-manager-log-tags-'))
  const logDir = join(dir, 'log')
  const daemons: ReturnType<typeof startDaemon>[] = []
  try {
    const name = `e2e-tags-${Date.now()}.bso`
    registerName(name, publicKey)
    await sub.edit({ name })
    await vi.waitFor(() => expect(pkc.communities.find((entry) => entry.publicKey === publicKey)?.name).toBe(name), { timeout: 60_000 })

    const first = await publishThread(pkc, publicKey, 'Tagged 1')
    await waitForThreadInPages(sub, first.cid)
    const second = await publishThread(pkc, publicKey, 'Tagged 2')
    await waitForThreadInPages(sub, second.cid)

    saveGlobalConfig(dir, { rpcUrl: RPC_URL })
    saveBoardConfig(dir, { publicKey, perPage: 1, pages: 1 })

    const daemon = startDaemon(dir, logDir)
    daemons.push(daemon)
    await waitForArchivedInState(join(dir, 'boards', publicKey, 'state.json'), first.cid)
    await stopDaemon(daemon.child)

    const lines = logLines(logDir)
    const line = (text: string) => {
      const found = lines.find((candidate) => candidate.includes(text))
      if (!found) throw new Error(`no log line containing "${text}" in:\n${lines.join('\n')}`)
      return found
    }
    // The supervisor, before any connection: the key alone
    expect(line(`starting board manager for ${publicKey}`)).toContain(`bitsocial:5chan-board-manager [publicKey=${publicKey}] `)
    expect(line('board manager running for')).toContain(`[publicKey=${publicKey}, name=${name}] `)
    expect(line(`archiving thread ${first.cid}`)).toContain(`[publicKey=${publicKey}, name=${name}, cid=${first.cid}] `)
    expect(line('board manager stopped for')).toContain(`[publicKey=${publicKey}, name=${name}] `)

    // A start with the RPC node unreachable: the failure is still found by the board's key
    saveGlobalConfig(dir, { rpcUrl: 'ws://127.0.0.1:1' })
    const unreachable = startDaemon(dir, logDir)
    daemons.push(unreachable)
    await vi.waitFor(() => expect(unreachable.child.exitCode).not.toBeNull(), { timeout: 60_000 })

    lines.length = 0
    lines.push(...logLines(logDir))
    const failure = line(`failed to start board manager for ${publicKey}`)
    expect(failure).toContain(`bitsocial:5chan-board-manager:error [publicKey=${publicKey}] `)
  } finally {
    await Promise.all(daemons.map(({ child }) => stopDaemon(child)))
    await sub.stop()
    await pkc.destroy()
    rmSync(dir, { recursive: true, force: true })
  }
})

// A start that fails with the RPC node reachable ends in an error thrown out of the command,
// which the CLI prints after the log file has been closed.
it('prints the error of a failed start to the terminal, not to the closed log file', async () => {
  const pkc = await createPkcRpc()
  const dir = mkdtempSync(join(tmpdir(), 'board-manager-failed-start-'))
  const logDir = join(dir, 'log')
  let daemon: ReturnType<typeof startDaemon> | undefined
  try {
    // A community the RPC node does not host: its board fails to start
    const notHosted = (await pkc.createSigner()).address
    saveGlobalConfig(dir, { rpcUrl: RPC_URL })
    saveBoardConfig(dir, { publicKey: notHosted })

    daemon = startDaemon(dir, logDir)
    const { child, output } = daemon
    await vi.waitFor(() => expect(child.exitCode).not.toBeNull(), { timeout: 60_000 })

    expect(output()).not.toContain('ERR_STREAM_WRITE_AFTER_END')
    // Once from the daemon's own summary, once as the error the CLI exits with
    expect(output()).toContain('Daemon failed to start: All 1 board(s) failed to start')
    expect(output()).toMatch(/Error: All 1 board\(s\) failed to start/)
    expect(child.exitCode).not.toBe(0)
    expect(logLines(logDir).some((line) => line.includes(`failed to start board manager for ${notHosted}`))).toBe(true)
  } finally {
    if (daemon) await stopDaemon(daemon.child)
    await pkc.destroy()
    rmSync(dir, { recursive: true, force: true })
  }
})
