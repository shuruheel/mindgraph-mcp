import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { evalAppConfigRefusal, evalMode, evalUserScopeRefusal } from "./eval-guard.js";
import { mindgraphRuntimeDir } from "./hook-env.js";
import { PACKAGE_VERSION, PACKAGED_BUILD_INFO, PACKAGED_MANIFEST, parseVersion, versionOlder } from "./build-info.js";

/**
 * Where each coding app registers MindGraph's desktop server, and how setup
 * and `desktop reconcile` move those registrations to this install safely:
 * every entry is read structurally, the old one is backed up before any
 * change, a failed add puts the old one back, and an entry MindGraph did not
 * write is reported, never replaced.
 */

export type SupportedCodingAgent = "claude" | "codex" | "agy" | "opencode";

export const REGISTRATION_NAME = "mindgraph-desktop";
export const PACKAGED_MINDGRAPH_BIN = "/usr/bin/mindgraph-mcp";

export const APP_HARNESS: Record<SupportedCodingAgent, string> = {
  claude: "claude-code",
  codex: "codex",
  agy: "antigravity",
  opencode: "opencode",
};

export const APP_LABEL: Record<SupportedCodingAgent, string> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  opencode: "OpenCode",
};

const ALL_APPS: SupportedCodingAgent[] = ["claude", "codex", "agy", "opencode"];

export interface AgentCommand {
  command: string;
  args: string[];
}

export interface AgentCommandOptions {
  /** The packaged binary; tests point it at a fake. */
  packagedBin?: string;
  /** The packaged manifest whose `version` the packaged binary runs. */
  packagedManifest?: string;
  /** This process's version; defaults to the build's. */
  runningVersion?: string;
  execPath?: string;
  cliPath?: string;
  /** `desktop setup --dev-command <absolute cli.js>`: register a development
   * build. Only an interactive setup passes it. */
  devCommand?: string;
}

/** The installed package is older than the MindGraph doing the registering. */
export class UpdatePackageFirstError extends Error {
  constructor(packaged: string | undefined, running: string) {
    super(
      `The installed MindGraph package (${packaged ? `v${packaged}` : "unknown version"}) is older than this MindGraph (v${running}). ` +
        "Update the MindGraph package first.",
    );
    this.name = "UpdatePackageFirstError";
  }
}

/** The version the packaged binary runs; undefined when not readable. */
export function packagedVersion(manifest: string = PACKAGED_MANIFEST): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifest, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parseVersion(parsed.version) ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The command + args registered for the `mindgraph-desktop` MCP server.
 *
 * - An evaluation run registers this process's own build (its trial).
 * - `devCommand` (interactive `desktop setup --dev-command` only) registers
 *   that development build.
 * - The packaged `/usr/bin/mindgraph-mcp`, when its version is not older than
 *   this one. An older package is refused: "Update the MindGraph package first."
 * - With no package: `npx -y mindgraph-mcp@<this exact version>`.
 *
 * It never registers a path in the npm cache, a git checkout or a versioned
 * node directory, so a rebuild, a branch switch or a pruned node install
 * cannot change or break the apps.
 */
export function desktopAgentCommand(
  harness: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: AgentCommandOptions = {},
): AgentCommand {
  const execPath = opts.execPath ?? process.execPath;
  if (evalMode(env)) {
    return { command: execPath, args: [opts.cliPath ?? path.resolve(process.argv[1]), "desktop-agent", harness] };
  }
  if (opts.devCommand) {
    return { command: execPath, args: [opts.devCommand, "desktop-agent", harness] };
  }
  const running = opts.runningVersion ?? PACKAGE_VERSION;
  const packagedBin = opts.packagedBin ?? PACKAGED_MINDGRAPH_BIN;
  if (isExecutable(packagedBin)) {
    const packaged = packagedVersion(opts.packagedManifest ?? PACKAGED_MANIFEST);
    if (!packaged || versionOlder(packaged, running)) throw new UpdatePackageFirstError(packaged, running);
    return { command: packagedBin, args: ["desktop-agent", harness] };
  }
  return { command: "npx", args: ["-y", `mindgraph-mcp@${running}`, "desktop-agent", harness] };
}

/** The arguments before `desktop-agent`: how to run another command with the
 * registered binary (`<command> <prefix> install-hooks …`). */
export function commandPrefix(command: AgentCommand): string[] {
  const at = command.args.indexOf("desktop-agent");
  return at < 0 ? [] : command.args.slice(0, at);
}

export type RegistrationForm =
  | "packaged"
  | "bin"
  | "npx-exact"
  | "npx-floating"
  | "node-cli"
  | "node-packaged";

function isNode(command: string): boolean {
  return /^node(?:js)?(?:\d+)?(?:\.exe)?$/.test(path.basename(command));
}

/** Which MindGraph-written form an entry has; undefined for an entry
 * MindGraph did not write. */
