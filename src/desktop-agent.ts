import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { evalAppConfigRefusal, evalMode, evalUserScopeRefusal } from "./eval-guard.js";
import type { PinnedRepository } from "./consent.js";
import { loadDeviceAuth } from "./device-auth.js";
import { type DesktopIo, type Connection, checkConnection, graphClient, pick, projectIdentity, record, humanSetup } from "./desktop-setup.js";

export type SupportedCodingAgent = "claude" | "codex" | "agy" | "opencode";
/** The applications to set up. An empty list is dashboard-only mode. */
export type CodingAppSelection = SupportedCodingAgent[];

export function defaultAgent(env: NodeJS.ProcessEnv): string | undefined {
  const result = spawnSync("omarchy", ["default", "agent"], { env, encoding: "utf8", timeout: 5000 });
  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
}

/** Hooks: recall and capture run around each turn. Tools: the application
 * has no lifecycle hooks, so memory is used when the model calls a tool. */
export const CODING_APPS: Array<{ agent: SupportedCodingAgent; label: string; harness: string; level: "hooks" | "tools" }> = [
  { agent: "codex", label: "Codex", harness: "codex", level: "hooks" },
  { agent: "claude", label: "Claude Code", harness: "claude-code", level: "hooks" },
  { agent: "agy", label: "Antigravity", harness: "antigravity", level: "tools" },
  { agent: "opencode", label: "OpenCode", harness: "opencode", level: "tools" },
];
export const DESKTOP_HARNESSES = CODING_APPS.map(app => app.harness);

function onPath(command: string, env: NodeJS.ProcessEnv): boolean {
  return (env.PATH ?? "").split(path.delimiter).some(dir => dir && fs.existsSync(path.join(dir, command)));
}

/**
 * The applications to set up: a checkbox list at a terminal, with the
 * installed ones ticked. Confirming with none ticked is dashboard only.
 * Undefined when closed. Without a terminal that can read keys, the answer
 * is typed as numbers.
 */
export async function selectCodingApps(io: DesktopIo): Promise<CodingAppSelection | undefined> {
  const found = CODING_APPS.map(app => onPath(app.agent, io.env));
  const hint = (i: number) => [CODING_APPS[i].level === "tools" ? "tools only, no automatic capture" : "", found[i] ? "" : "not found on this machine"].filter(Boolean).join(", ");
  if (io.choose) {
    const picked = await io.choose(
      "Which coding applications should use MindGraph?",
      CODING_APPS.map((app, i) => ({ label: app.label, hint: hint(i), checked: found[i] })),
      "Space selects, Enter confirms, Esc closes. None selected: dashboard only.",
    );
    return picked?.map(i => CODING_APPS[i].agent);
  }
  CODING_APPS.forEach((app, i) => io.out(`${i + 1}. ${app.label}${hint(i) ? ` (${hint(i)})` : ""}`));
  const dashboard = CODING_APPS.length + 1;
  io.out(`${dashboard}. Dashboard only`);
  const answer = (await io.ask("Which coding applications do you use? Numbers separated by commas (Enter to close): ")).trim();
  if (!answer) return;
  const numbers = answer.split(/[\s,]+/).filter(Boolean);
  if (!numbers.every(n => /^[1-9]\d*$/.test(n) && Number(n) <= dashboard)) throw new Error("Select numbers from the list.");
  const picked = new Set(numbers.map(Number));
  if (picked.has(dashboard)) {
    if (picked.size > 1) throw new Error("Choose Dashboard only by itself.");
    return [];
  }
  return CODING_APPS.filter((_, i) => picked.has(i + 1)).map(app => app.agent);
}

export const PACKAGED_MINDGRAPH_BIN = "/usr/bin/mindgraph-mcp";

/**
 * Resolve the command + args registered for `mindgraph-desktop` MCP servers.
 * Outside eval mode, prefers `/usr/bin/mindgraph-mcp` when installed so Node
 * upgrades (e.g. via mise) never break existing agent registrations.
 */
