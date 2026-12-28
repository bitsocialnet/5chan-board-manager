import { Args, Command, Flags } from '@oclif/core'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { boardDir, loadConfig, saveBoardConfig } from '../../config-manager.js'
import { loadState, saveState } from '../../state.js'
import { resolveHostedCommunities } from '../../board-validator.js'
import { migrateBoardLayoutIfNeeded } from '../../layout-migration.js'
import { isNonExistentFlagsError } from '../../parse-utils.js'
import {
  applyCommunityDefaultsToBoard,
  BoardManagerSettingsSchema,
  CommunityDefaultsPresetBaseSchema,
  formatZodIssues,
  getCommunityDefaultsPreset,
  getParseCommunityEditOptions,
  loadCommunityDefaultsPreset,
  loadCommunityDefaultsPresetRaw,
} from '../../community-defaults.js'
import type { CommunityDefaultsPreset } from '../../community-defaults.js'
import { DEFAULT_BUMP_LIMIT } from '../../defaults.js'
import { withPresetBumpLimit } from '../../page-sorts.js'
import type { BoardConfig } from '../../types.js'
import { flattenPreset, formatPresetDisplay, openPresetInEditor, parsePresetJsonc } from '../../preset-editor.js'
import { resolveRpcUrlForConfigDir } from '../../multi-config.js'

type ApplyDefaultsDecision = 'apply' | 'skip' | 'interactive'

export default class BoardAdd extends Command {
  static override strict = false

  static override args = {
    board: Args.string({
      description: 'Name or public key of the board(s) to add (one or more, space-separated)',
      required: true,
    }),
  }

  static override description = `Add one or more boards to the config

A board is given by its community's name or public key and is stored under the
public key, in boards/<publicKey>/. bitsocial-cli must be running: it is asked
which community the name belongs to.

Multiple boards may be supplied space-separated; the same defaults decision
and preset are applied to each. All of them are validated and checked for
conflicts up front, so nothing is written if any is not hosted or already
present.

Preset defaults behavior:
  --apply-defaults              Apply all preset defaults silently (no prompts)
  --skip-apply-defaults         Skip preset defaults silently
  --interactive-apply-defaults  Review defaults, accept all, modify in $EDITOR, or skip (requires TTY)
  Interactive TTY (no flags)    Same as --interactive-apply-defaults: shows [A]ccept / [M]odify / [S]kip
  Non-interactive (no flags)    Errors; requires --apply-defaults or --skip-apply-defaults

When choosing [M]odify, the preset opens in your editor ($VISUAL > $EDITOR > vi/notepad).
Modified presets are validated before applying; invalid changes fail the command.

Note: "board add" only accepts 5chan settings flags (pagination, bump limits, archiving).
To set board settings (title, description, rules, etc.), use a WebUI or bitsocial-cli:
https://github.com/bitsocialnet/bitsocial-cli#bitsocial-community-edit-address`

  static override examples = [
    '5chan board add random.bso',
    '5chan board add random.bso tech.bso flash.bso',
    '5chan board add tech.bso --bump-limit 500',
    '5chan board add flash.bso --per-page 30 --pages 1',
    '5chan board add my-board.bso --rpc-url ws://custom-host:9138',
    '5chan board add my-board.bso --apply-defaults',
    '5chan board add my-board.bso other-board.bso --apply-defaults',
    '5chan board add my-board.bso --skip-apply-defaults',
    '5chan board add my-board.bso --interactive-apply-defaults',
    '5chan board add my-board.bso --apply-defaults --defaults-preset ./my-preset.json',
  ]

  static override flags = {
    'rpc-url': Flags.string({
      description: 'PKC RPC WebSocket URL (default: rpcUrl in global.json, then PKC_RPC_WS_URL, then ws://localhost:9138)',
    }),
    'per-page': Flags.integer({
      description: 'Posts per page',
    }),
    pages: Flags.integer({
      description: 'Number of pages',
    }),
    'bump-limit': Flags.integer({
      description: 'Bump limit for threads',
    }),
    'archive-purge-seconds': Flags.integer({
      description: 'Seconds after archiving before purge',
    }),
    'apply-defaults': Flags.boolean({
      description: 'Apply preset defaults silently (no prompts)',
    }),
    'skip-apply-defaults': Flags.boolean({
      description: 'Skip applying preset defaults',
    }),
    'interactive-apply-defaults': Flags.boolean({
      description: 'Interactively review and modify preset defaults before applying',
    }),
    'defaults-preset': Flags.file({
      description: 'Path to a custom preset JSON file',
      exists: true,
    }),
  }