export function registrationForm(command: string | undefined, args: unknown, harness: string): RegistrationForm | undefined {
  if (!command || !Array.isArray(args) || !args.every(a => typeof a === "string")) return undefined;
  const tail = (n: number) => args.length === n + 2 && args[n] === "desktop-agent" && args[n + 1] === harness;
  if (tail(0)) {
    if (command === PACKAGED_MINDGRAPH_BIN) return "packaged";
    if (path.basename(command) === "mindgraph-mcp") return "bin";
    return undefined;
  }
  if (path.basename(command) === "npx" && tail(2) && args[0] === "-y" && /^mindgraph-mcp@\S+$/.test(args[1])) {
    return parseVersion(args[1].slice("mindgraph-mcp@".length)) && /^mindgraph-mcp@\d+\.\d+\.\d+$/.test(args[1]) ? "npx-exact" : "npx-floating";
  }
  if (tail(1)) {
    if (path.basename(args[0]) === "cli.js") return "node-cli";
    if (isNode(command) && args[0] === PACKAGED_MINDGRAPH_BIN) return "node-packaged";
  }
  return undefined;
}

/**
 * True when an existing `mindgraph-desktop` registration was written by an
 * older MindGraph and should move to this install: a Node binary with a
 * `cli.js` path, or a Node binary with `/usr/bin/mindgraph-mcp` (the form
 * OpenCode holds after a setup run under a versioned node).
 */
export function isLegacyDesktopAgentRegistration(entryCommand: string | undefined, entryArgs: unknown, harness: string): boolean {
  const form = registrationForm(entryCommand, entryArgs, harness);
  return form === "node-cli" || form === "node-packaged";
}

/** MindGraph wrote this entry (any version, any form). */
export function isMindgraphRegistration(entryCommand: string | undefined, entryArgs: unknown, harness: string): boolean {
  return registrationForm(entryCommand, entryArgs, harness) !== undefined;
}

export interface RegistrationIssue {
  level: "error" | "warning";
  text: string;
}

function insideGitCheckout(file: string): boolean {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function versionedNodePath(file: string): boolean {
  return /\/(?:installs|versions)\/node\/|\/\.nvm\/|\/\.volta\/|\/fnm\/|\/node-v\d+\.\d+\.\d+/.test(file);
}

/** What `desktop doctor` reports about a registration's command. */
export function registrationIssues(entry: AgentCommand, harness: string): RegistrationIssue[] {
  const issues: RegistrationIssue[] = [];
  const paths = [entry.command, ...entry.args.filter(arg => path.isAbsolute(arg))];
  if (paths.some(p => p.includes("/_npx/"))) issues.push({ level: "error", text: "runs MindGraph from the npm cache, which npm may replace or remove" });
  if (paths.some(p => path.isAbsolute(p) && insideGitCheckout(p))) issues.push({ level: "error", text: "runs MindGraph from a git checkout, so a rebuild or branch switch changes it" });
  if (paths.some(versionedNodePath)) issues.push({ level: "error", text: "runs a versioned node install, which an upgrade or prune removes" });
  const form = registrationForm(entry.command, entry.args, harness);
  if (form === "npx-exact") issues.push({ level: "warning", text: "starts MindGraph with npx, which needs npm at every start; install the MindGraph package" });
  if (form === "npx-floating") issues.push({ level: "error", text: "starts whatever npm's latest MindGraph is, not a fixed version" });
  return issues;
}

/** The build id the registered command runs, when it can be read locally. */
export function registrationBuild(entry: AgentCommand): string | undefined {
  const readBuild = (file: string): string | undefined => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { build?: unknown };
      return typeof parsed.build === "string" ? parsed.build : undefined;
    } catch {
      return undefined;
    }
  };
  const script = entry.args.find(arg => path.basename(arg) === "cli.js" || arg === PACKAGED_MINDGRAPH_BIN);
  const target = script ?? entry.command;
  if (target === PACKAGED_MINDGRAPH_BIN || path.basename(target) === "mindgraph-mcp") {
    if (target === PACKAGED_MINDGRAPH_BIN) return readBuild(PACKAGED_BUILD_INFO);
    try {
      return readBuild(path.join(path.dirname(fs.realpathSync(target)), "build-info.json"));
    } catch {
      return undefined;
    }
  }
  if (path.basename(target) === "cli.js") return readBuild(path.join(path.dirname(target), "build-info.json"));
  const npx = entry.args.find(arg => /^mindgraph-mcp@\d+\.\d+\.\d+$/.test(arg));
  return npx ? `${npx.slice("mindgraph-mcp@".length)} (npm)` : undefined;
}

/** The MindGraph version an entry runs, when it can be read locally: the
 * packaged manifest, the build-info.json next to the target, or the exact
 * npx version. */
export function registeredVersion(entry: AgentCommand, opts: AgentCommandOptions = {}): string | undefined {
  const packagedBin = opts.packagedBin ?? PACKAGED_MINDGRAPH_BIN;
  if (entry.command === packagedBin || entry.args.includes(packagedBin)) return packagedVersion(opts.packagedManifest ?? PACKAGED_MANIFEST);
  const build = registrationBuild(entry);
  return build && parseVersion(build) ? build.split(/[+\s]/)[0] : undefined;
}

