import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

vi.mock('./pkc-rpc.js', () => ({
  connectToPkcRpc: vi.fn(),
}))

import { connectToPkcRpc } from './pkc-rpc.js'
import {
  applyCommunityDefaultsToBoard,
  buildCommunityDefaultsPatch,
  buildMissingObjectPatch,
  getParseCommunityEditOptions,
  loadCommunityDefaultsPreset,
  loadCommunityDefaultsPresetRaw,
  resolvePkcSchemaUtilPath,
  setParseCommunityEditOptionsOverrideForTests,
} from './community-defaults.js'
import type { PKCInstance, Community } from './types.js'

const mockConnect = vi.mocked(connectToPkcRpc)

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'community-defaults-test-'))
}

function createMockCommunity(overrides: Partial<Pick<Community, 'features' | 'settings' | 'updatedAt'>> = {}): Community {
  const edit = vi.fn<Community['edit']>().mockResolvedValue(undefined)
  return {
    features: {},
    settings: {},
    edit,
    ...overrides,
  } as unknown as Community
}

function createMockPKCInstance(community: Community): PKCInstance {
  return {
    getCommunity: vi.fn<PKCInstance['getCommunity']>().mockResolvedValue(community),
    destroy: vi.fn<PKCInstance['destroy']>().mockResolvedValue(undefined),
  } as unknown as PKCInstance
}

