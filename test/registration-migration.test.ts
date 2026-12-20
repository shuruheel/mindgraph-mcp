import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli-args.js";
import { CODEX_REVIEW_TEXT, configureSelectedAgents, desktopRunnerRefresh } from "../src/desktop-agent.js";
import {
  RegistrationBackup,
  UpdatePackageFirstError,
  applyRegistration,
  desktopAgentCommand,
  isLegacyDesktopAgentRegistration,
  readRegistrationBackup,
  reconcileRegistrations,
  registrationForm,
  registrationIssues,
  registrationTargets,
  type AgentCommandOptions,
  type SupportedCodingAgent,
} from "../src/desktop-registration.js";
import { connection, type DesktopIo } from "../src/desktop-setup.js";
import { firstRunDesktopEntries, runDesktop } from "../src/desktop.js";
import { HookRunnerDowngradeError, installHookRunner } from "../src/hook-installer.js";
import { KNOWN_BAR_PLUGIN_HASHES, barPluginSource, pluginTreeHash, refreshPackagedBarPlugin } from "../src/omarchy-bar.js";
import { loadConsentStore, writeConsent } from "../src/consent.js";
import { saveHookEnv, loadHookEnv } from "../src/hook-env.js";
import { childEnv } from "./support/child-env.js";
import { tempDir } from "./fixtures/consent.js";

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const NAME = "mindgraph-desktop";
const VERSION = "0.37.1";

// Fake app CLIs. Each keeps its registrations in a JSON file and logs every
// call; FAKE_FAIL=<app>:<verb> makes that call exit 1 without a change.
const FAKE_CLI = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const app = path.basename(process.argv[1]);
const argv = process.argv.slice(2);
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify([app, ...argv]) + "\\n");
const fail = (process.env.FAKE_FAIL || "").split(",");
const stateFile = app === "claude"
  ? path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, ".claude.json")
  : app === "codex" ? path.join(process.env.CODEX_HOME, "fake-codex.json") : process.env.FAKE_AGY_STATE;
const load = () => { try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return {}; } };
const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
const servers = (s) => app === "claude" ? (s.mcpServers = s.mcpServers || {}) : s;
if (argv[0] !== "mcp") process.exit(2);
const verb = argv[1];
if (fail.includes(app + ":" + verb)) { process.stderr.write(app + " " + verb + " failed\\n"); process.exit(1); }
let rest = argv.slice(2);
if (rest[0] === "--scope") rest = rest.slice(2);
const s = load();
if (verb === "get") {
  const e = servers(s)[rest[0]];
  if (!e) { process.stderr.write("Error: No MCP server named '" + rest[0] + "' found.\\n"); process.exit(1); }
  process.stdout.write(JSON.stringify({ name: rest[0], enabled: e.enabled !== false, transport: { type: "stdio", command: e.command, args: e.args, env: e.env || null, cwd: null }, startup_timeout_sec: e.startup_timeout_sec || null, enabled_tools: null }));
} else if (verb === "list") {
  process.stdout.write("NAME                TYPE    STATUS    COMMAND\\n");
  for (const [n, e] of Object.entries(servers(s))) process.stdout.write([n, "stdio", e.enabled === false ? "disabled" : "enabled", [e.command, ...e.args].join(" ")].join("    ") + "\\n");
} else if (verb === "add") {
  const sep = rest.indexOf("--");
  if (servers(s)[rest[0]]) { process.stderr.write("already exists\\n"); process.exit(1); }
  servers(s)[rest[0]] = { type: "stdio", command: rest[sep + 1], args: rest.slice(sep + 2) };
  save(s);
} else if (verb === "remove") {
  if (!servers(s)[rest[0]]) process.exit(1);
  delete servers(s)[rest[0]];
  save(s);
}
`;

// A fake packaged binary: logs its arguments (install-hooks) and succeeds.
const FAKE_PACKAGED = `#!/bin/sh
printf '%s org=%s\\n' "$*" "\${MINDGRAPH_ORG_ID-unset}" >> "$FAKE_PACKAGED_LOG"
# Whether install-hooks was handed a key (never the value).
[ -n "$FAKE_KEY_LOG" ] && printf '%s\\n' "\${MINDGRAPH_API_KEY+set}" >> "$FAKE_KEY_LOG"
# install-hooks' line when the entries were already current.
[ -n "$FAKE_HOOKS_UNCHANGED" ] && echo "No change: the MindGraph Codex hook entries in hooks.json are already current"
exit 0
`;

let tmp: string;
let env: NodeJS.ProcessEnv;
let fakeLog: string;
let packagedBin: string;
let packagedManifest: string;
let packagedLog: string;

function makeFakes(): void {
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const app of ["claude", "codex", "agy"]) fs.writeFileSync(path.join(bin, app), FAKE_CLI, { mode: 0o755 });
  // Only so doctor finds an npx on PATH; nothing runs it.
  fs.writeFileSync(path.join(bin, "npx"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
  packagedBin = path.join(tmp, "pkg", "bin", "mindgraph-mcp");
  packagedManifest = path.join(tmp, "pkg", "lib", "package.json");
  fs.mkdirSync(path.dirname(packagedBin), { recursive: true });
  fs.mkdirSync(path.dirname(packagedManifest), { recursive: true });
  fs.writeFileSync(packagedBin, FAKE_PACKAGED, { mode: 0o755 });
  fs.writeFileSync(packagedManifest, JSON.stringify({ version: VERSION }));
}

beforeEach(() => {
  tmp = tempDir("mg-registration-");
  makeFakes();
  fakeLog = path.join(tmp, "calls.log");
  packagedLog = path.join(tmp, "packaged.log");
  const home = path.join(tmp, "home");
  const mgHome = path.join(tmp, "mindgraph-home");
  for (const dir of [home, mgHome, path.join(tmp, "claude"), path.join(tmp, "codex"), path.join(tmp, "opencode")]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // Not an evaluation run: the packaged/npx rules apply. Every app's
  // configuration lives in this test's directory, and only the fake CLIs
  // are on PATH ahead of the sandbox's blocked ones.
  env = {
    HOME: home,
    MINDGRAPH_HOME: mgHome,
    PATH: `${path.join(tmp, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
    CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
    CODEX_HOME: path.join(tmp, "codex"),
    OPENCODE_CONFIG_DIR: path.join(tmp, "opencode"),
    FAKE_AGY_STATE: path.join(tmp, "agy.json"),
    FAKE_LOG: fakeLog,
    FAKE_PACKAGED_LOG: packagedLog,
  };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const HARNESS: Record<SupportedCodingAgent, string> = { claude: "claude-code", codex: "codex", agy: "antigravity", opencode: "opencode" };
const APPS: SupportedCodingAgent[] = ["claude", "codex", "agy", "opencode"];

function packaged(): AgentCommandOptions {
  return { packagedBin, packagedManifest, runningVersion: VERSION };
}

function noPackage(): AgentCommandOptions {
  return { packagedBin: path.join(tmp, "absent", "mindgraph-mcp"), packagedManifest: path.join(tmp, "absent", "package.json"), runningVersion: VERSION };
}

/** Put one entry in place for `app`, the way that app stores it. */
function seed(app: SupportedCodingAgent, command: string, args: string[]): void {
  if (app === "claude") {
    fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json"), JSON.stringify({ numStartups: 3, mcpServers: { [NAME]: { type: "stdio", command, args, env: {} } } }));
  } else if (app === "codex") {
    fs.writeFileSync(path.join(env.CODEX_HOME!, "fake-codex.json"), JSON.stringify({ [NAME]: { command, args } }));
  } else if (app === "agy") {
    fs.writeFileSync(env.FAKE_AGY_STATE!, JSON.stringify({ [NAME]: { command, args } }));
  } else {
    fs.writeFileSync(path.join(env.OPENCODE_CONFIG_DIR!, "opencode.json"), JSON.stringify({ theme: "dark", mcp: { [NAME]: { type: "local", command: [command, ...args], enabled: true } } }));
  }
}

function registered(app: SupportedCodingAgent): string[] | undefined {
  const read = (file: string) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; } };
  if (app === "claude") {
    const e = read(path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json")).mcpServers?.[NAME];
    return e ? [e.command, ...e.args] : undefined;
  }
  if (app === "codex" || app === "agy") {
    const e = read(app === "codex" ? path.join(env.CODEX_HOME!, "fake-codex.json") : env.FAKE_AGY_STATE!)[NAME];
    return e ? [e.command, ...e.args] : undefined;
  }
  return read(path.join(env.OPENCODE_CONFIG_DIR!, "opencode.json")).mcp?.[NAME]?.command;
}