export function desktopAgentCommand(
  harness: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { packagedBin?: string; execPath?: string; cliPath?: string } = {},
): { command: string; args: string[] } {
  const packagedBin = opts.packagedBin ?? PACKAGED_MINDGRAPH_BIN;
  if (!evalMode(env)) {
    try {
      fs.accessSync(packagedBin, fs.constants.X_OK);
      return { command: packagedBin, args: ["desktop-agent", harness] };
    } catch {
      // Fall back to current Node + CLI path when no system binary is installed.
    }
  }
  return {
    command: opts.execPath ?? process.execPath,
    args: [opts.cliPath ?? path.resolve(process.argv[1]), "desktop-agent", harness],
  };
}

/**
 * True when an existing `mindgraph-desktop` registration was created by an
 * older version embedding a Node binary + `cli.js` path for the same harness.
 */
export function isLegacyDesktopAgentRegistration(
  entryCommand: string | undefined,
  entryArgs: unknown,
  harness: string,
): boolean {
  if (!entryCommand || !Array.isArray(entryArgs) || entryArgs.length !== 3) return false;
  const [script, subcmd, registeredHarness] = entryArgs;
  return (
    typeof script === "string" &&
    path.basename(script) === "cli.js" &&
    subcmd === "desktop-agent" &&
    registeredHarness === harness
  );
}

// Antigravity has `mcp add|remove|list` and no hooks. The registration is the
// whole setup; `mcp list` prints NAME TYPE STATUS COMMAND in columns.
function configureAntigravity(io: DesktopIo, env: NodeJS.ProcessEnv, name: string, command: string, args: string[]): void {
  const refusal = evalAppConfigRefusal("Antigravity", env);
  if (refusal) throw new Error(refusal);
  const options = { env, cwd: os.homedir(), encoding: "utf8" as const, timeout: 30000 };
  const registered = (): string[] | undefined => {
    const list = spawnSync("agy", ["mcp", "list"], options);
    if (list.status !== 0) throw new Error("Could not read Antigravity's MCP servers. Check that agy is installed.");
    return list.stdout.split(/\r?\n/).map(line => line.trim().split(/\s{2,}/)).find(columns => columns[0] === name);
  };
  const wanted = ["stdio", "enabled", [command, ...args].join(" ")];
  const matches = (columns: string[] | undefined) => columns !== undefined && wanted.every((value, i) => columns[i + 1] === value);
  const isLegacyAgy = (columns: string[] | undefined): boolean => {
    const cmdLine = columns?.[3];
    if (!cmdLine) return false;
    const parts = cmdLine.trim().split(/\s+/);
    return parts.length === 4 && isLegacyDesktopAgentRegistration(parts[0], parts.slice(1), "antigravity");
  };
  let current = registered();
  if (current && !matches(current) && isLegacyAgy(current)) {
    spawnSync("agy", ["mcp", "remove", name], options);
    current = registered();
  }
  if (current && !matches(current)) throw new Error(`A different ${name} registration already exists in agy. Review it with agy mcp list.`);
  if (!current) {
    const add = spawnSync("agy", ["mcp", "add", name, "--", command, ...args], options);
    if (add.status !== 0 || !matches(registered())) throw new Error("Could not verify the MCP registration in agy.");
  }
  io.out("Registered the MindGraph coding tools in agy. Antigravity has no session hooks, so memory is used when the model calls a MindGraph tool.");
}

function readJsonObject(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {};
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON object in ${file}.`);
  }
  return parsed as Record<string, unknown>;
}

function writeJsonAtomic(file: string, data: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  fs.renameSync(temp, file);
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

function configureAgyMcp(name: string, command: string, args: string[], env: NodeJS.ProcessEnv): string {
  const file = agyMcpConfigPath(env);
  const config = readJsonObject(file);
  const servers = record(config.mcpServers);
  const existing = servers[name];
  if (existing !== undefined) {
    const entry = record(existing);
    if (entry.command !== command || JSON.stringify(entry.args) !== JSON.stringify(args)) {
      throw new Error(`A different ${name} registration already exists in ${file}. Review it in Antigravity's MCP settings.`);
    }
    return file;
  }
  config.mcpServers = {
    ...servers,
    [name]: { command, args },
  };
  writeJsonAtomic(file, config);
  return file;
}