describe('community defaults preset loading', () => {
  const dirs: string[] = []

  function tmpDir(): string {
    const d = makeTmpDir()
    dirs.push(d)
    return d
  }

  afterEach(() => {
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true })
    }
    dirs.length = 0
    setParseCommunityEditOptionsOverrideForTests(undefined)
  })

  beforeEach(() => {
    setParseCommunityEditOptionsOverrideForTests((editOptions) => {
      const pseudonymityMode = (editOptions as { features?: { pseudonymityMode?: unknown } })
        .features?.pseudonymityMode
      if (
        pseudonymityMode !== undefined &&
        pseudonymityMode !== 'per-post' &&
        pseudonymityMode !== 'per-author'
      ) {
        throw new Error('Invalid value for features.pseudonymityMode')
      }
      return editOptions
    })
  })

  it('loads a valid preset json file', async () => {
    const dir = tmpDir()
    const presetPath = join(dir, 'preset.json')
    writeFileSync(presetPath, JSON.stringify({
      boardSettings: {
        features: { noUpvotes: true },
      },
      boardManagerSettings: {
        perPage: 15,
      },
    }))

    const preset = await loadCommunityDefaultsPreset(presetPath)
    expect(preset.boardSettings.features?.noUpvotes).toBe(true)
    expect(preset.boardManagerSettings.perPage).toBe(15)
  })

  it('enables thumbnail metadata fetching in the bundled board preset', async () => {
    const preset = await loadCommunityDefaultsPreset()

    expect(preset.boardSettings.settings?.fetchThumbnailUrls).toBe(true)
  })

  it('ships an opt-in wordfilter example without enabling it', async () => {
    const rawPreset = loadCommunityDefaultsPresetRaw()
    const preset = await loadCommunityDefaultsPreset()

    expect(rawPreset).toContain('"name": "@bitsocial/wordfilter-challenge"')
    expect(rawPreset).toContain('"wordfilter/v1/rules"')
    expect(rawPreset).toContain('"wordfilter/v1/fieldNames"')
    // The example uses 4chan's classic filters so posters recognise them on
    // sight, and it has to satisfy the wordfilter-challenge validation rules
    // (non-empty src, src !== dst, unique src, no dst containing any src).
    const rulesLine = rawPreset.split('\n').find((line) => line.includes('"wordfilter/v1/rules"'))
    expect(rulesLine).toBeDefined()
    const rulesJson = JSON.parse(`{${rulesLine!.replace(/^\s*\/\/\s*/, '').replace(/,\s*$/, '')}}`) as Record<string, string>
    const rules = JSON.parse(rulesJson['wordfilter/v1/rules']) as Array<{ src: string; dst: string }>
    expect(rules).toEqual([
      { src: 'soy', dst: 'onions' },
      { src: 'tbh', dst: 'desu' },
      { src: 'smh', dst: 'baka' },
    ])
    const sources = rules.map((rule) => rule.src.toLowerCase())
    expect(new Set(sources).size).toBe(sources.length)
    for (const rule of rules) {
      expect(rule.src).not.toBe('')
      expect(rule.src.toLowerCase()).not.toBe(rule.dst.toLowerCase())
      for (const src of sources) expect(rule.dst.toLowerCase()).not.toContain(src)
    }
    // wordfilter-challenge 0.3.0 requires publication-prefixed field paths;
    // a bare path such as "content" is rejected when the community is saved.
    const fieldNamesLine = rawPreset.split('\n').find((line) => line.includes('"wordfilter/v1/fieldNames":'))
    expect(fieldNamesLine).toBeDefined()
    const fieldNamesJson = JSON.parse(`{${fieldNamesLine!.replace(/^\s*\/\/\s*/, '').replace(/,\s*$/, '')}}`) as Record<string, string>
    const fieldNames = JSON.parse(fieldNamesJson['wordfilter/v1/fieldNames']) as string[]
    expect(fieldNames).toEqual(['comment.content', 'comment.title', 'commentEdit.content'])
    const publicationTypes = ['comment', 'vote', 'commentEdit', 'commentModeration', 'communityEdit']
    for (const fieldName of fieldNames) expect(publicationTypes).toContain(fieldName.split('.')[0])
    expect(rawPreset).toContain('wordfilter-challenge@0.4.0')
    expect(preset.boardSettings.settings?.challenges).not.toContainEqual(
      expect.objectContaining({ name: '@bitsocial/wordfilter-challenge' }),
    )
  })

  it('pins every challenge install command to a release that works with pkc-js 0.0.171', () => {
    // pkc-js 0.0.171 (bitsocial-cli 0.22.0) no longer passes challengeSettings to challenge
    // hooks. spam-blocker 0.1.19 and wordfilter 0.3.2 and older read it there: spam-blocker
    // then ignores its configured options, and wordfilter filters nothing and fails its
    // settings check, so the node refuses every edit of a board that uses it.
    const pins: Record<string, string> = {
      '@bitsocial/spam-blocker-challenge': '0.1.20',
      '@bitsocial/wordfilter-challenge': '0.4.0',
    }
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
    const files = [
      'README.md',
      'docker-compose.example.yml',
      'docker-compose.standalone.example.yml',
      'src/presets/community-defaults.jsonc',
      '.github/workflows/ci-docker-compose.yml',
    ]
    const seen = new Set<string>()
    for (const file of files) {
      const text = readFileSync(join(repoRoot, file), 'utf8')
      // A newly documented challenge must be added to pins, after checking which of its
      // releases works with the pkc-js that the pinned bitsocial-cli ships.
      for (const [, pkg] of text.matchAll(/challenge install ["']?(@?[\w.-]+(?:\/[\w.-]+)?)/g)) {
        expect(Object.keys(pins), `${file}: ${pkg}`).toContain(pkg)
      }
      for (const [pkg, version] of Object.entries(pins)) {
        const escaped = pkg.replace(/[/.-]/g, '\\$&')
        // The whole spec, prerelease or build suffix included, so @0.1.20-rc.1 does not pass as 0.1.20
        const pattern = new RegExp(`challenge install ["']?(${escaped}(?:@[\\w.+-]*\\w)?)`, 'g')
        for (const [, spec] of text.matchAll(pattern)) {
          seen.add(pkg)
          expect(spec, file).toBe(`${pkg}@${version}`)
        }
      }
    }
    expect([...seen].sort()).toEqual(Object.keys(pins).sort())
  })

  it('ships the comment.gallery features switched off, as keys the installed pkc-js declares', async () => {
    const preset = await loadCommunityDefaultsPreset()
    const features = preset.boardSettings.features as Record<string, unknown>

    // 0 = a post or reply may carry a link but no gallery (pkcprotocol/pkc-js#457).
    expect(features.maxPostGalleryItems).toBe(0)
    expect(features.maxReplyGalleryItems).toBe(0)

    // pkc-js's features schema is loose, so parseCommunityEditOptions accepts any key
    // and an unknown one is stored as an inert field. Compare against the keys the
    // schema declares, so a typo or a pkc-js too old to enforce a feature fails here.
    const communitySchemaPath = join(dirname(resolvePkcSchemaUtilPath()), '..', 'community', 'schema.js')
    const { CommunityFeaturesSchema } = await import(pathToFileURL(communitySchemaPath).href) as {
      CommunityFeaturesSchema: { shape: Record<string, unknown> }
    }
    const declared = Object.keys(CommunityFeaturesSchema.shape)
    expect(declared).toContain('noArchive')
    for (const key of Object.keys(features)) expect(declared).toContain(key)
  })

  it('loads a valid preset jsonc file with comments', async () => {
    const dir = tmpDir()
    const presetPath = join(dir, 'preset.jsonc')
    writeFileSync(presetPath, [
      '{',
      '  // Board settings comment',
      '  "boardSettings": {',
      '    "features": { "noUpvotes": true }',
      '  },',
      '  "boardManagerSettings": {',
      '    "perPage": 20 // inline comment',
      '  }',
      '}',
    ].join('\n'))

    const preset = await loadCommunityDefaultsPreset(presetPath)
    expect(preset.boardSettings.features?.noUpvotes).toBe(true)
    expect(preset.boardManagerSettings.perPage).toBe(20)
  })

  it('loads a valid preset jsonc file with trailing commas', async () => {
    const dir = tmpDir()
    const presetPath = join(dir, 'preset.jsonc')
    writeFileSync(presetPath, [
      '{',
      '  "boardSettings": {',
      '    "features": { "noUpvotes": true },',
      '  },',
      '  "boardManagerSettings": {',
      '    "perPage": 10,',
      '  },',
      '}',
    ].join('\n'))

    const preset = await loadCommunityDefaultsPreset(presetPath)
    expect(preset.boardSettings.features?.noUpvotes).toBe(true)
    expect(preset.boardManagerSettings.perPage).toBe(10)
  })

  it('throws when preset json is invalid', async () => {
    const dir = tmpDir()
    const presetPath = join(dir, 'bad.json')
    writeFileSync(presetPath, '{bad json')

    await expect(loadCommunityDefaultsPreset(presetPath)).rejects.toThrow('Invalid JSON')
  })

  it('loadCommunityDefaultsPresetRaw returns raw string with comments', () => {
    const dir = tmpDir()
    const presetPath = join(dir, 'preset.jsonc')
    const content = '// comment\n{"boardSettings": {}, "boardManagerSettings": {}}\n'
    writeFileSync(presetPath, content)

    const raw = loadCommunityDefaultsPresetRaw(presetPath)
    expect(raw).toBe(content)
    expect(raw).toContain('//')
  })

  it('throws when preset has invalid pseudonymity mode', async () => {
    const dir = tmpDir()
    const presetPath = join(dir, 'bad-shape.json')
    writeFileSync(presetPath, JSON.stringify({
      boardSettings: {
        features: { pseudonymityMode: 'wrong' },
      },
      boardManagerSettings: {},
    }))

    await expect(loadCommunityDefaultsPreset(presetPath)).rejects.toThrow('pseudonymityMode')
  })

  it('throws when preset has unsupported top-level keys', async () => {
    const dir = tmpDir()
    const presetPath = join(dir, 'bad-key.json')
    writeFileSync(presetPath, JSON.stringify({
      boardSettings: {},
      boardManagerSettings: {},
      title: 'x',
    }))

    await expect(loadCommunityDefaultsPreset(presetPath)).rejects.toThrow('Unrecognized key: "title"')
  })

  it('loads preset with moderationReasons in boardManagerSettings', async () => {
    const dir = tmpDir()
    const presetPath = join(dir, 'preset.json')
    writeFileSync(presetPath, JSON.stringify({
      boardSettings: {},
      boardManagerSettings: {
        moderationReasons: {
          archiveCapacity: 'custom capacity',
          purgeDeleted: 'custom purge',
          purgeCapacity: 'custom capacity purge',
          lockBumpLimit: 'custom bump lock',
        },
      },
    }))

    const preset = await loadCommunityDefaultsPreset(presetPath)
    expect(preset.boardManagerSettings.moderationReasons?.archiveCapacity).toBe('custom capacity')
    expect(preset.boardManagerSettings.moderationReasons?.purgeDeleted).toBe('custom purge')
    expect(preset.boardManagerSettings.moderationReasons?.purgeCapacity).toBe('custom capacity purge')
    expect(preset.boardManagerSettings.moderationReasons?.lockBumpLimit).toBe('custom bump lock')
  })
})