function backups(): string[] {
  const dir = path.join(env.MINDGRAPH_HOME!, "runtime");
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith("registration-backup-")).map(f => path.join(dir, f)) : [];
}

function io(overrides: Partial<DesktopIo> = {}): DesktopIo & { shown: string[] } {
  const shown: string[] = [];
  return {
    cwd: tmp,
    env,
    stdin: { isTTY: true },
    stdout: { isTTY: true },
    out: (line: string) => shown.push(line),
    ask: async () => "",
    agentCommand: packaged(),
    shown,
    ...overrides,
  };
}

const MISE_NODE = "/home/u/.local/share/mise/installs/node/26.13.1/bin/node";

describe("desktopAgentCommand", () => {
  it("prefers the packaged binary when it is not older, and refuses an older one", () => {
    expect(desktopAgentCommand("codex", env, packaged())).toEqual({ command: packagedBin, args: ["desktop-agent", "codex"] });
    fs.writeFileSync(packagedManifest, JSON.stringify({ version: "0.38.0" }));
    expect(desktopAgentCommand("codex", env, packaged()).command).toBe(packagedBin);
    fs.writeFileSync(packagedManifest, JSON.stringify({ version: "0.35.0" }));
    expect(() => desktopAgentCommand("codex", env, packaged())).toThrow(UpdatePackageFirstError);
    expect(() => desktopAgentCommand("codex", env, packaged())).toThrow("Update the MindGraph package first.");
    // A package whose version cannot be read is never assumed current.
    fs.rmSync(packagedManifest);
    expect(() => desktopAgentCommand("codex", env, packaged())).toThrow("Update the MindGraph package first.");
  });

  it("with no package registers npx at the exact running version, never the npx cache or a checkout", () => {
    const fromNpxCache = { ...noPackage(), execPath: MISE_NODE, cliPath: "/home/u/.npm/_npx/abc/node_modules/mindgraph-mcp/dist/cli.js" };
    const command = desktopAgentCommand("opencode", env, fromNpxCache);
    expect(command).toEqual({ command: "npx", args: ["-y", `mindgraph-mcp@${VERSION}`, "desktop-agent", "opencode"] });
    expect(JSON.stringify(command)).not.toContain("_npx");
    expect(JSON.stringify(command)).not.toContain("mise");
  });

  it("registers a development build only when one is passed explicitly", () => {
    const dev = "/work/mindgraph-mcp/dist/cli.js";
    expect(desktopAgentCommand("codex", env, { ...packaged(), devCommand: dev, execPath: "/usr/bin/node" })).toEqual({
      command: "/usr/bin/node",
      args: [dev, "desktop-agent", "codex"],
    });
    // No environment variable re-points the registration.
    expect(desktopAgentCommand("codex", { ...env, MINDGRAPH_DEV_COMMAND: dev }, packaged()).command).toBe(packagedBin);
  });

  it("recognises every form MindGraph wrote, including OpenCode's node + /usr/bin form", () => {
    expect(isLegacyDesktopAgentRegistration(MISE_NODE, ["/usr/bin/mindgraph-mcp", "desktop-agent", "opencode"], "opencode")).toBe(true);
    expect(isLegacyDesktopAgentRegistration(MISE_NODE, ["/x/dist/cli.js", "desktop-agent", "codex"], "codex")).toBe(true);
    expect(isLegacyDesktopAgentRegistration(MISE_NODE, ["/usr/bin/mindgraph-mcp", "desktop-agent", "codex"], "opencode")).toBe(false);
    expect(registrationForm("/usr/bin/mindgraph-mcp", ["desktop-agent", "codex"], "codex")).toBe("packaged");
    expect(registrationForm("npx", ["-y", "mindgraph-mcp@0.37.1", "desktop-agent", "codex"], "codex")).toBe("npx-exact");
    expect(registrationForm("npx", ["-y", "mindgraph-mcp@latest", "desktop-agent", "codex"], "codex")).toBe("npx-floating");
    expect(registrationForm("/opt/other/server", ["--stdio"], "codex")).toBeUndefined();
  });

  it("flags checkouts, the npx cache and versioned node installs as errors, and npx as a warning", () => {
    const checkout = path.join(tmp, "checkout");
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    fs.mkdirSync(path.join(checkout, "dist"));
    const levels = (command: string, args: string[]) => registrationIssues({ command, args }, "codex").map(i => i.level);
    expect(levels(MISE_NODE, [path.join(checkout, "dist", "cli.js"), "desktop-agent", "codex"])).toEqual(["error", "error"]);
    expect(levels("/usr/bin/node", ["/home/u/.npm/_npx/abc/node_modules/mindgraph-mcp/dist/cli.js", "desktop-agent", "codex"])).toEqual(["error"]);
    expect(levels("npx", ["-y", "mindgraph-mcp@0.37.1", "desktop-agent", "codex"])).toEqual(["warning"]);
    expect(levels("/usr/bin/mindgraph-mcp", ["desktop-agent", "codex"])).toEqual([]);
  });
});

