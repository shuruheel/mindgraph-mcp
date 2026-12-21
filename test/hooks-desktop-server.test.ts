// 0.37.2: session hooks for the desktop server (`mindgraph-desktop`).
// Matchers for both server names, the stable packaged hook command, hooks
// that never ask Cloud or refresh the sign-in under a browser sign-in, the
// recognition file and what deletes its entries, hook health, the shell
// service and the presence hold.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addExcludedDirectory,
  addExcludedRemote,
  CheckoutResolutionError,
  removeExcludedRemote,
  resolveRuntimeConsent,
  type RemoteResolver,
} from "../src/checkout-recognition.js";
import { runOff, type ConsentIo } from "../src/consent-cli.js";
import { runDesktop, ensureShellService, ORGANIZATION_FOLDER_TEXT, SHELL_SERVICE_MASKED_TEXT } from "../src/desktop.js";
import { connectionFrom, type DesktopIo } from "../src/desktop-setup.js";
import { installHooksWith } from "../src/desktop-agent.js";
import { resolveDesktopCredentialsSync } from "../src/desktop-credentials.js";
import { saveDeviceAuth, type DeviceAuthRecord } from "../src/device-auth.js";
import { readHookHealth, recordHookFailure, recordHookSuccess } from "../src/hook-health.js";
import {
  CLAUDE_POST_TOOL_MATCHER,
  existingRunnerTarget,
  installClaudeHooks,
  installCodexHooks,
  installedRunnerSource,
  installHookRunner,
  inspectUserHooks,
  packagedHookCommand,
  refreshHookRunner,
  refreshOwnedClaudeHooks,
  uninstallClaudeHooks,
  versionSkewNote,
} from "../src/hook-installer.js";
import { readHookStats, runHookCore } from "../src/hook-core.js";
import { mindgraphRuntimeDir } from "../src/hook-env.js";
import type { HookClient } from "../src/claude-hooks.js";
import { loadRecognitionEntries, recordRecognition, type RecognitionEntry } from "../src/recognition-store.js";
import { isMindgraphTool, MINDGRAPH_TOOL_MATCHER, MINDGRAPH_TOOL_PREFIX_RE } from "../src/server-names.js";
import { createShellDaemon, PRESENCE_SERVICE_STOPPED_TEXT, queryShellDaemon, RECOGNITION_REFRESH_MS } from "../src/shell-daemon.js";
import { formatBarStatus, SERVICE_STOPPED_TEXT } from "../src/shell-widgets.js";
import { scopeCacheTenant } from "../src/workspace-scope.js";
import { built, git, makeRepo, tempDir } from "./fixtures/consent.js";
import { childEnv } from "./support/child-env.js";
import { CloudRulesFake } from "./support/cloud-rules-fake.js";

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const ORIGIN = "github.com/acme/widgets";
const SPACE = "space:project:widgets-0123456789ab";
const BASE = "http://127.0.0.1:9";

let tmp: string;
let store: string;
let env: NodeJS.ProcessEnv;
const cleanup: Array<() => unknown> = [];

