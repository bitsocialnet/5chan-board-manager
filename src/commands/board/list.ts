import { Command, Flags } from '@oclif/core'
import { loadConfig } from '../../config-manager.js'
import { withPkcRpc } from '../../board-validator.js'
import { hostedCommunityByPublicKey } from '../../communities.js'
import { migrateBoardLayoutIfNeeded } from '../../layout-migration.js'
import { resolveRpcUrlForConfigDir } from '../../multi-config.js'

export default class BoardList extends Command {
  static override description = `List the configured boards

Prints one board per line: its name, then its public key. The name is read from
bitsocial-cli, which must be running; a board without a name shows "-".`

  static override examples = [
    '5chan board list',
  ]

  static override flags = {
    'rpc-url': Flags.string({
      description: 'PKC RPC WebSocket URL (default: rpcUrl in global.json, then PKC_RPC_WS_URL, then ws://localhost:9138)',
    }),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(BoardList)
    const configDir = this.config.configDir
    const rpcUrl = resolveRpcUrlForConfigDir(configDir, flags['rpc-url'])
    await migrateBoardLayoutIfNeeded(configDir, rpcUrl)
    const config = loadConfig(configDir)

    for (const { dirName, error } of config.invalidBoards ?? []) {
      this.warn(`boards/${dirName}: ${error.message}`)
    }

    if (config.boards.length === 0) {
      this.log('No boards configured. Use "5chan board add <name or public key>" to add one.')
      return
    }

    const names = await withPkcRpc(rpcUrl, (pkc) =>
      config.boards.map((board) => hostedCommunityByPublicKey(pkc, board.publicKey)?.name))
    config.boards.forEach((board, index) => {
      this.log(`${names[index] ?? '-'}\t${board.publicKey}`)
    })
  }
}