// Regression coverage for the pkc-js upgrades (0.0.22 -> 0.0.82 -> 0.0.85). The main
// entrypoint now resolves into `dist/bundled/`, which has no `schema/`
// directory, so deriving the schema-util path from it silently produced a
// non-existent path. Every other test in this file stubs the parser out, so
// only these exercise the real resolution against the installed pkc-js.
describe('pkc-js schema-util resolution', () => {
  beforeEach(() => {
    setParseCommunityEditOptionsOverrideForTests(undefined)
  })

  it('resolves schema-util to a file that exists in the installed pkc-js', () => {
    const schemaUtilPath = resolvePkcSchemaUtilPath()
    expect(existsSync(schemaUtilPath)).toBe(true)
    expect(schemaUtilPath.endsWith(join('schema', 'schema-util.js'))).toBe(true)
  })

  it('loads a working parseCommunityEditOptions from the installed pkc-js', async () => {
    const parse = await getParseCommunityEditOptions()
    expect(parse({ title: 'a board' })).toMatchObject({ title: 'a board' })
    expect(() => parse({ features: { pseudonymityMode: 'nope' } } as never)).toThrow()
  })

  it('accepts public wordfilter options in a custom preset', async () => {
    const parse = await getParseCommunityEditOptions()
    const rules = '[{"src":"soy","dst":"onions"},{"src":"tbh","dst":"desu"},{"src":"smh","dst":"baka"}]'
    const fieldNames = '["comment.content","comment.title","commentEdit.content"]'
    const parsed = parse({
      settings: {
        challenges: [{
          name: '@bitsocial/wordfilter-challenge',
          options: {
            'wordfilter/v1/rules': rules,
            'wordfilter/v1/fieldNames': fieldNames,
          },
          publicOptions: ['wordfilter/v1/rules', 'wordfilter/v1/fieldNames'],
        }],
      },
    })

    expect(parsed.settings?.challenges?.[0]).toMatchObject({
      name: '@bitsocial/wordfilter-challenge',
      options: {
        'wordfilter/v1/rules': rules,
        'wordfilter/v1/fieldNames': fieldNames,
      },
      publicOptions: ['wordfilter/v1/rules', 'wordfilter/v1/fieldNames'],
    })
  })

  it('validates the shipped community-defaults preset against the real pkc-js schema', async () => {
    const preset = await loadCommunityDefaultsPreset()
    expect(preset.boardSettings.features?.pseudonymityMode).toBe('per-post')
    expect(preset.boardSettings.settings?.challenges).toHaveLength(4)
    expect(preset.boardManagerSettings.perPage).toBe(15)
  })

  it('ships the 5chan page sorts with the bump limit in active-page-sort', async () => {
    const preset = await loadCommunityDefaultsPreset()
    const pages = preset.boardSettings.settings?.pages

    // Posts: only the bump order; the "new" sort is dropped now that 5chan derives
    // "creation date" locally (5chan-board-manager#16)
    expect(pages?.posts).toEqual([
      {
        name: '@pkcprotocol/active-page-sort',
        options: { noBumpKeywords: 'sage', bumpLimit: '300' },
        preloaded: true,
      },
    ])
    // Replies: the "old"/"new" keys 5chan requests, not oldFlat/newFlat
    expect(pages?.replies).toEqual([{ name: 'old', preloaded: true }, { name: 'new' }])
    expect(pages?.posts?.[0].options?.bumpLimit).toBe(String(preset.boardManagerSettings.bumpLimit))
  })

  it('ships no reasons for archiving or locking at the bump limit', async () => {
    const preset = await loadCommunityDefaultsPreset()
    expect(preset.boardManagerSettings.moderationReasons).not.toHaveProperty('archiveBumpLimit')
    expect(preset.boardManagerSettings.moderationReasons).not.toHaveProperty('lockBumpLimit')
  })

  // pkc-js 0.0.101 renamed exclude.role to exclude.roles and rejects the old key
  // (ERR_CHALLENGE_EXCLUDE_ROLE_FIELD_RENAMED), which fails `board add --apply-defaults`
  // on those nodes. The installed pkc-js predates the rename and accepts either key,
  // so assert the key directly, after the real parser has run.
  it('uses exclude.roles for the mod bypass in every shipped challenge', async () => {
    const preset = await loadCommunityDefaultsPreset()
    const challenges = preset.boardSettings.settings?.challenges ?? []
    expect(challenges).toHaveLength(4)
    for (const challenge of challenges) {
      expect(challenge.exclude).toContainEqual({ roles: ['moderator', 'admin', 'owner'] })
      for (const exclude of challenge.exclude ?? []) expect(exclude).not.toHaveProperty('role')
    }
  })
})

