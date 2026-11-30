import { Args, Command, Flags } from '@oclif/core'
import { deleteBoardConfig, loadConfig } from '../../config-manager.js'
import { resolveConfiguredBoard, withPkcRpc } from '../../board-validator.js'
import { migrateBoardLayoutIfNeeded } from '../../layout-migration.js'
import { resolveRpcUrlForConfigDir } from '../../multi-config.js'

export default class BoardRemove extends Command {
  static override args = {
    board: Args.string({
      description: 'Name or public key of the board to remove',
      required: true,
    }),
  }

  static override description = `Remove a board from the config

The board is given by its community's name or public key. bitsocial-cli must be
running: it is asked which community a name belongs to.`

  static override examples = [
    '5chan board remove random.bso',
  ]

  static override flags = {
    'rpc-url': Flags.string({
      description: 'PKC RPC WebSocket URL (default: rpcUrl in global.json, then PKC_RPC_WS_URL, then ws://localhost:9138)',
    }),
  }

  async run(): Promise<void> {
    const { args, flags } = await this.parse(BoardRemove)
    const configDir = this.config.configDir
    const rpcUrl = resolveRpcUrlForConfigDir(configDir, flags['rpc-url'])
    await migrateBoardLayoutIfNeeded(configDir, rpcUrl)
    const config = loadConfig(configDir)
    const publicKey = await withPkcRpc(rpcUrl, (pkc) => resolveConfiguredBoard(pkc, config, args.board))

    deleteBoardConfig(configDir, publicKey)

    this.log(`Removed board "${args.board}" from ${configDir}`)
  }
}
