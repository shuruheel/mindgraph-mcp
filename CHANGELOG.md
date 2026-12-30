# Changelog

## Unreleased

## 0.43.1 (2026-12-30)

Fixes for messages between devices in 0.43.0. If you use 0.43.0, upgrade to this version.

### Fixed

- **Messages from other devices keep arriving after a network failure.** When the sign-in could not be renewed at the moment the message stream reconnected, the background service stopped listening until a local session started, ended or changed state. It now tries again, usually within 15 seconds and at most 2 minutes after a failed renewal, and stops only when you are signed out or MindGraph Cloud refuses the sign-in.
- **The service listens again after a new sign-in.** After `desktop disconnect` and a new sign-in, a service without polling stayed disconnected until it was restarted. It now connects when the first session registers.
- **Sign-in checks.** The service checks the stored sign-in again after a renewal, a work-feed answer or a device-command answer, before it uses the result.

### Before you upgrade

- While `0.43.1` is on the npm `next` tag, run commands with `mindgraph-mcp@0.43.1`.

## 0.43.0 (2026-12-30)

Sibling coding sessions across Claude Code, Codex, and Antigravity can now discover and message each other with `mindgraph_peers` (`list`, `send`, `reply`, `inbox`, `wait`) and `mindgraph-mcp peers [status|watch|pause|resume]`. Peer messaging is ephemeral, tenant-isolated, consent-gated, and creates no knowledge-graph nodes. Cross-device desktop sign-ins relay peer traffic through MindGraph Cloud with automatic local fallback, and Claude Code sessions can opt in to live channel push via `MINDGRAPH_CLAUDE_CHANNEL=1`.

### Added

- **Cross-session peer messaging (`mindgraph_peers`) and `mindgraph-mcp peers` CLI.** Local coding sessions discover and message sibling sessions in the same account through a local broker without writing to the knowledge graph. Supports `list` (filterable by `repo`, `branch`, or `harness`), `send` (with optional bounded `wait_seconds` up to 50 s), `reply`, `inbox`, and `wait` (up to 50 s). The CLI adds `mindgraph-mcp peers status [--verbose] [--json]`, `peers watch [--session <id>] [--timeout <sec>] [--json]`, `peers pause`, and `peers resume` (which requires a human terminal), and `mindgraph-mcp status` now includes a peer summary line. Disabled in evaluation mode (`MINDGRAPH_EVAL=1`).
- **Antigravity peer hooks (`--harness antigravity`).** Run `mindgraph-mcp install-hooks --harness antigravity [--scope user|project]` (and `uninstall-hooks`) to install peer-only hooks for Antigravity sessions, delivering unread peer messages at invocation and stop boundaries and attributing `mindgraph_peers` calls cleanly across concurrent sessions.
- **Cross-device Cloud relay.** When signed in with a desktop account across multiple machines, `mindgraph_peers` merges remote sessions into `list` and relays `send` and `reply` messages through MindGraph Cloud with active-gated SSE delivery and automatic fallback to local-only operation when offline or unsigned.
- **Opt-in Claude Code live channel push (`MINDGRAPH_CLAUDE_CHANNEL=1`).** Off by default. When enabled in local `coding` profile under Claude Code, delivers arriving peer messages live over MCP channel notifications while leaving default MCP protocol negotiation untouched for all other clients and sessions.

### Fixed

- **Codex prompt recall defeat-edge handling.** Prompt recall now retains unchallenged refuting or undercutting evidence nodes while continuing to withhold defeated targets, conflicted nodes, and unresolved evidence.

### Before you upgrade

- Cross-device peer relay requires MindGraph Cloud peer-relay support; single-machine peer messaging works locally without Cloud changes.
- Claude Code live channel push is off by default; set `MINDGRAPH_CLAUDE_CHANNEL=1` in local `coding` mode to enable it.
- While `0.43.0` is on the npm `next` tag, run commands with `mindgraph-mcp@0.43.0`.

## 0.42.0 (2026-12-21)

Context and topic reads now return direct matches unless you ask for graph neighbors. Codex sessions can opt in to prompt recall from a repository's pinned Space. On Omarchy, the background service can send session presence to MindGraph Cloud, but only when Cloud says who can read it.

### Added

- **Codex prompt recall (off by default).** Run `install-hooks --harness codex --scope user --prompt-recall` in a repository where MindGraph is on and a Space is pinned, then review the hook with `/hooks`. On each prompt, MindGraph picks up to eight keywords from the first 600 characters and searches that Space once. Up to three direct hits, within 2,000 characters, are added as quoted history with UIDs and marked as possible matches. Short acknowledgements, slash commands, fenced code and prompts with recognized credentials are skipped. Automatic reconnection or workspace-level permission alone leaves recall off. A missing Space, a timeout or an unexpected response adds nothing. The Claude Code hook is unchanged and has its own opt-in.
- **Session presence on Omarchy.** `mindgraph-shell.service` can now send your running coding sessions (repository origin, goal, branch and next steps) to the MindGraph dashboard. Before the first send it asks Cloud who can read presence, and sends only while Cloud answers that presence is visible to you and your organization's owners and admins, and to no one else. Any other answer, a refusal or no answer within ten seconds holds presence, and Cloud is asked again after an hour. Previously the service never sent presence.
- `desktop status` and `desktop doctor` say whether presence is sent or held, and why. The JSON output carries `presence` and `presenceReason`.

### Changed

- **`graph_expansion_limit` defaults to `0`.** `mindgraph_retrieve` with `action: "context"` and `mindgraph_memory` topic reads return direct keyword and hybrid matches only. They previously added up to three graph neighbors. Pass a positive `graph_expansion_limit` to reserve neighbor slots within the node budget. Explicit foraging options are unchanged. Claude Code prompt recall also requests direct matches only.
- Cloud's answer about presence applies only to the sign-in it was asked on. Signing in again, even as the same account, asks Cloud afresh. If Cloud later contradicts an earlier answer, the service withdraws presence and holds that sign-in until the service restarts.
- `desktop disconnect` withdraws presence before it revokes and removes the sign-in, and can take up to about 13 seconds longer. A token renewal that loses to a disconnect ends with "MindGraph was disconnected while refreshing credentials." and no longer writes the removed sign-in back.
- The stored browser sign-in gains a local `signInId` field. It never leaves the machine, and an older record is given one on first use.

### Before you upgrade

- If you rely on graph neighbors in context or topic reads, pass `graph_expansion_limit` explicitly.
- A Cloud that does not answer the presence question receives no presence.
- Codex prompt recall needs 0.42.0. While the release is on the npm `next` tag, run the install command with `mindgraph-mcp@0.42.0`.

## 0.41.0 (2026-12-14)

Preview a single conversation turn with `mindgraph-mcp curator-review < turn.json`. The command sends the text you supply to your configured server for a dry run. It cannot apply suggestions.

### Added

- Review proposed edits alongside the source text, refusal codes and any escalation flag. For replacements and task closures, the preview tries to show the current target so you can check what would change.
- The command uses the session curator's consent and redaction checks. It reads no transcript and leaves hook receipts and offsets alone.

### Packaging

- The Omarchy package now includes `cross-spawn` 7.1.2 and `zod` 4.6.7. The npm dependency ranges are unchanged.

### Before you run it

Use a directory with the session curator enabled and a pinned Space. The server must support shadow requests. Supply a JSON object such as `{"turn":{"user":"Move the release to Monday if QA approves."}}`. Remove secrets before sending and keep the output private. See the [usage example](https://github.com/shuruheel/mindgraph-mcp/blob/v0.41.0/README.md#review-one-turn).

## 0.40.0 (2026-12-12)

Use `mindgraph_retrieve` with `action: "forage"` to search across connected topics. Four new traversal actions explore routes, supporting assumptions, cycles and related themes. When a follow-up read depends on vector indexing, pass `async_embed: false` to `mindgraph_remember`.

### Added

- `mindgraph_retrieve` exposes `forage`, `pareto_paths`, `atms_support`, `cycles` and `thematic_highways`. Use `include_forage` on context reads to request or disable foraging.
- Inspect curation totals with `curation_counts` and page through possible duplicate pairs with `merge_candidates`. Both actions are read-only.
- `mindgraph_remember` forwards explicit `async_embed` values. Omit the option for the server default and check `searchable.vector_pending` to see whether indexing is pending.
- The opt-in live session curator supports per-turn receipts and a configurable target write rate.

### Changed

- Document and session ingestion leave passage sizing and overlap to the server unless explicitly supplied.
- On Omarchy, open **Trigger › MindGraph** for the menu actions. Existing installations migrate from the previous top-level menu.
- Upgrading from 0.38.0 also brings the background session curator and personal skill sync preview described below. Skill sync still requires opt-in.

### API and compatibility

- Uses `mindgraph` 0.22.x and requires Node.js 20 or later. New graph queries require server support. The hosted connector and local server share these tool definitions.

## 0.39.1 (2026-12-09, `next`)

Moves the session curator to a detached background worker, completes curator shadow mode with per-turn receipts and head+tail turn clipping, admits short proposal-acceptance replies, and labels hook prompt recall as a partial summary.

### Changed

- **Curator shadow mode and head+tail turn clipping.** In `--curator-shadow` mode, turns are sent with `shadow_only: true` and `dry_run: true`, write-rate throttling is bypassed, and mode-0600 per-turn receipts are recorded at `~/.mindgraph/runtime/curator-shadow-receipts.jsonl`. Long user and assistant sides (> 3,000 UTF-16 units) now keep the first 1,500 and last 1,500 units (preserving surrogate pairs) rather than clipping only the tail.
- **The session curator no longer runs inside the hook.** On `Stop`, `PreCompact` and `SessionEnd`, the hook now only checks whether the transcript has new turns and starts a detached background process that sends them, so curator latency no longer delays the session and no turn is dropped by the per-dispatch cap. One process per session at a time (a lock file in the runtime directory), 15 s per request, at most 50 turns per run, progress saved after each turn, and it stops at the first network or server error. Shadow receipts keep their format. `MINDGRAPH_HOOK_CURATOR_DISPATCH=sync` keeps the previous in-hook behaviour, which is also used when the process cannot be started.
- **Short acceptance replies after a proposal are sent to the session curator.** When an assistant turn ends with a question or an explicit choice/confirmation prompt and the next reply is a short affirmative acknowledgement (`yes`, `ok`, `sounds good`, `go ahead`, `let's do that`, etc.), the turn is curated together with the preceding turn instead of being skipped as a bare acknowledgement. Non-acceptance acknowledgements, opening replies and `continue` remain skipped. In-flight user turns without an assistant reply are held back until the reply arrives (or `SessionEnd`), and server-side `shadow_failure` outcomes on HTTP 200 responses are recorded in shadow receipts.
- **Hook prompt recall labels memories as a partial summary.** Prompt-injected recall blocks now carry the header `MindGraph recall (partial summary — source text is authoritative for exact values and unlisted details):` so exact values and unlisted details continue to be read from source text when available.

## 0.39.0 (2026-12-06, `next`)

Adds personal skill sync as a preview, and lets a chat app connected to MindGraph read your skills. Nothing changes for an installation that has not turned skill sync on.

### Added

- **Personal skill sync (preview).** The skills in `~/.claude/skills`, `~/.agents/skills` and `~/.codex/skills` are saved to your MindGraph account and placed on your other devices, where Claude Code and the tools that read `~/.agents/skills` find them. It is off until you run `mindgraph-mcp skills on`, which signs the device in through the browser, lists what it found and asks once. During the preview `skills on` also needs `MINDGRAPH_SKILL_SYNC=preview`, and MindGraph Cloud answers only for organizations that have the preview.
  - `mindgraph-mcp skills` shows what is synced on this device; `skills sync` runs one pass now; `skills off` stops syncing here; `skills off <name>` and `skills on <name>` keep one skill off this device or bring it back.
  - Once on, the server syncs in the background shortly after it starts and when it exits. It never waits on a sync, and a sync that fails leaves the session as it was.
  - A skill that grants tools, or runs shell lines while it loads, waits for you to allow that version in the dashboard before it reaches another device.
  - Nothing on a device is deleted: a skill replaced or removed elsewhere is moved to a kept copy for 30 days. A file that looks like it holds a credential, or hides characters, is not uploaded, and the command says which.
  - Never runs with an API key, and never under `MINDGRAPH_EVAL=1`. `MINDGRAPH_SKILL_SYNC=off` turns the background sync off for one process.
- **Agents, commands, instruction files and the plugin list.** Sync also keeps agent and command definitions (Claude Code, Codex, Gemini CLI), your user-level instruction files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`) and the names of your enabled Claude Code plugins. `skills on` counts them with your skills before you agree, and a device turned on earlier is asked once before it sends more than skills. A new device with no instruction file is offered the saved one, and plugins are reinstalled by Claude Code itself after you agree.
- **`mindgraph_skill` on the hosted connector.** A chat app connected to `https://mindgraph.cloud/mcp` can list your skills, load one's instructions and read its supporting files. Read-only, and offered only to an organization that has personal skills. The start-of-conversation brief gains one line naming up to twelve skills; it is left out when it is not ready with the rest, so the brief is no slower.

### Changed

- **Saving a skill from a chat app suggests it to you.** On the hosted connector, `mindgraph_capture` `action=skill` for an organization with personal skills becomes a suggestion in the dashboard's Skills page, and reaches your apps only after you choose Add skill. Other organizations, and the local server, are unchanged.

## 0.38.2 (2026-12-03)

Lets sessions started outside a repository write again, to the signed-in organization.

### Changed

- **Writes in a session started outside every repository are no longer refused.** A call that names no repository folder now writes at organization level, to the organization the sign-in belongs to, with no repository Space; its members can read what is written. Before, such writes were refused with `personal_space_unavailable` while waiting for a personal Space. MindGraph will not have one: to keep memories to yourself, sign in to your own account rather than a company's. The `personal_space_unavailable` code is no longer returned. The server instructions for such a session say where writes go. Actions that need a repository still answer `repository_folder_needed`.

## 0.38.1 (2026-12-02)

Makes MindGraph work in coding sessions that an app starts in the home folder, or in any other folder outside a git repository.

### Fixed

- **A session started outside every git repository is no longer off.** Before, the coding server refused every call in such a session, so no repository was ever recognised there, nothing was recorded for the hooks, and the hooks treated everything as off. Now:
  - A call that names a repository folder (`invocation_context.cwd`) is decided for that repository exactly as a session started there would be: the same recognition and opt-outs (`off`, desktop exclusions, `MINDGRAPH_HOOKS=off`, automatic recognition off, "could not check"), the same repository Space, and the same entry in `recognition.json` for the hooks. Calls in one session may name different repositories.
  - A call that names no folder works at organization level, with no repository Space: reads work, and writes are refused with `personal_space_unavailable` and nothing is sent, because a write with no Space would be visible to the whole organization (they wait for a personal Space); `mindgraph_code`, `mindgraph_sync`, `code_refs`, `repo`, `repo_space_uid`, `mindgraph_memory` `open`/`index` and `scope: "workspace"` answer `repository_folder_needed` and ask for the repository folder, before anything is sent.
  - The server instructions say MindGraph works at organization level here, and per repository when a call names the repository folder, instead of "MindGraph is off in this directory".
  - A home folder itself sends nothing; an origin is sent to MindGraph Cloud under the same conditions as before.
  - Only for a desktop sign-in, or after the person has run `on` or `off` at least once. An API key, a read-only key or a local server with no acknowledged consent store stays off outside a repository, as before.
  - `off` in such a folder turns organization level off there (that exact folder; repositories inside it are not affected), and `on` there turns it back on. `off --all` turns it off in every such folder.
  - The instructions for such a session leave out the line saying the adapter supplies `invocation_context`, since no hook does there.
  - The session takes a hook's recorded call fields only from a record made in its own project directory, so an identical call recorded by a session in another repository cannot decide which repository its call runs for.
- **Sessions started inside a repository are unchanged,** including the refusal of a call from another repository.
- **`status`, `desktop doctor` and `desktop status`** describe a folder outside every repository as working at organization level. `desktop doctor`'s "This folder" line also counts the hooks' recognition entry, and `desktop status` adds the line (and `folder` in `--json`) when connected.
- **`mindgraph_remember` no longer says a memory is vector-searchable the moment the call returns.** MindGraph Cloud now answers `remember` once the text is stored and embeds in the background, so a memory is searchable by text at once and by meaning shortly after. The tool description and README say so. No behaviour change in this package.

## 0.38.0 (2026-12-01)

Lets a coding session see what on a project is waiting for a person, with a link that opens each item in the dashboard.

### Added

- **`mindgraph_plan` `get_decisions`.** Lists everything on a project that waits for a person: stopped work, spend and tool approvals, questions, proposals and project health, oldest first, with counts and a dashboard link that opens each one. Read-only; answering, approving and reviewing stay with a signed-in person in the dashboard. Needs a MindGraph Cloud that serves `GET /v1/projects/{project_uid}/decisions`; older servers get a clear error.

## 0.37.2 (2026-11-30, `next` only; superseded by 0.38.0)

Turns session hooks on for the desktop server under browser sign-in, in Claude Code and Codex. Packaged installs get one stable hook command, so Codex asks for one review now and none after later upgrades.

### Fixed

- **Hooks act on the desktop server's tools.** The PreToolUse and Claude Code PostToolUse matchers, and the hook runner itself, match `mcp__mindgraph__*` and `mcp__mindgraph-desktop__*` (never a hosted connector such as `mcp__claude_ai_MindGraph__*`).
- **Hooks never ask MindGraph Cloud whether a repository is recognised, and never renew the sign-in.** Under a browser sign-in a hook reads the stored token as it is and reads `~/.mindgraph/runtime/recognition.json` (owner-only), which the MCP server writes after each recognition and the shell service re-checks for active repositories. `mindgraph-mcp off`, `desktop exclude`/`include`, `desktop recognition off`, `off --all`, disconnecting and a sign-in to another server, organization or account delete its entries; every opt-out is checked before the file is read. A repository with no entry counts as not recognised.
- **The hook scope cache is keyed by server, organization and grant (or account, or API-key hash),** not by the rotating token.
- **Hook health is kept per harness, written atomically, and cleared only after an authenticated request succeeded,** so an event that made no request no longer hides an earlier `token-expired`.
- **Codex's "review the new session hooks" line appears only when its hook entries changed,** and a repeated install leaves `hooks.json` byte-identical.
- **The pinned runner of npm installs follows build ids:** another build of the same version replaces it, and the self-heal copies only from an installed bundle (the package's or npm's), never a working tree.

### Changed

- **Browser sign-in gets session hooks again.** Desktop setup installs the Claude Code and Codex hooks for the apps you choose, with the registered binary. `desktop reconcile` refreshes existing MindGraph hook entries to the packaged form and leaves accounts without them alone; run `desktop setup` to add them there.
- **Stable packaged hook command.** Run from the package, `install-hooks --scope user` writes `sh -c '[ -x /usr/bin/mindgraph-mcp ] || exit 0; exec /usr/bin/mindgraph-mcp hook --harness <h> --owner mindgraph'`. It never changes across upgrades and does nothing once the package is gone; refresh, ownership checks and `uninstall-hooks` recognise it.
- **`desktop welcome` turns on `mindgraph-shell.service`** when it is not running, without asking: hooks rely on its sign-in renewal. A masked unit is left alone and reported.
- **Session presence is held back** until MindGraph Cloud keeps it private to its member: the shell service sends no presence (member or device route, no keepalive), while sign-in renewal, the feed and the bar work as before. `desktop doctor` and `desktop status` say "Session presence: held until MindGraph Cloud keeps it private".
- **`desktop doctor`** adds each harness's hook entries (with Codex's review records), the runner build, the number of recognised repositories and the presence state; it and the bar say "session hooks will skip" when the shell service is stopped under a browser sign-in.

