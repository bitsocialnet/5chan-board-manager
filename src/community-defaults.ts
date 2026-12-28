import { connectToPkcRpc } from './pkc-rpc.js'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import stripJsonComments from 'strip-json-comments'
import { z } from 'zod'
import { archivingHoldAfterSortEdit } from './page-sorts.js'
import type { Community } from './types.js'

type CommunityEditOptions = Parameters<Community['edit']>[0]
type ParseCommunityEditOptionsFn = (editOptions: CommunityEditOptions) => CommunityEditOptions

export const ModerationReasonsSchema = z.object({
  archiveCapacity: z.string().optional(),
  /** @deprecated Ignored; kept so older presets still load. */
  archiveBumpLimit: z.string().optional(),
  purgeArchived: z.string().optional(),
  purgeDeleted: z.string().optional(),
  purgeCapacity: z.string().optional(),
  /** @deprecated Ignored; kept so older presets still load. */
  lockBumpLimit: z.string().optional(),
}).strict()

export const BoardManagerSettingsSchema = z.object({
  perPage: z.number().int().positive().optional(),
  pages: z.number().int().positive().optional(),
  bumpLimit: z.number().int().positive().optional(),
  archivePurgeSeconds: z.number().int().positive().optional(),
  moderationReasons: ModerationReasonsSchema.optional(),
}).strict()

export const CommunityDefaultsPresetBaseSchema = z.object({
  boardSettings: z.record(z.string(), z.unknown()),
  boardManagerSettings: BoardManagerSettingsSchema,
}).strict()

export interface CommunityDefaultsPreset {
  boardSettings: CommunityEditOptions
  boardManagerSettings: z.infer<typeof BoardManagerSettingsSchema>
}

export type BoardManagerDefaults = z.infer<typeof BoardManagerSettingsSchema>

export interface ApplyCommunityDefaultsResult {
  applied: boolean
  changedFields: string[]
  /**
   * Set when the edit changed the board's post sorts: the `updatedAt` a board record must pass
   * before its pages are sorted by the new settings (see archivingHoldAfterSortEdit)
   */
  holdArchivingUntilUpdatedAt?: number
}

const COMMUNITY_DEFAULTS_PRESET_PATH = fileURLToPath(
  new URL('./presets/community-defaults.jsonc', import.meta.url),
)
const require = createRequire(import.meta.url)
let parseCommunityEditOptionsPromise: Promise<ParseCommunityEditOptionsFn> | undefined
let communityDefaultsPresetPromise: Promise<CommunityDefaultsPreset> | undefined
let parseCommunityEditOptionsOverride: ParseCommunityEditOptionsFn | undefined

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Locate pkc-js's `schema-util.js`, which owns the canonical
 * `CommunityEditOptions` validation used to check the preset before publishing.
 *
 * It is an internal module: pkc-js exports neither the parser from its public
 * entrypoints nor `./package.json` from its `exports` map, so it has to be
 * reached by file path. The path cannot be derived from the main entrypoint —
 * since 0.0.23 that resolves into `dist/bundled/`, which ships as a flattened
 * bundle with no `schema/` directory. The unbundled `dist/node/` tree is the
 * stable location across versions, so resolve relative to the package root.
 */
export function resolvePkcSchemaUtilPath(): string {
  const entrypointPath = require.resolve('@pkcprotocol/pkc-js')
  const packageRoot = findPkcPackageRoot(entrypointPath)

  const candidates = [
    join(packageRoot, 'dist', 'node', 'schema', 'schema-util.js'),
    // Pre-0.0.23 layout, where the entrypoint sat next to `schema/` itself.
    join(dirname(entrypointPath), 'schema', 'schema-util.js'),
  ]

  const schemaUtilModulePath = candidates.find((candidate) => existsSync(candidate))
  if (!schemaUtilModulePath) {
    throw new Error(
      `Failed to locate pkc-js schema-util module; tried: ${candidates.join(', ')}`,
    )
  }

  return schemaUtilModulePath
}

/** Walk up from a resolved pkc-js file to the directory holding its `package.json`. */
function findPkcPackageRoot(entrypointPath: string): string {
  let dir = dirname(entrypointPath)

  while (true) {
    if (existsSync(join(dir, 'package.json'))) {
      return dir
    }
    const parent = dirname(dir)
    if (parent === dir) {
      throw new Error(`Failed to locate the @pkcprotocol/pkc-js package root from "${entrypointPath}"`)
    }
    dir = parent
  }
}

export async function getParseCommunityEditOptions(): Promise<ParseCommunityEditOptionsFn> {
  if (parseCommunityEditOptionsOverride) {
    return parseCommunityEditOptionsOverride
  }

  if (!parseCommunityEditOptionsPromise) {
    parseCommunityEditOptionsPromise = (async () => {
      const schemaUtilModulePath = resolvePkcSchemaUtilPath()
      const schemaUtilModule = (await import(pathToFileURL(schemaUtilModulePath).href)) as {
        parseCommunityEditOptionsSchemaWithPKCErrorIfItFails?: ParseCommunityEditOptionsFn
      }

      if (!schemaUtilModule.parseCommunityEditOptionsSchemaWithPKCErrorIfItFails) {
        throw new Error(
          `Failed to load parseCommunityEditOptionsSchemaWithPKCErrorIfItFails from "${schemaUtilModulePath}"`,
        )
      }

      return schemaUtilModule.parseCommunityEditOptionsSchemaWithPKCErrorIfItFails
    })()
  }

  return parseCommunityEditOptionsPromise
}

