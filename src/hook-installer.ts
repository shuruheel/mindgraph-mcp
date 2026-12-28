import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { evalMode, evalUserScopeRefusal } from "./eval-guard.js";
import { loadHookEnv, mindgraphConfigDir, mindgraphDataDir, type CuratorMode } from "./hook-env.js";
import { MINDGRAPH_TOOL_MATCHER } from "./server-names.js";
import { parseVersion, versionOlder } from "./build-info.js";

export type HookScope = "user" | "project";
export type HookHarness = "claude-code" | "codex" | "antigravity";

/** Antigravity `PreToolUse` matcher covering lazy `call_mcp_tool` and direct `mindgraph_*` calls. */
export const AGY_PRE_TOOL_MATCHER = "call_mcp_tool|.*mindgraph_.*";

/** Optional Claude Code hook features (N17). Persisted in
 * ~/.mindgraph/hooks.json so self-healing refreshes keep the user's choice. */
export interface ClaudeHookFeatures {
  /** UserPromptSubmit bounded recall. Default OFF: registered only when
   * true (`--prompt-recall`). In a 59-prompt replay, 0-4% of the items it
   * injected were relevant to the prompt. */
  promptRecall?: boolean;
  /** PreCompact transcript capture (+ at SessionEnd). Default OFF. */
  capture?: boolean;
  /** Per-turn session curator hook mode (Stop/PreCompact/SessionEnd). Default OFF. */
  curatorMode?: CuratorMode;
}

function storedFeatures(homeDir?: string): ClaudeHookFeatures {
  // Without an explicit home, read the same hooks.json the installer writes
  // (the account's MindGraph directory), not one under $HOME.
  const { promptRecall, capture, curatorMode } = loadHookEnv(
    homeDir ? path.join(homeDir, ".mindgraph") : undefined,
  );
  return { promptRecall, capture, curatorMode };
}

const OWNER_MARKER = "--owner mindgraph";
// The hook invokes a pinned copy of the self-contained CLI bundle, installed
// by installHookRunner(). `npx -y mindgraph-mcp@latest` here cost ~10s of
// re-resolution PER HOOK INVOCATION — SessionStart produced a perfect brief in
// 12.7s against an 8s timeout and was killed every time (2026-07-29 live
// test). A copied bundle starts in ~100ms and pins the version the user
// actually installed.
const RUNNER_RELATIVE = ".mindgraph/bin/mindgraph-hook.cjs";

/** Where the pinned runner lives: `bin/` in `mindgraphDataDir`, so an
 * accepted `MINDGRAPH_HOME` moves it with `hooks.json`. */
function runnerPath(homeDir?: string): string {
  return path.join(mindgraphDataDir(process.env, homeDir), "bin", "mindgraph-hook.cjs");
}

function runnerVersionPath(homeDir?: string): string {
  return `${runnerPath(homeDir)}.version`;
}

/** The runner every portable `"$HOME/.mindgraph/bin/mindgraph-hook.cjs"`
 * entry runs, whatever `MINDGRAPH_HOME` this process has. Every install
 * before `MINDGRAPH_HOME` existed (0.27.x and older) put its runner here, and
 * committed project settings always name it. */
function portableRunnerPath(homeDir?: string): string {
  return path.join(homeDir || os.homedir(), RUNNER_RELATIVE);
}

/** The runners installed hooks may run: this process's runner and, when an
 * accepted `MINDGRAPH_HOME` moved it, the portable one under `$HOME` too.
 * Which one an entry runs is decided by the entry, not by this process's
 * environment, so the consent floor checks both. An evaluation run looks
 * only at its own: its install names that runner by absolute path, and
 * `$HOME`'s is the person's. */
function candidateRunners(homeDir?: string): string[] {
  const own = runnerPath(homeDir);
  const portable = portableRunnerPath(homeDir);
  return own === portable || evalMode() ? [own] : [own, portable];
}

