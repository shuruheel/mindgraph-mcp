# Plan: MindGraph as a set-and-forget memory layer on Omarchy

- **Status**: In progress. Milestone A is implemented and uncommitted, and not yet run against MindGraph Cloud; see Progress.
- **Date**: 2026-11-28
- **Owning repo**: `mindgraph-mcp` (this checkout), with contracts from `mindgraph-cloud` and `mindgraph-rs`
- **Related**: [OMARCHY-ADR.md](work-dashboard/OMARCHY-ADR.md), [WORK-DASHBOARD-PLAN.md](WORK-DASHBOARD-PLAN.md) §Omarchy contract, [MEMORY-INTEGRATION-PROFILE-V1.md](MEMORY-INTEGRATION-PROFILE-V1.md)

## Goal

A user installs MindGraph, connects to MindGraph Cloud once (signing up if needed), picks the coding applications to use it with, and never configures it again. Opening any selected application in a repository binds the session to that repository's project Space.

## Where things stand

Verified against `feat/omarchy-runtime-bridges` (47e362e), `mindgraph-cloud` `feat/work-dashboard-runtime-bridges` (a3f291a), `mindgraph-rs` main, installed Omarchy 4.0.0.alpha and `upstream/quattro` (4923e2300).

### Client

- `recognizeCheckout()`, `createCloudRemoteResolver()` and `browserDeviceSignIn()` are called only from tests. Setup, hooks and the MCP shim still use the per-repo picker (`linkProject`) and a static API key (`browserSignIn`).
- `desktop-agent <harness>` (`src/cli.ts:1289`) accepts only `claude-code` and `codex`, requires a consent-store entry, and reads an API key.
- Agent registration (`src/desktop-agent.ts`) requires a checkout and a per-agent confirmation, and embeds `process.execPath`, which goes stale when mise upgrades Node.
- `packaging/omarchy/mindgraph.desktop` runs `desktop welcome --from-menu`. Before Milestone A, `src/cli.ts` translated that to `desktop setup`, the per-repository picker.
- The user service unit ships but nothing enables it.

### Cloud

- The dashboard has no `/dashboard/connect/device` page, no `/api/connect/device` poll route and no `/oauth/device/callback` page. Only the legacy API-key connect flow exists.
- `/oauth/token` requires `redirect_uri`; the client does not send one.
- Device tokens carry `token_use: "mcp"` and are rejected by the REST API, including memory routes and `/v1/checkouts/resolve`.
- Grants are keyed by user × client, so devices cannot be listed or revoked individually. A grant is fixed to one org.
- `POST /v1/checkouts/resolve` is unmerged. It matches only github.com repositories in the token's org and never creates a Space. It returns `space:repo:` and `space:personal:` names, which `ensure_space` would type as team Spaces.
- `ensure_space` requires an unscoped human or org key.
- Sign-up already works inside the OAuth flow through `/login?next=`.
- The free plan has no limit on the number of Spaces.

### Omarchy

- `omarchy agent account` exists for claude, codex and grok only. Account homes live under `~/.local/state/omarchy/agents/accounts/<provider>/<id>/`; list them with `omarchy-agent-account-state homes <provider>`.
- Codex `config.toml` and `hooks.json` are symlinked to the primary account. Claude's `settings.json` is symlinked, but `mcpServers` in `.claude.json` is copied once at account creation.
- The menu has one user extension file, `~/.config/omarchy/extensions/omarchy-menu.jsonc`, and no drop-in directory. Rows support a `when` field.
- Hook events are `post-boot`, `theme-set`, `font-set`, `post-update`, `pre-refresh-pacman` and `battery-low`. There is no event for agent install, account creation or default-agent change.
- Third-party precedent is Superwhisper's `setup-user`: it symlinks a plugin into `~/.config/omarchy/plugins` and a skill into each agent's skills directory, then calls `omarchy-shell shell rescanPlugins` and `putBarWidget`.
- On quattro, agents are pacman packages, and `omarchy-agent-skills-link` and `omarchy-agent-instructions` exist. The installed copy predates both.
- "agy" is Antigravity, the Gemini CLI successor.

## Decisions

