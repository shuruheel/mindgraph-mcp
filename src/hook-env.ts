import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Persisted connection settings for command hooks.
 *
 * Hooks are spawned by the harness with whatever environment the harness
 * happens to have — which usually does NOT include MINDGRAPH_API_KEY or
 * MINDGRAPH_BASE_URL (those live in the MCP server registration, a different
 * process). Without a persisted fallback, installed hooks silently no-op.
 *
 * The file is USER-level and mode 0600 because the API key is a secret:
 * project-scoped `.claude/settings.json` is commonly committed, so credentials
 * must never be written there. The `hook` command takes the key, base URL and
 * organization from this file only, so a project's settings cannot redirect
 * hook traffic; the agent id may still come from MINDGRAPH_AGENT_ID.
 */
export type CuratorMode = "off" | "shadow" | "live";

export interface HookEnv {
  baseUrl?: string;
  apiKey?: string;
  /** Per-member agent identity — two teammates defaulting to the same
   * agent_id become ONE logical agent to leases and resume selection. */
  agentId?: string;
  /** Org pinned at install time. Hooks run with the harness's environment,
   * which usually lacks MINDGRAPH_ORG_ID even when the MCP registration has
   * it — on a multi-org key the hooks would otherwise open Sessions and claim
   * leases in the key's default org while the MCP tools write to the pinned
   * one. */
  orgId?: string;
  /** Claude UserPromptSubmit recall: true only after an explicit
   * `--prompt-recall` (default off). Persisted as `promptRecallOptIn`. The
   * older `promptRecall` key is deliberately not read: installs before the
   * default flipped wrote `promptRecall: true` whether or not the user chose
   * it, so it records the old default, not a choice. */
  promptRecall?: boolean;
  /** Separate opt-in. A Claude choice never enables a Codex prompt read. */
  codexPromptRecall?: boolean;
  /** Claude PreCompact/SessionEnd transcript capture (default off). */
  capture?: boolean;
  /** Per-turn session curator hook mode (default off; shadow-first via --curator). */
  curatorMode?: CuratorMode;
  /** Optional override for live session write-rate ceiling (e.g. 1.1 for v4 100/100 curator). */
  curatorTargetWriteRate?: number;
  /** Optional opt-in to record 0600 per-turn curator receipts in live mode too. */
  curatorReceipts?: boolean;
}

/**
 * Stable per-user agent identity, shared by BOTH harness adapters.
 *
 * The old default was the harness name, which made (a) every Claude Code
 * session on every machine one logical agent, and (b) cross-harness handoff
 * impossible: a task leased under agent "codex" failed the own-prior-work
 * gate under agent "claude-code", so the headline promise — resume your work
 * in the other harness — could never bind. Deriving the default from
 * user@host gives each person/machine one identity that both harnesses
 * share. MINDGRAPH_AGENT_ID still overrides for cross-device continuity or
 * per-teammate identities.
 */
export function stableAgentId(): string {
  let user = "user";
  try {
    user = os.userInfo().username || "user";
  } catch {
    // Some containers have no passwd entry for the current uid.
  }
  const digest = crypto
    .createHash("sha256")
    .update(`${user}@${os.hostname()}`)
    .digest("hex")
    .slice(0, 12);
  return `u-${digest}`;
}

/**
 * Where MindGraph keeps `hooks.json` (connection settings and the consent
 * store).
 *
 * The account's home directory comes from the password database, not from
 * `$HOME`: an environment that redirects `$HOME` must not be able to point the
 * hooks at a store it wrote. `MINDGRAPH_HOME` names the directory that holds
 * `hooks.json`, but only outside every git work tree, so a repository can
 * never supply its own store. A refused override never falls back to the
 * account's home directory: `resolveMindgraphHome` throws
 * `MindgraphHomeRefusedError` instead. An accepted override also holds the
 * hook runner (`bin/`) and the runtime directory (`runtime/`); see
 * `mindgraphDataDir`.
 */