  protected isInteractive(): boolean {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY)
  }

  protected resolveApplyDefaultsDecision(
    applyDefaultsFlag: boolean,
    skipApplyDefaultsFlag: boolean,
    interactiveApplyDefaultsFlag: boolean,
  ): ApplyDefaultsDecision {
    const flagCount = [applyDefaultsFlag, skipApplyDefaultsFlag, interactiveApplyDefaultsFlag]
      .filter(Boolean).length

    if (flagCount > 1) {
      this.error(
        'Only one of --apply-defaults, --skip-apply-defaults, or --interactive-apply-defaults may be used',
      )
    }

    if (applyDefaultsFlag) return 'apply'
    if (skipApplyDefaultsFlag) return 'skip'
    if (interactiveApplyDefaultsFlag) {
      if (!this.isInteractive()) {
        this.error('--interactive-apply-defaults requires an interactive terminal (TTY)')
      }
      return 'interactive'
    }

    if (!this.isInteractive()) {
      this.error(
        'Non-interactive mode requires --apply-defaults or --skip-apply-defaults',
      )
    }

    return 'interactive'
  }

  protected async promptInteractiveDefaults(
    addresses: string[],
    preset: CommunityDefaultsPreset,
    rawJsonc: string,
  ): Promise<CommunityDefaultsPreset | 'skip'> {
    const entries = flattenPreset(preset)
    const label = addresses.join(', ')
    const display = formatPresetDisplay(label, entries)
    this.log(display)
    this.log('')

    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      for (;;) {
        const answer = (await rl.question(
          '[A]ccept all / [M]odify / [S]kip (A): ',
        )).trim().toLowerCase()

        if (answer === '' || answer === 'a' || answer === 'accept') return preset
        if (answer === 's' || answer === 'skip') return 'skip'
        if (answer === 'm' || answer === 'modify') {
          rl.close()
          return this.openAndValidatePreset(rawJsonc)
        }

        this.log('Please answer "a", "m", or "s".')
      }
    } finally {
      rl.close()
    }
  }

  protected async openAndValidatePreset(
    rawJsonc: string,
  ): Promise<CommunityDefaultsPreset> {
    const rawContent = await openPresetInEditor(rawJsonc)

    let parsed: unknown
    try {
      parsed = parsePresetJsonc(rawContent)
    } catch (err) {
      this.error(`Invalid JSON in edited preset: ${(err as Error).message}`)
    }

    const baseResult = CommunityDefaultsPresetBaseSchema.safeParse(parsed)
    if (!baseResult.success) {
      this.error(`Invalid preset structure: ${formatZodIssues(baseResult.error)}`)
    }

    const bmResult = BoardManagerSettingsSchema.safeParse(baseResult.data.boardManagerSettings)
    if (!bmResult.success) {
      this.error(`Invalid boardManagerSettings: ${formatZodIssues(bmResult.error)}`)
    }

    const parseCommunityEditOptions = await getParseCommunityEditOptions()
    try {
      parseCommunityEditOptions(baseResult.data.boardSettings as Parameters<typeof parseCommunityEditOptions>[0])
    } catch (err) {
      this.error(`Invalid boardSettings: ${(err as Error).message}`)
    }

    return {
      boardSettings: baseResult.data.boardSettings as CommunityDefaultsPreset['boardSettings'],
      boardManagerSettings: bmResult.data,
    }
  }

  private async parseWithUnknownFlagCheck() {
    try {
      return await this.parse(BoardAdd)
    } catch (err) {
      if (isNonExistentFlagsError(err)) {
        this.error(
          `Unknown option${err.flags.length === 1 ? '' : 's'}: ${err.flags.join(', ')}\n\n` +
          '"board add" only manages 5chan settings (pagination, bump limits, archiving).\n' +
          'Valid flags: --per-page, --pages, --bump-limit, --archive-purge-seconds,\n' +
          '  --apply-defaults, --skip-apply-defaults, --interactive-apply-defaults, --defaults-preset, --rpc-url\n\n' +
          'To set board settings (title, description, rules, etc.), use a WebUI or bitsocial-cli:\n' +
          'https://github.com/bitsocialnet/bitsocial-cli#bitsocial-community-edit-address'
        )
      }
      throw err
    }
  }

  async run(): Promise<void> {
    const { argv, flags } = await this.parseWithUnknownFlagCheck()
    const configDir = this.config.configDir

    const addresses = argv as string[]

    const seen = new Set<string>()
    for (const address of addresses) {
      if (seen.has(address)) {
        this.error(`Duplicate address in arguments: "${address}"`)
      }
      seen.add(address)
    }

    const rpcUrl = resolveRpcUrlForConfigDir(configDir, flags['rpc-url'])
    await migrateBoardLayoutIfNeeded(configDir, rpcUrl)

    const communities = await resolveHostedCommunities(addresses, rpcUrl)
    const seenKeys = new Map<string, string>()
    communities.forEach((community, index) => {
      const other = seenKeys.get(community.publicKey)
      if (other !== undefined) {
        this.error(`"${other}" and "${addresses[index]}" are the same community`)
      }
      seenKeys.set(community.publicKey, addresses[index]!)
    })

    const config = loadConfig(configDir)
    const existingKeys = new Set(config.boards.map((b) => b.publicKey))
    const conflicts = addresses.filter((_, index) => existingKeys.has(communities[index]!.publicKey))
    if (conflicts.length > 0) {
      const list = conflicts.map((a) => `"${a}"`).join(', ')
      const verb = conflicts.length === 1 ? 'already exists' : 'already exist'
      this.error(`Board ${list} ${verb} in config`)
    }

    // A directory that exists but does not load is not in `config.boards`. Adding its community
    // would write a new config over it and keep the state beside it.
    for (const [index, address] of addresses.entries()) {
      const publicKey = communities[index]!.publicKey
      const invalid = config.invalidBoards?.find((entry) => entry.dirName === publicKey)
      if (invalid) {
        this.error(`Board "${address}" already has a directory that does not load: ${invalid.error.message}. Fix its config.json, or remove it with "5chan board remove ${publicKey}", then add it again`)
      }
    }

    const basePresetRaw = loadCommunityDefaultsPresetRaw(
      flags['defaults-preset'] ?? undefined,
    )
    const basePreset = flags['defaults-preset']
      ? await loadCommunityDefaultsPreset(flags['defaults-preset'])
      : await getCommunityDefaultsPreset()

    const decision = this.resolveApplyDefaultsDecision(
      flags['apply-defaults'],
      flags['skip-apply-defaults'],
      flags['interactive-apply-defaults'],
    )

    let preset: CommunityDefaultsPreset | undefined

    if (decision === 'apply') {
      preset = basePreset
    } else if (decision === 'interactive') {
      const result = await this.promptInteractiveDefaults(addresses, basePreset, basePresetRaw)
      preset = result === 'skip' ? undefined : result
    }

    for (const [index, address] of addresses.entries()) {
      const community = communities[index]!
      let holdArchivingUntilUpdatedAt: number | undefined
      if (preset) {
        // Resolved the same way the board manager will resolve it from the saved config
        const bumpLimit = flags['bump-limit']
          ?? preset.boardManagerSettings.bumpLimit
          ?? config.defaults?.bumpLimit
          ?? DEFAULT_BUMP_LIMIT
        const applyResult = await applyCommunityDefaultsToBoard(
          community.publicKey,
          rpcUrl,
          withPresetBumpLimit(preset, bumpLimit),
        )
        holdArchivingUntilUpdatedAt = applyResult.holdArchivingUntilUpdatedAt
        if (applyResult.applied) {
          this.log(
            `Applied board settings defaults (${applyResult.changedFields.join(', ')}) to "${address}"`,
          )
        } else {
          this.log(`Board settings defaults already present on "${address}"`)
        }
      } else {
        this.log(`Skipped applying preset defaults to "${address}"`)
      }

      const board: BoardConfig = { publicKey: community.publicKey }
      if (preset) {
        const boardManagerDefaults = preset.boardManagerSettings
        if (boardManagerDefaults.perPage !== undefined) board.perPage = boardManagerDefaults.perPage
        if (boardManagerDefaults.pages !== undefined) board.pages = boardManagerDefaults.pages
        if (boardManagerDefaults.bumpLimit !== undefined) board.bumpLimit = boardManagerDefaults.bumpLimit
        if (boardManagerDefaults.archivePurgeSeconds !== undefined) {
          board.archivePurgeSeconds = boardManagerDefaults.archivePurgeSeconds
        }
        if (boardManagerDefaults.moderationReasons !== undefined) {
          board.moderationReasons = boardManagerDefaults.moderationReasons
        }
      }
      if (flags['per-page'] !== undefined) board.perPage = flags['per-page']
      if (flags.pages !== undefined) board.pages = flags.pages
      if (flags['bump-limit'] !== undefined) board.bumpLimit = flags['bump-limit']
      if (flags['archive-purge-seconds'] !== undefined) board.archivePurgeSeconds = flags['archive-purge-seconds']

      if (holdArchivingUntilUpdatedAt !== undefined) {
        // The board's pages stay sorted by its old settings until it publishes again, and the
        // board manager the daemon starts for it finds the sort already set, so only this hold
        // keeps it from archiving by them. Written before config.json, which is what starts it.
        const statePath = join(boardDir(configDir, community.publicKey), 'state.json')
        mkdirSync(dirname(statePath), { recursive: true })
        saveState(statePath, { ...loadState(statePath), holdArchivingUntilUpdatedAt })
      }
      saveBoardConfig(configDir, board)

      this.log(`Added board "${address}" to ${configDir}`)
    }
  }
}