describe('buildMissingObjectPatch', () => {
  it('fills only missing nested values', () => {
    const patch = buildMissingObjectPatch(
      {
        noImages: false,
        nested: { keep: 1 },
      },
      {
        noImages: true,
        noVideos: true,
        nested: { keep: 2, add: 3 },
      },
    )

    expect(patch).toEqual({
      noVideos: true,
      nested: { add: 3 },
    })
  })

  it('overwrites arrays when they differ from existing value', () => {
    const patch = buildMissingObjectPatch(
      { items: [1, 2, 3] },
      { items: [4, 5, 6] },
    )

    expect(patch).toEqual({ items: [4, 5, 6] })
  })

  it('skips arrays when they are identical to existing value', () => {
    const patch = buildMissingObjectPatch(
      { items: [1, 2, 3] },
      { items: [1, 2, 3] },
    )

    expect(patch).toBeUndefined()
  })

  it('returns undefined when nothing is missing', () => {
    const patch = buildMissingObjectPatch(
      {
        noImages: false,
        nested: { keep: 1, add: 3 },
      },
      {
        noImages: true,
        nested: { keep: 2, add: 3 },
      },
    )

    expect(patch).toBeUndefined()
  })
})

describe('buildCommunityDefaultsPatch', () => {
  it('builds patch only for missing boardSettings values', () => {
    const community = createMockCommunity({
      features: { noUpvotes: false },
      settings: { challenges: [{ name: 'captcha' }] },
    })

    const { patch, changedFields } = buildCommunityDefaultsPatch(community, {
      boardSettings: {
        features: { noUpvotes: true, noDownvotes: true },
        settings: { challenges: [{ name: 'captcha-v2' }], fetchThumbnailUrls: false },
      },
      boardManagerSettings: {},
    })

    expect(changedFields).toEqual(['features', 'settings'])
    expect(patch).toEqual({
      features: { noDownvotes: true },
      settings: { challenges: [{ name: 'captcha-v2' }], fetchThumbnailUrls: false },
    })
  })
})