beforeEach(() => {
  tmp = tempDir("mg-hooks-desktop-");
  store = path.join(tmp, "store");
  fs.mkdirSync(store, { mode: 0o700 });
  // An evaluation run: only a loopback server, and only this store.
  env = { MINDGRAPH_HOME: store, MINDGRAPH_EVAL: "1", HOME: path.join(tmp, "home") };
  fs.mkdirSync(env.HOME!);
});

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function device(overrides: Partial<DeviceAuthRecord> = {}): DeviceAuthRecord {
  return {
    v: 1, baseUrl: BASE, dashboardUrl: BASE, orgId: "org_a", accountId: "acct_a", grantId: "grant_a",
    clientId: "mindgraph-omarchy", accessToken: "mg_test_not_real", refreshToken: "mg_test_not_real_refresh",
    expiresAt: Date.now() + 3_600_000, scopes: ["graph:read"], updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

/** A store with automatic recognition on and a browser sign-in. */
function recognitionOn(): void {
  fs.writeFileSync(
    path.join(store, "hooks.json"),
    `${JSON.stringify({ agentId: "u-test", consent: { v: 1, acknowledged_at: "2026-11-29T00:00:00.000Z", autoRecognize: true, roots: [] } }, null, 2)}\n`,
    { mode: 0o600 },
  );
  saveDeviceAuth(device(), env);
}

function repoWithOrigin(name = "widgets", origin = ORIGIN): string {
  const repo = makeRepo(path.join(tmp, name));
  git(["remote", "add", "origin", `git@${origin.replace("/", ":")}.git`], repo);
  return fs.realpathSync(repo);
}

function entryFor(root: string, origin = ORIGIN, overrides: Partial<RecognitionEntry> = {}): RecognitionEntry {
  return { baseUrl: BASE, orgId: "org_a", account: "acct_a", root, origin, spaceUid: SPACE, recognizedAt: "2026-11-30T00:00:00.000Z", ...overrides };
}

function consentIo(cwd: string): ConsentIo {
  return { stdin: { isTTY: true }, stdout: { isTTY: true }, env, cwd, out: () => {}, err: () => {}, ask: async () => "" };
}

describe("tool names of both MindGraph servers", () => {
  const regex = (pattern: string) => new RegExp(`^(?:${pattern})$`);

  it("matches mcp__mindgraph__ and mcp__mindgraph-desktop__, never a hosted connector", () => {
    for (const name of ["mcp__mindgraph-desktop__mindgraph_plan", "mcp__mindgraph__mindgraph_plan"]) {
      expect(MINDGRAPH_TOOL_PREFIX_RE.test(name), name).toBe(true);
      expect(isMindgraphTool(name)).toBe(true);
      expect(regex(MINDGRAPH_TOOL_MATCHER).test(name), name).toBe(true);
      expect(regex(CLAUDE_POST_TOOL_MATCHER).test(name), name).toBe(true);
    }
    for (const name of ["mcp__claude_ai_MindGraph__search", "mcp__mindgraphx__plan", "mcp__other__mindgraph_plan"]) {
      expect(MINDGRAPH_TOOL_PREFIX_RE.test(name), name).toBe(false);
      expect(regex(MINDGRAPH_TOOL_MATCHER).test(name), name).toBe(false);
      expect(regex(CLAUDE_POST_TOOL_MATCHER).test(name), name).toBe(false);
    }
  });

  it("writes the matcher into the PreToolUse entry of both harnesses", () => {
    const project = path.join(tmp, "project");
    installClaudeHooks("project", project);
    installCodexHooks("project", project);
    for (const file of [path.join(project, ".claude", "settings.json"), path.join(project, ".codex", "hooks.json")]) {
      const settings = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(settings.hooks.PreToolUse[0].matcher).toBe(MINDGRAPH_TOOL_MATCHER);
    }
  });

  it("PreToolUse acts on a desktop server tool and ignores a hosted one", async () => {
    const repo = makeRepo(path.join(tmp, "pre-tool"));
    const on = { state: "on", reason: "consented", directory: repo, root: repo, kind: "repo", repo: { root: repo, repo_id: ORIGIN, space_uid: SPACE }, space_uid: SPACE, repositories: [{ root: repo, repo_id: ORIGIN, space_uid: SPACE }], storeAcknowledged: true } as const;
    const kind = async (tool: string) =>
      (await runHookCore(
        { hook_event_name: "PreToolUse", session_id: "pre-1", cwd: repo, tool_name: tool, tool_input: { action: "read" } },
        {} as HookClient,
        { harness: "claude-code", runtimeDir: path.join(tmp, "runtime"), consent: on as never },
      )).kind;
    expect(await kind("mcp__mindgraph-desktop__mindgraph_plan")).not.toBe("noop");
    expect(await kind("mcp__claude_ai_MindGraph__search")).toBe("noop");
  });
});

describe("the stable packaged hook command", () => {
  const STABLE = "sh -c '[ -x /usr/bin/mindgraph-mcp ] || exit 0; exec /usr/bin/mindgraph-mcp hook --harness claude-code --owner mindgraph'";

  it("is one fixed string per harness with no event and no version", () => {
    expect(packagedHookCommand("claude-code")).toBe(STABLE);
    expect(packagedHookCommand("codex")).toBe(STABLE.replace("claude-code", "codex"));
  });

  it("is written for a packaged install, kept by a refresh, and recognised as owned", () => {
    const project = path.join(tmp, "project");
    installClaudeHooks("project", project, {}, { packaged: true });
    const file = path.join(project, ".claude", "settings.json");
    const settings = JSON.parse(fs.readFileSync(file, "utf8"));
    const commands = Object.values(settings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>)
      .flatMap((entries) => entries.flatMap((entry) => entry.hooks.map((hook) => hook.command)));
    expect(new Set(commands)).toEqual(new Set([STABLE]));
    expect(existingRunnerTarget(settings)).toEqual({ packaged: true });
    // The self-heal refresh keeps the packaged form.
    const before = fs.readFileSync(file);
    refreshOwnedClaudeHooks(project, env.HOME, ["project"]);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(uninstallClaudeHooks("project", project).removed).toBe(commands.length);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).hooks).toEqual({});
  });

  it.runIf(built(CLI))("uninstall-hooks removes it from Codex", () => {
    const codexHome = path.join(tmp, "codex-home");
    installCodexHooks("user", undefined, codexHome, { packaged: true });
    const file = path.join(codexHome, "hooks.json");
    expect(fs.readFileSync(file, "utf8")).toContain(packagedHookCommand("codex").replace(/'/g, "'"));
    const result = spawnSync(process.execPath, [CLI, "uninstall-hooks", "--harness", "codex", "--scope", "user"], {
      env: childEnv({ PATH: process.env.PATH ?? "", HOME: env.HOME!, MINDGRAPH_HOME: store, CODEX_HOME: codexHome }),
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Removed 5 MindGraph Codex hooks");
    expect(fs.readFileSync(file, "utf8")).not.toContain("--owner mindgraph");
  });

  it("leaves Codex's hooks.json byte-identical on a second install and reports no change", () => {
    const codexHome = path.join(tmp, "codex-home");
    const first = installCodexHooks("user", undefined, codexHome, { packaged: true });
    const file = path.join(codexHome, "hooks.json");
    const bytes = fs.readFileSync(file);
    const mtime = fs.statSync(file).mtimeMs;
    const second = installCodexHooks("user", undefined, codexHome, { packaged: true });
    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
  });

  it.runIf(built(CLI))("install-hooks prints the no-change line the setup looks for", () => {
    const codexHome = path.join(tmp, "codex-home");
    const run = () => spawnSync(process.execPath, [CLI, "install-hooks", "--harness", "codex", "--scope", "user"], {
      env: childEnv({ PATH: process.env.PATH ?? "", HOME: env.HOME!, MINDGRAPH_HOME: store, CODEX_HOME: codexHome }),
      encoding: "utf8",
    });
    const first = run();
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toMatch(/Installed \d+ and refreshed \d+ MindGraph Codex hook entries/);
    const second = run();
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("No change: the MindGraph Codex hook entries");
  });

  it("doctor reads the entries and Codex's review records", () => {
    const codexHome = path.join(tmp, "codex-home");
    installCodexHooks("user", undefined, codexHome, { packaged: true });
    const file = path.join(codexHome, "hooks.json");
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      `[hooks.state.${JSON.stringify(`${file}:pre_tool_use:0:0`)}]\ntrusted_hash = "x"\nenabled = true\n\n` +
        `[hooks.state.${JSON.stringify(`${file}:stop:0:0`)}]\ntrusted_hash = "y"\n`,
    );
    const report = inspectUserHooks("codex", { ...env, CODEX_HOME: codexHome }, true);
    expect(report).toMatchObject({ owned: 5, form: "packaged", canonical: true, codexReview: { reviewed: 2, enabled: 1 } });
    expect(inspectUserHooks("codex", { ...env, CODEX_HOME: codexHome }, false).canonical).toBe(false);
  });
});

describe.runIf(built(CLI))("a browser sign-in's token is never stored as a hook key", () => {
  function install(stored?: string) {
    const codexHome = path.join(tmp, "codex-home");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(store, "hooks.json"),
      `${JSON.stringify({ agentId: "u-test", ...(stored ? { apiKey: stored } : {}) }, null, 2)}\n`,
      { mode: 0o600 },
    );
    saveDeviceAuth(device({ accessToken: "mg_test_device_token" }), env);
    const childEnvironment = childEnv({ PATH: process.env.PATH ?? "", HOME: env.HOME!, MINDGRAPH_HOME: store, CODEX_HOME: codexHome });
    // The connection as setup and reconcile build it.
    const saved = connectionFrom(resolveDesktopCredentialsSync(env));
    expect(saved.source).toBe("device_grant");
    const outcome = installHooksWith({ command: process.execPath, args: [CLI, "desktop-agent", "codex"] }, "codex", childEnvironment, saved, tmp);
    expect(outcome.problem).toBeUndefined();
    return JSON.parse(fs.readFileSync(path.join(store, "hooks.json"), "utf8")) as Record<string, unknown>;
  }

  it("setup or reconcile leaves hooks.json without a key", () => {
    const stored = install();
    expect(stored.apiKey).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain("mg_test_device_token");
  });

  it("a key stored before is left as it was", () => {
    expect(install("mg_test_stored_key").apiKey).toBe("mg_test_stored_key");
  });
});

describe("the pinned runner of npm installs follows build ids", () => {
  function runnerWith(version: string): { home: string; bundle: string } {
    const home = path.join(tmp, "runner-home");
    const old = path.join(tmp, "old.cjs");
    fs.writeFileSync(old, "// old\n");
    installHookRunner(old, home, version);
    const bundle = path.join(tmp, "new.cjs");
    fs.writeFileSync(bundle, "// new\n");
    return { home, bundle };
  }

  it("refreshes another build of the same version and keeps the same build", () => {
    const { home, bundle } = runnerWith("0.37.2+gaaaaaaa");
    expect(refreshHookRunner("0.37.2+gaaaaaaa", bundle, home)).toMatchObject({ refreshed: false, reason: "current" });
    expect(refreshHookRunner("0.37.2+gbbbbbbb", bundle, home)).toMatchObject({ refreshed: true, reason: "updated" });
    expect(refreshHookRunner("0.37.1+gccccccc", bundle, home)).toMatchObject({ refreshed: false, reason: "downgrade" });
    // A plain version and a build of it are the same release.
    expect(refreshHookRunner("0.37.2", bundle, home)).toMatchObject({ refreshed: false, reason: "current" });
    expect(versionSkewNote("0.37.2", home)).toBeUndefined();
  });

  it("copies only from an installed bundle, never a working tree", () => {
    const npx = path.join(tmp, "cache", "_npx", "abc", "node_modules", "mindgraph-mcp", "dist", "cli.js");
    const global = path.join(tmp, "lib", "node_modules", "mindgraph-mcp", "dist", "cli.js");
    const checkout = path.join(tmp, "mindgraph-mcp", "dist", "cli.js");
    for (const file of [npx, global, checkout]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "//\n");
    }
    expect(installedRunnerSource(npx)).toBe(true);
    expect(installedRunnerSource(global)).toBe(true);
    expect(installedRunnerSource(checkout)).toBe(false);
    expect(installedRunnerSource(path.join(tmp, "absent.cjs"))).toBe(false);
  });
});

describe("recognition for hooks without asking Cloud", () => {
  it("is on only with an entry for this connection, root and origin", async () => {
    recognitionOn();
    const repo = repoWithOrigin();
    expect((await resolveRuntimeConsent(repo, { env, local: true })).state).toBe("off");
    recordRecognition(entryFor(repo, ORIGIN, { orgId: "org_other" }), env);
    expect((await resolveRuntimeConsent(repo, { env, local: true })).state).toBe("off");
    recordRecognition(entryFor(repo), env);
    const on = await resolveRuntimeConsent(repo, { env, local: true });
    expect(on).toMatchObject({ state: "on", root: repo, space_uid: SPACE });
  });

  it("checks every opt-out first", async () => {
    recognitionOn();
    const repo = repoWithOrigin();
    recordRecognition(entryFor(repo), env);
    expect((await resolveRuntimeConsent(repo, { env: { ...env, MINDGRAPH_HOOKS: "off" }, local: true })).state).toBe("off");
  });

  it("is written by a network recognition, but not when an opt-out was written during the lookup", async () => {
    recognitionOn();
    const repo = repoWithOrigin();
    const resolveRemote: RemoteResolver = () => ({ status: "matched", orgId: "org_a", spaceUid: SPACE, repoUid: "r" });
    expect((await resolveRuntimeConsent(repo, { env, resolveRemote })).state).toBe("on");
    expect(loadRecognitionEntries(env)).toEqual([expect.objectContaining({ root: repo, origin: ORIGIN, orgId: "org_a", account: "acct_a" })]);

    const other = repoWithOrigin("gadgets", "github.com/acme/gadgets");
    const racing: RemoteResolver = () => {
      addExcludedDirectory(path.join(tmp, "unrelated"), env);
      return { status: "matched", orgId: "org_a", spaceUid: SPACE, repoUid: "r" };
    };
    fs.mkdirSync(path.join(tmp, "unrelated"));
    await resolveRuntimeConsent(other, { env, resolveRemote: racing });
    expect(loadRecognitionEntries(env).map((e) => e.origin)).toEqual([ORIGIN]);
  });

  it("is deleted when Cloud answers that the repository is not recognised, and kept when it could not check", async () => {
    recognitionOn();
    const repo = repoWithOrigin();
    recordRecognition(entryFor(repo), env);
    const unreachable: RemoteResolver = () => { throw new Error("offline"); };
    expect(await resolveRuntimeConsent(repo, { env, resolveRemote: unreachable })).toMatchObject({ state: "off", reason: "could_not_check" });
    expect(loadRecognitionEntries(env)).toHaveLength(1);
    fs.mkdirSync(path.join(repo, "src"));
    const notRecognised: RemoteResolver = () => { throw new CheckoutResolutionError(404); };
    expect((await resolveRuntimeConsent(path.join(repo, "src"), { env, resolveRemote: notRecognised })).state).toBe("off");
    expect(loadRecognitionEntries(env)).toEqual([]);
    expect((await resolveRuntimeConsent(repo, { env, local: true })).state).toBe("off");
  });

  it("off, exclusion edits, recognition off, disconnect and a sign-in elsewhere delete entries", async () => {
    recognitionOn();
    const a = repoWithOrigin("a", "github.com/acme/a");
    const b = repoWithOrigin("b", "github.com/acme/b");
    const c = repoWithOrigin("c", "github.com/acme/c");
    for (const [root, origin] of [[a, "github.com/acme/a"], [b, "github.com/acme/b"], [c, "github.com/acme/c"]]) {
      recordRecognition(entryFor(root, origin), env);
    }
    // off in a subdirectory of a
    fs.mkdirSync(path.join(a, "src"));
    expect(await runOff(path.join(a, "src"), consentIo(a))).toBe(0);
    expect(loadRecognitionEntries(env).map((e) => e.root)).toEqual([b, c]);
    expect((await resolveRuntimeConsent(a, { env, local: true })).state).toBe("off");
    // an origin exclusion
    addExcludedRemote("github.com/acme/b", env);
    expect(loadRecognitionEntries(env).map((e) => e.root)).toEqual([c]);
    expect((await resolveRuntimeConsent(b, { env, local: true })).state).toBe("off");
    // include does not bring an entry back
    removeExcludedRemote("github.com/acme/b", env);
    expect(loadRecognitionEntries(env).map((e) => e.root)).toEqual([c]);
    // a directory exclusion through the desktop command
    const io = desktopIo(c);
    await runDesktop(["exclude", c], io);
    expect(loadRecognitionEntries(env)).toEqual([]);

    recordRecognition(entryFor(c, "github.com/acme/c"), env);
    await runDesktop(["recognition", "off"], io);
    expect(loadRecognitionEntries(env)).toEqual([]);

    recordRecognition(entryFor(c, "github.com/acme/c"), env);
    saveDeviceAuth(device({ accessToken: "mg_test_not_real_2" }), env);
    expect(loadRecognitionEntries(env)).toHaveLength(1);
    saveDeviceAuth(device({ orgId: "org_b" }), env);
    expect(loadRecognitionEntries(env)).toEqual([]);
  });
});

function desktopIo(cwd: string, shown: string[] = []): DesktopIo {
  return {
    stdin: { isTTY: false } as DesktopIo["stdin"],
    stdout: { isTTY: false } as DesktopIo["stdout"],
    env,
    cwd,
    out: (line: string) => void shown.push(line),
    ask: async () => "",
  } as unknown as DesktopIo;
}

describe("the scope cache's tenant", () => {
  it("is the same across token rotations and differs per org, grant or key", () => {
    const one = scopeCacheTenant(BASE, "org_a", { grantId: "grant_a", accountId: "acct_a", apiKey: "token-1" });
    expect(scopeCacheTenant(BASE, "org_a", { grantId: "grant_a", accountId: "acct_a", apiKey: "token-2" })).toBe(one);
    expect(scopeCacheTenant(BASE, "org_b", { grantId: "grant_a", apiKey: "token-1" })).not.toBe(one);
    expect(scopeCacheTenant(BASE, "org_a", { grantId: "grant_b", apiKey: "token-1" })).not.toBe(one);
    expect(scopeCacheTenant(BASE, "org_a", { apiKey: "mg_test_not_real_1" })).not.toBe(
      scopeCacheTenant(BASE, "org_a", { apiKey: "mg_test_not_real_2" }),
    );
  });
});

describe("hook health", () => {
  it("is kept per harness and cleared only by a success", () => {
    recordHookFailure("codex", "token-expired: the stored sign-in has expired.", env);
    recordHookFailure("claude-code", "no-api-key", env);
    recordHookFailure("codex", "token-expired: again", env);
    let health = readHookHealth(env)!;
    expect(health.codex).toMatchObject({ consecutiveFailures: 2, lastError: "token-expired: again" });
    expect(health["claude-code"]).toMatchObject({ consecutiveFailures: 1 });
    recordHookSuccess("claude-code", env);
    health = readHookHealth(env)!;
    expect(health["claude-code"].consecutiveFailures).toBe(0);
    expect(health.codex.consecutiveFailures).toBe(2);
    // The top level still reads as the last record written (older readers).
    const raw = JSON.parse(fs.readFileSync(path.join(store, "runtime", "hook-health.json"), "utf8"));
    expect(raw).toMatchObject({ harness: "claude-code", consecutiveFailures: 0 });
  });
});

/** Spawn the hook runner with one event. */
function runHook(hookEnv: Record<string, string>, cwd: string, input: Record<string, unknown>, harness = "claude-code") {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "hook", "--harness", harness], { cwd, env: hookEnv });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify({ session_id: "s-1", cwd, ...input }));
  });
}