function onPath(command: string, env: NodeJS.ProcessEnv): boolean {
  return (env.PATH ?? "").split(path.delimiter).some(dir => dir && fs.existsSync(path.join(dir, command)));
}

/** The registered command (and its script, when one is named) exists. */
export function registrationTargetExists(entry: AgentCommand, env: NodeJS.ProcessEnv): boolean {
  const exists = (file: string) => (path.isAbsolute(file) ? fs.existsSync(file) : onPath(file, env));
  const script = entry.args.find(arg => path.isAbsolute(arg));
  return exists(entry.command) && (!script || fs.existsSync(script));
}

// ---------------------------------------------------------------- JSON files

export function readJsonObject(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {};
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON object in ${file}.`);
  }
  return parsed as Record<string, unknown>;
}

export function writeJsonAtomic(file: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode });
  fs.renameSync(temp, file);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The keys of `raw` beyond `known` that hold a setting: empty objects,
 * empty lists, false and null are what the apps write by default. */
function customSettings(raw: Record<string, unknown>, known: string[]): string[] {
  return Object.keys(raw).filter((key) => {
    if (known.includes(key)) return false;
    const value = raw[key];
    if (value === null || value === undefined || value === false) return false;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === "object") return Object.keys(value as object).length > 0;
    return true;
  });
}

export function agyMcpConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.GEMINI_CONFIG_DIR || path.join(env.HOME || os.homedir(), ".gemini", "config");
  return path.join(base, "mcp_config.json");
}

export function opencodeConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const base =
    env.OPENCODE_CONFIG_DIR ||
    path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config"), "opencode");
  return path.join(base, "opencode.json");
}

/** Claude Code's user configuration: `$CLAUDE_CONFIG_DIR/.claude.json`, or
 * `~/.claude.json` when `CLAUDE_CONFIG_DIR` is unset. */
export function claudeConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR
    ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json")
    : path.join(env.HOME || os.homedir(), ".claude.json");
}

export function discoverOmarchyAccountHomes(
  agent: "claude" | "codex",
  env: NodeJS.ProcessEnv = process.env,
  runner: typeof spawnSync = spawnSync,
): string[] {
  const homeVariable = agent === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  if (env[homeVariable]) return [env[homeVariable]!];
  if (evalMode(env)) return [];

  const homes = new Set<string>();
  // Omarchy's account registry prints tab-separated rows:
  // `<id>\t<home>\t<active>` (4.5) or `<id>\t<home>\t<active>\t<primary>` (quattro).
  const stateHomes = runner("omarchy-agent-account-state", ["homes", agent], { env, encoding: "utf8", timeout: 5000 });
  let foundViaState = false;
  if (stateHomes.status === 0 && typeof stateHomes.stdout === "string") {
    for (const rawLine of stateHomes.stdout.split(/\r?\n/)) {
      if (!rawLine.trim()) continue;
      const cols = rawLine.split("\t");
      const home = (cols.length >= 2 ? cols[1] : cols[0]).trim();
      if (home) {
        homes.add(home);
        foundViaState = true;
      }
    }
  }

  const active = runner("omarchy-agent-account-home", [agent], { env, encoding: "utf8", timeout: 5000 });
  if (active.status === 0 && typeof active.stdout === "string" && active.stdout.trim()) {
    homes.add(active.stdout.trim());
  }

  if (!foundViaState) {
    const listed = runner("omarchy", ["agent", "account", "list", agent], { env, encoding: "utf8", timeout: 5000 });
    if (listed.status === 0 && typeof listed.stdout === "string") {
      for (const rawLine of listed.stdout.split(/\r?\n/)) {
        const cleaned = rawLine.replace(/^\s*[*•-]\s*/, "").trim();
        if (!cleaned) continue;
        const account = cleaned.split(/\s+/)[0];
        if (!account || !/^[A-Za-z0-9_.-]+$/.test(account)) continue;
        const resolved = runner("omarchy-agent-account-home", [agent, account], {
          env,
          encoding: "utf8",
          timeout: 5000,
        });
        if (resolved.status === 0 && typeof resolved.stdout === "string" && resolved.stdout.trim()) {
          homes.add(resolved.stdout.trim());
        }
      }
    }
  }
  return [...homes];
}

// ------------------------------------------------------------------- backups

/** One registration as backed up and restored: command, args and scope only. */
export interface RegistrationEntry {
  command: string;
  args: string[];
  scope?: string;
  enabled?: boolean;
  /** Settings beyond the command that the app's `mcp add` cannot carry
   * (environment, timeouts, tool filters). Read only; never backed up. */
  custom?: string[];
}

export interface BackupEntry extends RegistrationEntry {
  app: SupportedCodingAgent;
  /** The account's configuration directory (`CLAUDE_CONFIG_DIR`,
   * `CODEX_HOME`, OpenCode's directory); absent for the default one. */
  configDir?: string;
}

function stamp(now = new Date()): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

/** Owner-only file in MindGraph's runtime directory. */
function writeRuntimeRecord(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeJsonAtomic(file, data, 0o600);
}

/** `~/.mindgraph/runtime/registration-backup-<ts>.json`, written (0600)
 * before each change, with every entry this run replaced so far. */
export class RegistrationBackup {
  readonly file: string;
  private readonly entries: BackupEntry[] = [];

  constructor(env: NodeJS.ProcessEnv = process.env, now = new Date()) {
    this.file = path.join(mindgraphRuntimeDir(env), `registration-backup-${stamp(now)}.json`);
  }

  get used(): boolean {
    return this.entries.length > 0;
  }

  record(entry: BackupEntry): void {
    this.entries.push({
      app: entry.app,
      ...(entry.configDir ? { configDir: entry.configDir } : {}),
      command: entry.command,
      args: [...entry.args],
      ...(entry.scope ? { scope: entry.scope } : {}),
      ...(entry.enabled === false ? { enabled: false } : {}),
    });
    writeRuntimeRecord(this.file, { v: 1, createdAt: new Date().toISOString(), entries: this.entries });
  }
}

export function readRegistrationBackup(file: string): BackupEntry[] {
  const parsed = record(JSON.parse(fs.readFileSync(file, "utf8")));
  if (parsed.v !== 1 || !Array.isArray(parsed.entries)) throw new Error(`${file} is not a MindGraph registration backup.`);
  return parsed.entries.map((raw) => {
    const entry = record(raw);
    const app = entry.app as SupportedCodingAgent;
    if (!ALL_APPS.includes(app) || typeof entry.command !== "string" || !Array.isArray(entry.args) ||
        !entry.args.every(a => typeof a === "string") ||
        (entry.configDir !== undefined && typeof entry.configDir !== "string") ||
        (entry.scope !== undefined && typeof entry.scope !== "string")) {
      throw new Error(`${file} holds an entry that is not a registration.`);
    }
    return {
      app,
      ...(entry.configDir ? { configDir: entry.configDir as string } : {}),
      command: entry.command,
      args: entry.args as string[],
      ...(entry.scope ? { scope: entry.scope as string } : {}),
      ...(entry.enabled === false ? { enabled: false } : {}),
    };
  });
}

// ------------------------------------------------------------------- targets

type ReadResult =
  | { state: "absent" }
  | { state: "present"; entry: RegistrationEntry }
  | { state: "error"; message: string };

/** One place an app keeps MindGraph's registration. */
export interface RegistrationTarget {
  app: SupportedCodingAgent;
  /** Where, for messages and backups. */
  where: string;
  configDir?: string;
  env: NodeJS.ProcessEnv;
  read(): ReadResult;
  /** Undefined on success, else what went wrong. */
  remove(entry: RegistrationEntry): string | undefined;
  add(entry: RegistrationEntry): string | undefined;
  /** Replace in place (file-backed apps); remove + add otherwise. */
  replace?(entry: RegistrationEntry): string | undefined;
}

function spawnText(command: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd: string }) {
  return spawnSync(command, args, { ...options, encoding: "utf8", timeout: 30000 });
}

function failure(result: ReturnType<typeof spawnText>, what: string): string | undefined {
  if (result.status === 0) return undefined;
  const detail = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim().split(/\r?\n/)[0];
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return `${what} failed: the command is not installed`;
  return `${what} failed${result.status === null ? "" : ` (exit ${result.status})`}${detail ? `: ${detail}` : ""}`;
}

function claudeTarget(env: NodeJS.ProcessEnv, cwd: string, configDir?: string): RegistrationTarget {
  const file = claudeConfigFile(env);
  const options = { env, cwd };
  return {
    app: "claude",
    where: file,
    configDir,
    env,
    read() {
      let config: Record<string, unknown>;
      try {
        config = readJsonObject(file);
      } catch (error) {
        return { state: "error", message: `Could not read ${file}: ${(error as Error).message}` };
      }
      const user = record(config.mcpServers)[REGISTRATION_NAME];
      const local = record(record(record(config.projects)[cwd]).mcpServers)[REGISTRATION_NAME];
      const found = user !== undefined ? { raw: record(user), scope: "user" } : local !== undefined ? { raw: record(local), scope: "local" } : undefined;
      if (!found) return { state: "absent" };
      const args = Array.isArray(found.raw.args) ? found.raw.args.filter((a): a is string => typeof a === "string") : [];
      const custom = customSettings(found.raw, ["type", "command", "args"]);
      return {
        state: "present",
        entry: { command: typeof found.raw.command === "string" ? found.raw.command : "", args, scope: found.scope, ...(custom.length ? { custom } : {}) },
      };
    },
    remove(entry) {
      return failure(spawnText("claude", ["mcp", "remove", "--scope", entry.scope ?? "user", REGISTRATION_NAME], options), "claude mcp remove");
    },
    add(entry) {
      return failure(
        spawnText("claude", ["mcp", "add", "--scope", entry.scope ?? "user", REGISTRATION_NAME, "--", entry.command, ...entry.args], options),
        "claude mcp add",
      );
    },
  };
}

function codexTarget(env: NodeJS.ProcessEnv, cwd: string, configDir?: string): RegistrationTarget {
  const options = { env, cwd };
  return {
    app: "codex",
    where: configDir ?? "Codex",
    configDir,
    env,
    read() {
      const result = spawnText("codex", ["mcp", "get", REGISTRATION_NAME, "--json"], options);
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { state: "absent" };
      if (result.status !== 0) {
        // Only Codex's own "no such server" answer means absent. A config it
        // cannot parse, a build without --json or a timeout is an error, so
        // nothing is added over an entry that could not be read.
        if (/No MCP server named/i.test(`${result.stderr ?? ""}${result.stdout ?? ""}`)) return { state: "absent" };
        return { state: "error", message: failure(result, "codex mcp get") ?? "codex mcp get failed" };
      }
      try {
        const parsed = record(JSON.parse(result.stdout));
        const transport = record(parsed.transport);
        const args = Array.isArray(transport.args) ? transport.args.filter((a): a is string => typeof a === "string") : [];
        const custom = [
          ...customSettings(parsed, ["name", "enabled", "transport", "disabled_reason"]),
          ...customSettings(transport, ["type", "command", "args"]),
        ];
        return {
          state: "present",
          entry: {
            command: typeof transport.command === "string" ? transport.command : "",
            args,
            ...(parsed.enabled === false ? { enabled: false } : {}),
            ...(custom.length ? { custom } : {}),
          },
        };
      } catch {
        return { state: "error", message: "Could not read Codex's MindGraph entry (codex mcp get --json printed no JSON)." };
      }
    },
    remove() {
      return failure(spawnText("codex", ["mcp", "remove", REGISTRATION_NAME], options), "codex mcp remove");
    },
    add(entry) {
      return failure(spawnText("codex", ["mcp", "add", REGISTRATION_NAME, "--", entry.command, ...entry.args], options), "codex mcp add");
    },
  };
}

// Antigravity has `mcp add|remove|list` and no hooks. `mcp list` prints NAME
// TYPE STATUS COMMAND in columns.
function agyTarget(env: NodeJS.ProcessEnv): RegistrationTarget {
  const options = { env, cwd: os.homedir() };
  return {
    app: "agy",
    where: "agy",
    env,
    read() {
      const list = spawnText("agy", ["mcp", "list"], options);
      if ((list.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { state: "absent" };
      if (list.status !== 0) return { state: "error", message: "Could not read Antigravity's MCP servers. Check that agy is installed." };
      const columns = list.stdout.split(/\r?\n/).map(line => line.trim().split(/\s{2,}/)).find(c => c[0] === REGISTRATION_NAME);
      if (!columns) return { state: "absent" };
      const [command = "", ...args] = (columns[3] ?? "").trim().split(/\s+/);
      return { state: "present", entry: { command, args, ...(columns[2] && columns[2] !== "enabled" ? { enabled: false } : {}) } };
    },
    remove() {
      return failure(spawnText("agy", ["mcp", "remove", REGISTRATION_NAME], options), "agy mcp remove");
    },
    add(entry) {
      return failure(spawnText("agy", ["mcp", "add", REGISTRATION_NAME, "--", entry.command, ...entry.args], options), "agy mcp add");
    },
  };
}

function opencodeTarget(env: NodeJS.ProcessEnv): RegistrationTarget {
  const file = opencodeConfigPath(env);
  const write = (entry: RegistrationEntry | undefined): string | undefined => {
    try {
      const config = readJsonObject(file);
      const mcp = { ...record(config.mcp) };
      // Replacing in place keeps the entry's other settings (environment, timeout).
      if (entry) mcp[REGISTRATION_NAME] = { ...record(mcp[REGISTRATION_NAME]), type: "local", command: [entry.command, ...entry.args], enabled: entry.enabled !== false };
      else delete mcp[REGISTRATION_NAME];
      config.mcp = mcp;
      writeJsonAtomic(file, config);
      return undefined;
    } catch (error) {
      return `Could not write ${file}: ${(error as Error).message}`;
    }
  };
  return {
    app: "opencode",
    where: file,
    configDir: env.OPENCODE_CONFIG_DIR ? path.dirname(file) : undefined,
    env,
    read() {
      let config: Record<string, unknown>;
      try {
        config = readJsonObject(file);
      } catch (error) {
        return { state: "error", message: `Could not read ${file}: ${(error as Error).message}` };
      }
      const existing = record(config.mcp)[REGISTRATION_NAME];
      if (existing === undefined) return { state: "absent" };
      const entry = record(existing);
      const command = Array.isArray(entry.command) ? entry.command.filter((a): a is string => typeof a === "string") : [];
      if (entry.type !== "local" || command.length === 0) return { state: "present", entry: { command: "", args: [] } };
      return { state: "present", entry: { command: command[0], args: command.slice(1), ...(entry.enabled === false ? { enabled: false } : {}) } };
    },
    remove: () => write(undefined),
    add: (entry) => write(entry),
    replace: (entry) => write(entry),
  };
}

/** Every place `agent` keeps a registration: each Omarchy account home for
 * Claude Code and Codex, else the default one. */
export function registrationTargets(agent: SupportedCodingAgent, env: NodeJS.ProcessEnv, cwd: string): RegistrationTarget[] {
  if (agent === "agy") return [agyTarget(env)];
  if (agent === "opencode") return [opencodeTarget(env)];
  const variable = agent === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const homes = discoverOmarchyAccountHomes(agent, env);
  const make = agent === "claude" ? claudeTarget : codexTarget;
  if (!homes.length) return [make(env, cwd)];
  // Claude's primary account (~/.claude) keeps CLAUDE_CONFIG_DIR unset so its
  // user-scope MCP config resolves to ~/.claude.json rather than ~/.claude/.claude.json.
  const primaryClaudeHome = path.resolve(path.join(env.HOME || os.homedir(), ".claude"));
  return homes.map(home => {
    if (agent === "claude" && !env.CLAUDE_CONFIG_DIR && path.resolve(home) === primaryClaudeHome) return make(env, cwd);
    return make({ ...env, [variable]: home }, cwd, home);
  });
}

/** The target a backup entry came from. */
function targetForBackup(entry: BackupEntry, env: NodeJS.ProcessEnv, cwd: string): RegistrationTarget {
  switch (entry.app) {
    case "claude": return entry.configDir ? claudeTarget({ ...env, CLAUDE_CONFIG_DIR: entry.configDir }, cwd, entry.configDir) : claudeTarget(env, cwd);
    case "codex": return entry.configDir ? codexTarget({ ...env, CODEX_HOME: entry.configDir }, cwd, entry.configDir) : codexTarget(env, cwd);
    case "agy": return agyTarget(env);
    case "opencode": return opencodeTarget(entry.configDir ? { ...env, OPENCODE_CONFIG_DIR: entry.configDir } : env);
  }
}

/** Why an evaluation run may not touch this app's configuration. */
export function evalRegistrationRefusal(agent: SupportedCodingAgent, env: NodeJS.ProcessEnv): string | undefined {
  if (agent === "agy") return evalAppConfigRefusal("Antigravity", env);
  if (agent === "opencode") {
    return evalMode(env) && !env.OPENCODE_CONFIG_DIR ? "Refusing to modify opencode user settings during an evaluation run." : undefined;
  }
  return evalUserScopeRefusal(APP_HARNESS[agent] as "claude-code" | "codex", "user", env);
}

// ------------------------------------------------------------------ applying

export type RegistrationAction =
  | "added"
  | "migrated"
  | "restored"
  | "unchanged"
  | "not_registered"
  | "needs_attention"
  | "failed"
  | "would_add"
  | "would_migrate"
  | "would_restore";

export interface RegistrationOutcome {
  app: SupportedCodingAgent;
  where: string;
  action: RegistrationAction;
  message: string;
}

export function isProblem(outcome: RegistrationOutcome): boolean {
  return outcome.action === "failed" || outcome.action === "needs_attention";
}

function sameCommand(a: AgentCommand, b: AgentCommand): boolean {
  return a.command === b.command && JSON.stringify(a.args) === JSON.stringify(b.args);
}

function show(entry: AgentCommand): string {
  return [entry.command, ...entry.args].join(" ");
}

/** A foreign entry: named so it is never mistaken for MindGraph's own. */
export function foreignEntryText(target: RegistrationTarget, entry: RegistrationEntry): string {
  const label = APP_LABEL[target.app];
  return `A ${REGISTRATION_NAME} entry that MindGraph did not write already exists in ${target.where} (${show(entry) || "no command"}). ` +
    `Nothing was changed. Review it in ${label}'s MCP settings, or remove it and set up ${label} again.`;
}