describe("the registration matrix (4 apps x 5 states), through desktop reconcile", () => {
  const states: Array<{
    name: string;
    options: () => AgentCommandOptions;
    entry: (h: string) => [string, string[]];
    expected: (h: string) => string[];
    action: string;
  }> = [
    {
      name: "legacy cli.js",
      options: packaged,
      entry: h => [MISE_NODE, ["/home/u/Code/mindgraph-mcp/dist/cli.js", "desktop-agent", h]],
      expected: h => [packagedBin, "desktop-agent", h],
      action: "migrated",
    },
    {
      name: "mise node with /usr/bin (OpenCode's form)",
      options: packaged,
      entry: h => [MISE_NODE, ["/usr/bin/mindgraph-mcp", "desktop-agent", h]],
      expected: h => [packagedBin, "desktop-agent", h],
      action: "migrated",
    },
    {
      name: "exact packaged entry",
      options: packaged,
      entry: h => [packagedBin, ["desktop-agent", h]],
      expected: h => [packagedBin, "desktop-agent", h],
      action: "unchanged",
    },
    {
      name: "foreign entry",
      options: packaged,
      entry: () => ["/opt/other/server", ["--stdio"]],
      expected: () => ["/opt/other/server", "--stdio"],
      action: "needs_attention",
    },
    {
      name: "npx-only install with no package",
      options: noPackage,
      entry: h => [MISE_NODE, ["/home/u/.npm/_npx/abc/node_modules/mindgraph-mcp/dist/cli.js", "desktop-agent", h]],
      expected: h => ["npx", "-y", `mindgraph-mcp@${VERSION}`, "desktop-agent", h],
      action: "migrated",
    },
  ];

  for (const state of states) {
    for (const app of APPS) {
      it(`${app}: ${state.name}`, () => {
        const [command, args] = state.entry(HARNESS[app]);
        seed(app, command, args);
        const { outcomes, backup } = reconcileRegistrations(env, { agentCommand: state.options(), cwd: tmp });
        const mine = outcomes.filter(o => o.app === app);
        expect(mine).toHaveLength(1);
        expect(mine[0].action).toBe(state.action);
        expect(registered(app)).toEqual(state.expected(HARNESS[app]));
        // Every other app has no entry and is left alone: reconcile never adds one.
        for (const other of APPS.filter(a => a !== app)) {
          expect(outcomes.find(o => o.app === other)?.action).toBe("not_registered");
          expect(registered(other)).toBeUndefined();
        }
        if (state.action === "migrated") {
          const saved = readRegistrationBackup(backup.file);
          expect(saved).toEqual([expect.objectContaining({ app, command, args })]);
          expect(fs.statSync(backup.file).mode & 0o777).toBe(0o600);
        } else {
          expect(backups()).toEqual([]);
        }
      });
    }
  }

  it("keeps OpenCode's neighbours and Claude Code's other settings", () => {
    seed("claude", MISE_NODE, ["/x/dist/cli.js", "desktop-agent", "claude-code"]);
    seed("opencode", MISE_NODE, ["/usr/bin/mindgraph-mcp", "desktop-agent", "opencode"]);
    reconcileRegistrations(env, { agentCommand: packaged(), cwd: tmp });
    expect(JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json"), "utf8")).numStartups).toBe(3);
    expect(JSON.parse(fs.readFileSync(path.join(env.OPENCODE_CONFIG_DIR!, "opencode.json"), "utf8")).theme).toBe("dark");
  });
});

describe("safety of a change", () => {
  it("when even the restore fails, it says so and names the backup that holds the old entry", () => {
    for (const app of ["claude", "codex", "agy"] as const) {
      seed(app, MISE_NODE, ["/x/dist/cli.js", "desktop-agent", HARNESS[app]]);
    }
    const failing = { ...env, FAKE_FAIL: "claude:add,codex:add,agy:add" };
    const backup = new RegistrationBackup(failing);
    for (const app of ["claude", "codex", "agy"] as const) {
      const [target] = registrationTargets(app, failing, tmp);
      const desired = desktopAgentCommand(HARNESS[app], failing, packaged());
      const outcome = applyRegistration(target, desired, { backup, addMissing: true });
      expect(outcome.action).toBe("failed");
      expect(outcome.message).toContain(`Restoring the previous entry also failed`);
      expect(outcome.message).toContain(backup.file);
    }
    expect(readRegistrationBackup(backup.file).map(e => [e.app, e.command, ...e.args])).toEqual(
      (["claude", "codex", "agy"] as const).map(app => [app, MISE_NODE, "/x/dist/cli.js", "desktop-agent", HARNESS[app]]),
    );
  });

  it("restores the old entry when the new one cannot be added", () => {
    seed("claude", MISE_NODE, ["/x/dist/cli.js", "desktop-agent", "claude-code"]);
    // The fake refuses an add whose command is the packaged binary only.
    const wrapper = path.join(tmp, "bin", "claude");
    fs.writeFileSync(wrapper, FAKE_CLI.replace(
      'if (fail.includes(app + ":" + verb))',
      `if (verb === "add" && argv.includes(${JSON.stringify(packagedBin)})) { process.stderr.write("refused\\n"); process.exit(1); }\nif (fail.includes(app + ":" + verb))`,
    ), { mode: 0o755 });
    const backup = new RegistrationBackup(env);
    const [target] = registrationTargets("claude", env, tmp);
    const outcome = applyRegistration(target, desktopAgentCommand("claude-code", env, packaged()), { backup, addMissing: true });
    expect(outcome.action).toBe("failed");
    expect(outcome.message).toContain("The previous entry was put back");
    expect(registered("claude")).toEqual([MISE_NODE, "/x/dist/cli.js", "desktop-agent", "claude-code"]);
    expect(readRegistrationBackup(backup.file)[0]).toMatchObject({ app: "claude", command: MISE_NODE, scope: "user" });
  });

  it("checks the exit status of remove and changes nothing when it fails", () => {
    seed("codex", MISE_NODE, ["/x/dist/cli.js", "desktop-agent", "codex"]);
    const failing = { ...env, FAKE_FAIL: "codex:remove" };
    const { outcomes } = reconcileRegistrations(failing, { agentCommand: packaged(), cwd: tmp });
    const codex = outcomes.find(o => o.app === "codex")!;
    expect(codex.action).toBe("failed");
    expect(codex.message).toContain("Could not remove the old entry");
    expect(registered("codex")).toEqual([MISE_NODE, "/x/dist/cli.js", "desktop-agent", "codex"]);
    const calls = fs.readFileSync(fakeLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as string[]);
    expect(calls.some(c => c[0] === "codex" && c[2] === "add")).toBe(false);
  });

  it("--dry-run writes nothing and makes no change call", async () => {
    for (const app of APPS) seed(app, MISE_NODE, ["/x/dist/cli.js", "desktop-agent", HARNESS[app]]);
    const before = APPS.map(registered);
    const desk = io({ stdin: { isTTY: false }, stdout: { isTTY: false } });
    await runDesktop(["reconcile", "--dry-run"], desk);
    expect(APPS.map(registered)).toEqual(before);
    expect(backups()).toEqual([]);
    expect(fs.existsSync(path.join(env.MINDGRAPH_HOME!, "runtime"))).toBe(false);
    const calls = fs.readFileSync(fakeLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as string[]);
    expect(calls.every(c => c[2] === "get" || c[2] === "list")).toBe(true);
    expect(desk.shown.filter(l => l.startsWith("[dry run] Would change"))).toHaveLength(4);
    expect(desk.shown.at(-1)).toBe("[dry run] Nothing was changed.");
  });

  it("a backup round-trips through --restore-registrations", async () => {
    for (const app of APPS) seed(app, MISE_NODE, ["/x/dist/cli.js", "desktop-agent", HARNESS[app]]);
    const before = APPS.map(registered);
    const desk = io({ stdin: { isTTY: false }, stdout: { isTTY: false } });
    await runDesktop(["reconcile"], desk);
    expect(APPS.map(registered)).toEqual(APPS.map(app => [packagedBin, "desktop-agent", HARNESS[app]]));
    const [file] = backups();
    expect(desk.shown.join("\n")).toContain(`--restore-registrations ${file}`);

    await runDesktop(["reconcile", "--restore-registrations", file], desk);
    expect(APPS.map(registered)).toEqual(before);
    // The restore backed up what it replaced, so it can be undone too.
    expect(backups()).toHaveLength(2);
  });

  it("reports a foreign entry and exits non-zero, after handling every other app", async () => {
    seed("codex", "/opt/other/server", ["--stdio"]);
    seed("opencode", MISE_NODE, ["/usr/bin/mindgraph-mcp", "desktop-agent", "opencode"]);
    const desk = io({ stdin: { isTTY: false }, stdout: { isTTY: false } });
    await expect(runDesktop(["reconcile"], desk)).rejects.toThrow("1 item that needs attention");
    expect(registered("codex")).toEqual(["/opt/other/server", "--stdio"]);
    expect(registered("opencode")).toEqual([packagedBin, "desktop-agent", "opencode"]);
    expect(desk.shown.join("\n")).toContain("that MindGraph did not write already exists");
  });

  it("reconcile refuses --dev-command", async () => {
    const desk = io({ stdin: { isTTY: false }, stdout: { isTTY: false } });
    await expect(runDesktop(["reconcile", "--dev-command", "/work/dist/cli.js"], desk)).rejects.toThrow("never registers a development build");
  });

  it("an older package is refused during reconcile, with nothing changed", async () => {
    seed("opencode", MISE_NODE, ["/usr/bin/mindgraph-mcp", "desktop-agent", "opencode"]);
    fs.writeFileSync(packagedManifest, JSON.stringify({ version: "0.35.0" }));
    const desk = io({ stdin: { isTTY: false }, stdout: { isTTY: false } });
    await expect(runDesktop(["reconcile"], desk)).rejects.toThrow("need attention");
    expect(desk.shown.join("\n")).toContain("Update the MindGraph package first.");
    expect(registered("opencode")).toEqual([MISE_NODE, "/usr/bin/mindgraph-mcp", "desktop-agent", "opencode"]);
  });

  it("removes automatic links into an agent's own Space and records them", async () => {
    writeConsent((store) => {
      store.roots.push(
        { root: path.join(tmp, "a"), kind: "repo", repositories: [{ root: path.join(tmp, "a"), repo_id: "github.com/acme/a", space_uid: "space:agent:codex" }], consented_at: "2026-11-01T00:00:00Z", consented_with: { command: "desktop-auto", version: "0.36.0" } },
        { root: path.join(tmp, "b"), kind: "repo", repositories: [{ root: path.join(tmp, "b"), repo_id: "github.com/acme/b", space_uid: "space:project:b" }], consented_at: "2026-11-01T00:00:00Z", consented_with: { command: "desktop-auto", version: "0.36.0" } },
      );
    }, { env });
    const desk = io({ stdin: { isTTY: false }, stdout: { isTTY: false } });
    await runDesktop(["reconcile", "--dry-run"], desk);
    expect(loadConsentStore(env).store!.roots).toHaveLength(2);
    await runDesktop(["reconcile"], desk);
    expect(loadConsentStore(env).store!.roots.map(r => r.repositories[0].space_uid)).toEqual(["space:project:b"]);
    const runtime = path.join(env.MINDGRAPH_HOME!, "runtime");
    const [record] = fs.readdirSync(runtime).filter(f => f.startsWith("removed-links-"));
    const saved = JSON.parse(fs.readFileSync(path.join(runtime, record), "utf8"));
    expect(saved.roots.map((r: { root: string }) => r.root)).toEqual([path.join(tmp, "a")]);
    expect(fs.statSync(path.join(runtime, record)).mode & 0o777).toBe(0o600);
  });

  it("refreshes session hooks only in accounts that have them, and never passes a browser sign-in's token", async () => {
    const { saveDeviceAuth } = await import("../src/device-auth.js");
    const { installCodexHooks } = await import("../src/hook-installer.js");
    saveDeviceAuth({
      v: 1, baseUrl: "http://127.0.0.1:9", dashboardUrl: "http://127.0.0.1:9", orgId: "org_x", accountId: "a", grantId: "g",
      clientId: "mindgraph-omarchy", accessToken: "mg_test_not_real", refreshToken: "mg_test_not_real_refresh",
      expiresAt: Date.now() + 3_600_000, scopes: ["graph:read"], updatedAt: new Date().toISOString(),
    }, env);
    seed("claude", packagedBin, ["desktop-agent", "claude-code"]);
    seed("codex", packagedBin, ["desktop-agent", "codex"]);
    const keyLog = path.join(tmp, "key.log");
    const desk = io({ stdin: { isTTY: false }, stdout: { isTTY: false }, env: { ...env, FAKE_KEY_LOG: keyLog } });
    // Neither account has MindGraph's hooks (never installed, or removed
    // with uninstall-hooks): reconcile leaves both as they are.
    await runDesktop(["reconcile"], desk);
    expect(fs.existsSync(packagedLog)).toBe(false);
    expect(desk.shown.filter(l => l.includes("were left that way; desktop setup offers them"))).toHaveLength(2);
    // Codex has them: only Codex is refreshed, and no key reaches install-hooks.
    installCodexHooks("user", undefined, env.CODEX_HOME!, { packaged: true });
    await runDesktop(["reconcile"], desk);
    expect(fs.readFileSync(packagedLog, "utf8").trim().split("\n")).toEqual(["install-hooks --harness codex --scope user org=org_x"]);
    expect(fs.readFileSync(keyLog, "utf8").trim().split("\n")).toEqual([""]);
  });

  it("rewrites the menu block only when its content changes", async () => {
    const menuDir = path.join(env.HOME!, ".config", "omarchy", "extensions");
    fs.mkdirSync(menuDir, { recursive: true });
    const menu = path.join(menuDir, "omarchy-menu.jsonc");
    const desk = io({ stdin: { isTTY: false }, stdout: { isTTY: false } });
    // No block: reconcile does not add one.
    fs.writeFileSync(menu, "{\n}\n");
    await runDesktop(["reconcile"], desk);
    expect(fs.readFileSync(menu, "utf8")).toBe("{\n}\n");
    // An old block is replaced; a current one is left byte for byte.
    const { updateMenu } = await import("../src/omarchy-menu.js");
    updateMenu(true, path.join(env.HOME!, ".config"));
    const old = fs.readFileSync(menu, "utf8");
    await runDesktop(["reconcile", "--dry-run"], desk);
    expect(fs.readFileSync(menu, "utf8")).toBe(old);
    await runDesktop(["reconcile"], desk);
    const current = fs.readFileSync(menu, "utf8");
    expect(current).not.toBe(old);
    const mtime = fs.statSync(menu).mtimeMs;
    await runDesktop(["reconcile"], desk);
    expect(fs.readFileSync(menu, "utf8")).toBe(current);
    expect(fs.statSync(menu).mtimeMs).toBe(mtime);
    expect(desk.shown).toContain("The Omarchy menu is current.");
  });
});

describe("bar widget refresh", () => {
  it("the shipped plugin is a known packaged copy", () => {
    const source = barPluginSource(path.join(__dirname, "..", "src"));
    expect(source).toBeDefined();
    expect(KNOWN_BAR_PLUGIN_HASHES.has(pluginTreeHash(source!))).toBe(true);
  });

  it("replaces only an unedited packaged copy", () => {
    const source = barPluginSource(path.join(__dirname, "..", "src"))!;
    const target = path.join(env.HOME!, ".config", "omarchy", "plugins", "mindgraph.status");
    expect(refreshPackagedBarPlugin({ home: env.HOME, source }).result).toBe("not_installed");
    fs.cpSync(source, target, { recursive: true });
    expect(refreshPackagedBarPlugin({ home: env.HOME, source }).result).toBe("current");
    fs.appendFileSync(path.join(target, "Panel.qml"), "// my change\n");
    const ran: string[][] = [];
    expect(refreshPackagedBarPlugin({ home: env.HOME, source, run: a => { ran.push(a); } }).result).toBe("edited");
    expect(fs.readFileSync(path.join(target, "Panel.qml"), "utf8")).toContain("// my change");
    expect(ran).toEqual([]);
  });
});

describe("desktop setup", () => {
  function signInWithApiKey(orgId?: string): void {
    saveHookEnv({ apiKey: "mg_test_not_real", baseUrl: "https://api.example.invalid", agentId: "u-test", ...(orgId ? { orgId } : {}) }, path.join(env.MINDGRAPH_HOME!));
  }

  it("installs hooks through the registered binary for an API key, passing the org pin only when set", async () => {
    signInWithApiKey("org_pinned");
    seed("claude", MISE_NODE, ["/x/dist/cli.js", "desktop-agent", "claude-code"]);
    const desk = io();
    const result = await configureSelectedAgents(desk, connection(desk), undefined, ["claude", "codex"]);
    expect(result.failed).toEqual([]);
    expect(result.configured).toEqual(["claude", "codex"]);
    expect(registered("claude")).toEqual([packagedBin, "desktop-agent", "claude-code"]);
    expect(registered("codex")).toEqual([packagedBin, "desktop-agent", "codex"]);
    expect(fs.readFileSync(packagedLog, "utf8").trim().split("\n")).toEqual([
      "install-hooks --harness claude-code --scope user org=org_pinned",
      "install-hooks --harness codex --scope user org=org_pinned",
    ]);
    expect(desk.shown.join("\n")).toContain("installed its session hooks");
    expect(backups()).toHaveLength(1);
  });

  it("installs hooks under a browser sign-in, and asks for a Codex review only after a change", async () => {
    const { saveDeviceAuth } = await import("../src/device-auth.js");
    saveDeviceAuth({
      v: 1, baseUrl: "http://127.0.0.1:9", dashboardUrl: "http://127.0.0.1:9", orgId: "org_x", accountId: "a", grantId: "g",
      clientId: "mindgraph-omarchy", accessToken: "mg_test_not_real", refreshToken: "mg_test_not_real_refresh",
      expiresAt: Date.now() + 3_600_000, scopes: ["graph:read"], updatedAt: new Date().toISOString(),
    }, env);
    const desk = io();
    const result = await configureSelectedAgents(desk, connection(desk), undefined, ["codex"]);
    expect(result.configured).toEqual(["codex"]);
    expect(fs.readFileSync(packagedLog, "utf8")).toContain("install-hooks --harness codex --scope user");
    expect(desk.shown).toContain(CODEX_REVIEW_TEXT);
    expect(desk.shown.join("\n")).not.toContain("next MindGraph update");
    // The same entries again: no review line.
    const again = io();
    const unchanged = { ...again, env: { ...again.env, FAKE_HOOKS_UNCHANGED: "1" } };
    await configureSelectedAgents(unchanged, connection(unchanged), undefined, ["codex"]);
    expect(again.shown).not.toContain(CODEX_REVIEW_TEXT);
    expect(again.shown.join("\n")).toContain("installed its session hooks");
  });

  it("reports a foreign entry per app and still configures the others", async () => {
    signInWithApiKey();
    seed("codex", "/opt/other/server", ["--stdio"]);
    const desk = io();
    const result = await configureSelectedAgents({ ...desk, env: { ...env, MINDGRAPH_ORG_ID: "" } }, connection(desk), undefined, ["codex", "opencode"]);
    expect(result.configured).toEqual(["opencode"]);
    expect(result.failed[0].agent).toBe("codex");
    expect(result.failed[0].error).toContain("that MindGraph did not write already exists");
    // The hooks step still ran for Codex: nothing throws before it.
    // No org pin stored: none is passed, so install-hooks keeps whatever it has.
    expect(fs.readFileSync(packagedLog, "utf8")).toContain("install-hooks --harness codex --scope user org=unset");
    expect(registered("codex")).toEqual(["/opt/other/server", "--stdio"]);
  });

  it("refuses --dev-command without a terminal", async () => {
    const desk = io({ stdin: { isTTY: false }, stdout: { isTTY: false } });
    await expect(runDesktop(["setup", "--dev-command", CLI], desk)).rejects.toThrow("--dev-command works only in an interactive desktop setup");
    expect(registered("claude")).toBeUndefined();
  });
});

describe("hook runner install", () => {
  it("refuses a downgrade unless allowed, and keeps the previous runner", () => {
    const source = path.join(tmp, "bundle.cjs");
    fs.writeFileSync(source, "// new bundle\n");
    const home = path.join(tmp, "runner-home");
    const runner = installHookRunner(source, home, "0.38.0");
    expect(() => installHookRunner(source, home, VERSION)).toThrow(HookRunnerDowngradeError);
    expect(fs.readFileSync(`${runner}.version`, "utf8").trim()).toBe("0.38.0");
    fs.writeFileSync(source, "// older bundle\n");
    installHookRunner(source, home, VERSION, { allowDowngrade: true });
    expect(fs.readFileSync(`${runner}.version`, "utf8").trim()).toBe(VERSION);
    expect(fs.readFileSync(`${runner}.prev`, "utf8")).toBe("// new bundle\n");
    expect(fs.readFileSync(`${runner}.prev.version`, "utf8").trim()).toBe("0.38.0");
  });
});

describe("command-aware arguments", () => {
  const argv = (...args: string[]) => ["node", "mindgraph-mcp", ...args];

  it("passes desktop and desktop-agent arguments through untouched", () => {
    for (const args of [
      ["desktop", "bar-status", "--json"],
      ["desktop", "setup", "--from-menu"],
      ["desktop", "widgets", "--json"],
      ["desktop", "exclude", "--remote", "github.com/acme/x"],
      ["desktop", "reconcile", "--dry-run"],
      ["desktop", "setup", "--space", "not-a-space", "--scope", "x", "--help"],
    ]) {
      const parsed = parseArgs(argv(...args));
      expect(parsed.command).toBe("desktop");
      expect(parsed.positionals).toEqual(args.slice(1));
    }
    expect(parseArgs(argv("desktop-agent", "codex")).positionals).toEqual(["codex"]);
  });

  it("parses the installed hook command and refuses unknown flags for commands it owns", () => {
    expect(parseArgs(argv("hook", "--harness", "codex", "--owner", "mindgraph"))).toMatchObject({ command: "hook", harness: "codex" });
    expect(parseArgs(argv("install-hooks", "--harness", "codex", "--clear-org", "--allow-downgrade"))).toMatchObject({ clearOrg: true, allowDowngrade: true });
    expect(parseArgs(argv("off", "--all", "--dry-run")).command).toBe("off");
    expect(() => parseArgs(argv("status", "--jsn"))).toThrow("Unknown option for status: --jsn");
    expect(() => parseArgs(argv("install-hooks", "--harnes", "codex"))).toThrow("Unknown option");
    expect(() => parseArgs(argv("--bogus"))).toThrow("Unknown option for serve");
    expect(parseArgs(argv("--version")).command).toBe("version");
    expect(parseArgs(argv("-V")).command).toBe("version");
  });

  it("--version prints the build id", () => {
    const result = spawnSync(process.execPath, [CLI, "--version"], { env: childEnv({ ...env }), encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+\+g[0-9a-z]+(-dirty)?$/);
  });

  it("an unknown flag exits 1 with a message, and a hook still answers {} and exits 0", () => {
    const status = spawnSync(process.execPath, [CLI, "status", "--jsn"], { env: childEnv({ ...env }), encoding: "utf8" });
    expect(status.status).toBe(1);
    expect(status.stderr).toContain("Unknown option for status: --jsn");
    const hook = spawnSync(process.execPath, [CLI, "hook", "--harness", "codex", "--bogus"], { env: childEnv({ ...env }), encoding: "utf8", input: "{}" });
    expect(hook.stdout.trim()).toBe("{}");
    // A hook fails open: the harness sees no failure.
    expect(hook.status).toBe(0);
  });

  it("desktop bar-status --json still runs through the CLI", () => {
    const result = spawnSync(process.execPath, [CLI, "desktop", "bar-status", "--json"], { env: childEnv({ ...env }), encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toHaveProperty("text");
  });
});

describe("install-hooks org pin", () => {
  function installHooks(extraEnv: NodeJS.ProcessEnv, ...flags: string[]) {
    const projectDir = path.join(tmp, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    return spawnSync(process.execPath, [CLI, "install-hooks", "--harness", "codex", "--scope", "user", ...flags], {
      env: childEnv({ ...env, MINDGRAPH_HOOK_AUTOUPDATE: "off", ...extraEnv }), encoding: "utf8", cwd: projectDir,
    });
  }

  it("keeps the stored org unless --clear-org, and treats an empty MINDGRAPH_ORG_ID as unset", () => {
    const store = env.MINDGRAPH_HOME!;
    saveHookEnv({ apiKey: "mg_test_not_real", orgId: "org_pinned" }, store);
    expect(installHooks({}).status).toBe(0);
    expect(loadHookEnv(store).orgId).toBe("org_pinned");
    expect(installHooks({ MINDGRAPH_ORG_ID: "" }).status).toBe(0);
    expect(loadHookEnv(store).orgId).toBe("org_pinned");
    expect(installHooks({ MINDGRAPH_ORG_ID: "org_other" }).status).toBe(0);
    expect(loadHookEnv(store).orgId).toBe("org_other");
    expect(installHooks({}, "--clear-org").status).toBe(0);
    expect(loadHookEnv(store).orgId).toBeUndefined();
  });

  it("refuses to replace a newer runner without --allow-downgrade", () => {
    const runner = path.join(env.MINDGRAPH_HOME!, "bin", "mindgraph-hook.cjs");
    fs.mkdirSync(path.dirname(runner), { recursive: true });
    fs.writeFileSync(runner, "// newer\n");
    fs.writeFileSync(`${runner}.version`, "99.0.0\n");
    const refused = installHooks({});
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("newer than this MindGraph");
    expect(fs.readFileSync(runner, "utf8")).toBe("// newer\n");
    expect(installHooks({}, "--allow-downgrade").status).toBe(0);
    expect(fs.readFileSync(`${runner}.prev`, "utf8")).toBe("// newer\n");
  });
});

describe("desktop doctor", () => {
  it("is read-only and its JSON is stable", async () => {
    seed("claude", MISE_NODE, ["/x/dist/cli.js", "desktop-agent", "claude-code"]);
    seed("opencode", packagedBin, ["desktop-agent", "opencode"]);
    seed("codex", "npx", ["-y", `mindgraph-mcp@${VERSION}`, "desktop-agent", "codex"]);
    const desk = io({ stdin: { isTTY: false }, stdout: { isTTY: false } });
    const before = fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json"), "utf8");
    await runDesktop(["doctor", "--json"], desk);
    await runDesktop(["doctor", "--json"], desk);
    expect(desk.shown[0]).toBe(desk.shown[1]);
    const report = JSON.parse(desk.shown[0]);
    expect(Object.keys(report)).toEqual(["v", "build", "register", "apps", "service", "signIn", "cwd", "hooks", "runner", "recognition", "presence", "presenceReason"]);
    expect(report.hooks.map((h: { harness: string; owned: number }) => [h.harness, h.owned])).toEqual([["claude-code", 0], ["codex", 0]]);
    expect(report.recognition).toEqual({ entries: 0 });
    expect(report.presence).toBe("held");
    expect(report.presenceReason).toBe("signed_out");
    expect(report.register).toEqual({ command: packagedBin, error: null });
    const byApp = Object.fromEntries(report.apps.map((a: { app: string }) => [a.app, a]));
    expect(Object.keys(byApp.claude)).toEqual(["app", "where", "present", "canonical", "command", "args", "targetExists", "build", "issues"]);
    expect(byApp.claude).toMatchObject({ present: true, canonical: false, targetExists: false });
    expect(byApp.claude.issues.map((i: { level: string }) => i.level)).toContain("error");
    expect(byApp.opencode).toMatchObject({ present: true, canonical: true, targetExists: true, issues: [] });
    expect(byApp.codex.issues).toEqual([expect.objectContaining({ level: "warning" })]);
    expect(byApp.agy).toMatchObject({ present: false });
    expect(report.service.checked).toBe(false);
    expect(report.signIn).toEqual({ state: "signed_out", authMode: null, checkedByService: false });
    expect(report.cwd.state).toBe("off");
    // Nothing was written: no change calls, no backup, the config unchanged.
    const calls = fs.readFileSync(fakeLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as string[]);
    expect(calls.every(c => c[2] === "get" || c[2] === "list")).toBe(true);
    expect(backups()).toEqual([]);
    expect(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json"), "utf8")).toBe(before);
  });

  it("prints a readable report", async () => {
    const desk = io({ stdin: { isTTY: false }, stdout: { isTTY: false } });
    await runDesktop(["doctor"], desk);
    expect(desk.shown[0]).toMatch(/^MindGraph /);
    expect(desk.shown.join("\n")).toContain("Claude Code");
    expect(desk.shown.join("\n")).toContain("Sign-in: signed out");
    expect(desk.shown).toContain("Session presence: not sent while MindGraph is signed out");
    expect(desk.shown).toContain("Session hooks (Codex): not installed");
  });
});

describe("first run on an Omarchy desktop", () => {
  it("adds the menu block with the connection state when none exists, and offers the bar widget once", async () => {
    const configHome = path.join(env.HOME!, ".config");
    fs.mkdirSync(path.join(configHome, "omarchy"), { recursive: true });
    const questions: string[] = [];
    const desk = io({ ask: async (q: string) => { questions.push(q); return "n"; } });
    await firstRunDesktopEntries(desk, true);
    const menu = fs.readFileSync(path.join(configHome, "omarchy", "extensions", "omarchy-menu.jsonc"), "utf8");
    expect(menu).toContain('"trigger.mindgraph.dashboard"');
    expect(questions).toEqual(["Add the MindGraph status widget to the Omarchy bar? [y/N] "]);
    expect(desk.shown).toContain("Add it later with: mindgraph-mcp desktop install-bar");
    await firstRunDesktopEntries(desk, true);
    expect(questions).toHaveLength(1);
    expect(fs.readFileSync(path.join(configHome, "omarchy", "extensions", "omarchy-menu.jsonc"), "utf8")).toBe(menu);
  });

  it("does nothing without Omarchy, or in an evaluation run", async () => {
    const questions: string[] = [];
    const desk = io({ ask: async (q: string) => { questions.push(q); return "y"; } });
    await firstRunDesktopEntries(desk, true);
    expect(fs.existsSync(path.join(env.HOME!, ".config", "omarchy"))).toBe(false);
    fs.mkdirSync(path.join(env.HOME!, ".config", "omarchy"), { recursive: true });
    await firstRunDesktopEntries(io({ env: { ...env, MINDGRAPH_EVAL: "1" }, ask: async (q: string) => { questions.push(q); return "y"; } }), true);
    expect(questions).toEqual([]);
    expect(fs.existsSync(path.join(env.HOME!, ".config", "omarchy", "extensions"))).toBe(false);
  });
});

describe("review fixes", () => {
  const legacy = (h: string) => ["/x/dist/cli.js", "desktop-agent", h];

  it("leaves a turned-off entry alone where the app's CLI would turn it back on", () => {
    fs.writeFileSync(path.join(env.CODEX_HOME!, "fake-codex.json"), JSON.stringify({ [NAME]: { command: MISE_NODE, args: legacy("codex"), enabled: false } }));
    fs.writeFileSync(env.FAKE_AGY_STATE!, JSON.stringify({ [NAME]: { command: MISE_NODE, args: legacy("antigravity"), enabled: false } }));
    const { outcomes } = reconcileRegistrations(env, { agentCommand: packaged(), cwd: tmp });
    for (const app of ["codex", "agy"] as const) {
      const mine = outcomes.find(o => o.app === app)!;
      expect(mine.action).toBe("needs_attention");
      expect(mine.message).toContain("is turned off");
      expect(registered(app)).toEqual([MISE_NODE, ...legacy(HARNESS[app])]);
    }
    expect(backups()).toEqual([]);
    const calls = fs.readFileSync(fakeLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as string[]);
    expect(calls.filter(c => c[2] === "add" || c[2] === "remove")).toEqual([]);
  });

  it("leaves an entry with its own settings alone, and keeps OpenCode's settings when it rewrites in place", () => {
    fs.writeFileSync(path.join(env.CODEX_HOME!, "fake-codex.json"), JSON.stringify({ [NAME]: { command: MISE_NODE, args: legacy("codex"), startup_timeout_sec: 30 } }));
    fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json"), JSON.stringify({ mcpServers: { [NAME]: { type: "stdio", command: MISE_NODE, args: legacy("claude-code"), env: { EXTRA: "1" } } } }));
    fs.writeFileSync(path.join(env.OPENCODE_CONFIG_DIR!, "opencode.json"), JSON.stringify({ mcp: { [NAME]: { type: "local", command: [MISE_NODE, ...legacy("opencode")], enabled: false, environment: { EXTRA: "1" } } } }));
    const { outcomes } = reconcileRegistrations(env, { agentCommand: packaged(), cwd: tmp });
    expect(outcomes.find(o => o.app === "codex")!.message).toContain("has its own settings (startup_timeout_sec)");
    expect(outcomes.find(o => o.app === "claude")!.message).toContain("has its own settings (env)");
    expect(registered("codex")).toEqual([MISE_NODE, ...legacy("codex")]);
    expect(registered("claude")).toEqual([MISE_NODE, ...legacy("claude-code")]);
    expect(outcomes.find(o => o.app === "opencode")!.action).toBe("migrated");
    const entry = JSON.parse(fs.readFileSync(path.join(env.OPENCODE_CONFIG_DIR!, "opencode.json"), "utf8")).mcp[NAME];
    expect(entry).toEqual({ type: "local", command: [packagedBin, "desktop-agent", "opencode"], enabled: false, environment: { EXTRA: "1" } });
  });

  it("treats a Codex entry it cannot read as an error, and adds nothing over it", () => {
    seed("codex", "/opt/other/server", ["--stdio"]);
    const failing = { ...env, FAKE_FAIL: "codex:get" };
    const backup = new RegistrationBackup(failing);
    const [target] = registrationTargets("codex", failing, tmp);
    expect(target.read().state).toBe("error");
    const result = applyRegistration(target, desktopAgentCommand("codex", failing, packaged()), { backup, addMissing: true });
    expect(result.action).toBe("failed");
    expect(result.message).toContain("codex mcp get failed");
    expect(registered("codex")).toEqual(["/opt/other/server", "--stdio"]);
    const calls = fs.readFileSync(fakeLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as string[]);
    expect(calls.filter(c => c[2] !== "get")).toEqual([]);
    expect(backup.used).toBe(false);
  });

  it("never moves an app to an older MindGraph", () => {
    const newer = (h: string) => ["-y", "mindgraph-mcp@0.38.0", "desktop-agent", h];
    seed("codex", "npx", newer("codex"));
    seed("claude", "npx", newer("claude-code"));
    for (const options of [noPackage(), packaged()]) {
      const { outcomes } = reconcileRegistrations(env, { agentCommand: options, cwd: tmp });
      for (const app of ["codex", "claude"] as const) {
        const mine = outcomes.find(o => o.app === app)!;
        expect(mine.action).toBe("needs_attention");
        expect(mine.message).toContain("runs v0.38.0, which is newer than v0.37.1");
        expect(registered(app)).toEqual(["npx", ...newer(HARNESS[app])]);
      }
    }
    expect(backups()).toEqual([]);
    // An older exact npx entry still moves forward.
    seed("codex", "npx", ["-y", "mindgraph-mcp@0.36.0", "desktop-agent", "codex"]);
    const { outcomes } = reconcileRegistrations(env, { agentCommand: packaged(), cwd: tmp });
    expect(outcomes.find(o => o.app === "codex")!.action).toBe("migrated");
    expect(registered("codex")).toEqual([packagedBin, "desktop-agent", "codex"]);
  });

  describe("hook runner refresh from desktop commands", () => {
    const SETTINGS = `${JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node \"$HOME/.mindgraph/bin/mindgraph-hook.cjs\" hook --harness claude-code --owner mindgraph" }] }] } }, null, 2)}\n`;

    function installOldRunner(): { home: string; runner: string; settings: string; bundle: string } {
      const home = path.join(tmp, "hooks-home");
      const old = path.join(tmp, "old-bundle.cjs");
      fs.writeFileSync(old, "// old runner\n");
      const runner = installHookRunner(old, home, "0.30.0");
      const settings = path.join(home, ".claude", "settings.json");
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, SETTINGS);
      const bundle = path.join(tmp, "new-bundle.cjs");
      fs.writeFileSync(bundle, "// new runner\n");
      return { home, runner, settings, bundle };
    }

    it("never copies a runner from a working tree, under any sign-in", async () => {
      const { saveDeviceAuth } = await import("../src/device-auth.js");
      saveDeviceAuth({
        v: 1, baseUrl: "http://127.0.0.1:9", dashboardUrl: "http://127.0.0.1:9", orgId: "org_x", accountId: "a", grantId: "g",
        clientId: "mindgraph-omarchy", accessToken: "mg_test_not_real", refreshToken: "mg_test_not_real_refresh",
        expiresAt: Date.now() + 3_600_000, scopes: ["graph:read"], updatedAt: new Date().toISOString(),
      }, env);
      const { home, runner, settings, bundle } = installOldRunner();
      const before = [runner, `${runner}.version`, settings].map(f => fs.readFileSync(f));
      expect(desktopRunnerRefresh(env, VERSION, bundle, home)()).toBeUndefined();
      expect([runner, `${runner}.version`, settings].map(f => fs.readFileSync(f))).toEqual(before);
    });

    it("refreshes the runner from an installed bundle, under a browser sign-in too", async () => {
      const { saveDeviceAuth } = await import("../src/device-auth.js");
      saveDeviceAuth({
        v: 1, baseUrl: "http://127.0.0.1:9", dashboardUrl: "http://127.0.0.1:9", orgId: "org_x", accountId: "a", grantId: "g",
        clientId: "mindgraph-omarchy", accessToken: "mg_test_not_real", refreshToken: "mg_test_not_real_refresh",
        expiresAt: Date.now() + 3_600_000, scopes: ["graph:read"], updatedAt: new Date().toISOString(),
      }, env);
      const { home, runner, bundle } = installOldRunner();
      expect(desktopRunnerRefresh(env, VERSION, bundle, home, () => true)()).toContain(`Updated the hook runner to v${VERSION}`);
      expect(fs.readFileSync(`${runner}.version`, "utf8").trim()).toBe(VERSION);
    });
  });
});
