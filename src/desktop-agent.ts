import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { PinnedRepository } from "./consent.js";
import { printable } from "./consent-plan.js";
import { refreshRunnerForConsent } from "./consent-cli.js";
import { loadDeviceAuth } from "./device-auth.js";
import { HOOKS_UNCHANGED_PREFIX, installedRunnerSource, runnerPredatesGate } from "./hook-installer.js";
import { type DesktopIo, type Connection, checkConnection, graphClient, projectIdentity, record, humanSetup } from "./desktop-setup.js";
import {
  APP_HARNESS,
  type AgentCommand,
  RegistrationBackup,
  type SupportedCodingAgent,
  applyRegistration,
  commandPrefix,
  desktopAgentCommand,
  evalRegistrationRefusal,
  isProblem,
  opencodeConfigPath,
  registrationTargets,
} from "./desktop-registration.js";

export type { SupportedCodingAgent } from "./desktop-registration.js";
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

/** Printed only when setup changed Codex's hook entries. */
export const CODEX_REVIEW_TEXT = "Review the new session hooks with /hooks in Codex.";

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

export {
  PACKAGED_MINDGRAPH_BIN,
  agyMcpConfigPath,
  desktopAgentCommand,
  discoverOmarchyAccountHomes,
  isLegacyDesktopAgentRegistration,
  opencodeConfigPath,
} from "./desktop-registration.js";

/** What `desktop` commands run before `on` or `off` write consent: the
 * pinned hook runner of an npm install and the owned Claude Code entries are
 * refreshed from this bundle, under any sign-in, but only when the bundle is
 * an installed one (the package's or npm's), never a working tree. A
 * packaged install's hooks run `/usr/bin/mindgraph-mcp` and need no copy. */
export function desktopRunnerRefresh(
  env: NodeJS.ProcessEnv,
  version: string,
  bundle: string,
  homeDir?: string,
  isInstalledSource: (bundle: string) => boolean = installedRunnerSource,
): () => string | undefined {
  return () =>
    isInstalledSource(bundle) || runnerPredatesGate(homeDir)
      ? refreshRunnerForConsent(version, bundle, homeDir)
      : undefined;
}

/** What `install-hooks` reported: undefined on success with whether the
 * entries changed, or the problem. */
interface HookInstallOutcome {
  problem?: string;
  changed: boolean;
}

/** Install hooks with the registered binary, so the runner and the server
 * come from the same build. A packaged binary writes the stable packaged
 * command. */
export function installHooksWith(
  desired: AgentCommand,
  hookHarness: "claude-code" | "codex" | "antigravity",
  env: NodeJS.ProcessEnv,
  saved: Connection,
  cwd: string,
): HookInstallOutcome {
  const hookEnv: NodeJS.ProcessEnv = {
    ...env,
    MINDGRAPH_BASE_URL: saved.baseUrl,
    MINDGRAPH_AGENT_ID: saved.agentId,
    MINDGRAPH_API_KEY: saved.apiKey || "",
  };
  // Under a browser sign-in the hooks read the device sign-in itself. Its
  // rotating access token is never handed to install-hooks, which would store
  // it in hooks.json as a static key and replace a key stored there.
  if (saved.source === "device_grant" || loadDeviceAuth(env)) delete hookEnv.MINDGRAPH_API_KEY;
  // The org pin is passed only when there is one, so an install never
  // clears a pin hooks.json already holds.
  if (saved.orgId) hookEnv.MINDGRAPH_ORG_ID = saved.orgId;
  else delete hookEnv.MINDGRAPH_ORG_ID;
  const hooks = spawnSync(desired.command, [...commandPrefix(desired), "install-hooks", "--harness", hookHarness, "--scope", "user"], {
    env: hookEnv, cwd, encoding: "utf8", timeout: 120000,
  });
  if (hooks.status === 0) {
    // An older binary prints no "No change" line: count that as a change.
    return { changed: !`${hooks.stdout ?? ""}`.split(/\r?\n/).some(line => line.startsWith(HOOKS_UNCHANGED_PREFIX)) };
  }
  const detail = `${hooks.stderr ?? ""}`.trim().split(/\r?\n/).filter(Boolean).at(-1);
  return { problem: detail ?? `install-hooks exited with ${hooks.status ?? "a signal"}`, changed: false };
}