/**
 * Point one target at `desired`.
 * - absent: add it when `addMissing` (setup), else leave the app alone
 *   (reconcile never adds an app);
 * - MindGraph's own older entry: back it up, replace it, and if the new one
 *   cannot be added and read back, put the old one back;
 * - anything else: needs attention, unchanged.
 */
export function applyRegistration(
  target: RegistrationTarget,
  desired: AgentCommand,
  options: {
    backup: RegistrationBackup;
    addMissing: boolean;
    dryRun?: boolean;
    force?: boolean;
    /** How to read package versions (tests point them at fakes). Without
     * it, only the npx version and build-info.json are read. */
    agentCommand?: AgentCommandOptions;
  },
): RegistrationOutcome {
  const harness = APP_HARNESS[target.app];
  const outcome = (action: RegistrationAction, message: string): RegistrationOutcome => ({ app: target.app, where: target.where, action, message });
  const current = target.read();
  if (current.state === "error") return outcome("failed", current.message);
  if (current.state === "absent") {
    if (!options.addMissing) return outcome("not_registered", `${APP_LABEL[target.app]} (${target.where}) has no MindGraph entry; left alone.`);
    if (options.dryRun) return outcome("would_add", `Would add ${show(desired)} to ${target.where}.`);
    const added = target.add({ ...desired, scope: "user" });
    const check = target.read();
    if (added || check.state !== "present" || !sameCommand(check.entry, desired)) {
      return outcome("failed", `Could not add MindGraph to ${target.where}${added ? `: ${added}` : "."}`);
    }
    return outcome("added", `Added ${show(desired)} to ${target.where}.`);
  }
  const old = current.entry;
  if (sameCommand(old, desired)) return outcome("unchanged", `${target.where} already runs ${show(desired)}.`);
  if (!options.force && !isMindgraphRegistration(old.command, old.args, harness)) {
    return outcome("needs_attention", foreignEntryText(target, old));
  }
  const label = APP_LABEL[target.app];
  // Remove-then-add through the app's CLI writes a plain, enabled entry, so
  // a turned-off entry or one with its own settings is left for the person.
  if (!target.replace && old.enabled === false) {
    return outcome("needs_attention", `${label}'s MindGraph entry in ${target.where} is turned off (${show(old)}). Nothing was changed. Turn it on, or remove it and set up ${label} again.`);
  }
  if (!target.replace && old.custom?.length) {
    return outcome(
      "needs_attention",
      `${label}'s MindGraph entry in ${target.where} has its own settings (${old.custom.join(", ")}) that replacing it would lose. ` +
        `Nothing was changed. Remove those settings, or remove the entry and set up ${label} again.`,
    );
  }
  // A development build passed with --dev-command is registered as asked.
  if (!options.force && !options.agentCommand?.devCommand) {
    const oldVersion = registeredVersion(old, options.agentCommand);
    const newVersion = registeredVersion(desired, options.agentCommand);
    if (oldVersion && newVersion && versionOlder(newVersion, oldVersion)) {
      return outcome(
        "needs_attention",
        `${label}'s MindGraph entry in ${target.where} runs v${oldVersion}, which is newer than v${newVersion}. Nothing was changed; run this from the newer MindGraph.`,
      );
    }
  }
  if (options.dryRun) return outcome(options.force ? "would_restore" : "would_migrate", `Would change ${target.where} from ${show(old)} to ${show(desired)}.`);
  options.backup.record({ app: target.app, ...(target.configDir ? { configDir: target.configDir } : {}), ...old });
  const next: RegistrationEntry = { command: desired.command, args: desired.args, ...(old.scope ? { scope: old.scope } : {}), ...(old.enabled === false ? { enabled: false } : {}) };
  let problem: string | undefined;
  if (target.replace) {
    problem = target.replace(next);
  } else {
    const removed = target.remove(old);
    if (removed) return outcome("failed", `Could not remove the old entry in ${target.where}, so nothing was changed: ${removed}`);
    problem = target.add(next);
  }
  const check = target.read();
  if (!problem && check.state === "present" && sameCommand(check.entry, desired)) {
    return outcome(options.force ? "restored" : "migrated", `Changed ${target.where} from ${show(old)} to ${show(desired)}.`);
  }
  // Put the saved entry back: a migration is remove-then-add.
  const after = target.read();
  let restoreProblem: string | undefined;
  if (after.state === "present" && sameCommand(after.entry, old)) {
    restoreProblem = undefined;
  } else {
    if (after.state === "present" && !target.replace) target.remove(after.entry);
    restoreProblem = target.replace ? target.replace(old) : target.add(old);
  }
  return outcome(
    "failed",
    `Could not register ${show(desired)} in ${target.where}${problem ? ` (${problem})` : ""}. ` +
      (restoreProblem
        ? `Restoring the previous entry also failed (${restoreProblem}); it is saved in ${options.backup.file}.`
        : `The previous entry was put back; a copy is in ${options.backup.file}.`),
  );
}