### Packaging and release

- A `package-on-tag` job in `publish.yml` builds the Omarchy package from the tag in an Arch container, installs it with `pacman -U`, checks `initialize` and `tools/list` through `/usr/bin/mindgraph-mcp` against the cloud-rules fake, and attaches the package and its `.sha256` to the GitHub release with a build-provenance attestation. `packaging/omarchy/install --build-only --nodeps` supports that build.
- The package's install and upgrade messages say that setup turns the shell service on and that it holds back presence.

## 0.37.1 (2026-11-30)

Repairs the desktop MCP server under browser sign-in in Claude Code, Codex, Antigravity and OpenCode. Hooks are unchanged for browser sign-in, so Codex needs no new hook review.

### Fixed

- **Tools keep working when the sign-in expires or the network drops.** `desktop-agent` starts the MCP server with the stored sign-in and refreshes it per request, so a credential or network problem no longer removes MindGraph from the app. Each tool answers either "MindGraph needs you to sign in again" (not retriable) or "MindGraph Cloud is unreachable right now; nothing was saved" (retriable), and a new sign-in with `mindgraph-mcp desktop welcome` takes effect without restarting the app. After a refused refresh token, a process makes no further token-endpoint calls until the stored sign-in changes.
- **Writes carry the signed-in desktop's agent identity** on every request the desktop server makes.
- **A refused `MINDGRAPH_HOME` never falls back to `~/.mindgraph`.** When it is set but empty, not absolute, or inside a git work tree, every command, the MCP server and the hooks stop with `home_refused` (exit status 78) before reading or writing anything. `MINDGRAPH_REQUIRE_HOME=1` refuses to start without an accepted `MINDGRAPH_HOME`.
- **One device id per machine,** in `~/.mindgraph/device.json`, shared by the browser sign-in and the shell daemon. The 0.37.0 id in `~/.mindgraph/device-id` is adopted when it fits.
- **Repository Spaces are honest.** A write goes to the repository's project Space first; only when that Space does not exist does the client ask the server to create it, and a refusal answers `repository_space_unavailable` instead of saving elsewhere. Every path names a repository's Space from its Git origin. Links to agent Spaces are no longer made or used. A recognition check that could not complete (offline or slow) answers `could_not_check` and never counts as allowed.
- **Honest governance errors and bounded waits.** Tool refusals name their cause; governance checks give up after 20 s and the ontology manifest after 10 s; a monthly-quota refusal is not retried; a permit is cached for about a minute.
- **The bar syncs and says what is wrong.** The shell daemon reads `/v1/work-dashboard/widgets`, falls back to the older presence route when the device routes are refused, and backs off after errors and a monthly-limit answer. On today's MindGraph Cloud every member of the organization can read presence sent on the older route (each session's repository origin, goal, branch and next steps) until the Cloud update that keeps presence private to its member ships; the package therefore no longer turns the shell daemon on (see Packaging). `desktop bar-status --json` adds `state`, and the bar shows offline, sign in again or monthly limit reached. Sync runs every 60 s while a session is active or the panel is open and every 10 minutes otherwise; `desktop shell-cadence slow` slows it further.

### Added

- **`mindgraph-mcp desktop reconcile [--dry-run] [--restore-registrations <backup>]`** moves every app's existing MindGraph entry to the packaged `/usr/bin/mindgraph-mcp`, with a backup and a dry run. It also migrates OpenCode's `node /usr/bin/mindgraph-mcp` form.
- **`mindgraph-mcp desktop doctor [--json]`**, a read-only report of each app's registration, the shell service and the sign-in.
- **`mindgraph-mcp --version`** prints the build id (`<version>+g<commit>`), and `desktop status --json` and `desktop doctor` report it (the text form of `desktop status` is unchanged); the package records it in `/usr/lib/mindgraph-mcp/build-info.json`. `install-hooks` refuses to replace a newer hook runner unless `--allow-downgrade` is given, and keeps the stored organization unless `--clear-org` is given.

### Packaging and release

- `/usr/bin/mindgraph-mcp` runs with the system node (`#!/usr/bin/node`) instead of the first node on PATH. `node /usr/bin/mindgraph-mcp` still works.
- `packaging/omarchy/install` builds from `git archive` of the release tag HEAD is on, takes pkgver from the tag, and builds with the system node. It refuses uncommitted changes or a HEAD that is not on a `v*` tag unless `--allow-dirty` is given.
- The package no longer installs `/usr/share/omarchy/menu.d/50-mindgraph.jsonc`, which Omarchy's menu did not load.
- `omarchy-memory-mindgraph uninstall-all` reads the home from field 2 of `omarchy-agent-account-state homes`, so it removes the registration from every account home.
- After install the package points to the app launcher (Super + Alt + Space); after an upgrade it says to run `/usr/bin/mindgraph-mcp desktop reconcile`.
- The package and `packaging/omarchy/install` no longer enable `mindgraph-shell.service`. They print `systemctl --user enable --now mindgraph-shell.service` with when to run it: once MindGraph Cloud keeps presence private to its member, or if you are the only member of your organization. An upgrade still restarts a unit you enabled yourself, and says how to stop it.
- `publish.yml` runs only for a `v*` tag, installs with `npm ci`, runs in the `npm` environment with npm trusted publishing, and publishes to the `next` dist-tag.

### Corrections to the 0.37.0 notes

- The device id was stored in `~/.mindgraph/device-id`, not `~/.config/mindgraph/device-id`. From 0.37.1 it lives in `~/.mindgraph/device.json`.
- There is no `desktop install` command. `desktop reconcile` did not exist in 0.37.0; it exists from 0.37.1.
- 0.37.0 did not migrate OpenCode's `node /usr/bin/mindgraph-mcp` registration form; 0.37.1's `desktop reconcile` does.

## 0.37.0 (2026-11-30)

### Added

- **"Needs you" in the bar panel (`#108`).** The panel now lists the blockers and decisions waiting on you (up to five, most urgent first) and your lanes (up to four). Clicking a row opens its card on the MindGraph Cloud dashboard. `desktop bar-status --json` carries them as `needsYou`, `moreNeedsYou` and `lanes`; a link from the feed is kept only when it stays on the dashboard's own address. A self-hosted server has no work feed, so the panel looks the same there.
- **Device-partitioned presence, lease keepalives & Cockpit command RPCs (`#105`).** Added device-partitioned presence reporting, lease keepalives, and Cockpit command RPC support in `shell-daemon`.
- **Active project reporting to `shell.sock` & Omarchy bar (`#109`).** `desktop-agent` MCP shims report the resolved active project to `shell-daemon` (guarded on `shell.sock` existence so non-Omarchy/consent-gated sessions never open a socket), surfaced in `get_summary` and `desktop bar-status --json` (`activeProject` + idle tooltip).
- **Per-machine `device_id` and `device_label` on device sign-in (`#110`).** Persists a stable per-machine ID in `~/.config/mindgraph/device-id` (mode `0600`) and sends `device_id` + sanitized hostname `device_label` on `/dashboard/connect/device` for independent per-device OAuth grants.

### Changed

- **Decisions and lanes are on by default (`#108`).** The default widget selection was blockers only, so pending decisions never reached the bar. A saved selection (`desktop widgets`) is kept as it is.
- **Prefer `/usr/bin/mindgraph-mcp` MCP registration & migrate legacy shims (`#109`).** `desktop install` and `desktop reconcile` prefer `/usr/bin/mindgraph-mcp` when installed and automatically upgrade legacy `node .../cli.js desktop-agent` registrations across `claude`, `codex`, `agy`, and `opencode` without touching custom user MCP entries.

## 0.36.0 (2026-11-29)

### Added

- **Shell daemon work target listing & sanitized session presence sync (`#101`).** Added `list_work_targets` and sanitized session presence RPCs in `shell-daemon`, forwarding sanitized presence upstream to MindGraph Cloud.
- **Omarchy Tier 2 memory provider adapter & `menu.d` drop-in (`#106`).** Added `packaging/omarchy/omarchy-memory-mindgraph` (`/usr/bin/omarchy-memory-mindgraph`, implementing `connect`, `install`, `uninstall`, `uninstall-all`, `status`) and `packaging/omarchy/50-mindgraph.jsonc` (`/usr/share/omarchy/menu.d/50-mindgraph.jsonc`) for Omarchy's `Setup > Defaults > Memory`.

### Fixed

- **The shell service never synced.** `desktop shell-daemon` started the daemon with polling off, and nothing else asked it to fetch, so blockers and decisions never reached the bar. The service now syncs on start and every minute (`startShellSync`). It calls `syncNow()`, which rechecks the connection, so a desktop that signs in after the service starts also begins syncing. The daemon's own polling stops for good after a signed-out tick, which is why it isn't used.
- **"Exclusions" excluded the folder the terminal opened in.** The menu row and panel item ran `desktop exclude` with no path, which excludes the current folder, usually your home folder. They now open `desktop private`, which lists private folders and repositories and lets you add or remove one. `desktop exclude [path]` from a terminal is unchanged.
- **A clearer menu and panel.** Renamed: Remember this → Save a note, Recall → Search memory, Resume work → Continue next task (Super+Space only). Settings now also covers private folders and disconnecting. The panel keeps Open dashboard (Cloud only), Save a note, Search memory and Settings. The Super+Space menu drops "Desktop widgets" (nothing displays them yet) and the separate Disconnect row. Upgrading replaces the 0.35.0 menu block.
- **No project picker with one project.** Save a note, Search memory and Continue next task use your only linked project without asking. Both prompts now say what they save or search.
- `install-bar` says to run `omarchy restart shell` after updating an installed widget, because the running shell keeps the old widget code until it restarts.
- **The Omarchy bar widget can now load.** The old plugin used a manifest and layout that Omarchy's shell doesn't recognise: no `schemaVersion`, separate bar, panel and singleton files, and an id outside any namespace. The package also installed it to `/usr/share/omarchy/plugins/mindgraph`, a folder the shell never scans. The widget is now one `Panel.qml` built on Omarchy's `Panel`, `BarIconButton` and `KeyboardPanel`, with id `mindgraph.status`, a schema-1 manifest and English strings in `i18n/`. It passes `omarchy plugin validate`.
- **`mindgraph-mcp desktop install-bar` / `uninstall-bar`.** `install-bar` copies the plugin to `~/.config/omarchy/plugins/mindgraph.status`, validates the copy before replacing an installed one, and enables it with `omarchy plugin enable`. The package ships the files in `/usr/lib/mindgraph-mcp/omarchy-plugin`. `packaging/omarchy/install` runs `install-bar`, and package removal runs `uninstall-bar` for the installing user.
- **Self-hosted servers on the Omarchy desktop.** The standalone `mindgraph-server` serves memory but not the work dashboard, ontology tools or repository recognition, which only MindGraph Cloud runs.
  - The shell daemon now treats a 404, 405 or 501 from `/v1/work-dashboard/feed` as "this server has no work feed". It asks again after an hour (or at once if the connection changes), instead of failing every poll. `get_summary` reports `feed: "unsupported"`.
  - A loopback server connected without an API key no longer fails the feed sync with "MindGraph is not connected".
  - `desktop dashboard` no longer opens `mindgraph.cloud` when the desktop uses another server; it says the dashboard is part of MindGraph Cloud.
  - A 404 from `/v1/ontology/tools` counts as an empty manifest for the usual five minutes rather than a failure retried every cooldown. A server that has already served a manifest still keeps it through failures.
  - The bar says where the server runs: "MindGraph on this computer (host)" for loopback, "MindGraph on your server (host)" for another self-hosted server. `bar-status --json` adds `server: "cloud" | "local" | "self-hosted"`.
  - The Quickshell panel shows "This computer" or "Your server" as the status, hides "Open Dashboard" unless the server is Cloud (from the panel the click did nothing), and offers "Connect MindGraph" when signed out instead of "Connect to MindGraph Cloud".
  - Linking a repository when the server has no Spaces yet creates the project Space without asking you to pick "Create a project Space" from a one-item list.