describe.runIf(built(CLI))("a hook process under a browser sign-in", () => {
  async function signedIn() {
    const fake = await CloudRulesFake.start({ repositories: [{ id: "repo-1", fullName: "acme/widgets" }] });
    cleanup.push(() => fake.close());
    const repo = repoWithOrigin();
    fs.writeFileSync(
      path.join(store, "hooks.json"),
      `${JSON.stringify({ agentId: "u-test", consent: { v: 1, acknowledged_at: "2026-11-29T00:00:00.000Z", autoRecognize: true, roots: [] } }, null, 2)}\n`,
      { mode: 0o600 },
    );
    const session = fake.issueDeviceSession();
    const hookEnv = childEnv({
      PATH: process.env.PATH ?? "",
      HOME: env.HOME!,
      MINDGRAPH_HOME: store,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      MINDGRAPH_SKIP_MCP_REGISTRATION_CHECK: "1",
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    });
    saveDeviceAuth(session, hookEnv);
    return { fake, repo, session, hookEnv };
  }

  const recognitionOrToken = (p: string) => p === "/v1/checkouts/resolve" || p.startsWith("/oauth/") || p.includes("token");

  it("makes no recognition and no token call; with no entry the repository is off and nothing is sent", async () => {
    const { fake, repo, hookEnv } = await signedIn();
    for (const event of [
      { hook_event_name: "SessionStart", source: "startup" },
      { hook_event_name: "PreToolUse", tool_name: "mcp__mindgraph-desktop__mindgraph_plan", tool_input: {} },
      { hook_event_name: "Stop" },
    ]) {
      const result = await runHook(hookEnv, repo, event);
      expect(result.code, result.stderr).toBe(0);
    }
    expect(fake.requests).toEqual([]);
  }, 60_000);

  it("with an entry the session is on, and still no recognition or token call is made", async () => {
    const { fake, repo, session, hookEnv } = await signedIn();
    recordRecognition({ ...entryFor(repo), baseUrl: session.baseUrl, orgId: session.orgId!, account: session.accountId! }, hookEnv);
    const result = await runHook(hookEnv, repo, { hook_event_name: "SessionStart", source: "startup" });
    expect(result.code, result.stderr).toBe(0);
    expect(fake.requests.length).toBeGreaterThan(0);
    expect(fake.requests.filter((r) => recognitionOrToken(r.path))).toEqual([]);
    expect(fake.requests.every((r) => r.credential === "device")).toBe(true);
  }, 60_000);

  it("with an entry and an expired token the hook fails open: no refresh, no request, and health says why", async () => {
    const { fake, repo, session, hookEnv } = await signedIn();
    saveDeviceAuth({ ...session, expiresAt: Date.now() - 1_000 }, hookEnv);
    recordRecognition({ ...entryFor(repo), baseUrl: session.baseUrl, orgId: session.orgId!, account: session.accountId! }, hookEnv);
    const result = await runHook(hookEnv, repo, { hook_event_name: "SessionStart", source: "startup" });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("{}");
    expect(result.stderr).toMatch(/mindgraph-hook: token-expired/);
    expect(String(readHookHealth(hookEnv)!["claude-code"].lastError)).toContain("token-expired");
    expect(fake.requests).toEqual([]);
  }, 60_000);

  it("a local-only event keeps the last error; an authenticated success clears it", async () => {
    const { repo, session, hookEnv } = await signedIn();
    recordRecognition({ ...entryFor(repo), baseUrl: session.baseUrl, orgId: session.orgId!, account: session.accountId! }, hookEnv);
    recordHookFailure("claude-code", "token-expired: earlier", hookEnv);
    const local = await runHook(hookEnv, repo, { hook_event_name: "TaskCreated" });
    expect(local.code, local.stderr).toBe(0);
    expect(readHookHealth(hookEnv)!["claude-code"]).toMatchObject({ consecutiveFailures: 1, lastError: "token-expired: earlier" });
    const start = await runHook(hookEnv, repo, { hook_event_name: "SessionStart", source: "startup" });
    expect(start.code, start.stderr).toBe(0);
    expect(readHookHealth(hookEnv)!["claude-code"].consecutiveFailures).toBe(0);
  }, 60_000);

  it("after off in the repository, the next hook event reads off without asking Cloud", async () => {
    const { fake, repo, session, hookEnv } = await signedIn();
    recordRecognition({ ...entryFor(repo), baseUrl: session.baseUrl, orgId: session.orgId!, account: session.accountId! }, hookEnv);
    expect(await runOff(repo, { ...consentIo(repo), env: hookEnv })).toBe(0);
    fake.clearRequests();
    const result = await runHook(hookEnv, repo, { hook_event_name: "SessionStart", source: "startup" });
    expect(result.code, result.stderr).toBe(0);
    expect(fake.requests).toEqual([]);
  }, 60_000);

  /** Every lifecycle event, shaped as each harness sends it. */
  function lifecycle(harness: string, sid: string, transcript: string): Record<string, unknown>[] {
    const tool = "mcp__mindgraph-desktop__mindgraph_retrieve";
    const toolInput = { action: "text", query: "widgets", limit: 5 };
    if (harness === "codex") {
      const base = { session_id: sid, model: "gpt-test", transcript_path: null, permission_mode: "default" };
      return [
        { ...base, hook_event_name: "SessionStart", source: "startup" },
        { ...base, hook_event_name: "UserPromptSubmit", turn_id: "turn_1", prompt: "how do widgets work?" },
        { ...base, hook_event_name: "PreToolUse", turn_id: "turn_1", tool_name: tool, tool_use_id: "call_1", tool_input: toolInput },
        { ...base, hook_event_name: "PostToolUse", turn_id: "turn_1", tool_name: tool, tool_use_id: "call_1", tool_input: toolInput, tool_response: { content: [{ type: "text", text: "[]" }] } },
        { ...base, hook_event_name: "Stop", turn_id: "turn_1", stop_hook_active: false, last_assistant_message: "done" },
        { ...base, hook_event_name: "SessionEnd", reason: "exit" },
      ];
    }
    const base = { session_id: sid, transcript_path: transcript, permission_mode: "default" };
    return [
      { ...base, hook_event_name: "SessionStart", source: "startup" },
      { ...base, hook_event_name: "UserPromptSubmit", prompt: "how do widgets work?" },
      { ...base, hook_event_name: "PreToolUse", tool_name: tool, tool_use_id: "toolu_1", tool_input: toolInput },
      { ...base, hook_event_name: "PostToolUse", tool_name: tool, tool_use_id: "toolu_1", tool_input: toolInput, tool_response: [{ type: "text", text: "[]" }] },
      { ...base, hook_event_name: "Stop", stop_hook_active: false },
      { ...base, hook_event_name: "SessionEnd", reason: "prompt_input_exit" },
    ];
  }

  for (const harness of ["claude-code", "codex"]) {
    it(`${harness}: no event of a recognised session asks Cloud or the token endpoint`, async () => {
      const { fake, repo, session, hookEnv } = await signedIn();
      recordRecognition({ ...entryFor(repo), baseUrl: session.baseUrl, orgId: session.orgId!, account: session.accountId! }, hookEnv);
      const transcript = path.join(tmp, "transcript.jsonl");
      fs.writeFileSync(transcript, "");
      const sid = `all-events-${harness}`;
      for (const event of lifecycle(harness, sid, transcript)) {
        const result = await runHook(hookEnv, repo, event, harness);
        expect(result.code, result.stderr).toBe(0);
        expect(() => JSON.parse(result.stdout)).not.toThrow();
      }
      const tokenPath = new URL(fake.tokenEndpoint).pathname;
      expect(fake.requests.length).toBeGreaterThan(0);
      expect(fake.requests.filter((r) => r.path === "/v1/checkouts/resolve" || r.path === tokenPath || recognitionOrToken(r.path))).toEqual([]);
      expect(fake.requests.every((r) => r.credential === "device")).toBe(true);
      expect(readHookStats(sid, { runtimeDir: mindgraphRuntimeDir(hookEnv) })?.events.PreToolUse?.count).toBe(1);
    }, 120_000);

    it(`${harness}: after off, and with an expired token, no event sends anything`, async () => {
      const { fake, repo, session, hookEnv } = await signedIn();
      const entry = { ...entryFor(repo), baseUrl: session.baseUrl, orgId: session.orgId!, account: session.accountId! };
      recordRecognition(entry, hookEnv);
      saveDeviceAuth({ ...session, expiresAt: Date.now() - 1_000 }, hookEnv);
      for (const event of lifecycle(harness, `expired-${harness}`, path.join(tmp, "t.jsonl"))) {
        const result = await runHook(hookEnv, repo, event, harness);
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe("{}");
      }
      expect(fake.requests).toEqual([]);
      expect(String(readHookHealth(hookEnv)![harness].lastError)).toContain("token-expired");

      saveDeviceAuth(session, hookEnv);
      expect(await runOff(repo, { ...consentIo(repo), env: hookEnv })).toBe(0);
      expect(loadRecognitionEntries(hookEnv).filter((e) => e.root === repo)).toEqual([]);
      fake.clearRequests();
      for (const event of lifecycle(harness, `off-${harness}`, path.join(tmp, "t.jsonl"))) {
        const result = await runHook(hookEnv, repo, event, harness);
        expect(result.code, result.stderr).toBe(0);
      }
      expect(fake.requests).toEqual([]);
    }, 120_000);
  }
});