// ----------------------------------------------------------------- reconcile

export interface ReconcileOptions {
  dryRun?: boolean;
  cwd?: string;
  agentCommand?: AgentCommandOptions;
  now?: Date;
}

/** Move every existing MindGraph entry to this install's command. Never adds
 * an app, never touches an entry MindGraph did not write. */
/** An app account whose MindGraph entry reconcile left (or would leave) on
 * this install, and that has session hooks. */
export interface HookTarget {
  app: "claude" | "codex";
  where: string;
  env: NodeJS.ProcessEnv;
  desired: AgentCommand;
}

const REGISTERED_ACTIONS: RegistrationAction[] = ["migrated", "unchanged", "would_migrate"];

export function reconcileRegistrations(env: NodeJS.ProcessEnv, options: ReconcileOptions = {}): { outcomes: RegistrationOutcome[]; backup: RegistrationBackup; hookTargets: HookTarget[] } {
  const backup = new RegistrationBackup(env, options.now);
  const cwd = options.cwd ?? os.homedir();
  const outcomes: RegistrationOutcome[] = [];
  const hookTargets: HookTarget[] = [];
  for (const agent of ALL_APPS) {
    const refusal = evalRegistrationRefusal(agent, env);
    if (refusal) {
      outcomes.push({ app: agent, where: APP_LABEL[agent], action: "not_registered", message: `${APP_LABEL[agent]} skipped: ${refusal}` });
      continue;
    }
    let desired: AgentCommand;
    try {
      desired = desktopAgentCommand(APP_HARNESS[agent], env, { ...options.agentCommand, devCommand: undefined });
    } catch (error) {
      outcomes.push({ app: agent, where: APP_LABEL[agent], action: "failed", message: (error as Error).message });
      continue;
    }
    for (const target of registrationTargets(agent, env, cwd)) {
      const outcome = applyRegistration(target, desired, { backup, addMissing: false, dryRun: options.dryRun, agentCommand: options.agentCommand });
      outcomes.push(outcome);
      if ((agent === "claude" || agent === "codex") && REGISTERED_ACTIONS.includes(outcome.action)) {
        hookTargets.push({ app: agent, where: target.where, env: target.env, desired });
      }
    }
  }
  return { outcomes, backup, hookTargets };
}