describe('buildCommunityDefaultsPatch settings', () => {
  // pkc-js replaces settings wholesale on edit, so a patch adding only `pages`
  // would wipe the board's challenges and other settings
  it('sends the board\'s current settings along with a missing settings key', () => {
    const challenges = [{ name: 'fail', options: { error: 'no' } }]
    const community = createMockCommunity({
      settings: { challenges, fetchThumbnailUrls: true, fetchThumbnailUrlsProxyUrl: 'https://proxy.example' },
    })
    const pages = { posts: [{ name: '@pkcprotocol/active-page-sort', preloaded: true }] }

    const { patch, changedFields } = buildCommunityDefaultsPatch(community, {
      boardSettings: { settings: { challenges, fetchThumbnailUrls: true, pages } },
      boardManagerSettings: {},
    })

    expect(changedFields).toEqual(['settings'])
    expect(patch).toEqual({
      settings: { challenges, fetchThumbnailUrls: true, fetchThumbnailUrlsProxyUrl: 'https://proxy.example', pages },
    })
  })

  it('keeps nested settings the patch does not change', () => {
    // The board already runs the preset's pages, but with another bump limit:
    // only pages.posts differs, so the patch must not drop pages.replies
    const replies = [{ name: 'old', preloaded: true }, { name: 'new' }]
    const community = createMockCommunity({
      settings: {
        fetchThumbnailUrls: true,
        pages: { posts: [{ name: '@pkcprotocol/active-page-sort', options: { bumpLimit: '300' }, preloaded: true }], replies },
      },
    })
    const posts = [{ name: '@pkcprotocol/active-page-sort', options: { bumpLimit: '250' }, preloaded: true }]

    const { patch } = buildCommunityDefaultsPatch(community, {
      boardSettings: { settings: { fetchThumbnailUrls: true, pages: { posts, replies } } },
      boardManagerSettings: {},
    })

    expect(patch).toEqual({ settings: { fetchThumbnailUrls: true, pages: { posts, replies } } })
  })

  it('leaves settings out of the patch when nothing in them is missing', () => {
    const community = createMockCommunity({ features: {}, settings: { fetchThumbnailUrls: true } })

    const { patch } = buildCommunityDefaultsPatch(community, {
      boardSettings: { features: { noUpvotes: true }, settings: { fetchThumbnailUrls: false } },
      boardManagerSettings: {},
    })

    expect(patch).toEqual({ features: { noUpvotes: true } })
  })
})