1. **Milestone A before Milestone B.** Ship the zero-picker experience on the existing API-key auth first, then replace the credential. The cost is that A keeps a long-lived org API key in a 0600 file, as today.
2. **One org per desktop connection in v1.** Repositories belonging to another org stay unlinked.
3. **First harness set: claude, codex, agy.**
4. **MindGraph's own installer is the product.** Extend `mindgraph-mcp install*` to cover each harness and every account home, idempotently, with matching `uninstall` and `status`. It must work outside Omarchy.
5. **The provider-neutral layer is thin.** It decides when to run a provider's installer and nothing else. The contract is four commands: `connect`, `install <agent> <home>`, `uninstall <agent> <home>` and `status`. It does not pass a project identity to providers or enforce pause for them.
6. **Other memory providers are supported.** The first three are Supermemory, Basic Memory and Graphiti, built after the seam exists.
7. **Upstream by evidence.** Open a PR only when confident the Omarchy community would value it. `UPSTREAM_PR_POLICY.md` currently permits only bug fixes, so a feature PR needs a feature track added to that policy first.

## Architecture principles

Consent precedence, the locked token store, disconnect behaviour and the socket daemon are specified in [OMARCHY-ADR.md](work-dashboard/OMARCHY-ADR.md) Decisions 1, 3 and 4. This plan adds four rules:

1. **The daemon is an accelerator, never a dependency.** It warms the resolution cache, holds the feed and runs the reconciler. Without the socket, the shim and hooks still work.
2. **Hooks do no network I/O.** Resolution happens in the long-lived MCP shim, and later the daemon. The result is stored as an ordinary repository entry in the consent store, which hooks already read. Until that entry exists, a hook skips the turn.
3. **Automatic recognition is a desktop setting, off by default.** Completing `desktop welcome` turns it on. Without it, `mindgraph-mcp` keeps today's opt-in behaviour, which `test/hook-consent-gate.test.ts` and `test/mcp-consent-gate.test.ts` assert.
4. **Registrations point at `/usr/bin/mindgraph-mcp`.**

## Milestone A: zero-picker on API-key auth

No Cloud changes.

1. **Client-side resolver.** Implement a `RemoteResolver` from calls that work today: `projectIdentity` → `owningSpace` for known repositories, otherwise `ensure_space` plus `anchorRepository` with the existing `space:project:<name>-<hash>` naming.
2. **Recognition in the shim.** `desktop-agent <harness>` runs `recognizeCheckout(cwd)` at startup, binds the Space and writes the cache. It stops requiring a consent-store entry.
3. **Recognition in hooks.** The `sessionConsent()` callers at `src/cli.ts:1080`, `src/index.ts:82-96` and `src/hook-core.ts:2132` accept a cached recognition as an "on" decision.
4. **One origin normalizer.** The `external.code` key is `{repo_id}`, and `repo_id` is the normalized origin whenever a remote exists, so clones and other machines already share an identity. Two normalizers exist, though: `normalizeRemote` (`src/codegraph.ts:378`) builds the identity and `normalizeGitOrigin` (`src/checkout-recognition.ts`) feeds recognition and exclusions. They differ on edge cases such as an explicit default port. Use one for both, and keep existing identities resolvable.
5. **Repo-independent agent setup.** Split `configureSingleAgent` into register (no repository) and verify (optional).
6. **`desktop welcome`.** Connect, multi-select detected applications, a plain statement that repository origins are sent to Cloud, exclusions, done.
7. **Exclusion commands.** `desktop exclude|include [--remote]` and `pause|resume` over `desktop-exclusions.json`.

**Exit test:** the clean-machine matrix in `WORK-DASHBOARD-PLAN.md` §Desktop acceptance, with no linking prompt and no lookup for an excluded repository.

### Progress (2026-11-28)

All seven items are implemented. Items 1–4 are in `src/auto-link.ts` with `test/auto-link.test.ts`; items 5–7 are in `src/desktop.ts` and `src/desktop-agent.ts` with `test/desktop-onboarding.test.ts`. Lint and the full suite pass (58 files, 889 tests, 1 skipped). A built shim linked a repository end to end against a local fake server, and made no request on the second start.