function versionOfRunner(runner: string): string | undefined {
  try {
    const raw = fs.readFileSync(`${runner}.version`, "utf8").trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

/** `runner` exists and its version is unrecorded or below the gate floor. */
function runnerFilePredatesGate(runner: string): boolean {
  if (!fs.existsSync(runner)) return false;
  const pinned = versionOfRunner(runner);
  return !pinned || !parseVersion(pinned) || versionOlder(pinned, GATE_MIN_VERSION);
}

/** Copy `sourceFile` over `target` atomically and record `version` beside it. */
function writeRunner(sourceFile: string, target: string, version?: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Atomic swap: a hook can spawn `node runner.cjs` at any moment — including
  // mid-refresh from a concurrently starting MCP server — and must never read
  // a torn bundle.
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.copyFileSync(sourceFile, temporary);
  fs.renameSync(temporary, target);
  const versionPath = `${target}.version`;
  if (version) {
    fs.writeFileSync(versionPath, `${version}\n`);
  } else {
    // A copy of unknown provenance must not inherit the previous sidecar.
    fs.rmSync(versionPath, { force: true });
  }
}

/** The runner under an accepted `MINDGRAPH_HOME`, or undefined when there is
 * no override (or an explicit `homeDir`). */
export function overrideRunner(homeDir?: string): string | undefined {
  if (homeDir || process.env.MINDGRAPH_HOME === undefined) return undefined;
  if (mindgraphConfigDir().source !== "override") return undefined;
  return runnerPath();
}

/** The runner path an installed command names absolutely, or undefined for
 * the portable `$HOME` form. Only a machine-local settings file names the
 * override's runner: user scope, or any scope in an evaluation run (whose
 * checkout is the trial's own). Project settings are committed, so outside
 * eval mode they always carry the portable form and never a local path. The
 * path is fixed at install time: the hook's own environment never picks the
 * executable. */
function absoluteRunnerFor(scope: HookScope, homeDir?: string): string | undefined {
  const runner = overrideRunner(homeDir);
  if (!runner) return undefined;
  return scope === "user" || evalMode() ? runner : undefined;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** How a command names its runner: an existing entry's target kept verbatim
 * (`posix`), or the target for this scope and process. */
interface RunnerChoice {
  scope: HookScope;
  homeDir?: string;
  /** A POSIX runner target copied from an existing owned entry. */
  posix?: string;
  /** Write the stable packaged command (`packagedHookCommand`). */
  packaged?: boolean;
}

/** How `install-hooks` starts its line when the hook entries were already
 * current, so setup can tell a real change (and only then ask for a Codex
 * review). */
export const HOOKS_UNCHANGED_PREFIX = "No change: the MindGraph";

/** The packaged binary the stable hook command runs. */
export const PACKAGED_HOOK_BIN = "/usr/bin/mindgraph-mcp";

/**
 * The hook command of a packaged install: the same string for every
 * version, so an upgrade never changes a settings file and Codex never asks
 * for a new review. It does nothing when the package is gone. The `hook`
 * subcommand reads the event from stdin.
 */
export function packagedHookCommand(harness: HookHarness): string {
  return `sh -c '[ -x ${PACKAGED_HOOK_BIN} ] || exit 0; exec ${PACKAGED_HOOK_BIN} hook --harness ${harness} --owner mindgraph'`;
}

/** `PACKAGED_HOOK_BIN` when it is the CLI running now (`cliFile`), so its
 * hooks get the stable packaged command; undefined for an npm or development
 * install, which keeps the pinned runner. */
export function packagedHookBinary(cliFile: string, bin: string = PACKAGED_HOOK_BIN): string | undefined {
  try {
    return fs.realpathSync.native(bin) === fs.realpathSync.native(cliFile) ? bin : undefined;
  } catch {
    return undefined;
  }
}

function command(harness: HookHarness, choice: RunnerChoice): string {
  if (choice.packaged) return packagedHookCommand(harness);
  if (choice.posix) return `node ${choice.posix} hook --harness ${harness} --owner mindgraph`;
  const runner = absoluteRunnerFor(choice.scope, choice.homeDir);
  const target = runner ? shellQuote(runner) : `"$HOME/${RUNNER_RELATIVE}"`;
  return `node ${target} hook --harness ${harness} --owner mindgraph`;
}

function windowsCommand(harness: HookHarness, choice: RunnerChoice): string {
  const runner = absoluteRunnerFor(choice.scope, choice.homeDir);
  const target = runner ? `"${runner}"` : `"%USERPROFILE%\\.mindgraph\\bin\\mindgraph-hook.cjs"`;
  return `node ${target} hook --harness ${harness} --owner mindgraph`;
}

/** The runner target of an owned entry already in `settings`, when it is one
 * of the forms this installer writes: the stable packaged command, the
 * portable `"$HOME/.mindgraph/bin/mindgraph-hook.cjs"` or a single-quoted
 * absolute path ending in `/bin/mindgraph-hook.cjs`. A refresh keeps it, so
 * a server started under some other `MINDGRAPH_HOME` never retargets
 * existing hooks at its own runner, and a packaged entry stays packaged. */
export function existingRunnerTarget(
  settings: JsonObject,
  harness: HookHarness = "claude-code",
): Pick<RunnerChoice, "posix" | "packaged"> | undefined {
  const pattern = new RegExp(
    `^node ("\\$HOME/\\.mindgraph/bin/mindgraph-hook\\.cjs"|'/[^']*/bin/mindgraph-hook\\.cjs') hook --harness ${harness} --owner mindgraph$`,
  );
  const packaged = packagedHookCommand(harness);
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return undefined;
  for (const entries of Object.values(hooks as JsonObject)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const inner = (entry as { hooks?: unknown })?.hooks;
      if (!Array.isArray(inner)) continue;
      for (const hook of inner) {
        const text = (hook as { command?: unknown })?.command;
        if (typeof text !== "string") continue;
        if (text === packaged) return { packaged: true };
        const match = pattern.exec(text);
        if (match) return { posix: match[1] };
      }
    }
  }
  return undefined;
}

/** Sidecar recording which package version the pinned runner was copied
 * from. The MCP registration floats on `npx -y mindgraph-mcp@latest` while
 * the runner is pinned at install time, so the two silently skew apart —
 * observed live 2026-08-12: a 0.14.7-era runner serving 0.17-era sessions
 * for two weeks with no signal. The sidecar is what makes skew detectable. */

/** install-hooks would replace a newer runner with an older build. */
export class HookRunnerDowngradeError extends Error {
  constructor(readonly installed: string, readonly incoming: string) {
    super(
      `The installed hook runner is v${installed}, newer than this MindGraph (v${incoming}). ` +
        "Nothing was changed. Run install-hooks from the newer MindGraph, or add --allow-downgrade to replace it.",
    );
    this.name = "HookRunnerDowngradeError";
  }
}

/** Copy the executing CLI bundle to the stable runner path hooks invoke.
 * Refuses to replace a runner whose recorded version is newer than
 * `version` unless `allowDowngrade`. The runner it replaces is kept as
 * `mindgraph-hook.cjs.prev` (with its version sidecar), so a bad update can
 * be put back by hand. */
export function installHookRunner(
  sourceFile: string,
  homeDir?: string,
  version?: string,
  options: { allowDowngrade?: boolean } = {},
): string {
  const target = runnerPath(homeDir);
  const installed = versionOfRunner(target);
  if (!options.allowDowngrade && installed && version && versionOlder(version, installed)) {
    throw new HookRunnerDowngradeError(installed, version);
  }
  keepPreviousRunner(target);
  writeRunner(sourceFile, target, version);
  return target;
}

/** Copy the current runner (and its version sidecar) to `<runner>.prev`. */
function keepPreviousRunner(target: string): void {
  if (!fs.existsSync(target)) return;
  const previous = `${target}.prev`;
  const temporary = `${previous}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.copyFileSync(target, temporary);
  fs.renameSync(temporary, previous);
  const version = `${target}.version`;
  if (fs.existsSync(version)) fs.copyFileSync(version, `${previous}.version`);
  else fs.rmSync(`${previous}.version`, { force: true });
}

export function installedHookRunnerVersion(homeDir?: string): string | undefined {
  // Pre-sidecar installs (≤0.17.0) have a runner but no version record —
  // indistinguishable from no install, so no skew claim is made.
  return versionOfRunner(runnerPath(homeDir));
}

/** A recorded runner version or build id (`<version>[+g<describe>]`),
 * parsed; undefined for anything else. */
function runnerRelease(value: string | undefined): [number, number, number] | undefined {
  return value && /^\d+\.\d+\.\d+(\+\S+)?$/.test(value.trim()) ? parseVersion(value) : undefined;
}

/**
 * Where a self-heal may copy a runner from: an installed package
 * (`/usr/lib/...`) or npm's cache or a global npm install. Never a working
 * tree or any other bundle, whose build may be a local, uncommitted one.
 */
export function installedRunnerSource(bundle: string): boolean {
  let real: string;
  try {
    real = fs.realpathSync.native(bundle);
  } catch {
    return false;
  }
  const parts = real.split(path.sep);
  if (real.startsWith(`${path.sep}usr${path.sep}lib${path.sep}`)) return true;
  if (parts.includes("_npx")) return true;
  const at = parts.lastIndexOf("node_modules");
  return at >= 0 && parts[at + 1] === "mindgraph-mcp";
}

/** The first version whose hook runner checks consent. */
export const GATE_MIN_VERSION = "0.28.0";

/** The first installed runner hooks may run (see `candidateRunners`) whose
 * version is unrecorded or below the gate floor; undefined when none is. */
function runnerBelowGate(homeDir?: string): string | undefined {
  return candidateRunners(homeDir).find(runnerFilePredatesGate);
}

/** A runner is installed and its version is unrecorded or below the gate
 * floor, so it runs hooks without checking consent. Under an accepted
 * `MINDGRAPH_HOME` the portable runner under `$HOME` counts too: entries
 * written before the move (and every committed project entry) still run it. */
export function runnerPredatesGate(homeDir?: string): boolean {
  return runnerBelowGate(homeDir) !== undefined;
}

/** The line the server (on stderr) and `status` print while an installed
 * runner predates consent; undefined otherwise. */
export function gateFloorWarning(homeDir?: string): string | undefined {
  const runner = runnerBelowGate(homeDir);
  if (!runner) return undefined;
  const version = versionOfRunner(runner);
  // Under MINDGRAPH_HOME, install-hooks refuses project scope (its default),
  // so the remedy names user scope; that install also updates this runner.
  const moved = overrideRunner(homeDir) !== undefined;
  const where = runner === runnerPath(homeDir) ? "" : ` at ${runner}`;
  return (
    `the installed hook runner${where} ${version ? `v${version}` : "(version unrecorded)"} predates consent and ignores it; ` +
    `run npx -y mindgraph-mcp@latest install-hooks${moved ? " --scope user" : ""}`
  );
}

/** Bring the portable runner under `$HOME` up to `version` when an accepted
 * `MINDGRAPH_HOME` moved this process's runner elsewhere and the portable one
 * predates consent: entries that name it (older user installs, committed
 * project settings) would otherwise keep running a runner that ignores
 * consent. Returns the path updated, or undefined. Never in an evaluation
 * run. Throws on a failed copy. */
export function refreshPortableRunnerBelowGate(
  sourceBundle: string,
  version: string,
  homeDir?: string,
): string | undefined {
  if (evalMode()) return undefined;
  const portable = portableRunnerPath(homeDir);
  if (portable === runnerPath(homeDir)) return undefined;
  if (!runnerFilePredatesGate(portable)) return undefined;
  writeRunner(sourceBundle, portable, version);
  return portable;
}

/** The hook entries the server may refresh at start, or undefined for no
 * refresh at all. Inside consent: the user and project entries. Outside it
 * (and in the general profile): only a runner that predates consent, and
 * then only the user entries, never a project's. Never when $HOME is not
 * the account's home: an environment variable must not pick where this
 * writes. */
export function runnerRefreshScopes(
  insideConsent: boolean,
  runnerBelowGate: boolean,
  homeIsAccount: boolean,
): HookScope[] | undefined {
  if (!homeIsAccount) return undefined;
  if (insideConsent) return ["user", "project"];
  return runnerBelowGate ? ["user"] : undefined;
}

export interface RunnerRefresh {
  refreshed: boolean;
  reason:
    | "updated"
    | "current"
    | "downgrade"
    | "no_runner"
    | "no_source"
    | "unparseable"
    | "disabled"
    | "error";
  runnerVersion?: string;
}

/** Self-heal the pinned hook runner from the running server's own bundle.
 * The MCP registration floats on `npx @latest` while the runner pins at
 * install time, so the freshest code in the system is the server — without
 * this, every release required a manual `install-hooks` on every machine,
 * and a missed one served weeks-stale hooks with no signal (observed live
 * 2026-08-12). Upgrade-only: an npx cache serving an older server must
 * never downgrade the runner. A runner with NO version sidecar predates the
 * sidecar itself (≤0.17.0), so it is older than any server carrying this
 * code and safe to refresh. A machine with no runner has no hooks (e.g.
 * Claude Desktop serving this MCP) and is left untouched. Never throws.
 * Opt out with MINDGRAPH_HOOK_AUTOUPDATE=off; `force` refreshes anyway.
 * An evaluation run (MINDGRAPH_EVAL=1) never refreshes, forced or not: a
 * trial's runner is the one its harness installed.
 *
 * Under an accepted `MINDGRAPH_HOME` the portable runner under `$HOME` is
 * refreshed as well, but only while it predates consent: older entries and
 * committed project settings still run it (see `candidateRunners`). The
 * result describes this process's own runner, or the portable one when only
 * that was refreshed. */
export function refreshHookRunner(
  serverVersion: string,
  sourceBundle: string,
  homeDir?: string,
  options: { force?: boolean } = {},
): RunnerRefresh {
  if (evalMode()) return { refreshed: false, reason: "disabled" };
  if (process.env.MINDGRAPH_HOOK_AUTOUPDATE === "off" && !options.force) {
    return { refreshed: false, reason: "disabled" };
  }
  const own = refreshRunnerFile(runnerPath(homeDir), serverVersion, sourceBundle);
  const portable = portableRunnerPath(homeDir);
  let portableBelowGate = false;
  try {
    portableBelowGate = portable !== runnerPath(homeDir) && runnerFilePredatesGate(portable);
  } catch {
    portableBelowGate = false;
  }
  if (portableBelowGate) {
    const moved = refreshRunnerFile(portable, serverVersion, sourceBundle);
    if (!own.refreshed && moved.refreshed) return moved;
  }
  return own;
}

/** The upgrade-only refresh of one runner file. Never throws. */
function refreshRunnerFile(
  runner: string,
  serverVersion: string,
  sourceBundle: string,
): RunnerRefresh {
  try {
    if (!fs.existsSync(runner)) {
      return { refreshed: false, reason: "no_runner" };
    }
    if (!fs.existsSync(sourceBundle)) {
      return { refreshed: false, reason: "no_source" };
    }
    // Build ids (`<version>+g<describe>`) are compared, not only versions:
    // two builds of one version differ, and the runner follows the server's.
    if (!runnerRelease(serverVersion)) return { refreshed: false, reason: "unparseable" };
    const runnerVersion = versionOfRunner(runner);
    if (runnerVersion !== undefined) {
      if (!runnerRelease(runnerVersion)) {
        return { refreshed: false, reason: "unparseable", runnerVersion };
      }
      if (runnerVersion === serverVersion) {
        return { refreshed: false, reason: "current", runnerVersion };
      }
      if (versionOlder(serverVersion, runnerVersion)) {
        return { refreshed: false, reason: "downgrade", runnerVersion };
      }
      // The same version without a build on one side is the same release.
      const sameRelease = versionOlder(runnerVersion, serverVersion) === false &&
        (!runnerVersion.includes("+") || !serverVersion.includes("+"));
      if (sameRelease) return { refreshed: false, reason: "current", runnerVersion };
    }
    writeRunner(sourceBundle, runner, serverVersion);
    return { refreshed: true, reason: "updated", runnerVersion };
  } catch {
    return { refreshed: false, reason: "error" };
  }
}

/** After a runner refresh, re-write the owned hook ENTRIES too (timeout
 * budgets, matchers, newly added events) — but only in settings files that
 * already carry owned entries. The user's scope choice is respected, never
 * expanded: a file with no owned hooks is not a target, so this never
 * installs hooks onto a machine (or into a project) that opted out. Each
 * file keeps the runner its owned entries already name, so a server started
 * under a different MINDGRAPH_HOME never points them at its own runner. An
 * evaluation run rewrites nothing. */
export function refreshOwnedClaudeHooks(
  projectDir = process.cwd(),
  homeDir?: string,
  scopes: HookScope[] = ["user", "project"],
): string[] {
  const refreshed: string[] = [];
  if (evalMode()) return refreshed;
  for (const scope of scopes) {
    try {
      const file = settingsPath("claude-code", scope, projectDir, undefined, homeDir);
      if (!fs.existsSync(file)) continue;
      if (!fs.readFileSync(file, "utf8").includes(OWNER_MARKER)) continue;
      installHooks(
        "claude-code",
        scope,
        projectDir,
        undefined,
        homeDir,
        storedFeatures(homeDir),
        { keepRunner: true },
      );
      refreshed.push(file);
    } catch {
      // Self-heal must never break server startup.
    }
  }
  return refreshed;
}

/** Mirror of `refreshOwnedClaudeHooks` for Codex `hooks.json` files that
 * already carry MindGraph-owned entries. Never installs into files without
 * owned hooks; no-ops in eval mode. */
export function refreshOwnedCodexHooks(
  projectDir = process.cwd(),
  codexHomeDir?: string,
  scopes: HookScope[] = ["user", "project"],
): string[] {
  const refreshed: string[] = [];
  if (evalMode()) return refreshed;
  for (const scope of scopes) {
    try {
      const file = settingsPath("codex", scope, projectDir, codexHomeDir);
      if (!fs.existsSync(file)) continue;
      if (!fs.readFileSync(file, "utf8").includes(OWNER_MARKER)) continue;
      installHooks(
        "codex",
        scope,
        projectDir,
        codexHomeDir,
        undefined,
        { promptRecall: loadHookEnv().codexPromptRecall === true },
        { keepRunner: true },
      );
      refreshed.push(file);
    } catch {
      // Self-heal must never break server startup.
    }
  }
  return refreshed;
}

/** Antigravity user configuration directory: an absolute `GEMINI_CONFIG_DIR`
 * when set, else `~/.gemini/config`. */
export function agyUserConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.GEMINI_CONFIG_DIR;
  return dir && path.isAbsolute(dir) ? dir : path.join(os.homedir(), ".gemini", "config");
}

export function agyHooksPath(
  scope: HookScope,
  projectDir = process.cwd(),
  geminiConfigDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return scope === "user"
    ? path.join(geminiConfigDir || agyUserConfigDir(env), "hooks.json")
    : path.join(projectDir, ".agents", "hooks.json");
}

function existingAgyRunnerTarget(
  settings: JsonObject,
): Pick<RunnerChoice, "posix" | "packaged"> | undefined {
  const owned = settings.mindgraph;
  if (!owned || typeof owned !== "object" || Array.isArray(owned)) return undefined;
  const pattern =
    /^node ("\$HOME\/\.mindgraph\/bin\/mindgraph-hook\.cjs"|'\/[^']*\/bin\/mindgraph-hook\.cjs') hook --harness antigravity --owner mindgraph$/;
  const packaged = packagedHookCommand("antigravity");
  const inspectList = (items: unknown[]): Pick<RunnerChoice, "posix" | "packaged"> | undefined => {
    for (const item of items) {
      const cmd = hookCommand(item);
      if (cmd === packaged) return { packaged: true };
      const m = cmd ? pattern.exec(cmd) : null;
      if (m) return { posix: m[1] };
      const nested = (item as { hooks?: unknown })?.hooks;
      if (Array.isArray(nested)) {
        const hit = inspectList(nested);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  for (const value of Object.values(owned as JsonObject)) {
    if (!Array.isArray(value)) continue;
    const hit = inspectList(value);
    if (hit) return hit;
  }
  return undefined;
}

function desiredAgyBlock(runner: RunnerChoice): JsonObject {
  const cmd = command("antigravity", runner);
  const handler = { type: "command", command: cmd, timeout: 5 };
  return {
    enabled: true,
    SessionStart: [handler],
    PreInvocation: [handler],
    PreToolUse: [
      {
        matcher: AGY_PRE_TOOL_MATCHER,
        hooks: [handler],
      },
    ],
    Stop: [handler],
  };
}

/**
 * Install MindGraph's peer-only Antigravity hooks under top-level key
 * `"mindgraph"` in `~/.gemini/config/hooks.json` (user scope) or
 * `<project>/.agents/hooks.json` (project scope), preserving all sibling keys.
 */
export function installAgyHooks(
  scope: HookScope,
  projectDir = process.cwd(),
  geminiConfigDir?: string,
  options: { packaged?: boolean; keepRunner?: boolean; env?: NodeJS.ProcessEnv } = {},
): InstallResult {
  const env = options.env ?? process.env;
  const refusal = geminiConfigDir ? undefined : evalUserScopeRefusal("antigravity", scope, env);
  if (refusal) throw new Error(refusal);
  const file = agyHooksPath(scope, projectDir, geminiConfigDir, env);
  const settings = readSettings(file);
  const hadOwned =
    settings.mindgraph !== undefined &&
    JSON.stringify(settings.mindgraph).includes(OWNER_MARKER);
  const kept = options.keepRunner ? existingAgyRunnerTarget(settings) : undefined;
  const before = JSON.stringify(settings.mindgraph ?? null);
  const block = desiredAgyBlock({
    scope,
    ...(options.packaged ? { packaged: true } : kept ?? {}),
  });
  settings.mindgraph = block;
  const changed = JSON.stringify(block) !== before;
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  let current: string | undefined;
  try {
    current = fs.readFileSync(file, "utf8");
  } catch {
    current = undefined;
  }
  if (current !== text) writeSettings(file, settings);
  return {
    path: file,
    added: hadOwned ? 0 : 4,
    updated: hadOwned ? 4 : 0,
    removedEvents: [],
    changed,
  };
}

export function uninstallAgyHooks(
  scope: HookScope,
  projectDir = process.cwd(),
  geminiConfigDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): { path: string; removed: number } {
  const refusal = geminiConfigDir ? undefined : evalUserScopeRefusal("antigravity", scope, env);
  if (refusal) throw new Error(refusal);
  const file = agyHooksPath(scope, projectDir, geminiConfigDir, env);
  if (!fs.existsSync(file)) return { path: file, removed: 0 };
  const settings = readSettings(file);
  const owned = settings.mindgraph;
  if (!owned || typeof owned !== "object" || Array.isArray(owned)) {
    return { path: file, removed: 0 };
  }
  if (!JSON.stringify(owned).includes(OWNER_MARKER)) {
    return { path: file, removed: 0 };
  }
  let removed = 0;
  for (const val of Object.values(owned as JsonObject)) {
    if (!Array.isArray(val)) continue;
    for (const item of val) {
      if (hookCommand(item)?.includes(OWNER_MARKER)) removed += 1;
      const nested = (item as { hooks?: unknown })?.hooks;
      if (Array.isArray(nested)) {
        for (const h of nested) {
          if (hookCommand(h)?.includes(OWNER_MARKER)) removed += 1;
        }
      }
    }
  }
  delete settings.mindgraph;
  writeSettings(file, settings);
  return { path: file, removed };
}

/** Mirror of `refreshOwnedClaudeHooks`/`refreshOwnedCodexHooks` for Antigravity
 * `hooks.json` files that already carry a MindGraph-owned `"mindgraph"` block. */
export function refreshOwnedAgyHooks(
  projectDir = process.cwd(),
  geminiConfigDir?: string,
  scopes: HookScope[] = ["user", "project"],
): string[] {
  const refreshed: string[] = [];
  if (evalMode()) return refreshed;
  for (const scope of scopes) {
    try {
      const file = agyHooksPath(scope, projectDir, geminiConfigDir);
      if (!fs.existsSync(file)) continue;
      if (!fs.readFileSync(file, "utf8").includes(OWNER_MARKER)) continue;
      installAgyHooks(scope, projectDir, geminiConfigDir, { keepRunner: true });
      refreshed.push(file);
    } catch {
      // Self-heal must never break server startup.
    }
  }
  return refreshed;
}

/** A one-line warning when the pinned hook runner and the running server
 * come from different package versions; undefined when they match or the
 * runner's version is unrecorded. */
export function versionSkewNote(
  serverVersion: string,
  homeDir?: string,
  opts: { cliFile?: string; env?: NodeJS.ProcessEnv; packagedBin?: string } = {},
): string | undefined {
  const runnerVersion = installedHookRunnerVersion(homeDir);
  // The sidecar records a build id; the note compares releases.
  if (!runnerVersion || runnerVersion.split("+")[0] === serverVersion.split("+")[0]) return undefined;
  // A packaged install's hooks run the package itself, so the pinned
  // runner's version stops mattering once they use the packaged command.
  // Until then the remedy is reconcile, never npx, which would fetch a
  // different build.
  const cliFile = opts.cliFile ?? process.argv[1];
  if (cliFile && packagedHookBinary(cliFile, opts.packagedBin)) {
    const env = opts.env ?? process.env;
    const reports = (["claude-code", "codex", "antigravity"] as const).map(harness => inspectUserHooks(harness, env, true));
    if (reports.every(report => report.owned === 0 || report.form === "packaged")) return undefined;
    return formatVersionSkewNote(runnerVersion, serverVersion, "mindgraph-mcp desktop reconcile (moves MindGraph's hooks to the installed package)");
  }
  return formatVersionSkewNote(runnerVersion, serverVersion);
}

/** The skew note's text, separate from the disk read so the instruction
 * length test can measure the longest string index.ts may append. */
export function formatVersionSkewNote(
  runnerVersion: string,
  serverVersion: string,
  remedy = "npx -y mindgraph-mcp@latest install-hooks (refreshes the pinned runner)",
): string {
  return (
    `NOTE: the installed MindGraph hook runner is v${runnerVersion} but this ` +
    `MCP server is v${serverVersion} — hook behavior and tool contracts may ` +
    `be out of sync. Tell the user to run: ${remedy}.`
  );
}

export function uninstallHookRunner(homeDir?: string): void {
  try {
    fs.rmSync(runnerPath(homeDir));
  } catch {
    // Best effort — absence is the goal.
  }
  fs.rmSync(runnerVersionPath(homeDir), { force: true });
}

type JsonObject = Record<string, unknown>;

export interface InstallResult {
  path: string;
  added: number;
  updated: number;
  /** Optional events whose MindGraph-owned entry this install removed
   * (`UserPromptSubmit`, `PreCompact`); entries owned by others stay. */
  removedEvents: string[];
  /** The hooks in the file are different now. An install that changes
   * nothing leaves the file byte-identical (Codex asks for a new review
   * only after a real change). */
  changed: boolean;
}

function settingsPath(
  harness: HookHarness,
  scope: HookScope,
  projectDir = process.cwd(),
  codexHomeDir = process.env.CODEX_HOME ||
    path.join(os.homedir(), ".codex"),
  homeDir?: string,
): string {
  if (harness === "codex") {
    return scope === "user"
      ? path.join(codexHomeDir, "hooks.json")
      : path.join(projectDir, ".codex", "hooks.json");
  }
  return scope === "user"
    ? path.join(homeDir ? path.join(homeDir, ".claude") : claudeUserConfigDir(), "settings.json")
    : path.join(projectDir, ".claude", "settings.json");
}

/** Claude Code's user configuration directory: an absolute
 * `CLAUDE_CONFIG_DIR` when set (Claude Code reads its user settings there),
 * else `~/.claude`. */
export function claudeUserConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir && path.isAbsolute(dir) ? dir : path.join(os.homedir(), ".claude");
}

function readSettings(file: string): JsonObject {
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8")) as JsonObject;
}

function ownedHookFor(
  harness: HookHarness,
  timeout: number,
  additionalContextLimit: number | undefined,
  runner: RunnerChoice,
) {
  return {
    type: "command",
    command: command(harness, runner),
    ...(harness === "codex"
      ? { commandWindows: windowsCommand(harness, runner) }
      : {}),
    timeout,
    statusMessage: "Syncing MindGraph session context",
    ...(additionalContextLimit === undefined
      ? {}
      : { additionalContextLimit }),
  };
}

export const CLAUDE_POST_TOOL_MATCHER =
  `${MINDGRAPH_TOOL_MATCHER}|Edit|MultiEdit|Write|NotebookEdit|Bash|Task|Agent`;

function desiredEntries(
  harness: HookHarness,
  features: ClaudeHookFeatures = {},
  runner: RunnerChoice = { scope: "project" },
): Record<string, JsonObject[]> {
  const ownedHook = (h: HookHarness, timeout: number, limit?: number) =>
    ownedHookFor(h, timeout, limit, runner);
  const common = {
    SessionStart: [
      {
        matcher:
          harness === "claude-code"
            ? "startup|resume|clear|compact|fork"
            : "startup|resume|clear|compact",
        // B7 live acceptance caught cold SessionStart calls crossing the
        // inherited 20s edge in both harnesses: the hooks correctly failed
        // open, but no brief reached the model. The same installed runner
        // completed in 16.84s once warm. Keep a 30s cold-tenant margin.
        // The declared Codex context limit must not undercut the brief's own
        // 9,000-char budget: at 3,000 the harness applied a SECOND, tighter
        // truncation the renderer knew nothing about.
        hooks: [
          ownedHook(
            harness,
            30,
            harness === "codex" ? 10_000 : undefined,
          ),
        ],
      },
    ],
    PreToolUse: [
      {
        // Both server names MindGraph registers under (server-names.ts).
        matcher: MINDGRAPH_TOOL_MATCHER,
        // Repository resolution over a large multi-repo workspace plus three
        // git probes can exceed 3s on the first (uncached) call; a killed
        // PreToolUse means the call goes through untagged.
        hooks: [ownedHook(harness, 5)],
      },
    ],
    // PostToolUse awaits the lease renewal round-trip, which fires exactly
    // when the tenant is cold (post-idle reclaim) — 5s killed it mid-claim.
    // Claude Code: only the tools the hook acts on (MindGraph calls, edits,
    // and the shell/agent calls that keep a lease alive). Read, Grep and Glob
    // are most of a session's tool calls and the hook did nothing useful for
    // them but start a process (roadmap H8). Codex names its tools
    // differently, so it keeps the catch-all.
    PostToolUse: [
      {
        matcher: harness === "claude-code" ? CLAUDE_POST_TOOL_MATCHER : ".*",
        hooks: [ownedHook(harness, 10)],
      },
    ],
    Stop: [{ hooks: [ownedHook(harness, 5)] }],
    // SessionEnd makes up to two sequential cloud calls (abandon_iteration +
    // session close) — the SAME cold-tenant latency SessionStart needs 30s
    // for. Claude honors the configured budget; Codex clamps SessionEnd to a
    // 3s platform cap regardless of this value (see codex-hooks.ts wire
    // map), so the codex adapter instead makes at most ONE call there.
    SessionEnd: [
      { hooks: [ownedHook(harness, harness === "codex" ? 3 : 30)] },
    ],
  };
  if (harness === "codex") {
    // Installed unconditionally so local peer inbox drain & human-turn hop
    // reset run even when Codex Cloud prompt recall is off.
    return {
      ...common,
      UserPromptSubmit: [{ hooks: [ownedHook(harness, 5, 3_000)] }],
    };
  }
  return {
    ...common,
    TaskCreated: [{ hooks: [ownedHook(harness, 3)] }],
    TaskCompleted: [{ hooks: [ownedHook(harness, 3)] }],
    // Installed unconditionally so local peer inbox drain & human-turn hop
    // reset run even when Cloud prompt recall is off (promptRecall defaults off).
    UserPromptSubmit: [{ hooks: [ownedHook(harness, 5)] }],
    // Opt-in transcript capture or session curator before compaction.
    ...(features.capture === true ||
    (features.curatorMode !== undefined && features.curatorMode !== "off")
      ? { PreCompact: [{ hooks: [ownedHook(harness, 30)] }] }
      : {}),
  };
}

function hookCommand(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const command = (value as JsonObject).command;
  return typeof command === "string" ? command : undefined;
}

/** Remove MindGraph-owned hooks from an event's entries, hook by hook: an
 * entry that also holds another tool's hook keeps that hook, and an entry
 * left with no hooks is dropped. `removed` counts owned hooks taken out. */
function stripOwnedHooks(entries: unknown[]): { kept: unknown[]; removed: number } {
  const kept: unknown[] = [];
  let removed = 0;
  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      kept.push(rawEntry);
      continue;
    }
    const entry = { ...(rawEntry as JsonObject) };
    if (!Array.isArray(entry.hooks)) {
      kept.push(entry);
      continue;
    }
    const retainedHooks = entry.hooks.filter((hook) => {
      const owned = hookCommand(hook)?.includes(OWNER_MARKER) || false;
      if (owned) removed += 1;
      return !owned;
    });
    if (retainedHooks.length === entry.hooks.length) {
      kept.push(rawEntry);
    } else if (retainedHooks.length > 0) {
      entry.hooks = retainedHooks;
      kept.push(entry);
    }
  }
  return { kept, removed };
}

function writeSettings(file: string, settings: JsonObject): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, {
    mode: 0o600,
  });
  fs.renameSync(temporary, file);
}

function installHooks(
  harness: HookHarness,
  scope: HookScope,
  projectDir = process.cwd(),
  codexHomeDir?: string,
  homeDir?: string,
  features: ClaudeHookFeatures = {},
  options: {
    keepRunner?: boolean;
    /** The registered binary is the package's: write the stable command. */
    packaged?: boolean;
  } = {},
): InstallResult {
  // An evaluation run never writes the person's real user settings.
  const explicitDir = harness === "codex" ? codexHomeDir : homeDir;
  const refusal = explicitDir ? undefined : evalUserScopeRefusal(harness, scope);
  if (refusal) throw new Error(refusal);
  const file = settingsPath(harness, scope, projectDir, codexHomeDir, homeDir);
  const settings = readSettings(file);
  const before = JSON.stringify(settings.hooks ?? null);
  const kept = options.keepRunner ? existingRunnerTarget(settings, harness) : undefined;
  const hooks =
    settings.hooks &&
    typeof settings.hooks === "object" &&
    !Array.isArray(settings.hooks)
      ? (settings.hooks as JsonObject)
      : {};
  let added = 0;
  let updated = 0;
  const removedEvents: string[] = [];
  const desired = desiredEntries(harness, features, {
    scope,
    homeDir,
    ...(options.packaged ? { packaged: true } : kept ?? {}),
  });
  // A disabled optional event loses its owned hooks; foreign hooks stay,
  // including one that shares an entry with ours.
  for (const optional of ["PreCompact"]) {
    if (optional in desired || !Array.isArray(hooks[optional])) continue;
    const { kept, removed } = stripOwnedHooks(hooks[optional] as unknown[]);
    if (removed === 0) continue;
    removedEvents.push(optional);
    if (kept.length > 0) hooks[optional] = kept;
    else delete hooks[optional];
  }
  for (const [event, wanted] of Object.entries(desired)) {
    const current = Array.isArray(hooks[event])
      ? ([...(hooks[event] as unknown[])] as unknown[])
      : [];
    // UPSERT, don't dedupe: an existing owned entry is replaced with the
    // current definition. Skip-if-present left every 0.14.0 install running
    // the old npx command against the old 8s timeout after upgrading —
    // "Installed 0 hook entries" while nothing changed (2026-07-29).
    // Owned hooks come out hook by hook, so a foreign hook sharing an entry
    // with ours survives the refresh.
    const { kept, removed } = stripOwnedHooks(current);
    const hadOwned = removed > 0;
    for (const entry of wanted) {
      kept.push(entry);
      if (hadOwned) updated += 1;
      else added += 1;
    }
    hooks[event] = kept;
  }
  settings.hooks = hooks;
  const changed = JSON.stringify(hooks) !== before;
  // Rewrite only when the bytes would differ, so a repeated install leaves
  // the file as it was.
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  let current: string | undefined;
  try {
    current = fs.readFileSync(file, "utf8");
  } catch {
    current = undefined;
  }
  if (current !== text) writeSettings(file, settings);
  return { path: file, added, updated, removedEvents, changed };
}

function uninstallHooks(
  harness: HookHarness,
  scope: HookScope,
  projectDir = process.cwd(),
  codexHomeDir?: string,
): { path: string; removed: number } {
  // An evaluation run never rewrites the person's real user settings, to
  // remove entries any more than to add them.
  const refusal = codexHomeDir && harness === "codex" ? undefined : evalUserScopeRefusal(harness, scope);
  if (refusal) throw new Error(refusal);
  const file = settingsPath(harness, scope, projectDir, codexHomeDir);
  if (!fs.existsSync(file)) return { path: file, removed: 0 };
  const settings = readSettings(file);
  const hooks =
    settings.hooks &&
    typeof settings.hooks === "object" &&
    !Array.isArray(settings.hooks)
      ? (settings.hooks as JsonObject)
      : {};
  let removed = 0;
  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) continue;
    const stripped = stripOwnedHooks(value);
    removed += stripped.removed;
    const retainedEntries = stripped.kept;
    if (retainedEntries.length > 0) hooks[event] = retainedEntries;
    else delete hooks[event];
  }
  settings.hooks = hooks;
  writeSettings(file, settings);
  return { path: file, removed };
}

export function installClaudeHooks(
  scope: HookScope,
  projectDir = process.cwd(),
  features: ClaudeHookFeatures = {},
  options: { packaged?: boolean; homeDir?: string } = {},
): InstallResult {
  return installHooks("claude-code", scope, projectDir, undefined, options.homeDir, features, {
    packaged: options.packaged,
  });
}

export function uninstallClaudeHooks(
  scope: HookScope,
  projectDir = process.cwd(),
): { path: string; removed: number } {
  return uninstallHooks("claude-code", scope, projectDir);
}

export function installCodexHooks(
  scope: HookScope,
  projectDir = process.cwd(),
  codexHomeDir?: string,
  options: { packaged?: boolean; promptRecall?: boolean } = {},
): InstallResult {
  return installHooks("codex", scope, projectDir, codexHomeDir, undefined, { promptRecall: options.promptRecall }, {
    packaged: options.packaged,
  });
}

export function uninstallCodexHooks(
  scope: HookScope,
  projectDir = process.cwd(),
  codexHomeDir?: string,
): { path: string; removed: number } {
  return uninstallHooks("codex", scope, projectDir, codexHomeDir);
}

/** What `desktop doctor` reports about one harness's user hook entries. */
export interface HookEntriesReport {
  harness: HookHarness;
  file: string;
  /** MindGraph-owned hooks in the file. */
  owned: number;
  /** `packaged` (the stable command), `runner` (the pinned runner), `mixed`
   * or `other`; null with none. */
  form: "packaged" | "runner" | "mixed" | "other" | null;
  /** Every owned hook is in the form this install writes. */
  canonical: boolean;
  /** Codex only: how many owned hooks `config.toml` records a review for
   * (`trusted_hash`) and marks enabled. The hash itself is not checked. */
  codexReview?: { reviewed: number; enabled: number };
  error?: string;
}

/** Codex's event key in `[hooks.state."<file>:<event>:<i>:<j>"]`. */
function codexEventKey(event: string): string {
  return event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
}

/** Read-only: the owned user-scope hook entries of `harness`. */
export function inspectUserHooks(
  harness: HookHarness,
  env: NodeJS.ProcessEnv,
  expectPackaged: boolean,
): HookEntriesReport {
  const home = env.HOME || os.homedir();
  const codexHome = env.CODEX_HOME || path.join(home, ".codex");
  const file =
    harness === "antigravity"
      ? agyHooksPath("user", undefined, undefined, env)
      : harness === "codex"
        ? path.join(codexHome, "hooks.json")
        : path.join(
            env.CLAUDE_CONFIG_DIR && path.isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : path.join(home, ".claude"),
            "settings.json",
          );
  const report: HookEntriesReport = { harness, file, owned: 0, form: null, canonical: false };
  let settings: JsonObject;
  try {
    settings = readSettings(file);
  } catch (error) {
    return { ...report, error: (error as Error).message };
  }
  const runnerForm = new RegExp(
    `^node ("\\$HOME/\\.mindgraph/bin/mindgraph-hook\\.cjs"|'/[^']*/bin/mindgraph-hook\\.cjs') hook --harness ${harness} --owner mindgraph$`,
  );
  const forms = new Set<string>();
  const positions: string[] = [];
  if (harness === "antigravity") {
    const ownedBlock =
      settings.mindgraph && typeof settings.mindgraph === "object" && !Array.isArray(settings.mindgraph)
        ? (settings.mindgraph as JsonObject)
        : {};
    const recordCmd = (text: string | undefined) => {
      if (!text?.includes(OWNER_MARKER)) return;
      report.owned += 1;
      forms.add(text === packagedHookCommand("antigravity") ? "packaged" : runnerForm.test(text) ? "runner" : "other");
    };
    for (const entries of Object.values(ownedBlock)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        recordCmd(hookCommand(entry));
        const nested = (entry as { hooks?: unknown })?.hooks;
        if (Array.isArray(nested)) {
          for (const h of nested) recordCmd(hookCommand(h));
        }
      }
    }
    if (report.owned) {
      report.form = forms.size > 1 ? "mixed" : ([...forms][0] as HookEntriesReport["form"]);
      report.canonical = report.form === (expectPackaged ? "packaged" : "runner");
    }
    return report;
  }
  const hooks = settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)
    ? (settings.hooks as JsonObject)
    : {};
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    entries.forEach((entry, i) => {
      const inner = (entry as { hooks?: unknown })?.hooks;
      if (!Array.isArray(inner)) return;
      inner.forEach((hook, j) => {
        const text = hookCommand(hook);
        if (!text?.includes(OWNER_MARKER)) return;
        report.owned += 1;
        positions.push(`${file}:${codexEventKey(event)}:${i}:${j}`);
        forms.add(text === packagedHookCommand(harness) ? "packaged" : runnerForm.test(text) ? "runner" : "other");
      });
    });
  }
  if (report.owned) {
    report.form = forms.size > 1 ? "mixed" : ([...forms][0] as HookEntriesReport["form"]);
    report.canonical = report.form === (expectPackaged ? "packaged" : "runner");
  }
  if (harness === "codex" && report.owned) {
    let toml = "";
    try {
      toml = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    } catch {
      // No config: nothing reviewed.
    }
    const review = { reviewed: 0, enabled: 0 };
    for (const key of positions) {
      const header = `[hooks.state.${JSON.stringify(key)}]`;
      const at = toml.indexOf(header);
      if (at < 0) continue;
      const rest = toml.slice(at + header.length);
      const body = rest.slice(0, rest.search(/^\s*\[/m) >= 0 ? rest.search(/^\s*\[/m) : undefined);
      if (/^\s*trusted_hash\s*=/m.test(body)) review.reviewed += 1;
      if (/^\s*enabled\s*=\s*true\b/m.test(body)) review.enabled += 1;
    }
    report.codexReview = review;
  }
  return report;
}