describe('applyCommunityDefaultsToBoard', () => {
  beforeEach(() => {
    mockConnect.mockReset()
  })

  it('applies defaults and edits community when patch is non-empty', async () => {
    const community = createMockCommunity({
      features: { noUpvotes: false },
      settings: {},
    })
    const instance = createMockPKCInstance(community)
    mockConnect.mockResolvedValue(instance)

    const result = await applyCommunityDefaultsToBoard('12D3KooWBoardKey', 'ws://localhost:9138', {
      boardSettings: {
        features: { noUpvotes: true, noDownvotes: true },
        settings: { fetchThumbnailUrls: false },
      },
      boardManagerSettings: {},
    })

    expect(result.applied).toBe(true)
    expect(result.changedFields).toEqual(['features', 'settings'])
    // By key, the board's identity: a name could point at another community by now
    expect(instance.getCommunity).toHaveBeenCalledWith({ publicKey: '12D3KooWBoardKey' })
    expect(community.edit).toHaveBeenCalledWith({
      features: { noDownvotes: true },
      settings: { fetchThumbnailUrls: false },
    })
    // The post sorts did not change, so the board's pages stay in the same order
    expect(result.holdArchivingUntilUpdatedAt).toBeUndefined()
    expect(instance.destroy).toHaveBeenCalledOnce()
  })

  // The board applies a settings edit at once but regenerates its pages in a later publish cycle.
  // The board manager started for a newly added board finds the sort already set, so it only waits
  // for those pages if it is given the hold.
  it('returns an archiving hold when the edit changes the board\'s post sorts', async () => {
    const updatedAt = Math.floor(Date.now() / 1000) + 3600
    const community = createMockCommunity({
      updatedAt,
      settings: { pages: { posts: [{ name: '@pkcprotocol/active-page-sort', options: { bumpLimit: '300' }, preloaded: true }] } },
    })
    mockConnect.mockResolvedValue(createMockPKCInstance(community))

    const result = await applyCommunityDefaultsToBoard('board.bso', 'ws://localhost:9138', {
      boardSettings: {
        settings: { pages: { posts: [{ name: '@pkcprotocol/active-page-sort', options: { bumpLimit: '250' }, preloaded: true }] } },
      },
      boardManagerSettings: {},
    })

    expect(result.applied).toBe(true)
    // Past both the record current at the edit and the edit's own second
    expect(result.holdArchivingUntilUpdatedAt).toBe(updatedAt + 1)
  })

  it('returns no-op when all defaults already exist', async () => {
    const community = createMockCommunity({
      features: { noUpvotes: false, noDownvotes: true },
      settings: { fetchThumbnailUrls: false },
    })
    const instance = createMockPKCInstance(community)
    mockConnect.mockResolvedValue(instance)

    const result = await applyCommunityDefaultsToBoard('board.bso', 'ws://localhost:9138', {
      boardSettings: {
        features: { noUpvotes: true, noDownvotes: true },
        settings: { fetchThumbnailUrls: false },
      },
      boardManagerSettings: {},
    })

    expect(result).toEqual({ applied: false, changedFields: [] })
    expect(community.edit).not.toHaveBeenCalled()
    expect(instance.destroy).toHaveBeenCalledOnce()
  })

  it('destroys PKC instance even when community lookup fails', async () => {
    const destroy = vi.fn<PKCInstance['destroy']>().mockResolvedValue(undefined)
    const getCommunity = vi.fn<PKCInstance['getCommunity']>().mockRejectedValue(new Error('lookup failed'))
    const instance = { getCommunity, destroy } as unknown as PKCInstance
    mockConnect.mockResolvedValue(instance)

    await expect(applyCommunityDefaultsToBoard('board.bso', 'ws://localhost:9138', {
      boardSettings: {},
      boardManagerSettings: {},
    })).rejects.toThrow('lookup failed')
    expect(destroy).toHaveBeenCalledOnce()
  })
})