- **A link is a consent entry.** The shim writes one `kind: "repo"` entry marked `consented_with.command: "desktop-auto"`. Hooks, the consent gate and `mindgraph-mcp off` needed no change to read or remove it, and the existing consent-gate tests are untouched.
- **The setting.** `autoRecognize` in the consent store, set with `mindgraph-mcp desktop recognition on` from a person's terminal and cleared with `recognition off` from anywhere.
- **`off` sticks.** Under automatic recognition, `mindgraph-mcp off` records the checkout in `reconnectExcluded`, whether or not it was linked yet.
- **Not linked automatically:** workspaces, nested repositories, linked worktrees of an unlinked repository, repositories without an origin, plain folders, and repositories whose identity exists in the graph outside any Space.
- **Item 4 was settled without a migration.** A repository is linked only where both normalizers give the same origin; otherwise it is left for `mindgraph-mcp on`.

Known limits:

- The first session in a new repository misses SessionStart context, because the hook runs before the shim has linked it.
- `hooks.json` has no write lock. Two shims linking different repositories at the same moment can lose one link; the next session retries it.
- The first start in a new repository waits for the lookup, up to 8 seconds, before the tools appear.
- Not yet run against MindGraph Cloud. Whether the saved key may anchor a repository identity is still untested.

- **Welcome.** `desktop welcome` connects if needed, asks which applications, asks once for automatic recognition, and registers each application without a checkout. The launcher now opens it.
- **Applications.** Welcome takes several numbers at once: Codex, Claude Code, Antigravity, or dashboard only. Antigravity (`agy`) is registered with `agy mcp add` and has no hooks, so it works at the tools-only level; this was run against the installed agy 1.5.19 in a scratch home, including the refusal to overwrite a different registration. This is the first piece of Milestone C item 1.
- **Exclusions.** `desktop exclude|include [path | --remote <origin>]`.

Deferred from Milestone A:

- A persistent `pause|resume`. `MINDGRAPH_HOOKS=off` pauses everything and `recognition off` stops new links; a stored pause would change consent resolution itself.
- Registering `/usr/bin/mindgraph-mcp` instead of the Node path. Changing the registered command means migrating existing registrations, which belongs with the installer work in Milestone C.
- The clean-machine acceptance matrix, which needs the package installed and a real connection.

## Milestone B: Cloud identity and provisioning

1. **Sign-in flow.** Standard authorization code + PKCE with a loopback redirect. The `mindgraph-omarchy` client already registers `http://127.0.0.1/callback`, and the issuer ignores the port on loopback redirects (`src/oauth_issuer/authorize.rs:69`). The client adds `redirect_uri` and a one-shot loopback listener.
2. **A token the API accepts.** An API-audience token for the public desktop client, limited to memory routes, `/v1/checkouts/resolve` and `/v1/desktop/feed`. This needs its own security review.
3. **Per-device grants.** Key grants by user × client × installation ID, with a device name, so Connected apps can list and revoke one machine.
4. **Resolve and provision.** Merge the resolver, then extend it to create a private project Space idempotently for an unknown origin on any git host, anchor the repository identity, return names `ensure_space` types correctly, and enforce a rate limit.
5. **Client switch.** `setupConnection` calls `browserDeviceSignIn` and `saveDeviceAuth`; the shim and hooks use `getValidDesktopToken`. Legacy API keys keep working until disconnect.

**Exit test:** two clients calling concurrently with no refresh race, then a revoke mid-session that stops managed calls.

## Milestone C: installer, reconciler, packaging

1. **Installer coverage.** Replace the `claude | codex` union with one adapter per harness, each declaring detect, install, uninstall, status and account homes.

   | Level | Harnesses | Behaviour |
   |---|---|---|
   | Hooks + MCP | claude, codex | Automatic recall and capture |
   | MCP + skill | agy, then opencode, cursor-agent, pi, copilot | Space is bound automatically; recall depends on the model calling tools |

   Verify each MCP-only harness's config format against the installed version before shipping its adapter.
2. **Skill distribution.** Ship one `mindgraph` skill and link it as Superwhisper does. Use `omarchy-agent-skills-link` when present.
3. **Accounts.** Install into every Claude account home. Allow per-account exclusion.
4. **Thin orchestrator.** A provider-neutral `reconcile` that calls the active provider's four commands. Triggers: daemon start, an Omarchy `post-update` hook, and a systemd path unit on `~/.local/state/omarchy/agents/accounts/` and `~/.config/omarchy/defaults/agent`. Switching providers uninstalls the old one first, so two sets of hooks never run together.
5. **Package.** Enable the user service globally from the pacman install script. A signed-out daemon posts one "Connect MindGraph" notification that opens `desktop welcome`.