function configureOpencodeMcp(name: string, command: string, args: string[], env: NodeJS.ProcessEnv): string {
  const file = opencodeConfigPath(env);
  const config = readJsonObject(file);
  const mcp = record(config.mcp);
  const desiredCommand = [command, ...args];
  const existing = mcp[name];
  if (existing !== undefined) {
    const entry = record(existing);
    const existingCmd = Array.isArray(entry.command) ? entry.command : [];
    const exactMatch =
      entry.type === "local" &&
      entry.enabled !== false &&
      JSON.stringify(existingCmd) === JSON.stringify(desiredCommand);
    if (exactMatch) return file;
    const migratableLegacy =
      entry.type === "local" &&
      typeof existingCmd[0] === "string" &&
      isLegacyDesktopAgentRegistration(existingCmd[0], existingCmd.slice(1), "opencode");
    if (!migratableLegacy) {
      throw new Error(`A different ${name} registration already exists in ${file}. Review it in OpenCode's MCP settings.`);
    }
  }
  config.mcp = {
    ...mcp,
    [name]: {
      type: "local",
      command: desiredCommand,
      enabled: true,
    },
  };
  writeJsonAtomic(file, config);
  return file;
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

// The harness registration contains only the executable and harness name.
// Each launch reads the desktop's current connection from the owner-only store.
async function configureSingleAgent(
  io: DesktopIo,
  saved: Connection,
  repo: PinnedRepository | undefined,
  agent: SupportedCodingAgent,
  confirm: boolean,
): Promise<boolean> {
  if (agent === "agy") {
    if (confirm && (await io.ask("Set up the MindGraph coding tools for agy on this desktop? [y/N] ")).trim().toLowerCase() !== "y") return false;
    checkConnection(io, saved);
    const agyCmd = desktopAgentCommand("antigravity", io.env);
    configureAntigravity(io, { ...io.env }, "mindgraph-desktop", agyCmd.command, agyCmd.args);
    return true;
  }
  const harness = agent === "claude" ? "claude-code" : agent;
  if (confirm && (await io.ask(`Set up the MindGraph coding tools and session hooks for ${agent} on this desktop? [y/N] `)).trim().toLowerCase() !== "y") {
    return false;
  }
  checkConnection(io, saved);
  const baseEnv = { ...io.env };
  const cli = path.resolve(process.argv[1]);
  const name = "mindgraph-desktop";
  const { command, args } = desktopAgentCommand(harness, baseEnv, { cliPath: cli });
  if (agent === "opencode") {
    if (evalMode(baseEnv) && !baseEnv.OPENCODE_CONFIG_DIR) {
      throw new Error("Refusing to modify opencode user settings during an evaluation run.");
    }
    const configFile = configureOpencodeMcp(name, command, args, baseEnv);
    if (repo) {
      const verified = await verifyAgentTools(saved, repo, command, args, baseEnv);
      if (verified) io.out(`The coding tools read task ${verified} from this checkout.`);
    }
    io.out(`Configured opencode's MindGraph desktop MCP server in ${configFile}.`);
    return true;
  }

  const hookHarness: "claude-code" | "codex" = agent === "claude" ? "claude-code" : "codex";
  const refusal = evalUserScopeRefusal(hookHarness, "user", baseEnv);
  if (refusal) throw new Error(refusal);

  const homeVariable = agent === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const discoveredHomes = discoverOmarchyAccountHomes(agent, baseEnv);
  // Claude's primary account (~/.claude) keeps CLAUDE_CONFIG_DIR unset so its
  // user-scope MCP config resolves to ~/.claude.json rather than ~/.claude/.claude.json.
  const primaryClaudeHome = path.resolve(path.join(baseEnv.HOME || os.homedir(), ".claude"));
  const targetEnvs: NodeJS.ProcessEnv[] = discoveredHomes.length
    ? discoveredHomes.map(home => {
      if (agent === "claude" && !baseEnv.CLAUDE_CONFIG_DIR && path.resolve(home) === primaryClaudeHome) {
        return baseEnv;
      }
      return { ...baseEnv, [homeVariable]: home };
    })
    : [baseEnv];
  const cwd = repo?.root ?? os.homedir();
  const matches = (output: string): boolean => {
    if (agent === "claude") return output.split(/\r?\n/).some(l => l.trim() === "Command: " + command)
      && output.split(/\r?\n/).some(l => l.trim() === "Args: " + args.join(" "));
    try {
      const entry = JSON.parse(output);
      return entry.enabled !== false && entry.transport?.command === command && JSON.stringify(entry.transport.args) === JSON.stringify(args);
    } catch { return false; }
  };

  const isLegacyEntry = (output: string): boolean => {
    if (agent === "claude") {
      const cmdLine = output.split(/\r?\n/).find(l => l.trim().startsWith("Command: "));
      const argsLine = output.split(/\r?\n/).find(l => l.trim().startsWith("Args: "));
      if (!cmdLine || !argsLine) return false;
      const existingCmd = cmdLine.trim().slice("Command: ".length).trim();
      const existingArgs = argsLine.trim().slice("Args: ".length).trim().split(/\s+/);
      return isLegacyDesktopAgentRegistration(existingCmd, existingArgs, harness);
    }
    try {
      const entry = JSON.parse(output);
      return isLegacyDesktopAgentRegistration(entry.transport?.command, entry.transport?.args, harness);
    } catch { return false; }
  };

  for (const env of targetEnvs) {
    const options = { env, cwd, encoding: "utf8" as const, timeout: 30000 };
    const read = () => spawnSync(agent, ["mcp", "get", name, ...(agent === "codex" ? ["--json"] : [])], options);
    let current = read();
    if (current.status === 0 && !matches(current.stdout) && isLegacyEntry(current.stdout)) {
      spawnSync(agent, ["mcp", "remove", ...(agent === "claude" ? ["--scope", "user"] : []), name], options);
      current = read();
    }
    if (current.status === 0 && !matches(current.stdout)) throw new Error(`A different ${name} registration already exists in ${agent}. Review it in the agent's MCP settings.`);
    if (current.status !== 0) {
      const add = spawnSync(agent, ["mcp", "add", ...(agent === "claude" ? ["--scope", "user"] : []), name, "--", command, ...args], options);
      if (add.status !== 0 || !matches(read().stdout || "")) throw new Error(`Could not verify the MCP registration in ${agent}.`);
    }
    checkConnection(io, saved);
    const hasDeviceAuth = Boolean(loadDeviceAuth(io.env));
    const hookEnv: NodeJS.ProcessEnv = {
      ...env,
      MINDGRAPH_BASE_URL: saved.baseUrl,
      MINDGRAPH_AGENT_ID: saved.agentId,
      MINDGRAPH_ORG_ID: saved.orgId || "",
      ...(hasDeviceAuth ? {} : { MINDGRAPH_API_KEY: saved.apiKey || "" }),
    };
    if (hasDeviceAuth) delete hookEnv.MINDGRAPH_API_KEY;
    const hooks = spawnSync(process.execPath, [cli, "install-hooks", "--harness", hookHarness, "--scope", "user"], { ...options, env: hookEnv });
    if (hooks.status !== 0) throw new Error(`Registered the coding tools. Reopen setup to retry installing the ${agent} hooks.`);
  }
  const accountNote = discoveredHomes.length > 1 ? ` across ${discoveredHomes.length} Omarchy accounts` : "";
  if (repo) {
    const verified = await verifyAgentTools(saved, repo, command, args, targetEnvs[0]);
    if (verified) io.out(`The coding tools read task ${verified} from this checkout.`);
    io.out(`Verified ${agent}'s MindGraph desktop registration${accountNote} for this checkout and installed its session hooks.`);
  } else {
    io.out(`Registered the MindGraph coding tools in ${agent}${accountNote} and installed its session hooks.`);
  }
  if (agent === "codex") io.out("Review the new session hooks with /hooks in Codex.");
  return true;
}

export async function configureAgent(io: DesktopIo, saved: Connection, repo?: PinnedRepository): Promise<void> {
  humanSetup(io);
  const agent = defaultAgent(io.env);
  if (agent !== "claude" && agent !== "codex" && agent !== "agy" && agent !== "opencode") {
    io.out(agent ? `Configure MindGraph coding tools in your selected agent (${agent}) for task handoff.` : "Choose a default agent in Omarchy → Setup → Defaults → Agent for task handoff.");
    return;
  }
  await configureSingleAgent(io, saved, repo, agent, true);
}

export async function configureSelectedAgents(
  io: DesktopIo,
  saved: Connection,
  repo?: PinnedRepository,
  selection?: CodingAppSelection,
): Promise<{ selection?: CodingAppSelection; configured: SupportedCodingAgent[]; failed: Array<{ agent: SupportedCodingAgent; error: string }> }> {
  humanSetup(io);
  const chosen = selection ?? await selectCodingApps(io);
  if (!chosen) return { configured: [], failed: [] };
  const agents = chosen;
  if (!agents.length) {
    io.out("Dashboard-only mode selected. No local coding app MCP servers or hooks were modified.");
    return { selection: chosen, configured: [], failed: [] };
  }
  const configured: SupportedCodingAgent[] = [];
  const failed: Array<{ agent: SupportedCodingAgent; error: string }> = [];
  for (const agent of agents) {
    try {
      const ok = await configureSingleAgent(io, saved, repo, agent, false);
      if (ok) configured.push(agent);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ agent, error: message });
      io.out(`${agent} setup needs attention: ${message}`);
    }
  }
  return { selection: chosen, configured, failed };
}