/** Test hook to avoid loading the full pkc-js schema module inside Vitest's runtime. */
export function setParseCommunityEditOptionsOverrideForTests(
  parser: ParseCommunityEditOptionsFn | undefined,
): void {
  parseCommunityEditOptionsOverride = parser
}

export function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(root)'
      return `${path}: ${issue.message}`
    })
    .join('; ')
}

export async function loadCommunityDefaultsPreset(
  presetPath = COMMUNITY_DEFAULTS_PRESET_PATH,
): Promise<CommunityDefaultsPreset> {
  let raw: string
  try {
    raw = readFileSync(presetPath, 'utf-8')
  } catch (err) {
    throw new Error(
      `Failed to read community defaults preset "${presetPath}": ${(err as Error).message}`,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonComments(raw, { trailingCommas: true }))
  } catch (err) {
    throw new Error(
      `Invalid JSON in community defaults preset "${presetPath}": ${(err as Error).message}`,
    )
  }

  const baseResult = CommunityDefaultsPresetBaseSchema.safeParse(parsed)
  if (!baseResult.success) {
    throw new Error(
      `Invalid community defaults preset "${presetPath}": ${formatZodIssues(baseResult.error)}`,
    )
  }

  const parseCommunityEditOptions = await getParseCommunityEditOptions()
  let boardSettings: CommunityEditOptions
  try {
    boardSettings = parseCommunityEditOptions(baseResult.data.boardSettings as CommunityEditOptions)
  } catch (err) {
    throw new Error(
      `Invalid community defaults preset "${presetPath}": ${(err as Error).message}`,
    )
  }

  return {
    boardSettings,
    boardManagerSettings: baseResult.data.boardManagerSettings,
  }
}

export function loadCommunityDefaultsPresetRaw(presetPath?: string): string {
  const resolvedPath = presetPath ?? COMMUNITY_DEFAULTS_PRESET_PATH
  return readFileSync(resolvedPath, 'utf-8')
}

export async function getCommunityDefaultsPreset(): Promise<CommunityDefaultsPreset> {
  if (!communityDefaultsPresetPromise) {
    communityDefaultsPresetPromise = loadCommunityDefaultsPreset()
  }
  return communityDefaultsPresetPromise
}

/** Merge `patch` into `base`: plain objects key by key, arrays and scalars from `patch` win. */
function mergePatch(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    const baseValue = merged[key]
    merged[key] = isPlainObject(value) && isPlainObject(baseValue) ? mergePatch(baseValue, value) : value
  }
  return merged
}

export function buildMissingObjectPatch(
  currentValue: unknown,
  defaults: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (currentValue !== undefined && !isPlainObject(currentValue)) {
    return undefined
  }

  const currentObject = isPlainObject(currentValue) ? currentValue : undefined
  const patch: Record<string, unknown> = {}

  for (const [key, defaultValue] of Object.entries(defaults)) {
    const existingValue = currentObject?.[key]

    if (isPlainObject(defaultValue)) {
      if (existingValue === undefined) {
        patch[key] = structuredClone(defaultValue)
        continue
      }

      if (isPlainObject(existingValue)) {
        const nestedPatch = buildMissingObjectPatch(existingValue, defaultValue)
        if (nestedPatch !== undefined) {
          patch[key] = nestedPatch
        }
      }

      continue
    }

    if (Array.isArray(defaultValue)) {
      if (JSON.stringify(existingValue) !== JSON.stringify(defaultValue)) {
        patch[key] = structuredClone(defaultValue)
      }
      continue
    }

    if (existingValue === undefined) {
      patch[key] = structuredClone(defaultValue)
    }
  }

  return Object.keys(patch).length > 0 ? patch : undefined
}

export function buildCommunityDefaultsPatch(
  community: Community,
  preset: CommunityDefaultsPreset,
): { patch: CommunityEditOptions | undefined; changedFields: string[] } {
  const boardSettings = preset.boardSettings as Record<string, unknown>
  const patch = buildMissingObjectPatch(community, boardSettings)
  const changedFields = patch ? Object.keys(patch) : []

  // pkc-js replaces `settings` wholesale on edit, so a patch that only adds a
  // missing key (e.g. `pages`) would wipe the board's challenges. Send the
  // board's current settings along with the missing keys. The patch is a nested
  // diff (e.g. `pages: { posts }` when only posts differ), so merge it recursively.
  if (isPlainObject(patch?.settings) && isPlainObject(community.settings)) {
    patch.settings = mergePatch(community.settings, patch.settings)
  }

  return {
    patch: patch ? (patch as CommunityEditOptions) : undefined,
    changedFields,
  }
}

/** Takes the public key the board is saved under: a name could point elsewhere by the time it is resolved. */
export async function applyCommunityDefaultsToBoard(
  publicKey: string,
  rpcUrl: string,
  preset: CommunityDefaultsPreset,
): Promise<ApplyCommunityDefaultsResult> {
  const pkc = await connectToPkcRpc(rpcUrl)

  try {
    const community = await pkc.getCommunity({ publicKey })
    const { patch, changedFields } = buildCommunityDefaultsPatch(community, preset)
    if (!patch) {
      return { applied: false, changedFields: [] }
    }

    // Read before the edit, which updates `community`
    const updatedAtBeforeEdit = community.updatedAt ?? 0
    const postSortsChanged = patch.settings !== undefined
      && JSON.stringify(patch.settings.pages?.posts) !== JSON.stringify(community.settings?.pages?.posts)
    await community.edit(patch)

    if (!postSortsChanged) return { applied: true, changedFields }
    return { applied: true, changedFields, holdArchivingUntilUpdatedAt: archivingHoldAfterSortEdit(updatedAtBeforeEdit) }
  } finally {
    await pkc.destroy()
  }
}
