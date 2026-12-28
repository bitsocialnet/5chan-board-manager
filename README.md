# 5chan Board Manager

A CLI tool that implements 4chan-style thread auto-archiving and purging for 5chan boards.

### Feature 1: Thread limit / auto-archive

- After each board update, determine thread positions in active sort
- Filter out pinned threads (they're exempt)
- Count non-pinned threads; any beyond position `per_page × pages` → archive via `createCommentModeration({ commentModeration: { archived: true } })`
- Archived threads are read-only (pkc-js already enforces this)

### Feature 2: Bump limit and sage

The board's bump order comes from [`@pkcprotocol/active-page-sort`](https://github.com/pkcprotocol/active-page-sort), which the default preset installs as the board's `active` post sort (see [Page sorts](#page-sorts)):

- A reply whose content has a line equal to `sage` does not bump its thread
- Past `bump_limit` replies a thread stays **open** and keeps taking replies, but none of them bump it. It sinks, and is archived when it falls off the last page (Feature 1), as on 4chan. A `sage` reply still counts toward the limit
- The board manager does not archive or lock threads at the bump limit. Instead it writes the board's `bumpLimit` into the sort's `bumpLimit` option: `5chan board add --apply-defaults` writes the board's own value, and each time a board manager starts it puts the configured value back if they differ (the board manager config is the source of truth). A change through `board edit --bump-limit`, `defaults set --bump-limit` or a config file restarts the board manager, which then updates the sort. After changing the limit it holds capacity archiving until the board publishes a record generated after the edit (a few publish cycles; a quiet board republishes at least every 15 minutes), because until then the pages are still ordered by the old limit. The hold is kept in `state.json`, so a board manager restarted in the meantime keeps holding. `5chan board add --apply-defaults` sets the same hold in the new board's `state.json` when applying the preset changed the board's post sorts
- A board whose `settings.pages` does not name `@pkcprotocol/active-page-sort` (by registry `name`; `path:` entries are left alone) has **no bump limit**; the board manager logs that `bumpLimit` has no effect there
- Threads archived at the bump limit by earlier versions stay archived

### Feature 3: Delayed purge

- Track when threads were archived
- After `archive_purge_seconds` has elapsed since archiving → purge via `createCommentModeration({ commentModeration: { purged: true } })`
- Purging is time-based rather than activity-based, so it also runs on a periodic sweep (`PURGE_SWEEP_INTERVAL_SECONDS`, default 60s) instead of only when a `community.update` event arrives. Without the sweep, a board that went quiet after archiving would keep expired threads in the archive until unrelated activity woke the manager.

**Recovering archive retention.** Only entries in the board's `state.json` have a purge deadline. Removing and re-adding the board deletes that history. A missing, unreadable or corrupt state file also starts the manager with an empty archive history. It cannot distinguish an old automatic archive from one a moderator archived by hand, so neither gets a new deadline. New archives still expire as usual. The capacity rule for boards without an archive below still applies.

To preserve existing deadlines, stop the manager before removing the board, keep a private backup of its `state.json` (it also contains signing keys), and restore it to the same board's directory before restarting. Without a trusted backup, review older archives manually.

### Feature 4: Boards without an archive

A board whose community record sets `features.noArchive: true` has no archive, like 4chan's /b/ and /trash/:

- Threads beyond position `per_page × pages` are purged right away via `createCommentModeration({ commentModeration: { purged: true } })` instead of archived
- Threads past `bump_limit` are not locked: like on any other board they sink in the bump order and are purged once they fall past capacity
- Threads archived earlier, by the board manager or by hand, are purged once they are past capacity, since clients no longer list an archive for the board. Ones the board manager archived also still expire through `archive_purge_seconds`
- The flag is read from the community on every update, so it takes effect without restarting the board manager. pkc-js rejects archive moderations on such a board, and 5chan hides its archive

Turn it on with bitsocial-cli (`bitsocial community edit <address> --features.noArchive`), or by uncommenting `noArchive` in the preset before running `5chan board add`.

### Feature 5: Author-deleted comment purging

- On each update, scan comments and replies for `deleted === true`
- Purge via `createCommentModeration({ commentModeration: { purged: true } })`
- Duplicate purge moderations (if the board hasn't processed prior purge yet) are harmless no-ops

### Multi-file posts (`comment.gallery`)

pkc-js 0.0.132 adds `comment.gallery`, a list of extra media links on a post or reply next to `link`. A board only accepts galleries when its community record sets `features.maxPostGalleryItems` and `features.maxReplyGalleryItems`; absent or `0` rejects any publication that carries a gallery.

The preset sets both to `0`: a post or reply may have a `link` but no gallery, like 4chan's one file per post. The count is on top of `link`, because `requirePostLink` and `requirePostLinkIsMedia` only look at `link`, so a board that allows 4 files per post sets `maxPostGalleryItems: 3`. `noImages`, `noVideos`, `noAudio` and their reply versions apply to every gallery item as well.

Raise the limits in the preset before running `5chan board add`, or on an existing board with bitsocial-cli (`bitsocial community edit <address> --features.maxPostGalleryItems 3 --features.maxReplyGalleryItems 3`). bitsocial-cli enforces them from 0.19.119 (pkc-js 0.0.132), so every version the board manager supports does. The 5chan frontend does not render or publish galleries yet, so until it does, raising the limits only affects other clients.

### Config Directory Layout

Config and state are stored per-board under `~/.config/5chan/`, managed via `5chan board add/edit/remove` or manual editing. Each board has a directory named after the **public key of its community**:

```
~/.config/5chan/
├── .layout-version                # written by 5chan, see "Upgrading from 0.2.x"
├── global.json                    # shared settings (rpcUrl, defaults)
└── boards/
    ├── 12D3KooWGC8B.../
    │   ├── config.json            # { "publicKey": "12D3KooWGC8B..." }
    │   ├── state.json             # auto-created (signers, archivedThreads)
    │   └── state.json.lock        # transient lock file
    ├── 12D3KooWAbc1.../
    │   └── config.json            # { "publicKey": "12D3KooWAbc1...", "bumpLimit": 500 }
    └── 12D3KooWXyz9.../
        └── config.json            # { "publicKey": "12D3KooWXyz9...", "moderationReasons": { ... } }
```

- **The public key is the board's identity.** It does not change when the board is renamed, so nothing on disk moves when a board gets a name (`random.bso`) or a new one.
- **The name is not stored.** bitsocial-cli owns it, and 5chan reads it from there whenever it shows or logs a board. `5chan board add/edit/remove` take a name or a public key, and `5chan board list` prints both.
- **bitsocial-cli must be running** for every `5chan board` command and for `5chan start`. They fail with an error when the RPC node is unreachable.
- **The community must be hosted by that bitsocial-cli.** A board whose community lives on another node fails to start (`FAILED:` with `is not hosted by the RPC node`), while the other boards run normally. Giving the manager its moderator role and writing the bump limit into the page sort are edits of the community itself, which only its own node can make. `5chan board add` refuses such a community; `5chan board remove <publicKey>` deletes a board that ended up in this state.
- **`publicKey` must match the directory name.** A directory whose `config.json` names another key, or does not load, is reported (`cannot load board directory ...` in the log, `FAILED:` on start, a warning in `5chan board list`) and skipped. The other boards run normally. `5chan board remove <directory name>` deletes such a directory.
- 5chan only writes a board's `config.json` from a `5chan board` command. The running daemon never changes it.

**global.json** (optional):
```json
{
  "rpcUrl": "ws://localhost:9138",
  "defaults": {
    "perPage": 15,
    "pages": 10,
    "bumpLimit": 300,
    "archivePurgeSeconds": 172800,
    "moderationReasons": {
      "archiveCapacity": "5chan board manager: thread archived — exceeded board capacity",
      "purgeArchived": "5chan board manager: thread purged — archive retention expired",
      "purgeDeleted": "5chan board manager: content purged — author-deleted",
      "purgeCapacity": "5chan board manager: thread purged — exceeded board capacity"
    }
  }
}
```

**Minimal config:** a single directory `boards/<publicKey>/config.json` containing `{ "publicKey": "<publicKey>" }`. `bitsocial community list` shows each community's public key.

All fields except each board's `publicKey` are optional:
- `rpcUrl` — falls back to `PKC_RPC_WS_URL` env var, then `ws://localhost:9138`
- `defaults` — applied to all boards unless overridden per-board
- Per-board fields (`perPage`, `pages`, `bumpLimit`, `archivePurgeSeconds`, `moderationReasons`) override `defaults`
- `moderationReasons` — optional object with `archiveCapacity`, `purgeArchived`, `purgeDeleted`, `purgeCapacity` string fields (`purgeCapacity` applies only to boards without an archive). `archiveBumpLimit` and `lockBumpLimit` are deprecated: still accepted so older configs load, but ignored (a warning is logged), since threads at the bump limit are no longer archived or locked. Per-board values override defaults per-field (not the whole object). These reason strings are passed to `createCommentModeration()` so PKC clients can display why a thread was archived or purged.
- A board directory is named after the `publicKey` in its `config.json`



## Installation

Docker is the only supported install path. The Compose examples on `master`
pin **Board Manager v0.4.0** [by digest](#updating-the-board-manager-image).
Maintainers update these pins manually, so the examples can lag behind new
releases and the generated commands below. Use the
[v0.4.0 command reference](https://github.com/bitsocialnet/5chan-board-manager/blob/v0.4.0/README.md#commands)
for the pinned image. Check an existing installation with
`docker compose exec 5chan 5chan --version`.

The v0.4.0 full-stack tests used bitsocial-cli 0.22.0. The board manager
needs **0.20.0 or newer** because its pkc-js 0.0.165 passes the logger to
`@pkcprotocol/active-page-sort`. The default preset also uses
`@bitsocial/spam-blocker-challenge`. If you run a
[standalone node](#standalone-bitsocial-cli-already-running), keep the
challenge packages and auth key in sync yourself.

### Updating the Board Manager image

The manager can administer the boards on your node. With host networking
it can also reach the host's loopback services. Pinning the image by digest
keeps a later push to the same tag from changing the code on the next pull.

Review the [release](https://github.com/bitsocialnet/5chan-board-manager/releases)
and its Docker publish run before upgrading. Inspect the tag you reviewed
(`0.4.0` here) and compare the top-level `Digest` with that run's published
digest. Use the multi-platform index, so Docker can select the right image
for your CPU.

```bash
docker buildx imagetools inspect ghcr.io/bitsocialnet/5chan-board-manager:0.4.0
```

In your existing Compose file, set the `5chan` service's `image` to
`ghcr.io/bitsocialnet/5chan-board-manager@sha256:<digest>`, replacing
`<digest>` with the 64 hex digits. Keep a copy of the previous image
reference for rollback. To update just the manager, run

```bash
docker compose pull 5chan
docker compose up -d --no-deps 5chan
docker compose ps 5chan
```

When maintaining these examples, review each new runtime release and check
the daemon version used in its full-stack test. Update both digest pins,
their version comments and the matching command reference in one PR.
Publishing a new tag alone leaves existing pins unchanged.

### Docker Compose (recommended)

#### Full stack (with bitsocial-cli)

If you **don't** already have [bitsocial-cli](https://github.com/bitsocialnet/bitsocial-cli) running, use the full stack compose file which boots both bitsocial-cli (PKC RPC server) and 5chan together.:

```bash
wget -O docker-compose.yml https://raw.githubusercontent.com/bitsocialnet/5chan-board-manager/master/docker-compose.example.yml
docker compose up -d

# Install the spam-blocker challenge referenced by the default preset
# (skip this only if you also remove spam-blocker entries from your preset
# or always use --skip-apply-defaults):
docker compose exec bitsocial bitsocial challenge install @bitsocial/spam-blocker-challenge@0.1.20

# Install the bump-order page sort referenced by the default preset
# (skip this only if you also remove the settings.pages posts entry from your
# preset or always use --skip-apply-defaults):
docker compose exec bitsocial bitsocial page-sort install @pkcprotocol/active-page-sort@0.1.0

# Optional (bitsocial-cli 0.22.0 or newer): install this before enabling the wordfilter preset example
docker compose exec bitsocial bitsocial challenge install @bitsocial/wordfilter-challenge@0.4.0

# Now add boards via 5chan board add (see Config Directory Layout above)
```

See [`docker-compose.example.yml`](docker-compose.example.yml) for the full configuration.

#### Quick usage (Docker, full stack)

Use this flow to create a new board with `bitsocial-cli` and immediately add it to 5chan.

> **Note:** The compose file ships with a pre-configured RPC auth key so both containers can connect out of the box. For production, replace it with your own random string:
> ```bash
> sed -i "s/TFCh0joRU60KwlfVaprP2uenw7NCdAwsBCF5UDoVg/$(openssl rand -base64 32 | tr -d '/+=')/g" docker-compose.yml
> ```

> **Note:** The container starts gracefully even with no boards configured — it waits for boards to be added and picks them up automatically via config hot-reload.

```bash
wget -O docker-compose.yml https://raw.githubusercontent.com/bitsocialnet/5chan-board-manager/master/docker-compose.example.yml
docker compose up -d

# Install the spam-blocker challenge referenced by the default preset
docker compose exec bitsocial bitsocial challenge install @bitsocial/spam-blocker-challenge@0.1.20

# Install the bump-order page sort referenced by the default preset
docker compose exec bitsocial bitsocial page-sort install @pkcprotocol/active-page-sort@0.1.0

# Optional (bitsocial-cli 0.22.0 or newer): install this before enabling the wordfilter preset example
docker compose exec bitsocial bitsocial challenge install @bitsocial/wordfilter-challenge@0.4.0

# Create a community (copy the created address from output)
docker compose exec bitsocial bitsocial community create \
  --title "My Board title" \
  --description "My Board description"

# Add the created community to 5chan board manager
docker compose exec -it 5chan 5chan board add <community-address>

# Verify it was added
docker compose exec 5chan 5chan board list

# You can load the board now by its address in 5chan or any other web ui
```

#### Upgrading to bitsocial-cli 0.22.0

bitsocial-cli 0.22.0 ships pkc-js 0.0.171, which stopped passing
`challengeSettings` to challenge hooks. Challenge packages installed for an
older bitsocial-cli read it from there, and they stay in the `bitsocial-data`
volume when you change the image tag:

- **spam-blocker 0.1.19 or older** gets no options and runs on its defaults.
  The default preset sets no spam-blocker options, so its boards behave the
  same; options you set yourself (`countryBlacklist`, `blockVpn`, ...) are
  silently ignored.
- **wordfilter 0.3.2 or older** sees no rules, so a board that has it approves
  every publication without filtering anything. Its settings check also fails,
  and pkc-js 0.0.171 runs every entry's check on each community edit, so the
  node refuses every edit of that board, including the manager's own.

Upgrade the challenges together with the image (full stack shown; on a
standalone node run the `bitsocial` commands directly):

```bash
# after setting the bitsocial image to 0.22.0 in docker-compose.yml:
docker compose pull && docker compose up -d
docker compose exec bitsocial bitsocial challenge install @bitsocial/spam-blocker-challenge@0.1.20
# only if you installed wordfilter:
docker compose exec bitsocial bitsocial challenge install @bitsocial/wordfilter-challenge@0.4.0
```

#### Standalone (bitsocial-cli already running)

If you **already** have bitsocial-cli running separately (on the host, in another compose stack, etc.), use the standalone compose file which only runs 5chan:

```bash
cp docker-compose.standalone.example.yml docker-compose.yml
# Edit PKC_RPC_WS_URL in docker-compose.yml — replace YOUR-AUTH-KEY with
# your bitsocial-cli auth key (see below for where to find it)
docker compose up -d
```

The auth key is in the `auth-key` file of bitsocial-cli's data directory. bitsocial-cli 0.27.0 and newer no longer print it in their logs:

```bash
docker exec <bitsocial-container> cat /data/bitsocial/auth-key  # bitsocial-cli in a container
cat ~/.local/share/bitsocial/auth-key                           # bitsocial-cli on a Linux host
```

Set `PKC_RPC_WS_URL` to the address of your existing instance, **including the auth key** as a path segment:

- **bitsocial-cli on the host (no container):** Use `ws://host.docker.internal:9138/YOUR-AUTH-KEY`. The example compose file includes `extra_hosts: ["host.docker.internal:host-gateway"]` so this works on Linux, macOS, and Windows. bitsocial-cli 0.26.0 and newer only accept connections from the host itself by default, so start the daemon with `bitsocial daemon --pkcRpcUrl ws://0.0.0.0:9138`. Other machines that can reach port 9138 can then connect too, if they have the auth key. `ws://` is not encrypted and the key is part of the URL, so block port 9138 from other networks in your firewall, and use an encrypted tunnel (e.g. WireGuard or SSH) when the board manager runs on another machine.
- **bitsocial-cli in another Docker container/network:** Use the container or service name, e.g. `ws://bitsocial:9138/YOUR-AUTH-KEY`, and make sure both containers share the same Docker network.

**You must install the spam-blocker challenge on your bitsocial-cli instance**, because the default preset (`src/presets/community-defaults.jsonc`) references it and `5chan board add --apply-defaults` will be rejected by the PKC RPC server if the challenge is missing:

```bash
bitsocial challenge install @bitsocial/spam-blocker-challenge@0.1.20
```

On bitsocial-cli 0.22.0 or newer, older challenge releases break board edits; see [Upgrading to bitsocial-cli 0.22.0](#upgrading-to-bitsocial-cli-0220).

If you do not want this dependency, remove both `@bitsocial/spam-blocker-challenge` entries from your preset (they are marked optional in the file) or use `--skip-apply-defaults`.

**You must also install the bump-order page sort** (bitsocial-cli 0.20.0 or newer, the board manager's minimum). The default preset names it in `settings.pages`, and the RPC server rejects `5chan board add --apply-defaults` with `ERR_RPC_CLIENT_PAGE_SORT_NAME_NOT_AVAILABLE_ON_SERVER` when it is missing:

```bash
bitsocial page-sort install @pkcprotocol/active-page-sort@0.1.0
```

Without it, remove the `@pkcprotocol/active-page-sort` entry from `settings.pages.posts` in your preset or use `--skip-apply-defaults`. The board then has no bump limit and no sage (see [Feature 2](#feature-2-bump-limit-and-sage)).

The bundled preset also contains a disabled wordfilter example. If you enable
it, install the challenge on the same bitsocial-cli instance first. Wordfilter
0.4.0 needs bitsocial-cli 0.22.0 or newer (pkc-js 0.0.171); the rest of the
board manager still works with 0.20.0:

```bash
bitsocial challenge install @bitsocial/wordfilter-challenge@0.4.0
```

See [`docker-compose.standalone.example.yml`](docker-compose.standalone.example.yml) for the configuration.

### Running commands inside Docker

Use `docker compose exec` to run additional `5chan` CLI commands inside the running container:

```bash
# Add a board
docker compose exec 5chan 5chan board add random.bso

# List configured boards
docker compose exec 5chan 5chan board list

# Edit a board's config
docker compose exec 5chan 5chan board edit random.bso --bump-limit 500

# Open a board's config in $EDITOR for interactive editing
docker compose exec 5chan 5chan board edit random.bso -i

# Reset a board field to global default
docker compose exec 5chan 5chan board edit random.bso --reset per-page

# Reset moderation reasons to defaults
docker compose exec 5chan 5chan board edit random.bso --reset moderation-reasons

# Set global defaults for all boards
docker compose exec 5chan 5chan defaults set --per-page 20 --bump-limit 500

# Open global defaults in $EDITOR for interactive editing
docker compose exec 5chan 5chan defaults set -i

# Remove a board
docker compose exec 5chan 5chan board remove random.bso
```

The container auto-reloads when files in the config directory change, so boards added/edited via `5chan board add/edit` take effect immediately without restarting.

### Build locally

```bash
docker build -t 5chan-board-manager .
docker run -d -v /path/to/data:/data 5chan-board-manager
```

### Data paths

| Container path | Description |
|---|---|
| `/data/5chan/global.json` | Global config (optional — rpcUrl, defaults) |
| `/data/5chan/boards/<publicKey>/config.json` | Per-board config (created by `5chan board add`) |
| `/data/5chan/boards/<publicKey>/state.json` | Per-board state (auto-created: signers, archived threads) |

### Board creation and defaults preset

If you are not using the Docker quick usage flow above, create the board with `bitsocial community create` first, then add it to 5chan with `5chan board add`.

> **Media rendering:** Keep `settings.fetchThumbnailUrls` enabled for 5chan boards. Bitsocial publications store media links, not uploaded media files, so clients need the thumbnail metadata fetched by the community node to know image and video dimensions before rendering. Without it, clients must fall back to generic containers that can size media poorly or cause layout shifts.
>
> The bundled preset enables this setting for new boards. By default, the community node fetches media links directly, which exposes the node's IP address to those hosts. Operators who need to hide the node's IP should also configure `settings.fetchThumbnailUrlsProxyUrl`.

Run `5chan board add --help` for full details on preset defaults flags (`--apply-defaults`, `--skip-apply-defaults`, `--interactive-apply-defaults`). In interactive terminals, defaults are shown with an `[A]ccept / [M]odify / [S]kip` prompt; choosing Modify opens the preset in `$EDITOR` as an annotated JSONC file with `//` comments explaining each field.

Preset JSONC is validated with Zod. Both plain JSON and JSONC (with `//` comments) are accepted as preset files.

`boardSettings` must follow pkc-js `CommunityEditOptions`:
https://github.com/pkcprotocol/pkc-js?tab=readme-ov-file#communityeditcommunityeditoptions

> **Moderator bypass:** The bundled preset exempts moderators from its challenges with `{ "roles": ["moderator", "admin", "owner"] }`. Nodes on pkc-js 0.0.101 or later reject the older `exclude.role` field (`ERR_CHALLENGE_EXCLUDE_ROLE_FIELD_RENAMED`), so custom presets must use `roles` as well. Nodes on older pkc-js accept `roles` but ignore it, so their moderators get the preset's challenges like other users.

Bundled preset JSONC defaults:
[`src/presets/community-defaults.jsonc`](src/presets/community-defaults.jsonc)

`boardSettings` is merged into `community.edit()` with "missing only" semantics (only absent values are applied). Because pkc-js replaces `settings` as a whole on edit, a patch that adds a missing `settings` key also sends the board's existing settings along with it, so its challenges and other settings are kept. `boardManagerSettings` is used as default values for `board add` config fields, and explicit CLI flags override these defaults.

The bundled preset file is `src/presets/community-defaults.jsonc`.

### Optional wordfilters

Wordfilters replace configured text in a publishing client before the
publication is signed. The community node then rejects any publication that
still contains a filtered source word. Consequently, enable wordfilters only
after the clients used by the board support the `wordfilter/v1` contract. An
older client cannot publish the unfiltered text; it receives the configured
challenge error instead.

The bundled preset contains a commented example with 4chan's classic filters,
`soy` -> `onions`, `tbh` -> `desu` and `smh` -> `baka`, applied to post and
reply content, comment-edit content, and post titles. To enable it for a new
board:

1. Install `@bitsocial/wordfilter-challenge@0.4.0` on the bitsocial-cli instance
   that hosts the community. It needs bitsocial-cli 0.22.0 or newer.
2. Run `5chan board add ADDRESS --interactive-apply-defaults`.
3. Choose **Modify**, uncomment the wordfilter challenge object, review the
   rule, then save the preset.

The active challenge object has this shape when configuring a custom preset or
editing an existing community's `settings.challenges` array:

```json
{
  "name": "@bitsocial/wordfilter-challenge",
  "description": "Replaces configured words before publications are signed.",
  "options": {
    "wordfilter/v1/rules": "[{\"src\":\"soy\",\"dst\":\"onions\"},{\"src\":\"tbh\",\"dst\":\"desu\"},{\"src\":\"smh\",\"dst\":\"baka\"}]",
    "wordfilter/v1/fieldNames": "[\"comment.content\",\"comment.title\",\"commentEdit.content\"]",
    "error": "This board replaces certain words. Please retry after refreshing the board."
  },
  "publicOptions": [
    "wordfilter/v1/rules",
    "wordfilter/v1/fieldNames",
    "error"
  ]
}
```

The two contract options must remain in `publicOptions`: publishing clients
need them to produce text the community will accept. Field paths start with
the publication type (`comment.content`, `commentEdit.content`,
`vote.author.displayName`, ...), as required by wordfilter-challenge 0.3.0 and newer;
bare paths such as `content` are rejected when the configuration is saved, and
clients written against the 0.2.0 bare-path format do not apply prefixed paths,
so their posts are rejected until they are updated. Rules are literal and
case-insensitive substring matches, not regular expressions and not
whole-word matches. This example matches `soy`, `Soy`, and `SOY`, and also
the `soy` inside `soybean` (which becomes `onionsbean`, exactly as on 4chan),
but not `s o y` or Unicode lookalikes.

Invalid rules within one wordfilter challenge are rejected when the community
configuration is saved. Each challenge allows at most 64 rules; source and
destination strings are limited to 128 characters; and replacements that could
loop or reintroduce another source in that challenge are rejected. Conflicts
between separate wordfilter challenges cannot be validated in isolation; they
surface during client application or as a publication rejection. See the
[`@bitsocial/wordfilter-challenge` contract](https://github.com/bitsocialnet/wordfilter-challenge#the-wordfilterv1-contract)
for the complete validation and client behavior.

### Page sorts

The bundled preset sets `settings.pages` (configurable page sorts, pkc-js 0.0.108+) to only what 5chan reads, instead of pkc-js's nine default post sorts and five reply sorts:

```jsonc
"pages": {
  "posts": [
    { "name": "@pkcprotocol/active-page-sort", "options": { "noBumpKeywords": "sage", "bumpLimit": "300" }, "preloaded": true }
  ],
  "replies": [{ "name": "old", "preloaded": true }, { "name": "new" }]
}
```

- **posts**: [`@pkcprotocol/active-page-sort`](https://github.com/pkcprotocol/active-page-sort) publishes the bump order under the `active` key 5chan reads (board, archive, catalog; the catalog's "reply count" and "creation date" orders are re-sorted client-side). It honours `sage` and the bump limit, see [Feature 2](#feature-2-bump-limit-and-sage). Its `bumpLimit` option is overwritten with the board's own `bumpLimit` when the preset is applied and when the board manager starts.
- **replies**: `old` (thread view, oldest first, embedded) and `new` (board-view reply preview, fetched on demand). 5chan requests these keys and flattens them client-side, so they are not `oldFlat`/`newFlat`.
- **Older 5chan clients**: 5chan v0.10.0 and older (desktop and Android builds not yet updated) fetch the posts `new` sort for the catalog's "creation date" option. To keep that option working for them, add `{ "name": "new" }` to `pages.posts` (not preloaded, so it costs no record bytes).

Requires `bitsocial page-sort install @pkcprotocol/active-page-sort@0.1.0` on the bitsocial-cli instance (0.20.0 or newer), see [Installation](#installation).

Notes for operators:

- Any change to `settings.pages` makes the community regenerate every CommentUpdate once, on its next pass; after that it is back to normal.
- Boards added before this preset have no `settings.pages`, so they keep pkc-js's default sorts and have no bump limit. The board manager never adds it on its own; add it with bitsocial-cli (below).
- Threads archived at the bump limit by earlier versions stay archived.

To add the page sorts to an existing board, install the sort (see above), then edit the community with a JSON file. `--jsonFile` merges objects into the board's current settings, so its challenges stay, and it replaces arrays as a whole. Use the board's own `bumpLimit` (the board manager corrects it on start anyway):

```bash
cat > pages.json <<'JSON'
{
  "settings": {
    "pages": {
      "posts": [{ "name": "@pkcprotocol/active-page-sort", "options": { "noBumpKeywords": "sage", "bumpLimit": "300" }, "preloaded": true }],
      "replies": [{ "name": "old", "preloaded": true }, { "name": "new" }]
    }
  }
}
JSON
docker compose cp pages.json bitsocial:/tmp/pages.json
docker compose exec bitsocial bitsocial community edit <board-address> -f /tmp/pages.json
```

## Commands

<!-- commands -->
* [`5chan board add BOARD`](#5chan-board-add-board)
* [`5chan board edit BOARD`](#5chan-board-edit-board)
* [`5chan board list`](#5chan-board-list)
* [`5chan board remove BOARD`](#5chan-board-remove-board)
* [`5chan defaults set`](#5chan-defaults-set)
* [`5chan help [COMMAND]`](#5chan-help-command)
* [`5chan logs`](#5chan-logs)
* [`5chan start`](#5chan-start)

## `5chan board add BOARD`

Add one or more boards to the config

```
USAGE
  $ 5chan board add BOARD... [--rpc-url <value>] [--per-page <value>] [--pages <value>] [--bump-limit <value>]
    [--archive-purge-seconds <value>] [--apply-defaults] [--skip-apply-defaults] [--interactive-apply-defaults]
    [--defaults-preset <value>]

ARGUMENTS
  BOARD...  Name or public key of the board(s) to add (one or more, space-separated)

FLAGS
  --apply-defaults                 Apply preset defaults silently (no prompts)
  --archive-purge-seconds=<value>  Seconds after archiving before purge
  --bump-limit=<value>             Bump limit for threads
  --defaults-preset=<value>        Path to a custom preset JSON file
  --interactive-apply-defaults     Interactively review and modify preset defaults before applying
  --pages=<value>                  Number of pages
  --per-page=<value>               Posts per page
  --rpc-url=<value>                PKC RPC WebSocket URL (default: rpcUrl in global.json, then PKC_RPC_WS_URL, then
                                   ws://localhost:9138)
  --skip-apply-defaults            Skip applying preset defaults

DESCRIPTION
  Add one or more boards to the config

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
  https://github.com/bitsocialnet/bitsocial-cli#bitsocial-community-edit-address

EXAMPLES
  $ 5chan board add random.bso

  $ 5chan board add random.bso tech.bso flash.bso

  $ 5chan board add tech.bso --bump-limit 500

  $ 5chan board add flash.bso --per-page 30 --pages 1

  $ 5chan board add my-board.bso --rpc-url ws://custom-host:9138

  $ 5chan board add my-board.bso --apply-defaults

  $ 5chan board add my-board.bso other-board.bso --apply-defaults

  $ 5chan board add my-board.bso --skip-apply-defaults

  $ 5chan board add my-board.bso --interactive-apply-defaults

  $ 5chan board add my-board.bso --apply-defaults --defaults-preset ./my-preset.json
```

_See code: [src/commands/board/add.ts](https://github.com/bitsocialnet/5chan-board-manager/blob/v0.4.2/src/commands/board/add.ts)_

## `5chan board edit BOARD`

Edit 5chan settings for an existing board

```
USAGE
  $ 5chan board edit BOARD [--rpc-url <value>] [-i | --per-page <value> | --pages <value> | --bump-limit <value>
    | --archive-purge-seconds <value> | --reset <value>]

ARGUMENTS
  BOARD  Name or public key of the board to edit

FLAGS
  -i, --interactive                    Open the board config in $EDITOR for interactive editing
      --archive-purge-seconds=<value>  Seconds after archiving before purge
      --bump-limit=<value>             Bump limit for threads
      --pages=<value>                  Number of pages
      --per-page=<value>               Posts per page
      --reset=<value>                  Comma-separated fields to reset to defaults (per-page, pages, bump-limit,
                                       archive-purge-seconds, moderation-reasons)
      --rpc-url=<value>                PKC RPC WebSocket URL (default: rpcUrl in global.json, then PKC_RPC_WS_URL, then
                                       ws://localhost:9138)

DESCRIPTION
  Edit 5chan settings for an existing board

  This command configures how 5chan manages the board (pagination, bump limits, archiving).
  The board is given by its community's name or public key. bitsocial-cli must be running:
  it is asked which community a name belongs to.
  Use --interactive (-i) to open the board config in $EDITOR for direct viewing/editing.
  To edit board settings (title, description, rules, etc.), use a WebUI or bitsocial-cli:
  https://github.com/bitsocialnet/bitsocial-cli#bitsocial-community-edit-address

EXAMPLES
  $ 5chan board edit tech.bso --bump-limit 500

  $ 5chan board edit flash.bso --per-page 30 --pages 1

  $ 5chan board edit random.bso --reset per-page,bump-limit

  $ 5chan board edit random.bso --per-page 20 --reset bump-limit

  $ 5chan board edit random.bso --reset moderation-reasons

  $ 5chan board edit random.bso --interactive

  $ 5chan board edit random.bso -i
```

_See code: [src/commands/board/edit.ts](https://github.com/bitsocialnet/5chan-board-manager/blob/v0.4.2/src/commands/board/edit.ts)_

## `5chan board list`

List the configured boards

```
USAGE
  $ 5chan board list [--rpc-url <value>]

FLAGS
  --rpc-url=<value>  PKC RPC WebSocket URL (default: rpcUrl in global.json, then PKC_RPC_WS_URL, then
                     ws://localhost:9138)

DESCRIPTION
  List the configured boards

  Prints one board per line: its name, then its public key. The name is read from
  bitsocial-cli, which must be running; a board without a name shows "-".

EXAMPLES
  $ 5chan board list
```

_See code: [src/commands/board/list.ts](https://github.com/bitsocialnet/5chan-board-manager/blob/v0.4.2/src/commands/board/list.ts)_

## `5chan board remove BOARD`

Remove a board from the config

```
USAGE
  $ 5chan board remove BOARD [--rpc-url <value>]

ARGUMENTS
  BOARD  Name or public key of the board to remove

FLAGS
  --rpc-url=<value>  PKC RPC WebSocket URL (default: rpcUrl in global.json, then PKC_RPC_WS_URL, then
                     ws://localhost:9138)

DESCRIPTION
  Remove a board from the config

  The board is given by its community's name or public key. bitsocial-cli must be
  running: it is asked which community a name belongs to.

  A board directory that "5chan board list" reports as not loading is removed by
  its directory name.

EXAMPLES
  $ 5chan board remove random.bso
```

_See code: [src/commands/board/remove.ts](https://github.com/bitsocialnet/5chan-board-manager/blob/v0.4.2/src/commands/board/remove.ts)_

## `5chan defaults set`

Set global default settings for all boards

```
USAGE
  $ 5chan defaults set [-i | --per-page <value> | --pages <value> | --bump-limit <value> | --archive-purge-seconds
    <value> | --reset <value>]

FLAGS
  -i, --interactive                    Open defaults in $EDITOR for interactive editing
      --archive-purge-seconds=<value>  Seconds after archiving before purge
      --bump-limit=<value>             Bump limit for threads
      --pages=<value>                  Number of pages
      --per-page=<value>               Posts per page
      --reset=<value>                  Comma-separated fields to remove from defaults (per-page, pages, bump-limit,
                                       archive-purge-seconds, moderation-reasons)

DESCRIPTION
  Set global default settings for all boards

  Defaults in global.json apply to every board unless overridden per-board.
  Use --interactive (-i) to open the defaults object in $EDITOR for direct editing.

EXAMPLES
  $ 5chan defaults set --per-page 20

  $ 5chan defaults set --bump-limit 500 --pages 10

  $ 5chan defaults set --reset per-page,bump-limit

  $ 5chan defaults set --per-page 20 --reset bump-limit

  $ 5chan defaults set --interactive

  $ 5chan defaults set -i
```

_See code: [src/commands/defaults/set.ts](https://github.com/bitsocialnet/5chan-board-manager/blob/v0.4.2/src/commands/defaults/set.ts)_

## `5chan help [COMMAND]`

Display help for 5chan.

```
USAGE
  $ 5chan help [COMMAND...] [-n]

ARGUMENTS
  [COMMAND...]  Command to show help for.

FLAGS
  -n, --nested-commands  Include all nested commands in the output.

DESCRIPTION
  Display help for 5chan.
```

_See code: [@oclif/plugin-help](https://github.com/oclif/plugin-help/blob/v6.2.37/src/commands/help.ts)_

## `5chan logs`

Read the latest 5chan daemon run, including rotated files. Use --follow to stream new entries.

```
USAGE
  $ 5chan logs [-f] [-n <value>] [--since <value>] [--until <value>] [--level log|error|trace] [--json]
    [--color] [--logPath <value>] [--stdout | --stderr]

FLAGS
  -f, --follow           Follow new entries across rotation and restarts
  -n, --tail=<value>     [default: all] Show the last N matching entries or "all"
      --[no-]color       Color human-readable output (automatic on terminals)
      --json             Print one JSON object per line
      --level=<option>   Show only entries at this level
                         <options: log|error|trace>
      --logPath=<value>  Specify the directory containing log files
      --since=<value>    Include entries since an ISO timestamp or relative time such as 30s, 5m, 2h or 1d
      --stderr           Only standard error and logger entries
      --stdout           Only standard output
      --until=<value>    Include entries up to an ISO timestamp or relative time

DESCRIPTION
  Read the latest 5chan daemon run, including rotated files. Use --follow to stream new entries.

EXAMPLES
  $ 5chan logs

  $ 5chan logs -f --level error

  $ 5chan logs -n 50 --json

  $ 5chan logs --since 5m --no-color

  $ 5chan logs --since 2026-01-02T13:23:37Z --until 2026-01-02T14:00:00Z

  $ 5chan logs --stdout -f
```

_See code: [src/commands/logs.ts](https://github.com/bitsocialnet/5chan-board-manager/blob/v0.4.2/src/commands/logs.ts)_

## `5chan start`

Start board managers for all configured boards

```
USAGE
  $ 5chan start [-c <value>] [--log-path <value>]

FLAGS
  -c, --config-dir=<value>  Path to config directory (overrides default)
      --log-path=<value>    [default: /home/runner/.local/state/5chan] Directory to store daemon log files

DESCRIPTION
  Start board managers for all configured boards

  Board managers enforce imageboard-style thread lifecycle rules on each board:
  - Archive threads that exceed board capacity (perPage × pages)
  - Keep each board's @pkcprotocol/active-page-sort bump limit in sync with its bumpLimit
  - Purge archived threads after the retention period expires
  - Purge author-deleted threads and replies

  The config directory is watched for changes; boards are hot-reloaded
  (added, removed, or restarted) without requiring a full restart.

  Daemon output is written to a rotated log file (default: /home/runner/.local/state/5chan).
  View it with `5chan logs`. stderr is suppressed on the terminal; real
  uncaught errors still reach the terminal.

EXAMPLES
  $ 5chan start

  $ 5chan start --config-dir /path/to/config

  $ 5chan start --log-path /var/log/5chan
```

_See code: [src/commands/start.ts](https://github.com/bitsocialnet/5chan-board-manager/blob/v0.4.2/src/commands/start.ts)_
<!-- commandsstop -->

## Config Hot-Reload

`5chan start` watches the config directory (`boards/` and `global.json`) using chokidar with a 200ms debounce, plus a periodic reconcile (every 2s) that guarantees changes are picked up even if the OS watcher drops events (e.g. inotify queue overflow). Changes that arrive while a reload is already running are queued and applied right after it. When any config file changes:

1. Loads and validates the new config. A board directory that does not load is logged once and skipped; a board already running keeps running on the config it started with until its file is fixed
2. Diffs old vs new boards
3. Stops board managers for removed boards
4. Restarts board managers for boards with changed config
5. Starts board managers for added boards
6. Logs the delta: `config reloaded: +N added, -N removed, ~N changed, M running`

This means you can add, edit, or remove boards while the board manager is running — either by editing config files directly or by running `5chan board add/edit/remove` in another terminal. When global config changes (rpcUrl, defaults), all running boards are restarted.

A board whose manager fails to start, for example a board that has not yet been imported on the RPC node, is retried by the reconcile loop without a config change: 30 seconds after the failure, then with the delay doubling up to 10 minutes while it keeps failing. A change to that board's config retries it right away. This needs the daemon to be running: if every configured board fails to start when `5chan start` starts, it exits with an error (`All N board(s) failed to start`) and is retried only by the process restart policy.

## File Locking

Each board manager acquires a PID-based lock file (`{statePath}.lock`) to prevent concurrent board managers on the same board. On startup:

1. Attempts to create lock file exclusively (`wx` flag)
2. If lock exists, reads the PID and checks if it's still alive (`process.kill(pid, 0)`)
3. If alive — throws `Another board manager (PID N) is already running`
4. If stale — removes the old lock and retries

The lock is released after RPC cleanup and the final state save. Shutdown waits for a retry or reload already in progress so it can also stop any manager started by that pass.

## Purge Sweep

Archiving is driven by `community.update` events, because it depends on board activity (new threads pushing old ones past capacity). Purging is different: once a thread is archived, only the clock decides when its retention expires.

So the board manager also runs a periodic sweep that purges archived threads whose `archivePurgeSeconds` has elapsed, independent of update events. A board that goes quiet right after archiving would otherwise keep expired threads in the archive indefinitely, since nothing would trigger the update handler.

| Env var | Default | Purpose |
|---|---|---|
| `PURGE_SWEEP_INTERVAL_SECONDS` | `60` | How often to check for archived threads past their retention window. Set to `0` to disable the sweep and fall back to purging on update events only. |

The sweep does no network fetching — it reads the archived-thread timestamps already held in the state file, and only publishes when something is genuinely due. It is serialized against the update handler, so a thread is never purged twice concurrently.

## Author-Deleted Comment Purging

The board manager detects comments and replies that were deleted by their author (where `comment.deleted === true`) and purges them via `createCommentModeration({ commentModeration: { purged: true } })`. Once purged, the comment is removed from the board and won't appear in future listings. If a purge hasn't been processed yet, the next cycle may re-publish a redundant purge moderation, which is a harmless no-op.

## Auto Mod Signer Management

On startup for each board (using the internally-created PKC instance):

1. Check state JSON for a signer private key for this board's public key
2. If none exists, create one via `pkc.createSigner()` and save to state JSON
3. Check board roles via `community.roles` for the signer's address
4. If not a mod, auto-add via `community.edit()` (works because we run on `LocalCommunity` or `RpcLocalCommunity` — we own the board)

Logged via `pkc-logger` when creating signer or adding mod role.

## Board Renames

A board is stored under its community's public key, so renaming it in bitsocial-cli (from a key like `12D3KooW...` to `random.bso`, or from one name to another) changes nothing in the config directory:

- The directory, `config.json`, `state.json`, the lock and the mod signer stay where they are. No restart is needed.
- The running board manager loads the community again by its public key, because pkc-js stops delivering updates to a community loaded under its previous name, and keeps moderating. It logs each step:

  ```
  community <publicKey> is now addressed as <new name> (was <old name>)
  loading community <publicKey> again as <new name>: the one loaded before the rename receives no more updates
  community <publicKey> loaded again as <new name>, moderation continues
  ```

  If that fails it logs `failed to follow the rename of <publicKey> to <new name>, it is not moderated until this works, trying again in 30s: <error>`, and tries again every 30 seconds until the community loads.
- Moderations are addressed to the community's public key, not to its name.
- Renaming a community hides the comments signed with its previous name (this is pkc-js behaviour), so its pages start again from the threads posted after the rename.

A community's public key cannot be changed. To move a board to another community, `5chan board remove` it and `5chan board add` the other one: the new community gets its own mod signer.

## Upgrading from 0.2.x

Before 0.3.0 a board lived in `boards/<address>/` and its `config.json` held `"address"`, where the address was the board's name when it had one. The first `5chan start` (or `5chan board` command) after upgrading converts the config directory, once:

1. It asks bitsocial-cli for the public key of each board's community.
2. It moves the signer in `state.json` from the address to the public key, rewrites `config.json` to hold `publicKey` instead of `address`, and renames the directory to the public key. Archived-thread state and the mod signer are kept.
3. It writes `.layout-version` in the config directory, and logs `Moved board <address> to boards/<publicKey>/` for each board it renamed.

- **bitsocial-cli must be reachable.** If it is not, or a board's community cannot be found, nothing is changed and the command exits with an error; the next start tries again. In Docker the restart policy does that for you.
- **One process converts at a time.** A `5chan` command run while another is converting exits with `Another 5chan process is moving the config directory`; run it again once the first is done.
- **A `state.json` that does not parse is left as it is.** The board is still moved; it then starts with a new moderator signer, as it would have before the upgrade.
- **It runs once.** With `.layout-version` present, a `config.json` that still holds `address` is reported as an error and is not converted.
- **It is one-way.** A 0.2.x version does not find the boards of a converted directory, so back up the config directory first if you may need to downgrade.

## State Persistence

State is stored as `state.json` inside each board's directory (`boards/{publicKey}/state.json`), alongside the board's `config.json`.

```json
{
  "signers": {
    "<boardPublicKey>": { "privateKey": "..." }
  },
  "archivedThreads": {
    "<commentCid>": { "archivedTimestamp": 1234567890 }
  }
}
```

- **`signers`**: maps the board's public key → mod signer private key (auto-created if missing)
- **`archivedThreads`**: maps comment CID → archive metadata (entries removed on purge)
- **`holdArchivingUntilUpdatedAt`** (optional): set while capacity archiving waits for the board to publish pages sorted with a bump limit the board manager just wrote, or with post sorts `5chan board add --apply-defaults` just changed; removed once the board publishes a record with a later `updatedAt`
- State writes use atomic temp-then-rename to prevent corruption
- Loaded on startup, written on archive, entries removed on purge
- An archive or purge the board rejects (its `challengeverification` fails, e.g. after the signer lost its moderator role) is logged and undone in state, so it is retried like a publish that failed: a rejected archive's entry is removed from `archivedThreads`, and a rejected purge's entry is put back. A purge rejected because the board has no record of the comment counts as done, since the comment was already purged

## Cold Start

The script may start long after the board has been running. On first run, many threads may need locking/purging at once. No rate limiting is needed — same-node publishing has no pubsub overhead. The first cycle may be heavier; steady-state handles a few threads per update.

## Idempotency

Before archiving, checks the thread's `archived` property. Skips if already archived (pkc-js throws on duplicate moderation actions).

## Logging

Uses `pkc-logger` (same logger as the pkc-js ecosystem). Key events logged:

- Board manager start/stop
- Threads archived (with CID and reason)
- Bump limit written into `@pkcprotocol/active-page-sort`, or that it has no effect on a board without the sort
- Threads purged
- Author-deleted comments purged
- Config hot-reload events
- Mod role auto-added
- Errors

**Tags.** A line about a board or a comment carries identifiers as tags, printed in brackets after the namespace:

```
bitsocial:5chan-board-manager:archiver [publicKey=12D3KooW..., name=random.bso, cid=Qm...] archiving thread Qm... (...)
bitsocial:5chan-board-manager [publicKey=12D3KooW..., name=random.bso] stopping board manager for changed board 12D3KooW...
```

| Tag | On | Value |
| --- | --- | --- |
| `publicKey` | Every line about a board, from the board manager and from the supervisor that starts and stops it | The public key of the board's community |
| `name` | The same lines, once bitsocial-cli has been reached | The community's name. Left out for a community without one. It follows a rename |
| `cid` | Lines about a comment (archive, purge, and their failures) | The comment's CID |
| `parentCid` | Lines about a reply | The CID of the comment it replies to |

These are the keys pkc-js and bitsocial-cli use for their own lines, so one search finds a board or a comment in both logs:

```bash
5chan logs | grep -F "publicKey=$KEY"      # everything about one board, including why it stopped or failed to start
5chan logs | grep -F "name=random.bso"     # the same by name, for lines logged after the RPC connection
5chan logs | grep -F "cid=$CID"            # one comment; does not match parentCid=
5chan logs | grep -F "parentCid=$CID"      # the replies of one comment
```

- A line logged before the RPC connection, such as a start failure while bitsocial-cli is down, has `publicKey` but no `name`.
- Lines that are not about one board (`config reloaded: ...`) have no tags.

**Daemon logs.** On Linux, `5chan start` writes to `$XDG_STATE_HOME/5chan/`
(`/data/5chan/` inside Docker). Override this with `start --log-path DIR`
and read the same directory with `logs --logPath DIR`. Standard output also
goes to the terminal. Standard error goes to the log, with uncaught errors
also shown on the terminal.

Each run starts a private `5chan_daemon_<timestamp>.jsonl` file. At 20 MB
the writer continues in `.1.jsonl`, `.2.jsonl` and so on. It preserves whole
entries, even if a single entry exceeds 20 MB. The daemon keeps up to five
runs and removes the oldest complete parts to keep the total within 100 MB.
The current part stays intact.

**Upgrade note.** Scripts reading the former `.log` files should switch to
`5chan logs --json`. Each JSON line contains `seq` (sequence within this run),
`time` (Unix milliseconds), `level`, `namespace`, `msg` and `tags`. Direct
stream writes use the `stdout` or `stderr` namespace. The command still reads
existing text runs. For those files it infers the level from the stream.

The command reads the latest run in part order and applies filters before
`--tail`. Use `--level log`, `--level error` or `--level trace` for one level.
Time bounds include the specified timestamps. Text uses color on terminals
unless `NO_COLOR` is set. Use `--color` or `--no-color` to override it.

```bash
docker compose exec 5chan 5chan logs        # dump latest log
docker compose exec 5chan 5chan logs -f     # stream live
docker compose exec 5chan 5chan logs --stderr -f   # logger entries and standard error
docker compose exec 5chan 5chan logs --level error --since 1h --json
docker compose exec 5chan 5chan logs --since 2026-04-24T10:00:00Z --until 2026-04-24T11:00:00Z --no-color
```

**Docker:** debug logging is **off** by default. The example compose files set
`DEBUG=bitsocial:5chan-board-manager*` on the `5chan` service so daemon output
flows into the log file. Because stderr is no longer teed to the terminal,
`docker logs` will be quieter than before — use `5chan logs` to see the full
debug stream. To disable debug logging, drop the variable from your compose
file (or override it to empty):

```yaml
environment:
  DEBUG: ""
```

To broaden the captured namespaces (e.g. to include pkc-js events), widen `DEBUG`:

```yaml
environment:
  DEBUG: "bitsocial:5chan-board-manager*,pkc*,pkc-js*"
```

## Heartbeat & Health Check

`5chan start` exits with status 1 if an established RPC connection drops, even
if the socket reconnects: the SDK's previous community subscriptions are no
longer valid. The example Docker Compose files use `restart: unless-stopped`,
so Docker starts a fresh daemon with fresh subscriptions and the existing
signers/archive state. An unavailable RPC at startup also triggers this restart
path. RPC startup is limited to 30 seconds, and shutdown is limited to 10 seconds
if SDK work or cleanup is stuck. Deployments outside the example Compose files
must provide an equivalent process restart policy.

Each board manager runs a periodic heartbeat that:

- Logs a line per tick at trace level (`[board <addr>] heartbeat — last update: <ISO> (<n>s ago)`) so you can confirm the daemon is alive even when a board is idle. Visible with the default `DEBUG='bitsocial:5chan-board-manager*'`.
- Touches a shared heartbeat file (default `$XDG_STATE_HOME/5chan/heartbeat`, i.e. `/data/5chan/heartbeat` in Docker) for the Docker healthcheck to consume.
- If `now - lastUpdateAt` exceeds `HEARTBEAT_STALE_UPDATE_SECONDS`, an error-level `[board <addr>] no update events for <n>s` line is logged each tick. An idle board alone does not trigger a restart.

| Env var | Default | Purpose |
|---|---|---|
| `HEARTBEAT_INTERVAL_SECONDS` | `300` | Tick cadence. |
| `HEARTBEAT_STALE_UPDATE_SECONDS` | `1800` | If no `community.update` event has fired within this window, a stale-update warning is logged each tick. |
| `HEARTBEAT_FILE` | `<log-path>/heartbeat` | Override the heartbeat file path (e.g. for tests). |

The example compose files include a healthcheck that reports `unhealthy` if the heartbeat file's mtime is older than 10 minutes — useful for `docker ps` and external watchdogs. The heartbeat checks timer liveness; RPC disconnect recovery works independently of it. A connected server that stops delivering updates still requires investigation of the stale-update warning.

## 4chan Board Behavior Reference

### Board capacity

Total thread capacity = `per_page × pages`. Both are **configurable per board**.

| Setting | Range | Description |
|---------|-------|-------------|
| `per_page` | 15–30 | Threads per index page (e.g., /b/ = 15, /v/ = 20, /f/ = 30) |
| `pages` | 1–10 | Number of index pages (e.g., /f/ = 1, most boards = 10) |

Capacity examples: /b/ = 150, /v/ = 200, /f/ = 30.

### Thread lifecycle

1. **New thread created** → sits at top of page 1
2. **Bumped by replies** → moves back to top of page 1
3. **Sinks gradually** as newer threads get replies
4. **Falls off last page** → archived (read-only, ~48h)
5. **Purged** → permanently deleted from 4chan's servers

### Bumping

A reply moves the thread to the top of page 1. This is equivalent to PKC's **"active sort"**, which orders threads by `lastReplyTimestamp`. 5chan boards run `@pkcprotocol/active-page-sort` under the same key, which also skips `sage` replies and replies past the bump limit.

### Bump limit

Configurable per board (300–500+). After N replies, new replies no longer bump the thread, but it still accepts replies until it falls off the last page.

Examples: /b/ = 300, /3/ = 310, /v/ = 500.

### Pinned (sticky) threads

Sit at top of page 1, exempt from thread limit and archiving. "Pinned" and "sticky" are the same thing.

### Archive vs purge

- **Archived** = locked/read-only, still visible for ~48 hours
- **Purged** = permanently deleted from 4chan's servers
- Not all boards have archives (`is_archived` flag in API)

### Third-party archives

External services (archive.4plebs.org, desuarchive.org) independently scrape and preserve threads before purge.

### Other per-board settings from 4chan API

`image_limit`, `max_filesize`, `max_comment_chars`, `cooldowns`, `spoilers`, `country_flags`, `user_ids`, `forced_anon`, etc.

## Testing

Unit tests run under Vitest:

```bash
npm test
```

End-to-end tests run the real board manager against a real PKC RPC server:

```bash
npm run test:e2e
```

The e2e suite spawns its own Kubo (IPFS) daemon on random ports and an in-process PKC RPC server on port `19138`. All state is written to temp directories that are removed at teardown. No `bitsocial-cli` or docker-compose stack needs to be running. On first run the suite downloads the pinned Kubo release from GitHub, checks it against a pinned SHA-512 and caches it under `node_modules/.cache/kubo`; set `KUBO_BINARY` to use an existing `ipfs` binary instead.

To point the suite at an externally-running RPC instead (e.g. a long-lived docker-compose stack), set `PKC_RPC_WS_URL` before invoking the script — when set, global-setup skips spawning and uses the provided URL verbatim:

```bash
PKC_RPC_WS_URL=ws://localhost:9138/YOUR-AUTH-KEY npm run test:e2e
```

The in-process RPC server registers `@pkcprotocol/active-page-sort` (a devDependency) for the bump-limit tests; an external RPC server needs it installed (`bitsocial page-sort install @pkcprotocol/active-page-sort@0.1.0`).

The in-process RPC server also has a test name resolver, so a test can give a community a `.bso` name. The named-board test is skipped against an external RPC server, which has no such resolver.

## Differences from 4chan

| Behavior | 4chan | This module |
|----------|------|-------------|
| **Bump limit** | Threads past bump limit still accept replies — they just stop rising in the catalog | Same, applied by `@pkcprotocol/active-page-sort`. A board that does not run the sort has no bump limit |
| **Sage** | Replying with `sage` in the email field prevents the thread from being bumped | A reply whose content has a line equal to `sage` does not bump the thread, applied by `@pkcprotocol/active-page-sort` |
| **Image limit** | Per-thread image limit (e.g., 150 images on /b/) after which no more images can be posted | Not implemented — pkc-js has its own file-size constraints but no per-thread image count limit |

## PKC-js Implementation

### Architecture

External module using pkc-js's public API:

- No pkc-js core modifications needed
- Uses `pkc.createCommentModeration()` for both archiving and purging
- Listens to board `update` events (via `community.on('update', ...)`) to detect new posts
- Gets thread positions from the board's `active` sort, embedded (`community.posts.pages.active`) or by CID (`community.posts.pageCids.active`), in published order; only a board without an `active` sort falls back to sorting its preloaded page by `lastReplyTimestamp` descending (then `postNumber`)

### Configurable settings

Uses 4chan field names for interoperability.

| Setting | Default | 4chan range | Description |
|---------|---------|-------------|-------------|
| `per_page` | 15 | 15–30 | Threads per index page |
| `pages` | 10 | 1–10 | Number of index pages |
| `bump_limit` | 300 | 300–500 | Replies after which new replies stop bumping the thread; written into `@pkcprotocol/active-page-sort`'s `bumpLimit` option |
| `archive_purge_seconds` | 172800 (48h) | ~48h | Seconds before archived posts are purged (no 4chan equivalent, 4chan uses ~48h) |
| `moderationReasons` | (see below) | — | Reason strings passed to `createCommentModeration()`. Fields: `archiveCapacity`, `purgeArchived`, `purgeDeleted`, `purgeCapacity` (`archiveBumpLimit` and `lockBumpLimit` are deprecated and ignored) |

**Max active threads** = `per_page × pages` (default: 150)

### API note

Cannot do `community.posts.getPage("active")`. Must either:

1. Use the embedded `community.posts.pages.active`, or `community.posts.pageCids.active` to get the CID and fetch that page, following `nextCid` in both cases
2. Or, when the board publishes no `active` sort, fall back to sorting preloaded pages by `lastReplyTimestamp` descending, then `postNumber` (approximates the built-in active sort; ignores sage and the bump limit)

### Board record size constraint

The entire board IPFS record is capped at 1MB (`MAX_FILE_SIZE_BYTES_FOR_COMMUNITY_IPFS`). `community.posts.pages.hot` is preloaded into the record with whatever space remains after the rest of the record (title, description, roles, challenges, etc.).

- If the preloaded page has **no `nextCid`**, it contains all posts — no pagination needed
- If `nextCid` **is present**, additional pages must be fetched via `community.posts.getPage({ cid: nextCid })`
- `community.posts.pageCids.active` provides the CID of the first active-sorted page, which is the sort order the board manager needs

Reference: `pkc-js/src/community/community-client-manager.ts`, `pkc-js/src/runtime/node/community/local-community.ts`

### Module flow

```
1. Create PKC instance internally from the provided pkcRpcUrl
2. Load state JSON; get or create signer for this board via `pkc.createSigner()`
3. Get board (`LocalCommunity` or `RpcLocalCommunity`)
4. Check board roles via `community.roles`; if missing, call `community.edit()` to add as mod
5. Acquire file lock to prevent concurrent board managers on same board
6. Call `community.update()`
7. On the first 'update' event that carries the board's settings (once per start):
   - If `settings.pages.posts` names `@pkcprotocol/active-page-sort` and its `bumpLimit` option differs from `bump_limit`, `community.edit()` it (sending the whole settings object); log a warning and carry on if the edit fails
   - After a successful edit, skip step (d) until an update carries a record whose `updatedAt` is more than one past both the pre-edit record's `updatedAt` and the edit time
   - Otherwise log that `bump_limit` has no effect on this board
8. On each 'update' event:
   a. Determine thread source (three scenarios):
      1. pages.active or pageCids.active exists → use it in published order, paginate via nextCid
      2. No active sort → use the preloaded page, sort by lastReplyTimestamp desc then postNumber
      3. Neither exists → no posts, return early
   b. Walk through pages to build full ordered list of threads
   c. Filter out pinned threads
   d. For each non-pinned thread beyond position (per_page * pages):
      - Skip if already archived
      - createCommentModeration({ archived: true }) and publish
      - Record archivedTimestamp in state file
   e. For each archived thread where (now - archivedAt) > archive_purge_seconds:
      - createCommentModeration({ purged: true }) and publish
      - Remove from state file
   f. For each author-deleted comment/reply:
      - createCommentModeration({ purged: true }) and publish

9. Every PURGE_SWEEP_INTERVAL_SECONDS, independent of update events (skipped when set to 0):
   - Run step (e) again, so time-based purging still happens on a quiet board
```

### Key pkc-js APIs used

| API | Purpose |
|-----|---------|
| `pkc.createCommentModeration()` | Archive and purge threads |
| `commentModeration.publish()` | Publish the moderation action |
| `community.posts.pageCids.active` | Get active sort page CID |
| `community.posts.pages.hot` | Preloaded first page (for calculating active sort) |
| `community.on('update', ...)` | Listen for new posts/updates |
| `page.nextCid` | Paginate through multi-page feeds |

### Key pkc-js source files (reference only, not modified)

| File | Relevant code |
|------|--------------|
| `src/pkc/pkc.ts` | `createCommentModeration()` definition |
| `src/publications/comment-moderation/schema.ts` | ModeratorOptionsSchema with `archived`, `purged` fields |
| `src/runtime/node/community/local-community.ts` | Existing archived check that blocks replies |
| `src/runtime/node/community/db-handler.ts` | `queryPostsWithActiveScore()` — active sort CTE |
| `src/pages/util.ts` | Sort type definitions and scoring functions |
