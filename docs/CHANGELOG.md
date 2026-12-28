# Changelog

## [0.4.2](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.4.1...v0.4.2) (2026-12-28)

### Bug Fixes

* keep clean installs working with Node 22 and npm 10 ([#47](https://github.com/bitsocialnet/5chan-board-manager/issues/47)) ([49ae2c5](https://github.com/bitsocialnet/5chan-board-manager/commit/49ae2c52745ce32becbf03e13389ac233bc8c5d5))

## [0.4.1](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.4.0...v0.4.1) (2026-12-28)

## [0.4.0](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.3.10...v0.4.0) (2026-12-28)

### ⚠ BREAKING CHANGES

* **logs:** the daemon now writes JSONL by default. Use 5chan logs --json for scripts. Existing text logs remain readable.

### Features

* **logs:** rotate structured daemon logs and follow every part ([#45](https://github.com/bitsocialnet/5chan-board-manager/issues/45)) ([4bb3543](https://github.com/bitsocialnet/5chan-board-manager/commit/4bb3543e430deff5fd2c4f6c98dd09d2e85e3848)), closes [#31](https://github.com/bitsocialnet/5chan-board-manager/issues/31)

## [0.3.10](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.3.9...v0.3.10) (2026-12-28)

### Bug Fixes

* describe RPC connection and runtime errors ([#42](https://github.com/bitsocialnet/5chan-board-manager/issues/42)) ([a73aa15](https://github.com/bitsocialnet/5chan-board-manager/commit/a73aa152814df643d492fb4e7898fc87888e62ae)), closes [#23](https://github.com/bitsocialnet/5chan-board-manager/issues/23) [#35](https://github.com/bitsocialnet/5chan-board-manager/issues/35)

## [0.3.9](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.3.8...v0.3.9) (2026-12-28)

## [0.3.8](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.3.7...v0.3.8) (2026-12-28)

### Bug Fixes

* preserve a new board lock when timestamps match ([#44](https://github.com/bitsocialnet/5chan-board-manager/issues/44)) ([303c89b](https://github.com/bitsocialnet/5chan-board-manager/commit/303c89b09f978cb4b5ab02cbaa91e7e029896798))

## [0.3.7](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.3.6...v0.3.7) (2026-12-28)

### Bug Fixes

* preserve board state and recover from failed starts ([#27](https://github.com/bitsocialnet/5chan-board-manager/issues/27)) ([b86dbf6](https://github.com/bitsocialnet/5chan-board-manager/commit/b86dbf634644577610b134493b46a435f9bc2f0b)), closes [#25](https://github.com/bitsocialnet/5chan-board-manager/issues/25)

## [0.3.6](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.3.5...v0.3.6) (2026-12-19)

## [0.3.5](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.3.4...v0.3.5) (2026-12-19)

### Bug Fixes

* **deps:** upgrade @pkcprotocol/pkc-js 0.0.189 -> 0.0.194 ([#39](https://github.com/bitsocialnet/5chan-board-manager/issues/39)) ([e0a88a1](https://github.com/bitsocialnet/5chan-board-manager/commit/e0a88a18f12d6672d8d7e0019f226fbf4e783a2f))

## [0.3.4](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.3.3...v0.3.4) (2026-12-15)

### Bug Fixes

* **deps:** upgrade pkc-js to 0.0.189 and run on Node 24 ([#38](https://github.com/bitsocialnet/5chan-board-manager/issues/38)) ([65af544](https://github.com/bitsocialnet/5chan-board-manager/commit/65af5448250b17f823d5136853e7f556d528e58d))

## [0.3.3](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.3.2...v0.3.3) (2026-12-04)

### Bug Fixes

* **deps:** upgrade pkc-js to 0.0.172 and bitsocial-cli to 0.22.0, pin compatible challenges, drop security overrides ([#36](https://github.com/bitsocialnet/5chan-board-manager/issues/36)) ([959ea60](https://github.com/bitsocialnet/5chan-board-manager/commit/959ea6054dce7262cff4eae2d130c509b0f89f5d))

## [0.3.2](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.3.1...v0.3.2) (2026-12-01)

### Bug Fixes

* **deps:** upgrade @pkcprotocol/pkc-js to 0.0.170 and pin bitsocial-cli 0.21.0 ([#34](https://github.com/bitsocialnet/5chan-board-manager/issues/34)) ([9d80e1f](https://github.com/bitsocialnet/5chan-board-manager/commit/9d80e1f2c4b9be20e1c7142cf8ccb07308bde266))

## [0.3.1](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.3.0...v0.3.1) (2026-12-01)

### Features

* **logging:** tag board and comment log lines, upgrade pkc-js to 0.0.167 ([#33](https://github.com/bitsocialnet/5chan-board-manager/issues/33)) ([7399416](https://github.com/bitsocialnet/5chan-board-manager/commit/7399416b0c9fa6704014b0f503d33f29ca657d7f)), closes [#24](https://github.com/bitsocialnet/5chan-board-manager/issues/24)

## [0.3.0](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.37...v0.3.0) (2026-12-01)

### ⚠ BREAKING CHANGES

* **boards:** the config directory is converted to boards/<publicKey>/
on the first start after upgrading, which needs bitsocial-cli reachable.
A 0.2.x version does not find the boards of a converted directory.
"5chan board list" prints "name<TAB>publicKey" per board, and board
list, edit and remove now need the RPC node.

* fix(boards): address review findings on the public-key layout

- a running board whose config becomes unreadable stays in the stored
  config. It was dropped, so fixing the file started a second manager
  beside the one still holding the board's lock, and deleting the
  directory never stopped the board
- board remove deletes a directory that does not load, by its directory
  name. It could only name boards that load
- the conversion refuses a publicKey that is not a key before using it
  as a directory name, so a hand-written "../x" cannot move a board out
  of boards/

* feat(boards): log each step of following a rename, test how moderations are addressed

- the worker logs that it loads the community again after a rename, and
  that moderation continues, beside the existing rename and failure lines
- e2e: a moderation addressed by public key, by key and name, and by
  name alone is accepted on a named community
- correct the comment that said a moderation addressed to a name does
  not arrive: it does. The board manager addresses by public key because
  that is the board's identity

* docs(boards): reference the pkc-js issue behind the reload after a rename

* feat(boards)!: refuse to start a board on a community the node does not host

A moderator role covers archive and purge moderations, but not the rest of
what the board manager does: granting its signer the role and writing the
bump limit into the page sort are edits of the community itself, which only
the node hosting it can make. Such a board ran with a bump limit that did
nothing and only logged the mismatch.

It now fails to start with an error naming the community and the RPC node;
the other boards start normally. The branches that handled a non-hosted
community are removed.

* fix(boards): address the second round of review findings on the public-key layout

- A reload that fails after a rename is tried again every 30s until the
  community loads; it used to be logged once and the board stayed
  unmoderated until a restart.
- The RPC URL, whose path can hold the auth key, is no longer part of the
  'not hosted' and 'not found on the RPC node' errors.
- Closing the RPC connection after a board command no longer replaces the
  command's result when it fails, or holds it up when it hangs.
- The layout conversion takes a lock, so a start and a board command
  running at once cannot each apply a plan the other made stale.
- A legacy state.json that does not parse no longer stops the conversion:
  the board manager read such a file as an empty state, and still does.
- The error for a board whose name does not resolve no longer advises
  removing its directory, which holds the moderator key.
- A board that failed to start, whose config was unreadable in between, is
  started once the config is fixed.
- A board kept running through a change of the global settings is
  restarted with them once its config is readable again.
- board add reads rpcUrl from global.json like the other commands, and
  applies the preset to the community by its public key.

* fix(boards): keep board add and the conversion from writing a wrong config

- board add refuses a community whose directory exists but does not load,
  instead of writing a new config over it beside the state it holds.
- The conversion drops a publicKey a legacy config already had: the
  directory is named after the key the RPC node gave, and a stale key in
  the config made the converted board fail to load.

* fix(boards): close two gaps in following a rename

- A rename between loading the community and listening for renames is now
  noticed: the RPC node reports it once, so the board was left on an
  instance that receives no updates until a restart.
- A retry left by a reload that failed is cancelled when a later reload
  works, instead of stopping and reloading the working community.

The error for a legacy board whose name does not resolve now also says to
rename its signer key in state.json, which the conversion looks up by the
board's address.

### Features

* **boards:** store boards under the community public key ([#32](https://github.com/bitsocialnet/5chan-board-manager/issues/32)) ([3773cfb](https://github.com/bitsocialnet/5chan-board-manager/commit/3773cfbc3658b577554d4f3bc74b552c7adb335d)), closes [#30](https://github.com/bitsocialnet/5chan-board-manager/issues/30)

## [0.2.37](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.36...v0.2.37) (2026-11-26)

### Bug Fixes

* **deps:** upgrade @pkcprotocol/pkc-js 0.0.132 -> 0.0.163 ([#29](https://github.com/bitsocialnet/5chan-board-manager/issues/29)) ([2893004](https://github.com/bitsocialnet/5chan-board-manager/commit/28930040f70684918422822a5e82451090f00db2))

## [0.2.36](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.35...v0.2.36) (2026-10-31)

## [0.2.35](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.34...v0.2.35) (2026-10-30)

### Features

* **presets:** add comment.gallery features and upgrade pkc-js to 0.0.132 ([#21](https://github.com/bitsocialnet/5chan-board-manager/issues/21)) ([cf84692](https://github.com/bitsocialnet/5chan-board-manager/commit/cf84692d59fe6954caa9df5f821326d05246dd58)), closes [pkcprotocol/pkc-js#457](https://github.com/pkcprotocol/pkc-js/issues/457) [pkcprotocol/pkc-js#460](https://github.com/pkcprotocol/pkc-js/issues/460) [#460](https://github.com/bitsocialnet/5chan-board-manager/issues/460) [pre-#460](https://github.com/bitsocialnet/pre-/issues/460)

## [0.2.34](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.33...v0.2.34) (2026-10-25)

### Bug Fixes

* **deps:** patch undici and zod advisories [skip github-alerts] ([ca8447b](https://github.com/bitsocialnet/5chan-board-manager/commit/ca8447b6a00a79cbade270100167a2a03347347a))
* **deps:** restore npm 10 compatible lockfile [skip github-alerts] ([89a17d3](https://github.com/bitsocialnet/5chan-board-manager/commit/89a17d3a57df57edc4315bc7b500289b8c0d9550))

## [0.2.33](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.32...v0.2.33) (2026-10-20)

### Features

* **preset:** run @pkcprotocol/active-page-sort and move the bump limit into it ([#19](https://github.com/bitsocialnet/5chan-board-manager/issues/19)) ([7b65e1c](https://github.com/bitsocialnet/5chan-board-manager/commit/7b65e1c5265bf4e9a9c6e724f76694cd84ac97bd)), closes [#15](https://github.com/bitsocialnet/5chan-board-manager/issues/15) [#16](https://github.com/bitsocialnet/5chan-board-manager/issues/16)

## [0.2.32](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.31...v0.2.32) (2026-10-20)

## [0.2.31](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.30...v0.2.31) (2026-10-13)

### Features

* **boards:** purge or lock instead of archiving on boards with features.noArchive ([#12](https://github.com/bitsocialnet/5chan-board-manager/issues/12)) ([2b6fda3](https://github.com/bitsocialnet/5chan-board-manager/commit/2b6fda38da511a990f3955f29fbc5e0ec2a1e456))

### Bug Fixes

* **preset:** use exclude.roles for the mod bypass ([#11](https://github.com/bitsocialnet/5chan-board-manager/issues/11)) ([5380cfa](https://github.com/bitsocialnet/5chan-board-manager/commit/5380cfa30c3831a8c054882374610fda43eccb9c))

### Build System

* stop installing kubo from dist.ipfs.tech ([#13](https://github.com/bitsocialnet/5chan-board-manager/issues/13)) ([4f4389b](https://github.com/bitsocialnet/5chan-board-manager/commit/4f4389b3c5631f3986a8f9581ed8f875ecd3def4))

## [0.2.30](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.29...v0.2.30) (2026-09-29)

## [0.2.29](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.28...v0.2.29) (2026-09-19)

### Bug Fixes

* **deps:** patch vulnerable dependencies ([2d4e2bb](https://github.com/bitsocialnet/5chan-board-manager/commit/2d4e2bb43f4a87bcb13593abcdafb7b738a74bc4))
* **deps:** retain optional websocket peers in lockfile ([10e11a1](https://github.com/bitsocialnet/5chan-board-manager/commit/10e11a144d38a65de7092cb1e74a5d4fcec57d9c))
* **rpc:** recover board manager after disconnects [skip ci] ([5705198](https://github.com/bitsocialnet/5chan-board-manager/commit/570519818693e6860d1b2c75470de760772a0870))

## [0.2.28](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.27...v0.2.28) (2026-09-03)

## [0.2.27](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.26...v0.2.27) (2026-08-26)

### Features

* **wordfilters:** target wordfilter-challenge 0.3.0 with publication-prefixed field paths ([7561ed8](https://github.com/bitsocialnet/5chan-board-manager/commit/7561ed86747a46e2211326cfe32ee8225b122114))

### Bug Fixes

* **wordfilters:** use 4chan's classic filters in the preset example ([c317418](https://github.com/bitsocialnet/5chan-board-manager/commit/c317418126da1b7d63244186720342bdb785f09b))

## [0.2.26](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.24...v0.2.26) (2026-08-21)

### Features

* **wordfilters:** add opt-in board configuration ([#8](https://github.com/bitsocialnet/5chan-board-manager/issues/8)) ([2290303](https://github.com/bitsocialnet/5chan-board-manager/commit/22903031f5d54dd4f49a7cbd37711a2872259c65))

### Bug Fixes

* **board-manager:** address review findings on the purge sweep ([04a5915](https://github.com/bitsocialnet/5chan-board-manager/commit/04a59154fb111a9e28b93f23b51a397f8cc0a483))
* **board-manager:** purge expired threads on a timer, not only on updates ([9e1d97b](https://github.com/bitsocialnet/5chan-board-manager/commit/9e1d97b477449109f61065cb3184390a7fd259d5))

## [0.2.25](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.24...v0.2.25) (2026-08-17)

### Bug Fixes

* **board-manager:** address review findings on the purge sweep ([04a5915](https://github.com/bitsocialnet/5chan-board-manager/commit/04a59154fb111a9e28b93f23b51a397f8cc0a483))
* **board-manager:** purge expired threads on a timer, not only on updates ([9e1d97b](https://github.com/bitsocialnet/5chan-board-manager/commit/9e1d97b477449109f61065cb3184390a7fd259d5))

## [0.2.24](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.23...v0.2.24) (2026-08-17)

### Bug Fixes

* **deps:** upgrade pkc-js to 0.0.82 and repair schema-util resolution ([97db76f](https://github.com/bitsocialnet/5chan-board-manager/commit/97db76fd229341f7b5abd8e92968573974cb71c7))

## [0.2.23](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.22...v0.2.23) (2026-07-28)

### Bug Fixes

* **deps:** declare quick-lru so the Docker image can start ([4507c83](https://github.com/bitsocialnet/5chan-board-manager/commit/4507c8300403f103b9bd6740d0c8aa020a6e41aa))
* **deps:** restore utf-8-validate entries dropped from the lock file ([2b38814](https://github.com/bitsocialnet/5chan-board-manager/commit/2b3881401d0ab89a68e8823a44b9c767c21c7447))

## [0.2.22](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.21...v0.2.22) (2026-07-28)

## [0.2.21](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.20...v0.2.21) (2026-07-26)

## [0.2.20](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.19...v0.2.20) (2026-07-23)

### Features

* **defaults:** enable thumbnail metadata fetching ([0cd8105](https://github.com/bitsocialnet/5chan-board-manager/commit/0cd8105c79fa4767444f3c495a763f9b09969f7c))

## [0.2.19](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.18...v0.2.19) (2026-07-09)

### Bug Fixes

* **board-managers:** make config hot-reload immune to dropped fs events ([2c2dd2a](https://github.com/bitsocialnet/5chan-board-manager/commit/2c2dd2a4eb6ffdd79a21bf3e57aab86afa0a7610))

## [0.2.18](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.17...v0.2.18) (2026-07-09)

## [0.2.17](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.16...v0.2.17) (2026-05-20)

### Bug Fixes

* **compose:** forward kubo swarm port 4001 (TCP + UDP) ([1e93ba6](https://github.com/bitsocialnet/5chan-board-manager/commit/1e93ba694c50789a3a6736f3f77c494797965be3)), closes [bitsocialnet/bitsocial-cli#44](https://github.com/bitsocialnet/bitsocial-cli/issues/44)

## [0.2.16](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.15...v0.2.16) (2026-05-10)

### Bug Fixes

* **daemon:** replace PID-based lock with proper-lockfile ([deb47ba](https://github.com/bitsocialnet/5chan-board-manager/commit/deb47ba51aeb2f1a8696890471c0371ba2627a3d)), closes [#1](https://github.com/bitsocialnet/5chan-board-manager/issues/1)

## [0.2.15](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.14...v0.2.15) (2026-04-29)

## [0.2.14](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.13...v0.2.14) (2026-04-29)

## [0.2.13](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.12...v0.2.13) (2026-04-29)

### Bug Fixes

* **daemon:** surface log output and add heartbeat with crash-on-stale ([00a291e](https://github.com/bitsocialnet/5chan-board-manager/commit/00a291e7ed516d7749154f390d2d28651136cab8))

## [0.2.12](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.11...v0.2.12) (2026-04-26)

## [0.2.11](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.10...v0.2.11) (2026-04-25)

### Features

* **cli:** accept multiple addresses in `5chan board add` ([fbd0885](https://github.com/bitsocialnet/5chan-board-manager/commit/fbd0885d23e30c67f96507977a5d569aa23a5473))

## [0.2.10](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.9...v0.2.10) (2026-04-25)

### Features

* **cli:** add `5chan logs` command for viewing daemon logs ([56bb753](https://github.com/bitsocialnet/5chan-board-manager/commit/56bb753eab35a6cf56fb3d0b99bc0f13ab0a1883))

### Bug Fixes

* **hot-reload:** swap fs.watch for chokidar to avoid Linux recursion race ([defe348](https://github.com/bitsocialnet/5chan-board-manager/commit/defe3487d6f5954aebd0c38124750d2c362bff51))

## [0.2.9](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.8...v0.2.9) (2026-04-24)

## [0.2.8](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.7...v0.2.8) (2026-04-23)

### Bug Fixes

* **preset:** replace captcha-canvas-v3 with spam-blocker challenge ([97a52b7](https://github.com/bitsocialnet/5chan-board-manager/commit/97a52b7865dad0d8db1f2dfdc6ec10802ef2c802))

## [0.2.7](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.6...v0.2.7) (2026-04-23)

### Bug Fixes

* **docker:** use PKC_RPC_AUTH_KEY env var for bitsocial-cli ([21458cf](https://github.com/bitsocialnet/5chan-board-manager/commit/21458cf0894f2d4bd72def13bddef46b119e83e2))

## [0.2.6](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.5...v0.2.6) (2026-04-23)

## [0.2.5](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.4...v0.2.5) (2026-04-17)

## [0.2.4](https://github.com/bitsocialnet/5chan-board-manager/compare/v0.2.3...v0.2.4) (2026-04-17)

### Features

* **deps:** migrate from @plebbit/plebbit-js to @pkcprotocol/pkc-js ([7c05c39](https://github.com/bitsocialnet/5chan-board-manager/commit/7c05c39192d349be10c3ff3fc974b4a292c5d00b))

## [0.2.3](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.2.2...v0.2.3) (2026-02-27)

### Bug Fixes

* **ci:** separate cache scopes to eliminate redundant builds in publish job ([e076e25](https://github.com/bitsocialhq/5chan-board-manager/commit/e076e25daf28855085db4fd0298208d3e241c884))

## [0.2.2](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.2.1...v0.2.2) (2026-02-27)

### Features

* add `defaults set` CLI command with Zod schema validation ([085575f](https://github.com/bitsocialhq/5chan-board-manager/commit/085575fc7f7b9e69a4e0b58d3e73025ca120161e))

## [0.2.1](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.2.0...v0.2.1) (2026-02-27)

### Bug Fixes

* **ci:** update board config path to match per-board directory structure ([325f029](https://github.com/bitsocialhq/5chan-board-manager/commit/325f029084d8b2b8661da8638d99a30c36c05e62))

## [0.2.0](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.15...v0.2.0) (2026-02-27)

### ⚠ BREAKING CHANGES

* board config files moved from `boards/{address}.json`
to `boards/{address}/config.json`, and state files now live alongside
config in each board's directory instead of a separate stateDir.

- Replace flat board config files with per-board directories
- Co-locate state.json and lock files in each board directory
- Replace `stateDir` option with required `boardDir` in BoardManagerOptions
- Add `configDir` parameter to resolveBoardManagerOptions and startMultiBoardManager
- Remove env-paths dependency (no longer needed without defaultStateDir)
- Simplify address changes to a single directory rename

### refactor

* consolidate per-board config and state into per-board directories ([79a5ed9](https://github.com/bitsocialhq/5chan-board-manager/commit/79a5ed938c2a2f30a8a4c8fce187a4e8ede99e15))

### Bug Fixes

* **ci:** increase Docker build timeout to 30 minutes ([e2f8d2c](https://github.com/bitsocialhq/5chan-board-manager/commit/e2f8d2c26d869780070125bcdb468b61b81989a3))

## [0.1.15](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.14...v0.1.15) (2026-02-27)

### Bug Fixes

* store hostname in lock file to prevent infinite restart loop in Docker ([02339ab](https://github.com/bitsocialhq/5chan-board-manager/commit/02339ab6a026910317bd9b63b0cc4f53402a2a02))

## [0.1.14](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.13...v0.1.14) (2026-02-25)

### Bug Fixes

* **ci:** warm arm64 cache in build job so publish is a cache hit ([9bdeb88](https://github.com/bitsocialhq/5chan-board-manager/commit/9bdeb882af35eb0eab083115912798c19461c7f4))
* comment out sysctls in docker-compose.example.yml for rootless Docker compatibility ([96d98e9](https://github.com/bitsocialhq/5chan-board-manager/commit/96d98e9fd0ecb82925343eb1b7958ff73df0773b))
* install nano in Docker image so editor works out of the box ([3019f33](https://github.com/bitsocialhq/5chan-board-manager/commit/3019f33f9384a9284def21c301096f45ae281930))

## [0.1.13](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.12...v0.1.13) (2026-02-25)

### Bug Fixes

* **ci:** build Docker image once and share across test jobs ([f293cd5](https://github.com/bitsocialhq/5chan-board-manager/commit/f293cd5acdbdce213961af006dc459f389b46158))
* pre-configure RPC auth key in docker-compose so 5chan connects out of the box ([d78fe47](https://github.com/bitsocialhq/5chan-board-manager/commit/d78fe475e2fb9a6cf35f73d9188c7643b4b4c032))

## [0.1.12](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.11...v0.1.12) (2026-02-25)

### Bug Fixes

* **ci:** use dedicated compose file without sysctls for full-stack job ([f722954](https://github.com/bitsocialhq/5chan-board-manager/commit/f722954d1c4bbbc2a2708e37a8163a825995bb38))

## [0.1.11](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.10...v0.1.11) (2026-02-25)

### Reverts

* **ci:** restore heredoc indentation — YAML block scalar strips it ([6aa1b4e](https://github.com/bitsocialhq/5chan-board-manager/commit/6aa1b4e8994c07f26f009495e60db792d86e2c85))

## [0.1.10](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.9...v0.1.10) (2026-02-25)

### Bug Fixes

* **ci:** remove heredoc indentation producing invalid YAML ([161c5b0](https://github.com/bitsocialhq/5chan-board-manager/commit/161c5b0137e0746b8f482d6e3c51c825bab78080))

## [0.1.9](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.8...v0.1.9) (2026-02-25)

### Bug Fixes

* **ci:** neutralize sysctls in full-stack job for GitHub Actions ([2942abc](https://github.com/bitsocialhq/5chan-board-manager/commit/2942abcefc6421ac14c7977bd91fadebe1741987))

## [0.1.8](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.7...v0.1.8) (2026-02-25)

### Bug Fixes

* **docker:** increase UDP buffer limits to silence QUIC warning ([f18c580](https://github.com/bitsocialhq/5chan-board-manager/commit/f18c58005a8e7e87e43516e48b16c9cb7eb365c8))
* **docker:** limit DEBUG logging to daemon commands only ([a2225b8](https://github.com/bitsocialhq/5chan-board-manager/commit/a2225b839a70c9a05d1da5c19b38561df45887a3))
* **docker:** rename bitsocial container to 5chan-bitsocial-cli to avoid name conflicts ([6c7718f](https://github.com/bitsocialhq/5chan-board-manager/commit/6c7718fd9b2c6bbb6fa63f6617ac607034ffa8fd))
* **start:** wait gracefully when no boards configured instead of crashing ([bd3cb88](https://github.com/bitsocialhq/5chan-board-manager/commit/bd3cb8843403d9681c0c2f336ae6f220ff655ebf))

## [0.1.7](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.6...v0.1.7) (2026-02-25)

### Bug Fixes

* **defaults:** overwrite arrays in buildMissingObjectPatch instead of skipping them ([2c93da9](https://github.com/bitsocialhq/5chan-board-manager/commit/2c93da9c995fc8456987c3ddabb56dd2b09085bd))

## [0.1.6](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.5...v0.1.6) (2026-02-25)

### Bug Fixes

* **docker:** include preset files in Docker image ([7c6a559](https://github.com/bitsocialhq/5chan-board-manager/commit/7c6a559188e510c826030a651cda42e839506af1))

## [0.1.5](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.4...v0.1.5) (2026-02-25)

### Features

* add configurable userAgent to Plebbit RPC connection ([15c0a7e](https://github.com/bitsocialhq/5chan-board-manager/commit/15c0a7e81d7cb3414284c66851c123828ca23e95))

### Bug Fixes

* **ci:** pass RPC auth key for cross-container connections ([0a53751](https://github.com/bitsocialhq/5chan-board-manager/commit/0a53751ac31ce234a5e601e32718ad6dc08619c0))

## [0.1.4](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.3...v0.1.4) (2026-02-23)

### Bug Fixes

* **ci:** use quiet flag when extracting community address ([c409dfb](https://github.com/bitsocialhq/5chan-board-manager/commit/c409dfb63394fecc6fc10c5f2dc58a2d9cfbcac9))

## [0.1.3](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.2...v0.1.3) (2026-02-23)

### Bug Fixes

* **ci:** add packages:read permission for GHCR pulls ([a5fa4a6](https://github.com/bitsocialhq/5chan-board-manager/commit/a5fa4a607a8243e8f7a9a4e4c6834b536c900651))

## [0.1.2](https://github.com/bitsocialhq/5chan-board-manager/compare/v0.1.1...v0.1.2) (2026-02-23)

### Bug Fixes

* **ci:** add GHCR authentication to Docker Compose CI workflow ([610e237](https://github.com/bitsocialhq/5chan-board-manager/commit/610e23770d6a544f3a3d2e3dca553c7cbd6565b9))
* **ci:** trigger CI workflow on any .github/ changes ([e099498](https://github.com/bitsocialhq/5chan-board-manager/commit/e099498c25cf04cdddfb6ced4144fe06fea01763))

## 0.1.1 (2026-02-23)

### Features

* add `board edit` command with hot-reload restart ([c93ef29](https://github.com/bitsocialhq/5chan-board-manager/commit/c93ef2995c46d5107361fa31ecc9e6b54402c2db))
* **board:** add interactive defaults review with $EDITOR modify support ([17876da](https://github.com/bitsocialhq/5chan-board-manager/commit/17876dabb42da812aabb9e578f50dd65823e44af))
* **board:** apply preset defaults on board add ([aaeb8b6](https://github.com/bitsocialhq/5chan-board-manager/commit/aaeb8b6ed391eb2a43c25ef0f584d9331d1e4296))
* **board:** reject unknown flags with helpful error in add/edit commands ([bd91098](https://github.com/bitsocialhq/5chan-board-manager/commit/bd9109839238adbdb4ea9c22476a992332429fb1))
* **board:** simplify `board list` to addresses-only and add `board edit --interactive` ([c6df72e](https://github.com/bitsocialhq/5chan-board-manager/commit/c6df72ecca905eecf0c51f1586805854c31bce3a))
* **ci:** add Docker Compose integration tests that gate image publish ([8b8ad7b](https://github.com/bitsocialhq/5chan-board-manager/commit/8b8ad7ba3e99270e34c46de919d6bcc8962b97d5))
* **docker:** enable DEBUG logging by default in Docker image ([6c6408f](https://github.com/bitsocialhq/5chan-board-manager/commit/6c6408fe00b6610e9a1a547cf24843e73e7c5a93))
* handle board address changes automatically ([3235f90](https://github.com/bitsocialhq/5chan-board-manager/commit/3235f906b10c752ffde73a299ca5290be34faf59))
* **moderation:** add configurable reason strings for archive and purge ([797bc2b](https://github.com/bitsocialhq/5chan-board-manager/commit/797bc2bfe54fe2c56996e063295616e3453204c3))
* **preset:** add JSONC comments to preset file for interactive editing ([0336ff4](https://github.com/bitsocialhq/5chan-board-manager/commit/0336ff48652b697e72ae54b7d71d7571e3df20d4))

### Bug Fixes

* **board:** check for duplicate board before preset defaults flow ([bf4a4a1](https://github.com/bitsocialhq/5chan-board-manager/commit/bf4a4a12d5140d76627d053cc7733d002058631e))
* handle trailing commas in JSONC community defaults preset ([0704d8b](https://github.com/bitsocialhq/5chan-board-manager/commit/0704d8b24e8ad09e1bcd406365cc3db9c82ffc28))
* pin @oclif/core and @oclif/plugin-help to exact versions ([be3454e](https://github.com/bitsocialhq/5chan-board-manager/commit/be3454e193c820bf5d70c88456b4e5e486d30e54))
* **preset:** force JSON syntax highlighting when nano opens JSONC preset ([58fd70a](https://github.com/bitsocialhq/5chan-board-manager/commit/58fd70ac1793b825200ab1674590adb9c0503539))
* **tests:** make tests cross-platform for Windows CI ([c638668](https://github.com/bitsocialhq/5chan-board-manager/commit/c6386682e2a9a3fe3f56c65443c2a2a2fa5ac053))
* throw on startup when all boards fail in archiver manager ([93838a0](https://github.com/bitsocialhq/5chan-board-manager/commit/93838a0954e77a1bedfdca0de66252a0f266db6f))
* wait for subplebbitschange before accessing plebbit.subplebbits ([a868fb3](https://github.com/bitsocialhq/5chan-board-manager/commit/a868fb333d0486a336c436eccb51a0468090ed8c))

### Build System

* add conventional commits, commitlint, husky, and release-it ([eff956f](https://github.com/bitsocialhq/5chan-board-manager/commit/eff956fb39913ce1b4d18acc24378e69405c0aa1))
* add Docker image and CI release pipeline ([ea7a1ec](https://github.com/bitsocialhq/5chan-board-manager/commit/ea7a1ec532f08fed94df4ca31e8e2e706d3e895d))
* auto-generate CLI command docs from oclif ([a1f05ee](https://github.com/bitsocialhq/5chan-board-manager/commit/a1f05ee3c7b85056cc72cdad17ce2e76873a2055))
* **deps:** set deps to specific versions ([1122d2a](https://github.com/bitsocialhq/5chan-board-manager/commit/1122d2a7cf4b397fa9ee319b46d74ac118349ac3))