async function verifyAgentTools(saved: Connection, repo: PinnedRepository, command: string, args: string[], env: NodeJS.ProcessEnv) {
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
  const client = graphClient(saved, env);
  const identity = await projectIdentity(client, repo.root, repo.repo_id, saved.agentId);
  const transport = new StdioClientTransport({ command, args, cwd: repo.root, stderr: "pipe",
    env: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string")) });
  const mcp = new Client({ name: "mindgraph-desktop-setup", version: "1" });
  try {
    await mcp.connect(transport);
    const listed = await mcp.listTools();
    if (!listed.tools.some(t => t.name === "mindgraph_plan")) throw new Error("The registered coding server does not offer MindGraph project tasks.");
    if (!identity) return;
    const query = { action: "resume_work" as const, scope_uids: [identity], limit: 1 };
    const brief = record(await client.plan({ ...query, agent_id: saved.agentId }));
    const result = await mcp.callTool({ name: "mindgraph_plan", arguments: query });
    const first = Array.isArray(result.content) ? result.content[0] : undefined;
    if (result.isError || first?.type !== "text") throw new Error("The coding server could not read this project's work brief.");
    const actual = record(JSON.parse(first.text));
    if (brief.status === "no_eligible_work" && actual.status === brief.status) return;
    const uid = record(brief.task).uid;
    if (typeof uid !== "string" || record(actual.task).uid !== uid || !Array.isArray(actual.task_scope_uids) ||
        !actual.task_scope_uids.includes(identity) || !Array.isArray(brief.task_scope_uids) || !brief.task_scope_uids.includes(identity)) {
      throw new Error("The desktop and coding server returned different work. Reopen setup to verify the current task.");
    }
    return uid;
  } finally {
    await mcp.close();
  }
}