export interface ConfigDir {
  dir: string;
  source: "passwd" | "override" | "home";
  /** Set only when there is no account entry and `$HOME` is inside a git
   * work tree: the directory is used, but not trusted for consent. */
  refused?: string;
}

/** The code of `MindgraphHomeRefusedError`. */
export const HOME_REFUSED = "home_refused";
/** The CLI's exit status for a refused home: EX_CONFIG from sysexits.h. */
export const HOME_REFUSED_EXIT_CODE = 78;

/**
 * `MINDGRAPH_HOME` is set but cannot be used (it is empty, it is not
 * absolute, or it is inside a git work tree), or `MINDGRAPH_REQUIRE_HOME=1`
 * is set without one.
 * Every reader and writer of MindGraph's files throws this before touching a
 * file, instead of falling back to the account's own `~/.mindgraph`: a
 * scratch or test home must never reach the real store. The CLI prints the
 * message and exits with `HOME_REFUSED_EXIT_CODE`.
 */
export class MindgraphHomeRefusedError extends Error {
  readonly code = HOME_REFUSED;
  readonly exitCode = HOME_REFUSED_EXIT_CODE;
  /** The cause alone, without the remedy. */
  readonly reason: string;
  constructor(reason: string) {
    super(
      `${HOME_REFUSED}: ${reason}, so MindGraph stopped without reading or writing any of its files. ` +
        "Unset MINDGRAPH_HOME, or set it to an absolute path outside every git work tree.",
    );
    this.name = "MindgraphHomeRefusedError";
    this.reason = reason;
  }
}

/** Every directory MindGraph reads and writes, from one resolution. */
export interface MindgraphHome {
  /** `hooks.json`, `device-auth.json`, `device.json`, the consent store and
   * the other settings files. */
  configDir: string;
  /** The pinned hook runner (`bin/`) and, by default, `runtime/`. */
  dataDir: string;
  /** `MINDGRAPH_RUNTIME_DIR` when set, else `runtime/` in `dataDir`. */
  runtimeDir: string;
  source: ConfigDir["source"];
  /** See `ConfigDir.refused`. */
  refused?: string;
}

/** The home directory from the password database, or undefined without one. */
export function passwdHome(): string | undefined {
  try {
    return os.userInfo().homedir || undefined;
  } catch {
    return undefined;
  }
}

/** `$HOME` (as `os.homedir()` reads it) is the account's home from the
 * password database, by real path. False when either is missing. */
export function homeIsAccountHome(home: string = os.homedir()): boolean {
  const account = passwdHome();
  if (!account || !home) return false;
  try {
    return fs.realpathSync.native(home) === fs.realpathSync.native(account);
  } catch {
    return false;
  }
}

/** `candidate` marks a git work tree: a `.git` directory holding `HEAD`, or a
 * `.git` file whose first line starts with `gitdir:` (a linked worktree or
 * a submodule). An empty `.git` directory, which some sandboxes create for a
 * moment, is not one. A `.git` that cannot be checked (a permission error,
 * say) counts as one, so the check fails closed: only a missing path is not
 * a marker. */