describe("the shell service and presence", () => {
  function fakeSystemctl(state: { load: string; unitFile: string; active: string }): { dir: string; log: string } {
    const dir = path.join(tmp, "bin");
    fs.mkdirSync(dir, { recursive: true });
    const log = path.join(tmp, "systemctl.log");
    fs.writeFileSync(
      path.join(dir, "systemctl"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncase "$*" in *show*) printf 'ExecStart={ path=/usr/bin/mindgraph-mcp ; argv[]=/usr/bin/mindgraph-mcp desktop shell-daemon ; }\\nLoadState=${state.load}\\nUnitFileState=${state.unitFile}\\nActiveState=${state.active}\\n';; esac\nexit 0\n`,
      { mode: 0o755 },
    );
    return { dir, log };
  }

  function serviceIo(dir: string, shown: string[]): DesktopIo {
    const io = desktopIo(tmp, shown);
    return { ...io, env: { ...env, MINDGRAPH_EVAL: undefined, PATH: `${dir}:${process.env.PATH ?? ""}` } } as DesktopIo;
  }

  it("welcome's step turns on a stopped service without asking", () => {
    const { dir, log } = fakeSystemctl({ load: "loaded", unitFile: "disabled", active: "inactive" });
    const shown: string[] = [];
    ensureShellService(serviceIo(dir, shown));
    expect(fs.readFileSync(log, "utf8")).toContain("--user enable --now mindgraph-shell.service");
    expect(shown.join("\n")).toContain("Turned on MindGraph's bar service");
  });

  it("leaves a masked unit alone and says how to turn it back on", () => {
    const { dir, log } = fakeSystemctl({ load: "masked", unitFile: "masked", active: "inactive" });
    const shown: string[] = [];
    ensureShellService(serviceIo(dir, shown));
    expect(fs.readFileSync(log, "utf8")).not.toContain("enable");
    expect(shown).toEqual([SHELL_SERVICE_MASKED_TEXT]);
  });

  it("does nothing when the service runs", () => {
    const { dir, log } = fakeSystemctl({ load: "loaded", unitFile: "enabled", active: "active" });
    const shown: string[] = [];
    ensureShellService(serviceIo(dir, shown));
    expect(fs.readFileSync(log, "utf8")).not.toContain("enable");
    expect(shown).toEqual([]);
  });

  it("the bar says session hooks will skip while the service is stopped", () => {
    const bar = formatBarStatus({ connected: true, serviceStopped: true });
    expect(bar.tooltip).toContain(SERVICE_STOPPED_TEXT);
    expect(formatBarStatus({ connected: true }).tooltip).not.toContain(SERVICE_STOPPED_TEXT);
  });

  it("status says presence is not sent while the shell service is not running", async () => {
    saveDeviceAuth(device(), env);
    const shown: string[] = [];
    await runDesktop(["status"], desktopIo(tmp, shown));
    expect(shown).toEqual(["connected (device_grant)", PRESENCE_SERVICE_STOPPED_TEXT, `This folder: ${ORGANIZATION_FOLDER_TEXT}`]);
  });

  it("the daemon asks a Cloud that does not say presence is private, sends it none, and everything else works", async () => {
    const fake = await CloudRulesFake.start({});
    cleanup.push(() => fake.close());
    const daemonEnv = { ...env, MINDGRAPH_EVAL: "1", XDG_RUNTIME_DIR: path.join(tmp, "run") };
    fs.mkdirSync(daemonEnv.XDG_RUNTIME_DIR, { mode: 0o700 });
    saveDeviceAuth(fake.issueDeviceSession(), daemonEnv);
    const daemon = createShellDaemon({ env: daemonEnv, socketPath: path.join(daemonEnv.XDG_RUNTIME_DIR, "shell.sock"), notify: () => {}, log: () => {} });
    await daemon.start();
    cleanup.push(() => daemon.stop());
    const res = await queryShellDaemon<{ cloudSynced: boolean; cloudError?: string }>(daemon.socketPath, {
      id: "p",
      method: "publish_session_presence",
      params: { sessions: [{ session_key: "k", mindgraph_session_uid: "u", harness: "codex", repo_id: ORIGIN, state: "active" }] },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result.cloudSynced).toBe(false);
    expect(res.result.cloudError).toContain("held until MindGraph Cloud keeps it private");
    await daemon.syncNow();
    const presence = fake.requests.filter((r) => /\/sessions$/.test(r.path) && r.method === "PUT");
    expect(presence).toEqual([]);
    expect(fake.requests.some((r) => r.method === "GET" && r.path === "/v1/work-dashboard/sessions")).toBe(true);
    expect(fake.requests.some((r) => r.path === "/v1/work-dashboard/widgets")).toBe(true);
  }, 30_000);

  it("the daemon re-checks the entry of the repository the MCP server reports, at most every 30 minutes", async () => {
    const clock = { t: Date.now() };
    const checked: string[] = [];
    const daemonEnv = { ...env, XDG_RUNTIME_DIR: path.join(tmp, "run2") };
    fs.mkdirSync(daemonEnv.XDG_RUNTIME_DIR, { mode: 0o700 });
    saveDeviceAuth(device(), daemonEnv);
    const repo = repoWithOrigin();
    recordRecognition(entryFor(repo), daemonEnv);
    recordRecognition(entryFor(path.join(tmp, "idle"), "github.com/acme/idle"), daemonEnv);
    const daemon = createShellDaemon({
      env: daemonEnv,
      socketPath: path.join(daemonEnv.XDG_RUNTIME_DIR, "shell.sock"),
      notify: () => {},
      log: () => {},
      now: () => clock.t,
      fetchFeed: async () => { throw new Error("no feed in this test"); },
      refreshRecognition: async (root) => void checked.push(root),
    });
    await daemon.start();
    cleanup.push(() => daemon.stop());
    expect(await daemon.refreshRecognitionsIfDue()).toBe(0);
    // What the MCP server sends when it starts in a recognised repository.
    const reported = await queryShellDaemon(daemon.socketPath, {
      id: "p",
      method: "report_active_project",
      params: { name: "widgets", repo_id: ORIGIN, space_uid: SPACE, harness: "codex" },
    });
    expect(reported).toMatchObject({ ok: true });
    expect(await daemon.refreshRecognitionsIfDue()).toBe(1);
    expect(checked).toEqual([repo]);
    clock.t += RECOGNITION_REFRESH_MS - 1_000;
    expect(await daemon.refreshRecognitionsIfDue()).toBe(0);
    clock.t += 2_000;
    expect(await daemon.refreshRecognitionsIfDue()).toBe(1);
    expect(checked).toEqual([repo, repo]);
  }, 30_000);
});