## Milestone D: desktop surface

1. **Shell plugin `mindgraph.status`.** A bar widget talking to `shell.sock`, with pause, exclude-this-repository and application toggles. Model it on `omnibook.pen-battery`. Avoid polling a Node CLI; verify Quickshell's socket type first.
2. **Active project.** Shims report their working directory and Space to the daemon; the widget shows the most recent session. Mapping the focused Hyprland window to a repository is deferred because it is unreliable through tmux and remote tiles.
3. **Menu.** Call `updateMenu` with the connection state on sign-in and sign-out. Check whether `when` predicates can replace rewriting the block.

## Milestone E: other providers

Built against the orchestrator from Milestone C.

| | Supermemory | Basic Memory | Graphiti |
|---|---|---|---|
| Kind | Hosted, account required | Local Markdown, no account | Local graph, self-run |
| Runtime needs | Node 18+ | `uv` | Docker with FalkorDB or Neo4j 5.26+, and a model API key |
| Own installer | Claude plugin; `npx codex-supermemory install` | `bm install claude-code`; a Codex plugin | None; needs a wrapper |
| Automatic recall and capture | Hooks in Claude Code and Codex | Partial, Claude Code only | None |
| Project scoping | `repo_<name>__<remote-hash>` | `project` argument per call | `--group-id` |

Notes:

- Label these integrations unofficial, and offer each vendor ownership of theirs once it works.
- Basic Memory is AGPL-3.0: invoke it, do not bundle it.
- Graphiti's README calls its MCP server experimental, with no authentication.
- Supermemory stores credentials separately per agent. Whether one API key serves both installs is unverified.
- Hosted providers need an account and key for testing.

## Milestone F: upstream Omarchy

In order, smallest and most generic first:

1. A menu drop-in directory.
2. `omarchy-hook` events for agent install, account creation and default-agent change.
3. A default memory-provider setting that runs the active provider's installer on those events.

For each: search existing issues and PRs, open an issue to gauge maintainer interest, and open a PR only after a positive response and under an amended policy.

## Preflight (2026-11-28)

Checked on this laptop before starting Milestone A.

**Clear**

- `npm run lint` passes; `npm test` passes (56 files, 866 tests, 1 skipped) on 47e362e.
- The working tree is clean apart from this document.
- The repository identity is already origin-derived (Milestone A.4).
- `agy mcp add|remove|list` exists, so agy registers the same way as claude and codex.
- Menu `when` guards and `Quickshell.Io` `Socket` are confirmed; see the ADR exit criteria.
- The issuer accepts any port on a loopback redirect.
- `claude`, `codex`, `agy`, `uv`, `gum` and `makepkg` are installed. The default agent is claude.

**To settle at the start of Milestone A**

- **API key capability.** Tested: the key in `~/.mindgraph/hooks.json` can create a project Space with `ensure_space` (`created: true`, `kind: project`). It lacks the `evolve` scope, so it cannot tombstone one. Whether it can anchor a repository identity (`anchorRepository`) is untested. The test left `space:project:preflight-throwaway-20261128` in the org; delete it from the dashboard.
- **Shadowed binary.** `~/.local/bin/mindgraph-mcp` is a global npm install and precedes `/usr/bin` on `PATH`. The Omarchy package is not installed. Remove the npm install before testing the package, or the tests exercise the wrong build.
- **Two origin normalizers** (Milestone A.4).

**Blocking later milestones only**

- Milestone B: the API-audience token needs a security review, and `mindgraph-cloud` a3f291a is unmerged.
- Milestone C: `omarchy-agent-skills-link` is absent on the installed Omarchy, so skill linking needs the fallback path. No Omarchy agent accounts exist on this laptop, so multi-account behaviour needs one created for testing.
- Milestone E: hosted providers need accounts and keys.
- Milestone F: a feature track for `UPSTREAM_PR_POLICY.md`.

`mindgraph-rs` main is two commits behind its remote.