function isGitMarker(candidate: string): boolean {
  const absent = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  };
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch (error) {
    return !absent(error);
  }
  if (stat.isDirectory()) {
    try {
      fs.statSync(path.join(candidate, "HEAD"));
      return true;
    } catch (error) {
      return !absent(error);
    }
  }
  if (!stat.isFile()) return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(candidate, "r");
    const head = Buffer.alloc(256);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, read).toString("utf8").split(/\r?\n/, 1)[0].startsWith("gitdir:");
  } catch (error) {
    return !absent(error);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The nearest directory at or above `target` that is a git work tree (see
 * `isGitMarker`). */
export function gitWorkTreeAbove(target: string): string | undefined {
  let current = path.resolve(target);
  // Resolve the nearest existing ancestor, so a store directory that does not
  // exist yet is judged by where it would be created.
  for (;;) {
    try {
      current = fs.realpathSync.native(current);
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
  for (;;) {
    if (isGitMarker(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

type Resolution = MindgraphHome | { refusedHome: string };

/** One resolution per process and environment value: a long-running server
 * keeps the home it started with, even if a `.git` appears above it later.
 * This is safe only because a refusal throws instead of falling back. */
const resolutions = new Map<string, Resolution>();

function resolveUncached(
  override: string | undefined,
  env: NodeJS.ProcessEnv,
  account: string | undefined,
  home: string,
): Resolution {
  if (override !== undefined) {
    // `MINDGRAPH_HOME="$dir"` with `$dir` unassigned or misspelled: still a
    // scratch run, so it must not reach the account's store.
    if (override === "") return { refusedHome: "MINDGRAPH_HOME is set but empty" };
    if (!path.isAbsolute(override)) {
      return { refusedHome: `MINDGRAPH_HOME (${override}) is not an absolute path` };
    }
    const tree = gitWorkTreeAbove(override);
    if (tree) {
      return { refusedHome: `MINDGRAPH_HOME (${override}) is inside a git work tree (${tree})` };
    }
    const dir = path.normalize(override);
    return {
      configDir: dir,
      dataDir: dir,
      runtimeDir: env.MINDGRAPH_RUNTIME_DIR || path.join(dir, "runtime"),
      source: "override",
    };
  }
  if (env.MINDGRAPH_REQUIRE_HOME === "1") {
    return { refusedHome: "MINDGRAPH_REQUIRE_HOME=1 is set, but MINDGRAPH_HOME is not" };
  }
  // Without an override, the runner and runtime state stay under $HOME (the
  // portable "$HOME/.mindgraph/bin" entries name that runner), while the
  // settings come from the account's home directory.
  const dataDir = path.join(home, ".mindgraph");
  const runtimeDir = env.MINDGRAPH_RUNTIME_DIR || path.join(dataDir, "runtime");
  if (account) {
    return { configDir: path.join(account, ".mindgraph"), dataDir, runtimeDir, source: "passwd" };
  }
  const tree = gitWorkTreeAbove(home);
  return {
    configDir: dataDir,
    dataDir,
    runtimeDir,
    source: "home",
    ...(tree
      ? { refused: `the home directory (${home}) is inside a git work tree (${tree}) and has no account entry` }
      : {}),
  };
}

/**
 * Resolve every MindGraph directory at once, failing closed: a set but
 * refused `MINDGRAPH_HOME`, or `MINDGRAPH_REQUIRE_HOME=1` without an
 * accepted one, throws `MindgraphHomeRefusedError`. Every reader and writer
 * goes through this (directly or through `mindgraphConfigDir`,
 * `mindgraphDataDir`, `mindgraphRuntimeDir` and `hookEnvPath`), so no
 * operation can read from one home and write to another.
 */
export function resolveMindgraphHome(env: NodeJS.ProcessEnv = process.env): MindgraphHome {
  const override = env.MINDGRAPH_HOME;
  const account = passwdHome();
  const home = os.homedir();
  const key = JSON.stringify([
    override ?? null,
    env.MINDGRAPH_RUNTIME_DIR || null,
    env.MINDGRAPH_REQUIRE_HOME === "1",
    account ?? null,
    home,
  ]);
  let resolved = resolutions.get(key);
  if (!resolved) {
    resolved = resolveUncached(override, env, account, home);
    resolutions.set(key, resolved);
  }
  if ("refusedHome" in resolved) throw new MindgraphHomeRefusedError(resolved.refusedHome);
  return { ...resolved };
}

/** The refusal `resolveMindgraphHome` would throw for `env`, or undefined
 * when the home is usable. */
export function mindgraphHomeRefusal(
  env: NodeJS.ProcessEnv = process.env,
): MindgraphHomeRefusedError | undefined {
  try {
    resolveMindgraphHome(env);
    return undefined;
  } catch (error) {
    if (error instanceof MindgraphHomeRefusedError) return error;
    throw error;
  }
}

export function mindgraphConfigDir(
  env: NodeJS.ProcessEnv = process.env,
): ConfigDir {
  const home = resolveMindgraphHome(env);
  return {
    dir: home.configDir,
    source: home.source,
    ...(home.refused ? { refused: home.refused } : {}),
  };
}

/**
 * The directory that holds the pinned hook runner (`bin/`) and the runtime
 * directory (`runtime/`). An explicit `homeDir` (tests, installers given a
 * home) means `<homeDir>/.mindgraph`. Otherwise an accepted `MINDGRAPH_HOME`
 * is used, so one override moves `hooks.json`, the runner and the runtime
 * state together; without one, `~/.mindgraph` under `os.homedir()` as
 * before. A refused override throws, as it does for `hooks.json`.
 */
export function mindgraphDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  if (homeDir) return path.join(homeDir, ".mindgraph");
  return resolveMindgraphHome(env).dataDir;
}

/** The runtime directory hooks, the call ledger and `status` use:
 * `MINDGRAPH_RUNTIME_DIR` when set, else `runtime/` in `mindgraphDataDir`.
 * A refused home throws even when `MINDGRAPH_RUNTIME_DIR` is set. */
export function mindgraphRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolveMindgraphHome(env).runtimeDir;
}

export function hookEnvPath(dir?: string, env?: NodeJS.ProcessEnv): string {
  return path.join(dir || mindgraphConfigDir(env).dir, "hooks.json");
}

/** Keys that are removed from `hooks.json` on every write. `promptRecall` is
 * the old default-on flag: it records the old default, not a choice. */
export const RETIRED_KEYS = ["promptRecall"] as const;

function parseCuratorMode(value: unknown): CuratorMode | undefined {
  return value === "off" || value === "shadow" || value === "live" ? value : undefined;
}

function hookEnvFromRecord(parsed: Record<string, unknown>): HookEnv {
  return {
    baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl : undefined,
    apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : undefined,
    agentId: typeof parsed.agentId === "string" ? parsed.agentId : undefined,
    orgId: typeof parsed.orgId === "string" ? parsed.orgId : undefined,
    promptRecall:
      typeof parsed.promptRecallOptIn === "boolean"
        ? parsed.promptRecallOptIn
        : undefined,
    codexPromptRecall:
      typeof parsed.codexPromptRecall === "boolean" ? parsed.codexPromptRecall : undefined,
    capture: typeof parsed.capture === "boolean" ? parsed.capture : undefined,
    curatorMode: parseCuratorMode(parsed.curatorMode),
    curatorTargetWriteRate:
      typeof parsed.curatorTargetWriteRate === "number" &&
      Number.isFinite(parsed.curatorTargetWriteRate) &&
      parsed.curatorTargetWriteRate > 0
        ? parsed.curatorTargetWriteRate
        : undefined,
    curatorReceipts:
      typeof parsed.curatorReceipts === "boolean" ? parsed.curatorReceipts : undefined,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadHookEnv(dir?: string): HookEnv {
  // Resolved outside the try: a refused home throws, never reads as empty.
  const file = hookEnvPath(dir);
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return hookEnvFromRecord(parsed);
  } catch {
    return {};
  }
}

/** The hook features that actually run, from the stored choices. The hook
 * command and the consent card both use this, so the card never describes a
 * feature the hooks do not run. */
export function resolvedHookFeatures(stored: HookEnv, harness: "claude-code" | "codex" = "claude-code"): {
  promptRecall: boolean;
  capture: boolean;
  curatorMode: CuratorMode;
} {
  if (harness === "codex") {
    return { promptRecall: stored.codexPromptRecall === true, capture: false, curatorMode: "off" };
  }
  return {
    promptRecall: stored.promptRecall === true,
    capture: stored.capture === true,
    curatorMode: stored.curatorMode ?? "off",
  };
}

/** `hooks.json` exists but is not a JSON object, so it is never replaced. The
 * CLI prints the message and exits 1 instead of showing a stack trace. */
export class HookConfigError extends Error {
  constructor(file: string) {
    super(
      `${file} is not valid JSON, so it was left unchanged. Fix or remove it, then run this again.`,
    );
    this.name = "HookConfigError";
  }
}

/** Throws `HookConfigError` when `hooks.json` exists but is not a JSON
 * object. Commands that write it call this first, so they stop before
 * changing anything else. */
export function assertHookConfigReadable(
  target: { dir?: string; env?: NodeJS.ProcessEnv } = {},
): void {
  const file = hookEnvPath(target.dir, target.env);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!isRecord(parsed)) throw new HookConfigError(file);
}

/**
 * Read-modify-write of `hooks.json`, keeping every key the caller does not
 * touch (the consent store among them). The file is replaced atomically: a
 * fresh temporary file (mode 0600) is written, synced and renamed over the
 * old one, so a reader never sees a torn file. Concurrent writers: the last
 * rename wins; there is no lock. A file that exists but is not a JSON object
 * is never replaced.
 */
export function updateHookConfig(
  mutate: (raw: Record<string, unknown>) => void,
  target: { dir?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const file = hookEnvPath(target.dir, target.env);
  const dir = path.dirname(file);
  // A symlinked hooks.json (a dotfile manager's) is written through, as a
  // plain write always did: the new file replaces the link's target, and the
  // link stays.
  let writeTo = file;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) writeTo = fs.realpathSync.native(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let raw: Record<string, unknown> = {};
  let text: string | undefined;
  try {
    text = fs.readFileSync(writeTo, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (text !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (!isRecord(parsed)) throw new HookConfigError(file);
    raw = parsed;
  }
  for (const key of RETIRED_KEYS) delete raw[key];
  mutate(raw);

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The consent store is refused in a group- or world-writable directory, and
  // mkdir leaves an existing one (made under umask 002) as it was.
  if (process.platform !== "win32") {
    const stat = fs.statSync(dir);
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if ((stat.mode & 0o022) !== 0 && stat.uid === uid) {
      fs.chmodSync(dir, stat.mode & 0o7755);
    }
  }
  const temporary = `${writeTo}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeSync(fd, `${JSON.stringify(raw, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, writeTo);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  fs.chmodSync(writeTo, 0o600);
  try {
    const dirFd = fs.openSync(path.dirname(writeTo), "r");
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Directory fsync is best effort (unsupported on some platforms).
  }
  return file;
}

export function saveHookEnv(
  env: Omit<HookEnv, "orgId"> & {
    /** undefined = keep the stored pin; null = CLEAR it. Without an explicit
     * clear, a stale org pin survived every reinstall and silently routed
     * hook writes to the wrong tenant forever. */
    orgId?: string | null;
  },
  dir?: string,
): string {
  return updateHookConfig(
    (raw) => {
      const existing = hookEnvFromRecord(raw);
      const merged: HookEnv = {
        baseUrl: env.baseUrl ?? existing.baseUrl,
        apiKey: env.apiKey ?? existing.apiKey,
        agentId: env.agentId ?? existing.agentId,
        orgId: env.orgId === null ? undefined : (env.orgId ?? existing.orgId),
        promptRecall: env.promptRecall ?? existing.promptRecall,
        codexPromptRecall: env.codexPromptRecall ?? existing.codexPromptRecall,
        capture: env.capture ?? existing.capture,
        curatorMode: env.curatorMode ?? existing.curatorMode,
        curatorTargetWriteRate: existing.curatorTargetWriteRate,
        curatorReceipts: existing.curatorReceipts,
      };
      // The opt-in is written under its own key; the legacy `promptRecall` key
      // is dropped on every write (RETIRED_KEYS). Every other key, the consent
      // store included, is kept as it is.
      const { promptRecall, ...stored } = merged;
      const record: Record<string, unknown> = {
        ...stored,
        promptRecallOptIn: promptRecall,
      };
      for (const [key, value] of Object.entries(record)) {
        if (value === undefined) delete raw[key];
        else raw[key] = value;
      }
    },
    { dir },
  );
}