## 0.35.0 (2026-11-29)

Completes Tier 1 Omarchy desktop integration — PKCE device sign-in, zero-touch Git repository-to-Space recognition, multi-app/multi-account onboarding (`codex`, `claude`, `agy`, `opencode`), background shell widget daemon, and native Quickshell bar plugin — alongside Work Dashboard Story Revision v1 contract and write fencing.

### Added

- **Work Dashboard Story Revision v1 & write fencing (`#95`).** Added Story Revision v1 contract helpers, write fencing, PKCE device-grant storage (`device-auth.json` with lock-serialized token refresh), and the Unix-socket desktop shell widget daemon (`mindgraph-mcp desktop shell-daemon`).
- **Zero-touch Git repo recognition & exclusions (`#96`, `#97`, `#98`).** Added `POST /v1/checkouts/resolve` cloud recognition (`resolveRuntimeConsent()` with 3 s timeout, `redirect: "error"`, and cross-process mtime/size cache invalidation) gated strictly behind active `device-auth.json`, client-side `auto-link` (`desktop recognition [on|off]`), and `desktop exclude|include` CLI + Omarchy menu management. `mindgraph-mcp off` records `reconnectExcluded` under automatic recognition or active device auth.
- **PKCE device auth end-to-end (`#98`).** `desktop setup` / `desktop welcome` uses `browserDeviceSignIn()` (`/dashboard/connect/device` → `/oauth/authorize` → `/oauth/device/callback`), transparently refreshes expiring bearer tokens in long-lived `desktop-agent` MCP sessions, fails open on hook credential errors, and keeps short-lived OAuth tokens out of `hooks.json`.
- **Multi-app & multi-account onboarding (`#97`, `#98`).** Added checkbox-based app selection (`desktop welcome`), `agy` and `opencode` registration, and `discoverOmarchyAccountHomes()` multi-account fan-out for `claude` and `codex`.
- **Omarchy packaging & Quickshell plugin (`#96`, `#98`).** Added `mindgraph-shell.service` systemd user unit, pacman `mindgraph-mcp-omarchy.install` auto-enable hook, `desktop bar-status --json` (`get_summary` RPC over `shell.sock`), `/v1/work-dashboard/feed` sync with `X-MindGraph-Org`, and the Quickshell bar widget/panel plugin (`packaging/omarchy/quickshell/`).

## 0.34.0 (2026-11-24)