// The harness registration contains only the executable and harness name.
// Each launch reads the desktop's current connection from the owner-only store.
// Nothing here throws before the hooks step: every account home is handled,
// problems are collected, and one error naming them all is thrown at the end.
async function configureSingleAgent(
  io: DesktopIo,
  saved: Connection,
  repo: PinnedRepository | undefined,
  agent: SupportedCodingAgent,
  confirm: boolean,
): Promise<boolean> {
  const harness = APP_HARNESS[agent];
  const hasHooks = agent === "claude" || agent === "codex" || agent === "agy";
  const question = agent === "agy"
    ? `Set up the MindGraph coding tools and peer hooks for ${agent} on this desktop? [y/N] `
    : hasHooks
      ? `Set up the MindGraph coding tools and session hooks for ${agent} on this desktop? [y/N] `
      : `Set up the MindGraph coding tools for ${agent} on this desktop? [y/N] `;
  if (confirm && (await io.ask(question)).trim().toLowerCase() !== "y") return false;
  checkConnection(io, saved);
  const refusal = evalRegistrationRefusal(agent, io.env);
  if (refusal) throw new Error(refusal);
  const baseEnv = { ...io.env };
  const desired = desktopAgentCommand(harness, baseEnv, io.agentCommand);
  if (io.agentCommand?.devCommand) io.out(printable(`Registering the development build ${io.agentCommand.devCommand} (--dev-command).`));
  else if (desired.command === "npx") {
    io.out(`No MindGraph package is installed, so ${agent} starts MindGraph with npx -y ${desired.args[1]}. Install the MindGraph package to start it without npm.`);
  }
  const cwd = repo?.root ?? os.homedir();
  const backup = new RegistrationBackup(io.env);
  const targets = registrationTargets(agent, baseEnv, cwd);
  const problems: string[] = [];
  // Every sign-in gets session hooks: under a browser sign-in they read the
  // stored token without refreshing it and make no recognition call.
  const eligible = hasHooks;
  let hooksInstalled = false;
  let hooksChanged = false;
  let registered = false;
  for (const target of targets) {
    const result = applyRegistration(target, desired, { backup, addMissing: true, agentCommand: io.agentCommand });
    if (isProblem(result)) problems.push(result.message);
    else registered = true;
    if (result.action === "migrated") io.out(printable(result.message));
    if (!eligible) continue;
    checkConnection(io, saved);
    const outcome = installHooksWith(desired, harness as "claude-code" | "codex" | "antigravity", target.env, saved, cwd);
    const hookProblem = outcome.problem;
    if (hookProblem) {
      // A retry cannot replace a newer runner: setup never downgrades it.
      problems.push(/newer than this MindGraph/.test(hookProblem)
        ? `A newer MindGraph installed the ${agent} hooks; run setup from it (${hookProblem}).`
        : `Reopen setup to retry installing the ${agent} hooks (${hookProblem}).`);
    }
    else {
      hooksInstalled = true;
      if (outcome.changed) hooksChanged = true;
    }
  }
  if (backup.used) io.out(printable(`Saved the previous entries in ${backup.file}.`));
  if (registered && repo) {
    const verified = await verifyAgentTools(saved, repo, desired.command, desired.args, targets[0].env);
    if (verified) io.out(`The coding tools read task ${verified} from this checkout.`);
  }
  if (registered) {
    if (agent === "agy") {
      io.out(
        hooksInstalled
          ? "Registered the MindGraph coding tools and peer hooks in agy (no automatic capture; memory is used when the model calls a MindGraph tool)."
          : "Registered the MindGraph coding tools in agy. Antigravity has no session memory hooks, so memory is used when the model calls a MindGraph tool.",
      );
    } else if (agent === "opencode") {
      io.out(`Configured opencode's MindGraph desktop MCP server in ${opencodeConfigPath(baseEnv)}.`);
    } else {
      const accountNote = targets.length > 1 ? ` across ${targets.length} Omarchy accounts` : "";
      const hooksNote = hooksInstalled ? " and installed its session hooks" : "";
      io.out(repo
        ? `Verified ${agent}'s MindGraph desktop registration${accountNote} for this checkout${hooksNote}.`
        : `Registered the MindGraph coding tools in ${agent}${accountNote}${hooksNote}.`);
      // Codex asks for a new review only after its hook entries changed.
      if (agent === "codex" && hooksChanged) io.out(CODEX_REVIEW_TEXT);
    }
  }
  if (problems.length) throw new Error(problems.join(" "));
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