/** Re-apply every entry of a backup file. The entries it replaces are backed
 * up in turn, so a restore can itself be undone. */
export function restoreRegistrations(
  file: string,
  env: NodeJS.ProcessEnv,
  options: { dryRun?: boolean; cwd?: string; now?: Date } = {},
): { outcomes: RegistrationOutcome[]; backup: RegistrationBackup } {
  const entries = readRegistrationBackup(file);
  const backup = new RegistrationBackup(env, options.now);
  const cwd = options.cwd ?? os.homedir();
  const outcomes = entries.map((entry) => {
    const refusal = evalRegistrationRefusal(entry.app, env);
    if (refusal) return { app: entry.app, where: APP_LABEL[entry.app], action: "failed" as const, message: refusal };
    const target = targetForBackup(entry, env, cwd);
    const wanted = { command: entry.command, args: entry.args };
    const current = target.read();
    if (current.state === "absent") {
      if (options.dryRun) return { app: entry.app, where: target.where, action: "would_restore" as const, message: `Would add ${show(wanted)} to ${target.where}.` };
      const problem = target.add({ ...wanted, scope: entry.scope ?? "user", ...(entry.enabled === false ? { enabled: false } : {}) });
      const check = target.read();
      return problem || check.state !== "present" || !sameCommand(check.entry, wanted)
        ? { app: entry.app, where: target.where, action: "failed" as const, message: `Could not restore ${show(wanted)} in ${target.where}${problem ? `: ${problem}` : "."}` }
        : { app: entry.app, where: target.where, action: "restored" as const, message: `Restored ${show(wanted)} in ${target.where}.` };
    }
    return applyRegistration(target, wanted, { backup, addMissing: false, dryRun: options.dryRun, force: true });
  });
  return { outcomes, backup };
}