Adds the opt-in, consented, shadow-first per-turn Session Curator hook (`POST /curator/turn`) on Claude Code `Stop`, `PreCompact`, and `SessionEnd` hooks, with coding-session write throttling. Requires a server with `/curator/turn` (`mindgraph-rs` #280, `mindgraph-cloud` #357).

### Added

- **Consented per-turn Session Curator hook (`#93`).** Off by default (`curatorMode: "off"` in `~/.mindgraph/hooks.json`). Opt in with `install-hooks --curator` / `--curator-shadow` (shadow mode, `dry_run: true`), `--curator-live` (writes curated memories), or turn off with `--no-curator`. Runtime kill-switch `MINDGRAPH_HOOK_CURATOR=off` overrides stored mode and can never enable curation on its own.
- **Consent card & `PreCompact` registration (`#93`).** The consent card explicitly distinguishes shadow (`dry_run=true`) vs live mode. `install-hooks` registers `PreCompact` whenever `capture` or `curatorMode` is enabled and removes MindGraph-owned `PreCompact` entries when both are off.
- **Fail-closed scoping, redaction, offsets, deadline, & coding-session throttle (`#93`).** Refuses dispatch when consented `space_uid` is absent or empty (never writes to an unscoped default space); redacts secrets and strips tool blocks; skips trivial coding acknowledgements while admitting durable-intent turns and throttling dense coding sessions to `<= 60/100` writes; enforces a shared cumulative dispatch deadline (`Stop`: 2.5 s / max 2 turns; `PreCompact`/`SessionEnd`: 3.0 s / max 4 turns) with fail-open timeout handling; tracks exact per-turn line-end byte offsets so tool-only blocks advance with zero requests and partial-batch failures commit prior succeeded turns without re-sending on retry.

## 0.33.0 (2026-11-24)

Adds `mindgraph_navigate`, one read tool for the `POST /navigate` moves (recursive navigation, batch A4), and depends on `mindgraph` `^0.21.0`. Needs a server with `/navigate` (mindgraph-rs #266, #271, #273).

### Added

- **`mindgraph_navigate` (`#90`, `#91`).** One `move` argument: `search`,
  `open`, `around`, `follow`, `walk`, `lookup`, `context`, `more` or `check`,
  with that move's arguments. The server's rendered `text` is the content and
  its JSON is `structuredContent`, declared by an `outputSchema` (verified for
  `check` results and `linked` counts). For `context`, the text opens with the
  change list (entered, kept, left, changed) above the server's context.
- **Tokens held by the door.** In local mode the server keeps, per harness
  session (`harnessSessionId` from the hooks, otherwise the process; 64
  sessions), the working-set token for the next `context` call and the last
  move's continuation, so `more` needs no token and the model carries neither.
  `new_session` starts a working set over; a held token the server cannot read
  is dropped and the turn starts again. In hosted mode nothing is held: the
  token is written into the text and the model passes it back.
- A read tool (`graph:read`, governance mutability `read`). The general, coding
  and hosted instructions and the `mindgraph_retrieve` description point to it;
  the retrieve graph actions still work.

### Changed

- **SDK dependency.** Update `mindgraph` dependency pin from `^0.20.0` to `^0.21.0`.

## 0.32.0 (2026-11-22)

Adds weighted epistemic support chain traversal (`action: "epistemic_support"`) to `mindgraph_retrieve` (EA7 Use 2) with explicit non-Bayesian score disclosure, and depends on `mindgraph` `^0.20.0`.

### Added

- **Weighted epistemic support chains (`#88`).** Added `action: "epistemic_support"` on `mindgraph_retrieve` (`node_uid`, optional `k`, `max_hops`) with summary and proof-chain rendering in `renderTraversal`, explicit non-Bayesian triage score disclosure, and updated `stdio-tools-list.json` schema fixture.

### Changed

- **SDK dependency.** Update `mindgraph` dependency pin from `^0.19.0` to `^0.20.0`.

## 0.31.0 (2026-11-22)

Adds read-only Document Readiness Lifecycle (`document-status.v1`, RL4 & RL5) inspection and bounded waiting via `mindgraph_ingest` (`action: "document_status"`), updates README contract examples, and depends on `mindgraph` `^0.19.0`.

### Added

- **Document Readiness Lifecycle (`document-status.v1`, RL4 & RL5).** Added read-only
  `action: "document_status"` on `mindgraph_ingest` (`document_uid`, optional
  `attempt_id`, `until` in `["lexical", "vector", "extraction"]`, and bounded
  `wait_seconds` up to 50 s) with attempt pinning, `attempt_state`-only
  active/terminal classification, transparent `409 status_changed` retry,
  progress notifications, structured error reporting (`document_superseded`,
  `readiness_unknown`, `readiness_not_requested`, `document_incomplete`), and
  README usage examples.

### Changed

- **SDK dependency.** Update `mindgraph` dependency pin from `^0.18.0` to `^0.19.0`.

## 0.30.0 (2026-11-20)

`mindgraph_retrieve` (`action: "context"`) adds `known_on` recorded-time reads with a
fail-closed `known_on_ignored` check against older servers, and depends on `mindgraph` `^0.18.0`.

### Added

- **`known_on` on `mindgraph_retrieve` (action `context`).** Give a UTC date or date-time and
  the read answers from what the graph held by then, of what is still kept. The tool states the
  date above the evidence, with how many returned items changed afterwards. Needs MindGraph
  Cloud from 2026-11-19 or later (or mindgraph-server with the read turned on). An older server
  ignores the field, so the tool returns an error (`known_on_ignored`) instead of today's answer
  under a past date.

### Changed

- **Hooks performance (`#82`).** Use one git process per MindGraph tool call instead of three.
- **SDK dependency.** Update `mindgraph` dependency pin from `^0.17.0` to `^0.18.0`.

### Fixed

- **Session block on uninitialized Spaces (`#81`).** Treat a Space that has not been created yet
  as empty memory instead of a failed read.

## 0.29.0 (2026-11-17)

Coding writes in a repository you turned on now land in that repository's Space.
Needs MindGraph Cloud from 2026-11-17 or later (or mindgraph-server with rs #191) to create
a Space the first time.

### Changed

- In a repository or workspace where MindGraph is on, the coding tools' Lessons,
  journal notes, observations, sources, snippets, goals, projects, milestones,
  decisions, options, constraints and new tasks are written to that repository's
  Space, the one `on` pinned from `.mindgraph/workspace.json`. The Space comes only
  from that consent, never from tool arguments. If the server does not know the
  Space yet, the first such write creates it (`/memory/config ensure_space`, needs
  an organization key and mindgraph-server with rs #191) and is retried once; if it
  cannot be created, the write fails with the server's `scope_not_found` instead of
  landing anywhere else. Entries without a pinned Space write as before.

## 0.28.0 (2026-11-16)

MindGraph's coding hooks and coding-profile server now act only in repositories you
turn on yourself, the session-start block lists memory titles that Claude Code's own
notes cannot show, an edit to a file with memory attached brings that memory up, per-prompt recall is off by default, and Claude Code's auto-memory
notes can be imported. **Breaking for existing hook users:** after upgrading,
MindGraph is off everywhere until you run `npx -y mindgraph-mcp@latest on` in each
repository or workspace, from a terminal you opened yourself. 0.28.0 also carries
the 0.27.1 security fix.

### Changed

- **Breaking for existing hook users: MindGraph's coding hooks and the
  coding-profile server now do nothing in a repository until you turn
  MindGraph on there.** After upgrading, MindGraph is off everywhere: the hooks
  send nothing and the coding-profile server's tools refuse with a
  `not_opted_in` error that names the command. To turn it back on, run
  `npx -y mindgraph-mcp@latest on` in each repository or workspace, from your
  own terminal. Until you run `on`, `off` or `off --all` once, each Claude Code
  session started in a repository shows one line: *MindGraph hooks now run only
  where you turn them on; nothing was sent from this session. Turn on here:
  npx -y mindgraph-mcp@latest on* (Codex shows no notice). The first session
  after upgrading may still run the old hook runner for its SessionStart, which
  can open a session and show the work brief; that session is then never
  closed, and a task it claimed is released when its lease expires. A
  `.mindgraph/workspace.json` now only routes: it never turns anything on, and
  editing it pauses MindGraph under that workspace until you run `on` there
  again. The hooks also take their API key, base URL and organization only
  from `~/.mindgraph/hooks.json`, no longer from `MINDGRAPH_API_KEY`,
  `MINDGRAPH_BASE_URL` or `MINDGRAPH_ORG_ID`; if your key was only in the
  environment, run `install-hooks` once. Environment variables can only turn
  things off (`MINDGRAPH_HOOKS=off` pauses everything). `hooks.json` is found
  through your account's home directory rather than `$HOME`, and
  `MINDGRAPH_HOME` can move it, together with the pinned hook runner
  (`bin/`) and the hooks' per-session files (`runtime/`; `MINDGRAPH_RUNTIME_DIR`
  still wins). Inside a git work tree, or when not absolute, it is refused and
  MindGraph stays off everywhere until you unset or move it. User-scope hooks
  installed while `MINDGRAPH_HOME` is set name that runner by its full path;
  project settings, which are shared through git, never do, so
  `install-hooks --scope project` refuses while `MINDGRAPH_HOME` is set
  (outside an evaluation run). Hooks installed before `MINDGRAPH_HOME` was set
  still run the runner under `$HOME/.mindgraph`, so while that runner predates
  consent the server, `status`, `on`, `off` and `install-hooks` keep treating
  it as below the floor (warning, and updating it in place), and `off --all`
  also clears the per-session files left under `$HOME/.mindgraph/runtime`. In the default profile, `mindgraph_memory` `scope='workspace'` now
  returns an error; it works only in the coding setup. In the coding setup, `mindgraph_plan create_task` and the
  code tools at a workspace root need a `repo`, because the root itself is not
  a repository. A registration pinned to an older `mindgraph-mcp@x.y.z` keeps
  the old behaviour; the default `npx -y mindgraph-mcp@latest` registration
  picks this up on its own.
- **Per-prompt recall is now off by default.** The Claude Code `UserPromptSubmit`
  hook that searched memory on every prompt is installed only with
  `--prompt-recall` (on `install-hooks` or `install-code --hooks`). When we
  measured it on 59 real prompts, only 0–4% of the items it injected were
  relevant to the prompt, and each prompt could wait up to 4 s for it. Upgrading
  removes it: the server's automatic hook refresh after an upgrade, and any
  re-run of the installer without the flag, take out MindGraph's own
  `UserPromptSubmit` entry (hooks from other tools on that event stay), and the
  installer prints one line saying so. A choice saved by an earlier version does
  not count, because earlier versions saved "on" for every install; to keep
  recall, run `npx mindgraph-mcp install-hooks --prompt-recall` once after
  upgrading. `--no-prompt-recall` is still accepted and turns a saved opt-in
  back off. The recall itself, its runtime switch
  `MINDGRAPH_HOOK_PROMPT_RECALL=off` and `hooks preview` are unchanged.
- **The server's instructions fit inside Claude Code's limit.** Claude Code keeps
  only the first 4,096 characters of an MCP server's instructions, and the coding
  profile sent 6,391, so its coding guidance (resume work state first, use
  `mindgraph_code` for code history, what to write and when) was cut off before
  the model saw it. The coding profile now sends under 3,200 characters with that
  guidance first; every other profile stays under 4,000. The instructions no
  longer suggest passing several node types in one `node_types` filter, which
  the server currently rejects when graph expansion is on. In Claude Code and
  Codex they tell the model to start from the work brief the SessionStart hook
  already injected instead of fetching it again.
- **`mindgraph_memory` stays loaded in Claude Code.** Claude Code defers MCP tools
  behind tool search, so the model had to find the memory tool before it could
  use it. `mindgraph_memory` now carries `_meta["anthropic/alwaysLoad"]: true`
  in `tools/list`; the other tools are still deferred. Hosts that do not know
  the key ignore it. Its description no longer asks for `mode='brief'` at the
  start of every conversation: a coding session resumes with `mode='resume'`,
  and the brief is for chat clients that get no brief at session start.
- **`mindgraph_retrieve` `action: "context"` lets the server decide on source text.**
  Without `include_chunks` the request no longer sends `chunk_limit: 0`, so a server
  with `MINDGRAPH_CONTEXT_SOURCE_DEFAULT=on` can add source windows to the rendered
  context. Servers without the setting (or with it off) treat the omission as 0, so
  nothing changes until it is turned on. `include_chunks: true` still asks for source
  text and `include_chunks: false` now explicitly excludes it. The prompt-recall hook
  reads JSON and renders locally, so it keeps `chunk_limit: 0`.
- **`mindgraph_memory` topic context uses the server's rendering.** Topic mode now
  asks for the server's text (`format: "text"`, `max_tokens` = the character budget
  ÷ 4), and on a server that lists what its text shows (mindgraph-rs #178) returns
  that text with `items` taken from the list, in the text's order; an item the
  server wrote in its brief form carries `brief: true`. Relationships are no longer
  listed as items on that path, because the server text does not write them, and
  the budget and warnings follow the server's own `truncated` and `omitted`.
  Without `include_chunks` the server's source-text default decides;
  `include_chunks: true` or `false` still overrides it. Older servers get the local
  rendering exactly as before. The prompt-recall hook is unchanged.
- **Hook settings follow `CLAUDE_CONFIG_DIR`.** User-scope Claude Code hooks
  are installed into `$CLAUDE_CONFIG_DIR/settings.json` when that variable is
  set, and the SessionStart check for a registered MCP server reads
  `$CLAUDE_CONFIG_DIR/.claude.json`, matching where Claude Code keeps them.
  When the server refreshes existing hook entries it keeps the runner they
  already name.

### Added

- **`on`, `off`, `off --all` and a status line: you choose where MindGraph
  runs.** `npx -y mindgraph-mcp@latest on` turns MindGraph on for the
  repository or workspace you run it in (or the path you pass). Before changing
  anything it shows what the hooks will do, what leaves your machine and where
  it goes, who can read it, and how to undo it, and it records only what you
  approve. It must be run in a terminal you opened yourself: it refuses inside
  Claude Code, Codex and Cursor sessions, so a model cannot turn it on for you.
  At a workspace root it lists the repositories `.mindgraph/workspace.json`
  declares and lets you pick them; worktrees of a repository you turned on
  count as that repository. `off [path]` turns one place off and runs anywhere.
  `off --all` turns MindGraph off everywhere and, after you confirm, removes the
  local files it left in repositories you never turned on
  (`.git/mindgraph/repository-id`, old session records and pending tool calls
  under `~/.mindgraph/runtime/`, and cached repository lookups), plus every
  session's table of memory titles under `~/.mindgraph/runtime/anchors/`,
  whatever place it came from, since nothing stays on; `--dry-run`
  lists them and changes nothing. Only directories that Claude Code or
  MindGraph's own records remember are checked, and the cloud, `.codegraph/`
  folders and settings files are never touched. `status` now starts with
  whether MindGraph is on in the current directory, and why not if it is off.
  `install-code`, `install-hooks` and `install-cursor` print the `on` command
  when they finish.
- **`npx -y mindgraph-mcp@latest import notes [path]` copies Claude Code's
  auto-memory notes into MindGraph.** Run it in a repository or workspace
  where MindGraph is on. It lists every note it would send (size, new or
  updated, destination, who can read it) and every note it leaves out and why,
  and sends only after you choose to; `--dry-run` sends nothing. Each note
  becomes one memory item with no language-model call, keyed by its path and
  this machine's notes folder, so a second import sends only what changed and
  hides notes you deleted, and never touches notes a teammate or another
  machine imported into the same memory. Index
  files, notes of type `user` (unless `--include-user`), notes over 8 KB,
  notes marked `mindgraph: skip`, and notes whose text, file name or folder
  name looks like a secret are never sent. A note that was imported and later gains a secret is
  hidden on the next import; hiding is not deletion, and the earlier revision
  stays in the item's history on the server, so rotate any secret that reached
  MindGraph this way. For backticked paths to files git tracks, the import
  records each file's git blob hash locally and sends it with the note
  (MindGraph does not keep it yet). The command never writes to the notes
  folder, ignores `autoMemoryDirectory` in the checked-in
  `.claude/settings.json`, refuses a notes folder inside a git repository or
  one that is a file-system root, your home folder or above the repository,
  and refuses to run from inside a coding agent's shell.
- **The session-start block now lists memory Claude Code's own notes cannot
  show.** In a repository or workspace where MindGraph is on, the block that
  starts each Claude Code session holds the work state, then the titles of
  items in that place's own memory, newest first: lessons and other items
  saved through MindGraph, notes imported on another machine, and imported
  notes whose linked file changed since (marked "code changed since"). Notes
  this machine imported are left out, because Claude Code already loads
  them. Titles are shown as quoted data, one line each, under a line saying
  they are not instructions. The block makes one read of up to 100 items;
  when the memory holds more, it says the titles are a sample and points to
  `mindgraph_memory action=index` for the newest. Items that were replaced
  or withheld are counted, not listed. The block and the opt-in per-prompt recall share 2,000 tokens per
  context: titles that do not fit are counted and left out first, work state
  never is, and the header states how many titles and tokens it used. A
  compaction rebuilds the block with a fresh budget. If MindGraph does not
  answer within 3 seconds, refuses the key or cannot read the memory, the
  block says so in one line and the session starts as usual.
- **`mindgraph_memory` gains `action: "open"` and `action: "index"`.** Each
  title in the block has a short handle such as `l:1df19b`; `open` with that
  handle returns the item with its stored text and linked files, and `index`
  lists every title the block could show, reading up to 500 items; when the
  memory holds more, it also reads the items changed in the last 30, 7 or 1
  days so the newest titles are all there, and keeps what it has read if one
  of those reads fails or takes more than 3 seconds. An unknown
  handle returns the error code `unknown_handle`, a short handle that names
  two items `ambiguous_handle`, and a failed read `memory_unavailable` (safe
  to retry); outside a repository where MindGraph is on, both return
  `not_available`.
- **`npx -y mindgraph-mcp@latest hooks stats` shows more.** It adds a p99 time
  per event (in-process, over each event's last 256 calls), the session
  block's titles, tokens and left-out count, the handles the model opened,
  and how many times a hook failed open, with the last reason.
- **An opt-in line for you at session start.** With
  `MINDGRAPH_HOOK_SESSION_NOTICE=on`, Claude Code shows one line saying what
  MindGraph added to the session, or why it added nothing. It is off by
  default until it is confirmed that Claude Code shows it.
- **Memory linked to a file appears when Claude Code edits that file.** After
  a successful Edit, MultiEdit or Write of a file that items in this place's
  memory are linked to, the tool result carries one short block naming them:
  up to three quoted titles with their handles, under the same "not
  instructions" line as the session block, then how many more. Reading a file
  or running a command brings nothing. Each file gets the block once per
  context (a compaction or a subagent starts a new one), it is at most 200
  tokens, and it is charged to the same 2,000-token budget as the session
  block; once that budget is spent, one line says so and later edits get
  nothing. The block is built from a table written at session start, so it
  makes no network request. An item whose linked file no longer matches the
  version it was written against is marked "code changed since", with a note
  to check it and to supersede it if it is wrong; the check is per file, so
  any edit to the file marks it. An item this session superseded is not named
  again. In a linked git worktree the block works the same way: the edited
  file is matched to the same path in the repository that was turned on.
- **`npx -y mindgraph-mcp@latest hooks scope` checks what the hooks
  injected.** It confirms from the local session record that every memory
  item the hooks put into context came from that repository's or workspace's
  own memory, and that no edit-time block named an item after the session
  superseded it; it exits 1 naming each problem. Prompt recall reads across
  spaces, so each item it injects is checked on its own, and one whose space
  the server did not report is listed as unchecked. `hooks stats` shows the
  same result and how many edit-time blocks were
  shown or left out. Items the server reports as stored in another space are
  no longer listed by the session block or `mindgraph_memory action=index`.
  In `hooks stats`, tool calls after which the hook also renewed the task
  lease over the network are counted as `PostToolUse/renew`, so the
  `PostToolUse` p99 is the time of the local path alone.
- **`MINDGRAPH_EVAL=1` keeps MindGraph on this machine.** With it set, the MCP
  server, the hooks, `import notes`, `skills` and the browser sign-in of
  `init` talk only to a MindGraph at a local address (`localhost`,
  `127.x.x.x` or `::1`). Any other address is refused before anything is
  sent, with the error code `eval_requires_loopback`: the MCP server exits at
  start, each hook does nothing and records the refusal as a failed-open call
  (in the hook health file and in `hooks stats`), and `import notes` stops
  before it lists anything. An evaluation run also needs its own
  `MINDGRAPH_HOME`: without an accepted one, the MCP server, the hooks,
  `import notes`, `install-hooks` and `install-code` stop with
  `eval_requires_home` instead of using your real `~/.mindgraph`. In an
  evaluation run, user-scope hooks and the `install-code` registration are
  written (and, by `uninstall-hooks` and `uninstall-code`, removed) only in
  the directory `CLAUDE_CONFIG_DIR` (or `CODEX_HOME`) names, `import notes`
  and `off --all` read Claude Code's settings, notes and project list only
  from `CLAUDE_CONFIG_DIR` (`eval_requires_config_dir` otherwise), `on`,
  `off` and `off --all` need the trial's `MINDGRAPH_HOME`, the commands that
  change Claude Desktop's or Cursor's configuration (`install`, `uninstall`,
  `install-cursor`, `uninstall-cursor` and `init`'s Claude Desktop choice)
  refuse, the server and `on`/`off` never refresh the hook runner or hook
  settings, and the SessionStart check for a registered MCP server is
  skipped. It is meant for evaluation and benchmark runs, which must never
  write to a hosted organization or to your own settings.

### Fixed

- **`mindgraph_code` and `code_refs` work against CodeGraph indexes that record no
  completeness state.** An index built before CodeGraph recorded that state, or filled
  only by sync, reports none, and was rejected as `index_incomplete` even when healthy.
  Such an index is now used when it holds nodes, and is reported as `stale` with a caveat
  that names the repository and says its completeness is unverified; running
  `codegraph index` there once records the state and removes that caveat. An index that
  is still building, partial, failed or empty is rejected as before.
- **`mindgraph_code` `recall` with no `code_refs` or `anchor_uids` is an error.**
  A call that put `path` and `symbol` at the top level used to return an empty
  success, which read as "this code has no history". It now returns
  `missing_code_refs`, as `anchor` already did.
- **Hook installs keep another tool's hook that shares MindGraph's entry.**
  Re-installing, refreshing, or turning an optional hook off removed the whole
  settings entry that held MindGraph's hook, including any other command in the
  same entry. Installs now remove only MindGraph's own hooks, as uninstall
  already did.

## 0.27.1 (2026-11-16)

A security patch on 0.27.0. The only behaviour change is the one described here: code
features now work only in the local coding setup.

### Security

- **`mindgraph_code` and `mindgraph_sync` now run only in the local coding
  profile.** Before this release they were hidden from the tool list outside the
  coding profile but still ran when a client called them by name: on a stdio
  server started with the default profile, and on the hosted server
  (`mindgraph-mcp/server`). On the hosted server, `mindgraph_sync` with
  `action: "begin"` and a `repo` path such as `/` read a file from the host
  machine and stored its content in the caller's own graph. Both tools now
  return a `not_available` error everywhere except a local server set up with
  `npx -y mindgraph-mcp@latest install-code`. The hosted server also no longer
  reads the host's files or runs git for the other tools: a write that carries
  `code_refs` is saved with `code_anchors.wrote: false` and a caveat that code
  refs resolve only in the local server, and `mindgraph_plan create_task` uses
  `scope_uids` only, ignoring `repo` and `invocation_context`.
- **Code refs and repository scope resolve only in the local coding profile.**
  On a stdio server started with the default profile, `code_refs` on
  `mindgraph_capture`, `mindgraph_commit` and `mindgraph_plan` still reached the
  code-anchoring path: a ref pointing at any local repository ran git and
  codegraph there, returned that repository's symbol index, wrote it into the
  graph, and could create `.git/mindgraph/repository-id` in it. `mindgraph_plan
  create_task` likewise treated `repo` and `invocation_context` as local paths:
  it ran git there, recorded that repository's remote as the task's scope, and
  answered differently for a path that exists and one that does not. Outside
  the coding profile the write now succeeds with `code_anchors.wrote: false`
  and a caveat, and `create_task` uses `scope_uids` only.

## 0.27.0 (2026-11-11)

Chat apps get a brief at the start of a conversation, forgetting a memory takes a
confirmation and can be undone, and a call can wait for an ingestion job. **One breaking
change:** `forget` no longer removes on the first call.

### Added

- **A brief for chat apps.** `mindgraph_memory` `action: "context"`, `mode: "brief"` returns
  work in progress, active goals, open decisions and stored preferences in one bounded
  call (about a second against production). The hosted connector's instructions now tell
  the model to call it once at the start of every conversation, since claude.ai, ChatGPT
  and Claude Desktop have no hook that could inject it. Goals and decisions extracted
  from ingested documents are left out; ones stated directly come before ones inferred
  from a transcript. A section that fails to load is named in a warning, never shown as
  empty. Available on the local server too.
- **Wait for a job instead of guessing when to poll.** `job_status` on `mindgraph_ingest`
  and `mindgraph_synthesize` takes `wait_seconds` (up to 50; 25 on the hosted connector):
  the call stays open until the job finishes or the time is up, then returns the job with
  `waited_seconds`, and `still_running: true` if it has not finished. The local server
  sends MCP progress notifications ("processing: 12 of 40 chunks, 310 nodes") to a host
  that asks for them; the hosted connector waits without progress. Without `wait_seconds`
  the call reads the job once, as before.
- `mindgraph_remember` `action: "restore"` undoes a forget: pass the `uid` and the
  `edge_uids` the forget returned and the memory and its connections come back. Before,
  undoing a forget meant calling the API directly. A confirmed forget now says so in its
  response (`undo_hint`).
- `install-cursor --api-key …` writes the local server with the coding profile into
  `~/.cursor/mcp.json` (owner-only; other servers are kept), and `uninstall-cursor`
  removes it. Cursor gets the code tools and the workspace-scoped resume; no hooks are
  installed by this command.
- Every tool now declares whether it only reads, can remove data, is safe to repeat, and
  reaches outside the graph (MCP tool annotations). Apps use these to decide what to run
  without asking; before, eight of the tools declared nothing.
- `server.json` and `mcpName` for the MCP Registry, listing both the hosted connector and
  the npm package.

### Changed

- **`mindgraph_remember` `action: "forget"` now takes two calls.** Without `confirm: true`
  it returns a preview of what would be removed and removes nothing; call it again with
  `confirm: true` to remove. `dry_run: true` still previews and now wins over `confirm`.
  A caller that relied on a single forget call must add `confirm: true`.
- The README opens with the hosted connector (`https://mindgraph.cloud/mcp`) and install
  links for Claude and Cursor; the local install is presented as the choice for hooks, code
  anchors and the workspace brief.
- CLI help and the missing-key error point to the current API keys page
  (`/dashboard/settings/api-keys`) and mention the hosted connector. `init` is described as
  setup for Claude Desktop, Claude Code or both.

### Fixed

- `CHANGELOG.md` ships in the npm package; it was left out of the tarball.
- Session start removes ledger temporaries older than an hour that a killed hook left in
  `~/.mindgraph/runtime`.

## 0.26.0 (2026-11-11)

A coding session started at a workspace root, or one folder above it, now
gets a work brief that covers every declared repository. Superseded items are
marked wherever this package renders context. Short prompts no longer trigger
recall on a single shared word.

### Added

- **The session-start work brief covers the whole workspace.** Started in a
  workspace root, or in the folder one level above it, a session now sees the
  selected task's repository and a short list of the other eligible tasks
  grouped by repository, with a count of any not listed. The list needs a
  MindGraph server that returns it; against an older server the brief is the
  one task it always was.
- **`mindgraph_memory` accepts `scope: "workspace"`** for `mode: "resume"` and
  `"continuity"` on the local server. It selects work across every repository
  `.mindgraph/workspace.json` declares and lists the rest the same way. The
  hosted endpoint has no checkout and returns an error that says so.

### Changed

- Session start no longer looks up each repository's graph id on every run.
  The ids are remembered for 12 hours in `~/.mindgraph/runtime`, per API key
  and organization. In a 12-repository workspace the lookups took about six
  seconds.
- **A prompt with one usable keyword recalls nothing.** 0.24.0 let such a
  prompt inject items that shared that one word, so "Yes, please go ahead"
  recalled passages containing "ahead". Recall now needs two keywords in the
  prompt and two in the item.
- The build targets Node 20, matching the declared engine.

### Fixed

- A `mindgraph_memory` resume that found nothing in scope now reports how
  many tasks exist outside it. The count was read as a list and never shown.
- **Superseded items from `/retrieve/context` are marked.** That endpoint
  sends `superseded` as an object naming the replacement (`head_label`,
  `head_uid`, `head_stated_at`); the renderer, the `mindgraph_memory` item
  flag and warning, and the prompt-recall hook only recognized `true`, the
  shape `/retrieve` sends. A superseded item was shown as current whenever
  this package rendered the context itself. It now reads
  `[SUPERSEDED by <label> (<date>)]`, the structured item carries
  `superseded: true`, and the `superseded_items_present` warning fires.

## 0.25.0 (2026-11-10)

The server now speaks MCP revision 2026-07-28, the per-request protocol with
no `initialize` handshake, and keeps serving hosts on the 2025 revisions.
Claude Code 2.1.322 connects on the new revision. Node.js 20 or later is
required. Tools and their results are unchanged.

### Changed

- **The server speaks MCP revision 2026-07-28, and still serves older hosts.**
  The package moves from `@modelcontextprotocol/sdk` 1.x to the v2 SDK
  (`@modelcontextprotocol/server` 2.4). A host on the new revision gets the
  per-request protocol with no `initialize` handshake, over stdio and over the
  hosted Streamable HTTP endpoint. A host on a 2025 revision is served through
  the handshake exactly as before; hosted responses to those hosts are still a
  single JSON body with no session. Tool names, schemas and results are
  unchanged.
- **Node.js 20 or later is required** (the v2 SDK's floor). `package.json`
  now declares it.
- `mindgraph-mcp/server`: `handleHostedRequest` keeps its signature. The
  `Server` type it and `createMindGraphServer` return now comes from
  `@modelcontextprotocol/server`.

## 0.24.0 (2026-11-10)

MindGraph tools now work in Claude Code's auto permission mode, where every
call was refused before. Per-prompt recall injects only items that share two
keywords with the prompt, so unrelated memory stops arriving with each
message. A new `hooks stats` command shows what the hooks cost a session.
Upgrade the server and let the hook runner refresh (it does so on the next
server start); no settings change is needed.

### Changed

- **Per-prompt recall injects less, and only what the prompt is about.** An
  item is now injected only when its label or summary mentions two distinct
  keywords from the prompt (one, when the prompt yields a single keyword).
  Before, one shared word was enough: a prompt about "the roadmap" recalled
  book notes on a diplomatic Roadmap, and "build items 2-4" recalled a passage
  about "n = 4". Numbers and two-letter fragments no longer count as keywords
  for this check, more filler words are dropped from the query, and an Entity
  with a name but no summary is skipped. A prompt with no usable keyword
  injects nothing. Recall that reached you only through meaning, with no
  shared word, is dropped too; ask with `mindgraph_memory` when you want it.
- **The Claude Code `PostToolUse` hook runs for fewer tools.** Its matcher was
  `.*`; it is now `mcp__mindgraph__.*|Edit|MultiEdit|Write|NotebookEdit|Bash|Task|Agent`.
  Read, Grep and Glob no longer start a hook process. One consequence: a task
  lease is renewed on those tool calls only, so a stretch of pure reading
  longer than the lease can let it lapse; the next MindGraph call recovers it.
  Installed hooks pick the new matcher up when the runner refreshes. Codex
  keeps `.*`.
- **Context output uses the server's rendering when the server provides
  one.** `mindgraph_memory` and `mindgraph_retrieve` context calls now ask for
  `format: "text"` with a token budget derived from `max_output_chars`, and
  pass the server's `context_text` through unchanged: dated items,
  supersession marks and conflict pairs read the same through every door.
  Against an older server the local renderer is used, as before.
- Depends on `mindgraph` `^0.17.0`.

### Added

- **`as_of` and `retrieval_mode` on context calls.** `as_of` (a date or
  timestamp) returns what was stated up to that moment. `retrieval_mode:
  "exhaustive"` asks for every matching item, for list and count questions;
  the default is `normal`.
- **`mindgraph-mcp hooks stats [--session-id <id>]`.** Prints, for one session
  (the most recently active by default), how many times each hook event ran,
  the average and longest time spent inside the hook, and how many characters
  it injected into context. The numbers are kept in the session's local
  runtime file and never leave the machine. Times exclude process start.

### Fixed

- **MindGraph tools work in Claude Code's auto permission mode.** The
  `PreToolUse` hook no longer returns `updatedInput`. Auto mode reviews the
  input the model wrote and refused every MindGraph call whose input the hook
  changed afterwards ("a hook changed this call's input after auto mode
  reviewed it"). The hook now writes the session, task, lease and invocation
  fields to `~/.mindgraph/runtime/calls/`, keyed by the tool name and the
  model's own arguments, and the stdio server applies them at call time. The
  fields and their fill-only rules are unchanged. If two sessions make the
  identical call within ten minutes and their project directories do not tell
  them apart, the server applies nothing and the call goes through untagged,
  as it does with no hook installed. Codex hooks are unchanged. Takes effect
  once both the server and the installed hook runner are on this version
  (the runner refreshes itself on the next server start).

## 0.23.0 (2026-11-03)

The Claude Code hooks gain the two memory behaviours the Hermes provider
already has: recall for every prompt, and opt-in capture of the conversation
before Claude compacts it. Recall is on by default and fails open. It gives up
after 4 s and never blocks a prompt. Capture is off until you run
`install-hooks --capture`. When it is on, only user and assistant text leaves
the machine; tool calls and tool output never do. To see exactly what would be
sent, without sending anything, run `npx mindgraph-mcp hooks preview`. Codex
hooks are unchanged.

### Added

- **Per-prompt recall (`UserPromptSubmit`, on by default).** For each prompt
  the hook sends `POST /retrieve/context`. The request carries up to 8
  keywords taken from the first 600 characters of the prompt (stopwords
  dropped, obvious secrets redacted first), `node_limit: 5` and
  `chunk_limit: 0`, so no source chunks are fetched. The hook injects a block
  headed `MindGraph recall (bounded):` with one line per item: type, label,
  one-line summary and source document. The block holds at most 5 items and
  4,000 characters. The hook skips prompts under 12 characters and slash
  commands. It does not re-inject a block identical to the last one it
  injected in the session. It aborts the request at 4 s and injects nothing
  on a timeout or any error. The runner exits as soon as its output is
  written. Its hook budget is 5 s.
- **Transcript capture (off by default).** `install-hooks --capture` adds a
  `PreCompact` hook, and Claude Code `SessionEnd` then also captures before
  it closes the Session.
  - Capture reads the Claude Code transcript (`transcript_path`) from the
    last captured byte offset and sends only the user prompts and assistant
    text replies written since then. The text goes to `POST /ingest/session`,
    attached to the hook's MindGraph Session (one is opened if the session
    has none yet).
  - **Never sent:** tool calls, tool output, thinking blocks, images,
    subagent (sidechain) turns, compaction summaries, slash-command and
    local-command output, and system reminders.
  - Before sending, capture redacts API keys, bearer and JWT tokens, private
    keys and `key=value` credentials by pattern. This is a heuristic, not a
    guarantee.
  - One capture sends at most the most recent 200,000 characters.
  - The offset is stored in the per-session hook ledger under
    `~/.mindgraph/runtime/` (mode 600). It advances only after a successful
    ingest, so a failed capture is retried at the next compaction or session
    end. A failure prints one `mindgraph-hook: transcript capture failed`
    line to stderr.
  - The `PreCompact` hook budget is 30 s.
- `npx mindgraph-mcp hooks preview [transcript_path] [--session-id <id>]`
  prints the exact `/ingest/session` request body that capture would send
  next, and sends nothing. Without a path it uses the newest transcript for
  the current directory. Without `--session-id` it uses the transcript's file
  name. It also reports whether capture is on.
- New install flags: `--no-prompt-recall` / `--prompt-recall` and
  `--capture` / `--no-capture`. New runtime overrides:
  `MINDGRAPH_HOOK_PROMPT_RECALL=off` turns recall off, and
  `MINDGRAPH_HOOK_CAPTURE=on|off` overrides the stored capture choice. With
  capture stored off, `on` captures only at `SessionEnd`, because the
  `PreCompact` entry is not installed. `install-hooks` and
  `install-code --hooks` print the resulting recall and capture settings.

### Changed

- **Existing Claude Code hook installs gain per-prompt recall
  automatically.** After an upgrade, the server refreshes the pinned hook
  runner at startup and rewrites its owned hook entries. When no choice is
  stored, that rewrite adds `UserPromptSubmit`, so every prompt of 12 or more
  characters makes one `/retrieve/context` request. To opt out and keep the
  choice, run `npx mindgraph-mcp install-hooks --no-prompt-recall`.
  `MINDGRAPH_HOOK_AUTOUPDATE=off` also skips the refresh.
- Your recall and capture choices are saved in `~/.mindgraph/hooks.json`.
  Automatic hook refreshes and reinstalls without flags keep them. Turning a
  feature off removes only MindGraph's own entry for that event; hooks from
  other tools on the same event stay. `uninstall-hooks` removes the new
  entries along with the rest.
- The existing hook entries keep their timeouts and behaviour, and the
  API key is still never written into `settings.json`.

## 0.22.0 (2026-10-30)

Adds a hosted mode: the same tool surface served over Streamable HTTP for a
signed-in member, consumed by the MindGraph dashboard's `/mcp` route
(`docs/plans/hosted-mcp-oauth.md`). The stdio server is unchanged; a fixture
captured before the refactor guards its `tools/list` for both profiles.

### Added

- `mindgraph-mcp/server` (ESM + CJS + types): `createMindGraphServer(opts)`
  builds one server per request from the shared tool modules with the caller's
  client, organization, agent identity and per-organization caches;
  `handleHostedRequest(request, opts)` wraps the SDK's web-standard Streamable
  HTTP transport statelessly (no session id, JSON responses; non-POST → 405,
  unparsable → 400, JSON-RPC arrays → 400). Token verification is the caller's
  job; the helper assumes an authenticated request.
- Hosted-only tools `search` and `fetch` in the ChatGPT connector contract
  (`structuredContent` plus the same JSON as text, `outputSchema`; `fetch`
  serves graph nodes by uid with source documents) and `whoami`
  (`_meta["openai/profile"]`) for multi-account hosts.
- Every tool carries `annotations` (`readOnlyHint`, `destructiveHint`,
  `openWorldHint`) and `_meta.securitySchemes` naming its OAuth scope
  (`graph:read`, `graph:write`, `graph:evolve`).
- In hosted mode `agent_id` is always overwritten with the server-derived
  identity (`mcp:{host}:{user}`); a model-supplied value survives only as an
  untrusted label in the governance checkpoint context.

### Changed

- The server wiring moved to `src/server.ts` and the seven prompts to
  `src/prompts.ts`; the generated-tool cache and the governance capability
  latch take their cache as a parameter instead of module state; the retrieve
  handler reads the profile from configuration rather than `process.env`.
  Behaviour of `npx mindgraph-mcp` is unchanged.
- `@modelcontextprotocol/sdk` floor raised to `^1.25.0` (first release with the
  web-standard Streamable HTTP server transport).

## 0.21.0 (2026-10-02)

Adds the `mindgraph_remember` fast-path tool (11 tools; 13 in the coding
profile). Requires MindGraph Cloud or `mindgraph-server` 1.14.0 for the two new
routes; every other tool is unchanged.

### Added

- `mindgraph_remember(remember|forget)`: the small-text memory fast path over
  the new server routes `POST /memory/remember` and `POST /memory/forget`.
  `remember` stores one fact, preference or decision synchronously and reports
  whether it is BM25- and vector-searchable on return; a stable `custom_id`
  makes re-sends an upsert of the same node instead of a duplicate. `forget`
  tombstones by uid or custom_id, with `dry_run` previewing the affected edge
  uids and `/evolve restore` + `restore_edge` as the undo path. Both actions are
  classified `write` for governance; no idempotency key is injected because
  `custom_id` is the contract.

### Changed

- Depends on the `mindgraph` TS SDK `^0.16.0`, which adds `remember()`,
  `forget()` and the remember-instructions helpers.
- Tool errors preserve the server's engine failure `code`, status and `retriable`
  guidance instead of flattening them to a message, for generated ontology
  tools, sync and the static tools alike; legacy errors without guidance gain
  none.

## 0.20.0 (2026-09-04)

This release adds an honest, portable M0 memory workflow without changing the
existing typed write surface. It also ships the bounded traversal rendering and
write-time graph-hygiene controls accumulated since 0.19.0.

### Added

- A read-only `mindgraph_memory(status|context)` M0 workflow now reports honest
  integration limitations and returns bounded topic or authoritative task-first
  resume context as model-ready text plus schema-declared structured content.
  Context envelopes include a stable id, exact rendered hash, effective scope,
  compact visible items, retrieval trace, character budget, freshness, and
  warnings; retrieval is explicitly not represented as verified host delivery.
- `mindgraph://memory/status` exposes the same M0 profile and capability facts
  through the governed resource surface.
- Conformance coverage locks the read-only action boundary, tool-selection
  distinctions, output hashes and bounds, authoritative resume routing, and
  resource governance parity.
- Capture, reasoning, and commitment writes now expose explicit duplicate
  dispositions (`reuse_uid`, `supersedes_uid`, `contradicts_uid`, or confirmed
  new), reject conflicting dispositions, and derive stable retry keys from
  hook-bound session and turn identity when the caller omits one.
- `mindgraph_retrieve max_output_chars` sets a deterministic 512–24,000
  character budget for rendered text. Whole evidence items are packed under
  the bound and the final marker reports omissions; `format: "json"` remains
  the unmodified raw escape hatch.

### Fixed

- Chain, neighborhood, path, and subgraph responses using the live
  `{mode, start_uid, steps}` wire shape now render as compact traversal lines
  instead of falling back to raw JSON. Serde-tagged custom relations such as
  `{Custom: "SUPPORTED_BY"}` render as their semantic relation name on both
  step and nodes/edges responses.
- Code-reference identity no longer changes when source lines move, and reused
  code anchors no longer receive duplicate repository relationships.

## 0.19.0 (2026-08-17)

This release turns governed skills and dense measurements into first-class MCP
workflows. It depends on `mindgraph` TypeScript SDK 0.15.x and should be
published after SDK 0.15.0 resolves on npm.

### Added

- **Governed skill capture.** `mindgraph_capture action="skill"` accepts a
  stable agentskills.io name, trigger description, complete SKILL.md body,
  optional license, and required provenance. It always creates a candidate for
  owner/admin review and cannot self-publish.
- **Explicit skill-file interop.** `mindgraph-mcp skills pull` renders the
  caller's published and granted skills with a fixed allowlist of frontmatter;
  `skills push <path>` imports or updates a candidate with content-hash and
  version conflict protection. Neither command runs from hooks or background
  processes.
- **Bounded Series reads.** The read-only `mindgraph_series_query` tool lists
  an entity's Series and supports latest, keyset-window, and aggregate queries
  without injecting raw dense points into general retrieval context.

### Changed

- The `mindgraph` SDK dependency now targets `^0.15.0`; Series and skill
  calls use its published typed methods directly.

## 0.18.0 (2026-08-16)

### Added

- **The server self-heals the pinned hook runner — releases no longer need a
  manual `install-hooks` on every machine.** The MCP registration floats on
  `npx @latest` while the runner pins at install time; at startup the server
  now refreshes `~/.mindgraph/bin/mindgraph-hook.cjs` from its own bundled
  `cli.js` when the sidecar records an older version (a runner with no
  sidecar predates the sidecar and is refreshed too). Upgrade-only — a stale
  npx cache can never downgrade the runner — with an atomic tmp+rename swap
  so a concurrently firing hook never reads a torn bundle, and a no-runner
  machine (e.g. Claude Desktop) is left untouched. On refresh it also
  re-writes MindGraph-owned hook entries (timeout budgets, matchers, new
  events) in settings files that already carry them, never expanding the
  user's scope choice. Opt out with `MINDGRAPH_HOOK_AUTOUPDATE=off`; the
  version-skew instructions note then remains the fallback signal.

- **SessionStart warns when the harness has hooks but no registered MindGraph
  MCP server.** Observed live (2026-08-12): user-scope hooks delivered briefs
  and Stop nudges into Claude Code sessions with no `mcp__mindgraph__*` tools
  to act on — every ledger showed `stopNudged` with `memoryWritten` never
  true. The hook now checks the layouts the installer writes (user and
  cwd-project scope in `~/.claude.json`, `.mcp.json` up the tree) and leads
  the brief with a fix-it note when nothing registers the server.
  `MINDGRAPH_SKIP_MCP_REGISTRATION_CHECK=1` silences it; the diagnostic never
  fails the hook.
- **Hook-runner/server version skew is now detectable and surfaced.** The MCP
  registration floats on `npx @latest` while the hook runner is pinned at
  install time — a 0.14-era runner silently served 0.17-era sessions for two
  weeks. `install-hooks`/`install-code --hooks` record the copied bundle's
  version in a sidecar; the server compares it to its own at startup and
  appends a re-run-install-hooks note to its instructions (and stderr) on
  mismatch.

### Fixed

- **A backend outage no longer reads as a governance denial.** The
  fail-closed message for an unreachable server said "could not establish
  permission… set `MINDGRAPH_GOVERNANCE=off`", steering callers toward
  disabling governance for a connectivity failure that disabling governance
  cannot fix (the graph call would fail identically). It now names the
  unreachable base URL and states the call was neither evaluated nor
  executed.
- **Hook-driven lease renewal adopts the fence from a thrown 409.** Renewal
  errors were swallowed whole, so a stale `expected_version` made every
  minute-bucketed heartbeat/reclaim fail identically while the lease silently
  lapsed — recovery waited for the model to make a plan call of its own. The
  hook now lifts `current_version`/`current_epoch`/`lease_expires_at` from
  the typed 409 body (and from 200-shaped error payloads), exactly like the
  model-call path.
- **A failed `relate` edge no longer repaints a successful write as an
  error.** `attachCodeRefsToToolResult` promised degradation without
  rollback, but its relate loop was unguarded: one thrown edge write turned
  the whole call into a tool error, losing the lesson/task UID the model had
  just created. Relate failures now return the committed write plus a
  per-edge caveat.

- **`mindgraph_code` now resolves from the live session directory.** The tool
  built its default codegraph adapter on the MCP server process's cwd,
  ignoring the hook-injected `invocation_context.cwd` that `mindgraph_sync`
  already honored — user-scope registrations and sessions that changed
  directory resolved workspaces and relative refs against the wrong root.
  `attachCodeRefsToToolResult` forwards the context too.
- **`mindgraph_code` anchor requires an explicit space
  (`missing_repository_space`) instead of writing code anchors silently into
  the per-agent private space.** The guard existed but was unreachable.
  Deliberate knowledge anchors (code symbols/files) written without a
  workspace `space_uid`, `repo_space_uid`, or `MINDGRAPH_CODE_SPACE_UID`
  landed in the writing agent's personal space, setting up the
  `exists_but_inaccessible` cross-agent trap for teammates resolving the
  same identity. The hooks' repository-scope anchoring (SessionStart /
  `create_task`) keeps its deliberate `space:agent:` fallback — scoping
  markers, unlike shared knowledge, are correct per-agent.
- **A stored repository id that is not available locally no longer resolves to
  the enclosing checkout.** `recall`/`expand`/`affected` on an anchor from a
  repository that isn't checked out or declared here treated the id as a
  relative path and walked up to the current repo — returning the wrong
  repository's structure under the anchored id, with a clean availability
  check. Unknown ids now surface `repository_unavailable` /
  `unknown_repository`, `affected` reports `unavailable_repositories` it had
  to skip, and a `repo`/`create_task` argument naming an unknown repository
  errors instead of silently scoping the enclosing one.
- **`mindgraph_sync` never follows symlinks out of the repository.** Scan
  skips escaping or looping symlinks; `begin`/`status` reject symlinked
  logical paths that leave the root.
- **`scan workspace=true` with no declared repositories errors with a
  diagnostic** (`workspace_not_configured`, distinguishing a missing file from
  a malformed one) instead of returning silently empty.

### Docs

- README documents multi-repository workspaces: `.mindgraph/workspace.json`
  discovery and format, per-ref routing rules (path/`repo`/bare-symbol),
  identity convergence, per-repo spaces, workspace scan, and
  `MINDGRAPH_CODE_REPOS` precedence.

## 0.17.0 (2026-07-30)

### Changed

- **BREAKING (output format): `mindgraph_ontology`'s read actions and the
  generated per-schema read tools return a rendered text block instead of
  the server's raw JSON.** Pass `format: "json"` on any of those calls to
  get the raw response back unchanged; the parameter is newly declared on
  `mindgraph_ontology` — covering `query`, `search`, `objects`, `object`
  and `object_context` — and injected into the input schema of every
  generated read tool (`search_*`, `get_*`, `summarize_*`, `related_*`).
  This is the treatment 0.16.0 gave `mindgraph_retrieve`, applied to the
  remaining read surfaces. One deliberate exception: the generated
  structured composite (`structured_query_*`) keeps its exact published
  schema — the server rejects unknown fields on it — and always returns
  raw rows, because models copy its tabular output structurally. Anything
  the renderer does not recognize also falls back to raw, so an unexpected
  response shape is never swallowed, and no server change is required.
  Consumers that parse these tools' output programmatically must now pass
  `format: "json"`. `mindgraph_plan`, `mindgraph_sync`, `mindgraph_code`,
  and the ontology write, schema and proposal actions are unaffected —
  they were never rendered and still return JSON.
- **Domain objects render as their own type, carrying their Layer-7
  fields.** Objects group under `### Customer` headings, each line reading
  `- **ACME Corp** [cust-1] (Customer, confidence 1)` above a
  `fields: region: EMEA; arr: 120000` line. Two wire families reach these
  tools and both resolve to the domain type: the hand-projected form that
  carries `node_type` as a plain string, and the serde-derived ontology
  handlers that emit it externally tagged (`{"Custom": "Customer"}`) with
  the typed payload under `props.data`. Relations render as
  `- A —HAS_REQUIREMENT→ B` label lines; an endpoint outside the returned
  object list — a cognitive neighbour, usually — renders as `[uid]` rather
  than dropping the relation, which is the difference between a partial
  answer and a silently incomplete one. Cognitive context is grouped by
  category (`### Cognitive context — claims`), and the block closes with
  the overall confidence, whether more results exist, and whether the seed
  cap was hit.
- **Provenance now says whether a span is a quotation.** `anchor` spans
  are located quotations and render quoted; `chunk_head` spans render as
  `- context: …` and are never quoted, honouring the server's C10
  contract. Reading the raw payload, a model had to know the `span_kind`
  convention to avoid attributing surrounding chunk text to a source as a
  verbatim quote.
- **An empty result now says it is empty.** A recognized ontology response
  with no objects, no cognitive context and no provenance renders
  `No matching domain objects.`, and an empty domain-object page renders
  `# <title> (0 results)`; both previously arrived as raw JSON for the
  model to interpret. The renderer claims a result is empty only when it
  recognizes the envelope — unrecognized shapes still fall through to raw.
- **`mindgraph_ingest` `job_status` without a `job_id` returns the 20 most
  recent jobs, newest first, instead of every job the tenant has ever
  run.** Each line carries the id, title, status, chunk progress, nodes
  created, queue position and any error (clipped at 160 characters), and
  the header reports `20 of 25` when the list was cut. The previous
  response was the entire unbounded list, pretty-printed — on an active
  tenant, the largest payload this package could hand a model. Pass
  `format: "json"` for the full raw list.
- **`mindgraph_synthesize` `signals` renders as named sections.** Each
  signal array becomes a `## entity bridges` section whose items resolve
  the label key the server actually sends — `target_label` for claim hubs,
  `from_label`/`to_label` for dialectical pairs, which render as
  `Memory as retrieval ↔ Memory as reasoning` — alongside the uid and the
  numeric scores. `format: "json"` is newly declared on this tool too.
- **The JSON this package emits is compact rather than 2-space
  pretty-printed.** That covers the `format: "json"` escapes, the actions
  that were never rendered, `mindgraph_code`'s payloads (success and error), and MCP
  resource contents. The indentation was pure output cost: measured on the
  ontology query and domain-search response shapes the test suite is
  fixtured on, the compact form is 35–40% smaller. Machine parsers are
  unaffected — `JSON.parse` reads both forms identically, including the
  hooks' ledger and the code-anchor attach seam.

## 0.16.0 (2026-07-30)

### Changed

- **BREAKING (output format): `mindgraph_retrieve` returns a rendered text
  block instead of the server's raw JSON — every action, including the
  traversals.** Pass `format: "json"` on any call to get the raw response
  back unchanged. The tool used to hand the model the wire payload verbatim:
  every null field of every typed prop, unbounded source-chunk offset
  arrays, curation edges carrying reviewer rationale, retrieval-expansion
  metadata. Measured live against production on a real `context` query, the
  response went from 55,045 characters (~14,877 tokens) to 7,228 (~1,954) —
  87% smaller — and `hybrid` search 83% smaller, with nothing a model reads
  removed. The rendered block leads with knowledge articles, then graph
  nodes grouped by node type as
  `- **label** [uid] (Claim, confidence 0.8, score 0.42) [truth: refuted]: summary`,
  each with at most one source quote (clipped at 180 characters), its
  source-document title, and who believes it; then relationships as
  `- A —EDGE_TYPE→ B` label lines, source excerpts when `include_chunks` is
  set, any applicable policies with their prose rules, and a count of items
  withheld by access scoping. Traversals render as a numbered path list with
  costs, then nodes and relationships. UIDs stay in the output deliberately
  — unlike a chat UI, a model chains its follow-up tool calls by uid.
  Consumers that parse `mindgraph_retrieve` output programmatically must now
  pass `format: "json"`; nothing in this package does (the hooks' ledger
  reads fencing state only from `mindgraph_plan` responses). This pairs with
  the server-side context hygiene deployed the same day — a cap on returned
  source chunks and curation edges dropped from context — but does the
  equivalent filtering client-side, so it degrades gracefully against a
  server without it.
- **Epistemic status now travels with the node instead of being buried in
  it.** `[SUPERSEDED by <uid>]`, `[truth: refuted]`, and validity-window
  flags (`OUTSIDE ITS VALIDITY WINDOW`, `NOT VALID AT THE REQUESTED TIME`)
  render inline on the node line. In the raw payload these were three
  booleans among forty fields, and models read superseded or refuted
  knowledge back as current.
- **Curation and self-referential edges never reach the model.**
  `POSSIBLE_DUPLICATE` edges — in both the `context` wire spelling and the
  PascalCase one traversals use — belong to the `merge_candidates` review
  surface, and shipping them as knowledge context made models repeat
  reviewer metadata ("LLM review: related but distinct") as fact. Self-loop
  edges are dropped as noise. Infra nodes (`Chunk`, `Document`, `Article`)
  are excluded from the graph section, where they duplicate the article and
  excerpt sections; when they were the *only* matches the block says so and
  names the action that will return them, rather than reading as an empty
  graph.
- **Rendered output is bounded, and says so when it is.** Individual items
  are clipped (summaries 400 characters, source quotes 180, articles and
  chunks 6,000 — a full ingestion chunk is 400–800 words, so `include_chunks`
  still yields quotable text), and sections are packed whole-item against a
  24,000-character budget: an item is either rendered completely or counted
  in a `(+N more not shown)` marker, never cut mid-item. Whenever anything
  was clipped or dropped the block ends by saying so and pointing at both
  remedies — fetch full content by uid, or re-run with `format: "json"`. For
  the structured list actions the renderer also caps items at the caller's
  `limit`, because the server ignores `limit` for several unscoped
  structured queries and returns up to its 200-row cap.
- **`limit` and `offset` are honored by `active_goals`, `open_questions`,
  `weak_claims`, `pending_approvals` and `unresolved_contradictions`.** The
  tool schema advertised both; these five went through no-argument SDK
  convenience methods that dropped them, so every call returned the server
  default. They now go through the generic `/retrieve` action dispatch like
  every other structured action. Consequence for anyone reading the raw
  payload: `format: "json"` on these five now returns the `/retrieve`
  dispatch response, not the previous convenience endpoints' shape.

### Added

- **`top_k_paths` is reachable from the MCP tool.** The k cheapest paths
  between `start_uid` and `end_uid`, with `k` (default 3, cap 25) and an
  optional `max_cost` ceiling; `max_depth` maps to the server's `max_hops`.
  Each path renders as a route of labels with its cost, with the uid
  sequence on its own line so a model can follow up on any hop.
- **Time-scoped retrieval parameters.** `valid_at` (an ISO-8601 date such as
  `"2021-06"`) annotates `context` nodes against their validity windows as
  of that date instead of today, and `created_after`/`created_before` (unix
  seconds) window the `recent` action by ingestion time. Both were server
  surface the tool had never exposed.
- **`explain: true` on `hybrid`** returns the per-leg retrieval scoring.
  Responses to a call with `explain` set are returned as raw JSON whatever
  `format` says, because the per-leg scores are the reason for the call.
- **`article_limit`** caps wiki articles in `context` results (default 3;
  `0` drops the article leg). An explicit value overrides profile defaults,
  including the coding profile's articles-off default — reaching for an
  advertised knob should not be a silent no-op.

### Fixed

- **`include_documents: false` now drops the article leg in every profile.**
  It was read only under the coding profile, so outside it the parameter did
  nothing and the only way to exclude ingested documents and wiki articles
  from a context result was to run the coding profile.
- **`layer` retrieval forwards `node_types`,** so a layer query can be
  narrowed to particular node types instead of returning the whole layer.
  The filter is applied by mindgraph-server 1.12.0 and later; against an
  older server the parameter is accepted and ignored, as it was before.

## 0.15.0 (2026-07-30)

### Added

- **Hook failures are now observable instead of silent.** Hooks still fail
  open — a revoked key, an unreachable server, or no key at all never blocks
  the harness — but every failure writes
  `~/.mindgraph/runtime/hook-health.json` (harness, last error, timestamp,
  consecutive-failure count) and one `mindgraph-hook: failing open (…)` line
  to stderr, where the harness debug log picks it up. The counter resets on
  the next successful hook run. Until now, continuity could be off for days
  — no brief, no session, no lease renewal — with nothing anywhere to look
  at. Override the marker location with `MINDGRAPH_RUNTIME_DIR`.

### Changed

- **BREAKING (identity): the default agent id is now a stable per-user value
  (`u-<hash of user@host>`) instead of the harness name.** The harness-name
  default made cross-harness resume — the headline promise — impossible: a
  task leased by agent `codex` failed the own-prior-work gate under agent
  `claude-code`, so the work never came back in the other harness. It also
  made every Claude Code session on every machine one logical agent. The
  same identity is now resolved by the hooks, the `install-code`
  registration, and the `serve` path (they previously disagreed, so the
  model's fenced tool calls and the hook's lease were two different agents on
  the server and fought each other with 409s). **Re-run `mindgraph-mcp
  install-hooks` for each harness you use** — it persists the id to
  `~/.mindgraph/hooks.json` and refreshes the hook budgets below. Leases
  claimed under the old default still rebind through a transitional
  compatibility path, restricted to the same harness's legacy name so no
  teammate's expired legacy lease can be seized; it drains itself as sessions
  re-claim under the stable id, and will be removed in a later release. To
  keep the old identity exactly, pass `--agent-id claude-code` (or set
  `MINDGRAPH_AGENT_ID`), which overrides the default as before.
- **Hook time budgets now match cold-tenant reality.** SessionEnd 8s → 30s
  and PostToolUse 5s → 10s (both await a cloud round-trip that fires exactly
  when the tenant is cold — lease renewal on post-idle reclaim, and
  abandon+close at exit); PreToolUse 3s → 5s (first-call repository
  resolution over a large multi-repo workspace plus three git probes; a
  killed PreToolUse means the tool call goes through untagged). Codex's
  `additionalContextLimit` goes 3,000 → 10,000: at 3,000 the harness applied
  a second, tighter truncation the brief renderer knew nothing about. Codex
  SessionEnd stays at 3s because that is a platform cap the configured
  timeout cannot raise — the Codex adapter now makes at most one cloud call
  there, releasing the lease (which blocks other sessions) and skipping the
  session close (a stale-open Session node is benign, since session open is
  an identity upsert). Existing installs keep their old budgets until you
  re-run `install-hooks`.

### Fixed

- **The injected work brief no longer truncates away the task it exists to
  deliver.** The brief was a raw `JSON.stringify` dump capped at 8,900
  characters, and the server serializes keys alphabetically — so `task`,
  `selection_reason`, and `lease` sorted last and were cut out while verbose
  full-node JSON survived, leaving the remainder sliced mid-string into
  unparseable JSON (observed live 2026-07-29). The brief is now rendered:
  the task leads with its uid, status, priority and version, followed by
  claim state, goal, next steps, blockers, and any still-running execution
  from a prior session. Each item is clipped against its own limit, optional
  context sections (relevant knowledge, code targets) are dropped whole
  rather than cut mid-item, and whenever anything was clipped or dropped the
  brief says so and tells the model to fetch full content by uid — so a
  bounded brief is never mistaken for a complete one. When the server reports
  tasks filtered out by repository scope, the brief now names the count
  ("N durable task(s) exist outside this repository scope"), and a scope
  resolution that failed is stated in the brief rather than silently
  narrowing what the model sees.
- **SessionStart anchors a repository identity that does not exist yet
  instead of running unscoped.** Only `existing` identities used to
  contribute to the scope filter, so the first session in a repository whose
  identity had never been anchored ran with no scope at all and mixed other
  repositories' tasks into its brief (caught by the E2E: a task scoped to one
  repo surfaced in another's session). An `absent` identity is now anchored
  through the same idempotent upsert `create_task` uses. Resolutions that
  genuinely error are collected and reported (stderr plus the brief note
  above) instead of quietly emptying the scope — that silent emptying was the
  amplifier in the 2026-07-29 auto-claim incident.
- **A live lease is never taken over by a new session.** SessionStart
  re-claims the agent's own prior work, but a lease that is still live
  belongs to whichever session claimed it; claiming from a second session
  fenced the first out mid-work. It now re-claims a live lease only when this
  very session already holds it (compact/resume re-entry, matched on task uid
  and lease epoch). Released servers rebind a same-owner live lease without
  `allow_takeover`, so this client-side gate is what preserves mutual
  exclusion today; the paired server change (mindgraph-rs #41) requires the
  flag.
- **The hook ledger tracks only work this session actually owns.** It used to
  adopt whatever the brief surfaced, so a merely-surfaced task became the
  provenance target stamped on every capture, and a foreign lease epoch was
  copied as this session's fencing token (both observed live). Work-targeting
  state is now written only on a successful claim. `complete_task` clears it:
  a retained task uid turned every later implicit `resume_work` into an
  explicit resume of the completed task — permanent `no_eligible_work` — and
  bypassed the extraction-provenance guard. A deliberate `claim_task` onto a
  different task rebinds the ledger and drops the previous task's version,
  epoch and execution rather than leaving them as fallbacks. Only a genuinely
  `running` execution is adopted as the active iteration, so SessionEnd no
  longer tries to abandon a completed one.
- **Fenced fields are only injected where they apply.** `expected_version`,
  `lease_epoch` and `execution_uid` are now filled from the ledger only when
  the model's own call targets the ledger's task, and only for the plan
  actions the server actually fences (`claim_task`, `heartbeat`,
  `start_iteration`, `checkpoint_iteration`, `block_task`, `complete_task`,
  `abandon_iteration`). Live ledgers showed task-B calls carrying task-A's
  version, epoch and execution — guaranteed 409s plus cross-task execution
  attribution — and the old gate compared the value the hook had just
  injected, making it self-satisfying, so a non-task action such as
  `update_status` on a PlanStep received the task's `expected_version` and
  409'd against the wrong node. Relatedly, a PlanStep's own `version` no
  longer overwrites the tracked task version: a bare `version` is accepted
  only when the response is the task itself.
- **A conflict now re-syncs the ledger instead of replaying a stale fence
  forever.** Structured 409 bodies were unreachable through the tool error
  envelope, which flattened everything into one prose string. Tool errors
  carrying machine-readable conflict state now spread `current_version`,
  `current_epoch`, `lease_expires_at` and `lease_owner_agent_id` as JSON
  siblings of `error`, and the hooks adopt them on the next call. This
  requires a server that sends those bodies (any mindgraph-server release
  newer than 1.11.2 — the resume-loop hardening, mindgraph-rs #41); older
  servers still get the prose.
- **A lease survives a quiet stretch mid-session.** Renewal was driven only
  by the server's expiry timestamp and only from PostToolUse, so a lagging
  client clock never triggered it and any pause longer than the lease TTL
  ended durable tracking for the rest of the session. Renewal now fires on
  either signal — imminent expiry or three minutes since the last successful
  renewal — and a lease that has already lapsed is re-claimed (bumping the
  epoch) rather than heartbeaten into a certain 409. A renewal whose response
  lands after the model has rebound or completed is discarded instead of
  stamping the old task's fence onto the new one, and the model's own
  heartbeats count as renewals so the hook does not double up on its cadence.
- **Hooks no longer track work in the wrong tenant.** They run with the
  harness's environment, which usually lacks `MINDGRAPH_ORG_ID` even when the
  MCP registration pins it — so on a multi-org key the hooks opened sessions
  and claimed leases in the key's default org while the MCP tools wrote to
  the pinned one. `install-hooks` / `install-code` now persist the org pin
  alongside the key. It follows the install environment exactly: installing
  without `MINDGRAPH_ORG_ID` clears a stale pin instead of letting it outlive
  every reinstall.
- **Session bookkeeping survives a slow SessionStart.** The session uid is
  written to the ledger before the resume/claim round-trips, so a harness
  timeout later in that flow can no longer leave a session PreToolUse cannot
  tag and SessionEnd cannot close (observed live: ledgers with real activity
  and a null session uid, every capture in them orphaned). Ledger lock
  waiters also wait 4s against a 3s stale-lock reclaim; they previously gave
  up after 500ms against a 10s reclaim, so a lock orphaned by a harness kill
  silently sent every hook to a throwaway default ledger.
- **The end-of-session reflection nudge fires on the right signals.** Shell
  commands are no longer counted as mutations: the `Bash` tool input has no
  MindGraph `action` field, so the old `action !== "read"` test scored every
  `git status` as a code change (while Codex's differently-named shell tool
  scored nothing) — worktree drift already detects shell-driven changes on
  both harnesses. And only reflective writes now satisfy the nudge — a
  `lesson` or `journal` capture, a resolved decision, a risk assessment —
  matching what the nudge actually asks for; creating an Entity or Source no
  longer counts as memory of the work.
- **The startup line reports the running version.** It announced `v0.7.1`
  regardless of what was installed.

## 0.14.9 (2026-07-29)

### Fixed

- **Hooked `create_task` calls now carry durable repository scope.** The coding
  adapter materializes the repository Entity from verified invocation context
  (or an explicit `repo`) and includes its UID in `scope_uids`, paired with the
  server's atomic scoped-Task creation path. If that identity is inaccessible,
  the MCP fails before creating an unscoped Task. This prevents a handoff from
  appearing in direct `resume_work` while disappearing from the next
  repository-filtered SessionStart brief.

## 0.14.8 (2026-07-29)

### Added

- **Codex hooks adapter.** `install-hooks --harness codex` merge-safely writes
  `$CODEX_HOME/hooks.json` (or `<project>/.codex/hooks.json` with `--scope
  project`), installs the same pinned self-contained runner Claude Code uses,
  and maps Codex's `SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, and
  advisory `SessionEnd` events onto the same session lifecycle Claude Code
  gets: session open/rebind with one bounded work brief, verified invocation
  provenance stamped on MindGraph tool calls, and a once-per-session
  reflection checkpoint. Session context is delivered as Codex
  `additionalContext`; tool rewrites use its required `permissionDecision:
  "allow"` plus `updatedInput`; `SessionEnd` respects Codex's three-second
  cap and stays cleanup-only. Codex has no equivalent of Claude Code's
  `TaskCreated`/`TaskCompleted` events, so those advisory counters remain
  Claude Code-only. Every hook fails open, and foreign entries in the
  settings file are never modified. Note that Codex requires newly installed
  or changed command hooks to be reviewed with `/hooks` before they run.
  Both harnesses now run one shared lifecycle core behind thin wire codecs;
  Claude Code behavior, graph semantics, server endpoints, identity keys, and
  MCP tool contracts are unchanged.

### Changed

- **The SessionStart hook timeout is now 30 seconds, up from 20, in both
  harnesses.** Cold-tenant session starts crossed the old edge in live
  testing: the hook failed open as designed, but no work brief reached the
  model. The same installed runner completes in 16.84s once warm, so 30s
  keeps a cold-start margin. Existing installs keep the old 20-second value
  until you re-run `install-hooks` (or `install-code --hooks`), which
  refreshes MindGraph-owned entries in place.
- **`uninstall-hooks` no longer deletes the pinned runner** at
  `~/.mindgraph/bin/mindgraph-hook.cjs`. The runner is shared by every
  harness adapter, so removing one harness's configuration used to break
  hooks still installed for the other (or for a project outside the current
  directory). It now removes only the MindGraph-owned hook entries for the
  harness you name.

### Fixed

- **SessionStart no longer auto-claims work this agent never touched.** The
  hook claimed whatever `resume_work` selected, so one bad selection became
  sticky owned-lease state that every subsequent session re-selected and
  re-claimed — in a live case, a Task extracted from an ingested document,
  priority `critical`, with no agent history, was claimed by each new
  session, mutating extracted knowledge and burying real pending work.
  SessionStart now claims only the agent's own prior work: an owned live
  lease, a same-agent session rebind, or a lease this agent owns whose TTL
  has since lapsed (cross-session rebind keys off ownership rather than
  liveness, because sessions are usually further apart than any lease
  lifetime). Backlog tasks still surface in the injected brief as context —
  claiming one is now a deliberate `claim_task` the agent makes when it
  actually starts that work. Backlog session starts also drop two API
  round-trips.

## 0.14.7 (2026-07-29)

### Changed

- **Coding-profile context retrieval scopes documents and wiki articles out by
  default.** Engineering questions no longer surface unrelated ingested
  content; pass `include_documents: true` when the question is genuinely about
  a document, spec, or article. Deliberately scoped rather than walled:
  creator-based hard limits were rejected because ingested specs and PRDs are
  exactly what a coding agent should reach on purpose.

## 0.14.6 (2026-07-29)

### Fixed

- **Work-state questions route to `resume_work`, not keyword search.** The
  general profile's retrieve-first rule was served to coding sessions too, so
  "what have we been working on" could answer from keyword recall over all
  knowledge (in live testing: a wiki article about a person named Work). The
  coding profile now carries an explicit recall order — `resume_work` for work
  state, `mindgraph_code recall` for code knowledge, `node_types` filters for
  work-artifact searches — and the retrieve description itself redirects
  work-state questions.

## 0.14.5 (2026-07-29)

### Fixed

- **Absent codegraph is now self-serve.** The runtime unavailable result
  carries the optional-install hint (codegraph + `codegraph init`) so the
  agent can tell the user how to enable code anchoring instead of relaying a
  bare not-found; `install-hooks` prints the code-intelligence status line
  that `install-code` already had. codegraph remains optional: memory and work
  tools are unaffected without it.

## 0.14.4 (2026-07-29)

### Added

- **`--agent-id` on `install-code` / `install-hooks`** — per-member agent
  identity for teams sharing one org graph. Anchored knowledge is shared
  automatically (identity keys off the git remote, so teammates' clones
  converge on the same code entities); distinct agent ids keep task leases and
  resume briefs per-person. With identical ids, a team is one logical agent
  and members lease-recover each other's active tasks. Persisted to
  `~/.mindgraph/hooks.json`; hooks resolve env → stored → default.

## 0.14.3 (2026-07-29)

### Fixed

- **The pinned hook runner is now truly self-contained.** The bundle copied to
  `~/.mindgraph/bin/mindgraph-hook.cjs` still required the `mindgraph` SDK from
  an adjacent `node_modules` (tsup externalizes dependencies by default), so
  every hook crashed with a Node module-loader error. The SDK is now bundled
  in; a regression test executes the copied runner from an isolated directory.
  Re-run `install-hooks` (or `install-code --hooks`) once to refresh the
  runner.

## 0.14.2 (2026-07-29)

### Fixed

- **`install-code` no longer aborts on re-install.** An existing MCP
  registration made `claude mcp add` exit non-zero; the installer printed a
  misleading missing-CLI message and quit before the `--hooks` step — so
  upgrades never received updated hook entries. Already-registered now
  continues (the registration invokes `npx mindgraph-mcp@latest` and upgrades
  itself); a genuinely missing CLI keeps its guidance; real failures print the
  CLI's actual output.

## 0.14.1 (2026-07-29)

Patch release from the first production live test — four fixes, each pinned by
a regression test. Re-run `install-code --hooks` (or `install-hooks`) after
updating: the hook entries themselves changed.

### Fixed

- **Hooks now invoke a pinned local runner instead of `npx -y
  mindgraph-mcp@latest`.** Per-invocation npx re-resolution cost ~10s;
  SessionStart produced a correct work brief in 12.7s against its 8s timeout
  and was silently killed — no brief, no session, no provenance, in every real
  session. The installer now copies the self-contained CLI bundle to
  `~/.mindgraph/bin/mindgraph-hook.cjs` (version-pinned, ~100ms startup) and
  the SessionStart timeout is 20s for cold cloud tenant loads.
- **`mindgraph_sync` and `mindgraph_code` surface server error bodies** —
  previously a bare "failed: 403" with the typed code
  (`identity_namespace_forbidden`) discarded, leaving agents unable to
  self-correct or report.
- **`mindgraph_reason` prose reaches the server** — `claim.content`,
  `warrant.content`, and `evidence.description` are now mapped into `props`
  per the server's ArgumentRequest contract; previously serde silently dropped
  them and claims landed with empty content.

### Notes

Pairs with mindgraph-server ≥ 1.11.1 (identity-namespace access for plain org
credentials); against older servers the coding profile's anchor/sync actions
return the server's typed 403 — now visibly.

## 0.14.0 (2026-07-29)

The coding profile: MindGraph as a durable work substrate for coding agents.
**Compatibility**: requires `mindgraph` (TS SDK) 0.14.0. The coding profile's
work composites need a server newer than mindgraph 1.10.0 (local
`mindgraph-server` from main today; MindGraph Cloud after the next server
deploy). The default `general` profile is fully compatible with Cloud as-is.

### Added

- **Coding profile** (`MINDGRAPH_PROFILE=coding`, 10 tools): `mindgraph_code`
  (identity-stable code anchors + live callers/impact federation over a local
  codegraph index, with typed degradation — absent/timeout/wrong-index/stale
  are distinct states) and `mindgraph_sync` (idempotent, resumable import of
  markdown memory files with content-hash drift tracking and a retirement
  report).
- **Durable-work composites** on `mindgraph_plan`: `resume_work`, `claim_task`,
  `heartbeat`, `start_iteration`, `checkpoint_iteration`, `block_task`,
  `complete_task`, `abandon_iteration` — fenced leases, version conflicts, and
  idempotent retries surfaced to the model.
- **Claude Code hooks** + merge-safe installer (`install-hooks` /
  `uninstall-hooks`; `install-code --hooks` for the one-command setup):
  SessionStart opens/rebinds the session and injects the current work brief,
  PreToolUse stamps verified session/repo/commit provenance, Stop runs a
  once-per-session reflection checkpoint, SessionEnd cleans up. All hooks fail
  open. Connection settings persist to `~/.mindgraph/hooks.json` (mode 600).
- Action-aware governance targets (`action`, `mutability`, `target_uids` in the
  checkpoint payload).
- Install-time code-intelligence status: codegraph detected, or an explicit
  optional install pointer instead of silent degradation.

### Fixed

Four defects found in the live two-session dogfood, each pinned by a
regression test:

- the installed hook command failed to parse its own `--owner` flag (every
  installed hook died on first run);
- server typed-error bodies were dropped from tool errors, leaving agents
  unable to self-correct on `missing_field`/`version_conflict`;
- composite actions did not forward `execution_uid`;
- the PreToolUse ledger overwrote model-chosen `task_uid`/`expected_version`
  (now fill-only-if-absent; session identity stays adapter-authoritative).

## 0.13.5 (2026-07-27)

### Fixed

- **Every generated `structured_query` ontology tool was returning an error.**
  The adapter injects a default `agent_id` into each tool call, and the
  schema-qualified composite forwarded its arguments verbatim. The server's
  structured-query request rejects unknown fields, and the tool's own
  published input schema declares `additionalProperties: false` — so that one
  injected key failed every call, on the tools built for exactly the question
  these schemas exist to answer ("which customers asked for X?").

  Generated ontology tools now receive the arguments as sent, and the
  composite forwards only the fields it publishes.

- **One failed manifest fetch blanked the ontology tools for five minutes.**
  A transient error was cached as an authoritative empty tool set for the full
  cache lifetime. Failures now take a short cooldown and never overwrite a
  good manifest — a stale manifest is served instead, since a stale tool that
  no longer exists fails at dispatch, which beats having no ontology tools.

### Security

- **The governance checkpoint failed open permanently after one 404.** A
  single "this server has no governance endpoint" response latched the adapter
  into an ungoverned mode for the life of the process, with no re-probe and no
  log — so a server that later gained governance was never gated again. The
  latch is now a five-minute lease that re-probes on expiry and logs once when
  it engages.

- **A network blip took down the whole tool surface.** Any transport error on
  the governance probe was returned as a refusal, so a momentary failure
  refused every tool call. Transient conditions are retried before the gate
  decides. It still fails closed once retries are exhausted — an unevaluated
  policy is not a permit — but a rejected credential is now distinguished from
  a server without governance, and says what to do about it.

- **`resources/read` was not governed at all.** It returns the same graph data
  as the governance-gated tools, and was the one request type that reached the
  graph with no check. The resource surface now reads through the same
  checkpoint under `mindgraph_retrieve`, so a policy denying retrieval cannot
  be walked around by asking for the same rows as a resource. The resource URI
  travels as audit context.

## 0.13.4 (2026-07-26)

### Security

- **The installer ran its subprocesses through a shell.** `install-code` built
  its argument list, joined it with spaces, and passed the string to
  `execSync`, which executes via `/bin/sh -c`. The API key and base URL were
  interpolated unquoted, so either one containing `;`, backticks or `$(…)`
  executed arbitrary commands — during onboarding, with a value the user pastes
  in from elsewhere.

  Subprocesses now spawn with `execFileSync`, which takes an argument array and
  starts no shell, so no character in either value can be read as syntax.

  This does **not** hide the key from process listings: `claude mcp add --env
  KEY=value` places it in the child's arguments either way, which is that CLI's
  interface. What is fixed is shell interpretation.

  The browser-opening helper had the same shape (URL interpolated into a shell
  string, sourced from `MINDGRAPH_DASHBOARD_URL`) and is fixed the same way.
  The uninstall path used a fixed string and was never injectable; it was
  converted anyway so the CLI starts no shell at all.

## 0.13.3 (2026-07-25)

### Security

- **`mindgraph_plan` no longer exposes governance writes to the model.** The
  action enum offered `create_policy`, `request_approval`, and
  `resolve_approval` with a free-form props bag and no role gate — letting a
  model author the policy it is judged by, and raise *and then clear* its own
  approval gate. An agent blocked by "requires approval" could simply resolve
  it. All three are removed from the enum **and** from dispatch, so an invented
  action name is refused too.

  `get_pending` is unchanged: reading the approval queue is safe, and is what an
  agent needs in order to wait correctly. Approvals are granted by a person in
  the MindGraph dashboard.

  `resolve_approval` was removed rather than repaired because the obvious fix is
  worse than the bug. It sent `task_uid` where the server requires
  `approval_uid`, and never sent `approved` at all, which the server reads as
  false — so today it fails with a hard 400. Correcting only the field name
  would have converted that safe failure into a silent auto-deny of every
  approval an agent tried to resolve.

### Fixed

- **`mindgraph_ingest` forwarded `"ontology"` as if it were a cognitive layer.**
  It is a targeting flag. The server strips it from the cognitive list and
  returns an empty extraction once that list empties, so two silent failures
  followed: `["reality","epistemic","ontology"]` with no schema id ran cognitive
  extraction and performed **zero** domain-object extraction, and `["ontology"]`
  alone produced no extraction of any kind while the job reported success with
  `nodes_created: 0`. A green job over an empty graph, with no error.

  `"ontology"` is now stripped from the cognitive list, a bare `["ontology"]`
  maps to ontology-only mode so the server does not fall back to
  per-document-type defaults, and a request targeting ontology without an
  `ontology_schema_id` is refused rather than accepted when it could only
  extract nothing. Both schema descriptions now state that `ontology_schema_id`
  is what drives Layer-7 extraction.

  Under-extraction, not data loss — chunks are always embedded and
  `/ingest/resume` re-extracts.

## 0.13.2 (2026-07-25)

### Fixed

- **`mindgraph_ingest` published the wrong units for chunking.** `chunk_size` was
  described as characters with a default of 4000 and `chunk_overlap` as an
  absolute overlap with a default of 200. The server reads `chunk_size` as
  **tokens** (default 2000, valid 50–32,000) and `chunk_overlap` as a
  **fraction** of the chunk (default 0.1, maximum 0.9). A model following the
  published schema sent an overlap two orders of magnitude out of range on every
  call. Both parameters now declare the server's real units, defaults, and
  bounds, and `chunk_size` is typed `integer`.

  The server clamps out-of-range values rather than rejecting them, so clients on
  0.13.1 and earlier keep working — but they are steering the chunker with values
  that get silently corrected. Upgrade to send what you mean.

## 0.13.1 (2026-07-23)

### Fixed

- Reports version 0.13.1 in the MCP server handshake. The 0.13.0 package
  metadata was correct, but its runtime handshake still reported 0.12.0.

## 0.13.0 (2026-07-23)

Requires `mindgraph` (TS SDK) >= 0.13.0 and server >= 1.10.0. The dependency pin
moves `^0.12.0` → `^0.13.0`; release only after the SDK's 0.13.0 is on npm.

### Added

- **Generated ontology tools now dispatch.** Tools generated from a Layer 7 schema
  route to the SDK's structured surface — `queryDomainStructured`,
  `queryRelatedDomainObjects`, `getDomainObject`, and `getDomainObjectContext` —
  so an MCP client asks a typed, validated question of the schema instead of
  ranking text. Generated tool names are always schema-qualified, and a duplicate
  name is rejected at generation time rather than silently shadowing.

### Changed

- **Compatibility with an older SDK fails closed and legibly.** The structured
  query methods are treated as optional on the injected client; if the installed
  SDK predates 0.13.0 the affected tool reports that it is unavailable instead of
  throwing an opaque `undefined is not a function`. The static tool surface is
  unchanged in that case.

## 0.12.0 (2026-07-22)

### Added

- Adds a checkpoint-tier governance gate before every static and generated MCP tool invocation.
- Surfaces policy denials and approval handles to MCP clients, while failing closed on provider
  failures and obligations the adapter cannot enforce.
- Preserves compatibility with servers that do not expose the governance capability by probing
  once per session and leaving the existing tool flow unchanged.

### Fixed

- Reports the package's current version in the MCP server handshake.

## 0.11.0 (2026-07-18)

### Added

- `mindgraph_retrieve` context calls opt into three graph-expansion slots and
  depth two by default; callers can set `graph_expansion_limit` and
  `graph_max_depth` explicitly.
- Traversal actions expose `exclude_edge_types`, `include_provenance`, and the
  global `max_nodes` budget.

### Changed

- Traversal guidance now describes the server 1.9 min-cost witness semantics.
- Context expansion preserves direct-ranking recall when the graph cannot fill
  its three-slot default reservation.
- Bumps the `mindgraph` TS-SDK dependency `^0.11.0` → `^0.12.0`; release after
  the SDK's 0.12.0 is on npm.

## 0.10.0 (2026-07-07)

### Changed

- `mindgraph_ingest` contract fixes: `source` → `source_uri` (old `source`
  kept as a silent alias); chunk `title` → `label` with `document_uid` /
  `chunk_index` so chunks join their document's provenance chain. **Transcripts
  now extract Decisions/Options/Constraints** — pass `content_type: "transcript"`
  (or action `"session"`); the server gives it the full transcript layer set.
- `mindgraph` SDK dependency `^0.9.0` → `^0.11.0` (the 1.8 train's TS SDK).
  **Release order:** publish `mindgraph` (TS SDK) 0.11.0 and deploy the cloud
  server (mindgraph 1.8.0) before/with this package so the advertised fields
  are present in responses.

### Added

- `mindgraph_ingest` gains `content_type` (incl. `transcript`), `document_type`,
  `ontology_schema_id` + the `ontology` layer, and D1 conversation metadata
  (`participants` / `occurred_at` / `context`) so demands attribute to the
  named participant.

## 0.9.1 (2026-07-03)

### Changed

- `mindgraph` SDK dependency bumped `^0.5.0` → `^0.9.0` so compile-time types
  match the wire contract the tool description documents. **Release order:**
  publish `mindgraph` (TS SDK) 0.9.0 to npm before installing/publishing this
  package, and deploy the cloud server (mindgraph 1.6.0) before or with it so
  the advertised fields are actually present in responses.
- Retrieval tool description documents `path_cost` / `path_confidence` on
  traversal steps (server ≥ mindgraph 1.6.0) so agents can rank traverse
  results; notes they score the returned path, not the best possible path.

## 0.9.0 (2026-06-14)

### Added

- `mindgraph_retrieve` gains the `preferences` action (server ≥ 1.4.0): returns
  the user's stated/learned preferences relevant to a `query` (or all of them
  without one). The tool description steers the agent to use it for advice and
  recommendation requests so answers reflect what the user actually likes.

_(First CHANGELOG entry; earlier versions — through 0.8.0 — predate this file.)_