// -------------------------------------------------------------------- doctor

export interface DoctorAppEntry {
  app: SupportedCodingAgent;
  where: string;
  present: boolean;
  canonical: boolean;
  command: string | null;
  args: string[];
  targetExists: boolean | null;
  build: string | null;
  issues: RegistrationIssue[];
}

/** Read-only: what each app registers, and whether it is this install's. */
export function doctorApps(env: NodeJS.ProcessEnv, cwd: string, agentCommand: AgentCommandOptions = {}): { canonical: string | null; canonicalError: string | null; apps: DoctorAppEntry[] } {
  let canonicalError: string | null = null;
  const desiredFor = (agent: SupportedCodingAgent): AgentCommand | undefined => {
    try {
      return desktopAgentCommand(APP_HARNESS[agent], env, { ...agentCommand, devCommand: undefined });
    } catch (error) {
      canonicalError = (error as Error).message;
      return undefined;
    }
  };
  const apps: DoctorAppEntry[] = [];
  let canonical: string | null = null;
  for (const agent of ALL_APPS) {
    const desired = desiredFor(agent);
    if (desired && canonical === null) canonical = show({ command: desired.command, args: commandPrefix(desired) });
    for (const target of registrationTargets(agent, env, cwd)) {
      const current = target.read();
      if (current.state !== "present") {
        apps.push({
          app: agent, where: target.where, present: false, canonical: false, command: null, args: [], targetExists: null, build: null,
          issues: current.state === "error" ? [{ level: "error", text: current.message }] : [],
        });
        continue;
      }
      const entry = current.entry;
      const owned = isMindgraphRegistration(entry.command, entry.args, APP_HARNESS[agent]);
      const issues = owned ? registrationIssues(entry, APP_HARNESS[agent]) : [{ level: "error" as const, text: "an entry MindGraph did not write; review it in the app's MCP settings" }];
      const exists = registrationTargetExists(entry, env);
      if (!exists) issues.push({ level: "error", text: "the registered command does not exist" });
      if (entry.enabled === false) issues.push({ level: "warning", text: "the entry is disabled in the app" });
      apps.push({
        app: agent,
        where: target.where,
        present: true,
        canonical: Boolean(desired && sameCommand(entry, desired)),
        command: entry.command,
        args: entry.args,
        targetExists: exists,
        build: registrationBuild(entry) ?? null,
        issues,
      });
    }
  }
  return { canonical, canonicalError, apps };
}
