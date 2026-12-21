// A refused MINDGRAPH_HOME never reaches the real store. A MINDGRAPH_HOME that
// is not absolute or sits inside a git work tree used to fall back silently
// to the account's ~/.mindgraph, so a test or scratch run could read and
// overwrite the person's real settings and sign-in. Every reader and writer
// now throws home_refused instead, the CLI and the MCP server exit 78, and
// the account's home is left exactly as it was.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConsentStore, writeConsent } from "../src/consent.js";
import {
  clearDeviceAuth,
  desktopConnectionStatus,
  getValidDesktopToken,
  changeStoredSignIn,
  loadDeviceAuth,
  revokeDeviceAuth,
  saveDeviceAuth,
  tokenLockPath,
  type DeviceAuthRecord,
} from "../src/device-auth.js";
import { resolveDesktopCredentials } from "../src/desktop-credentials.js";
import { loadOrCreateDeviceIdentity } from "../src/device-identity.js";
import {
  gitWorkTreeAbove,
  HOME_REFUSED,
  HOME_REFUSED_EXIT_CODE,
  hookEnvPath,
  loadHookEnv,
  mindgraphConfigDir,
  mindgraphDataDir,
  mindgraphHomeRefusal,
  MindgraphHomeRefusedError,
  mindgraphRuntimeDir,
  resolveMindgraphHome,
  saveHookEnv,
  updateHookConfig,
} from "../src/hook-env.js";
import { loadDesktopExclusions } from "../src/checkout-recognition.js";
import { loadWidgetPreferences, saveWidgetPreferences } from "../src/shell-widgets.js";
import { createShellDaemon } from "../src/shell-daemon.js";
import { childEnv } from "./support/child-env.js";
import { built, makeRepo, makeWorktree, snapshotTree, tempDir } from "./fixtures/consent.js";

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const ENTRY = path.join(__dirname, "..", "dist", "index.js");

const cleanup: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix = "mindgraph-refused-"): string {
  const dir = tempDir(prefix);
  cleanup.push(dir);
  return dir;
}

/** An account home with a real-looking store, standing in for the person's. */
function accountHome(): string {
  const home = scratch("mindgraph-account-");
  const store = path.join(home, ".mindgraph");
  fs.mkdirSync(path.join(store, "runtime"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(store, "hooks.json"), `${JSON.stringify({ apiKey: "mg_account_not_real", agentId: "u-account" })}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(store, "device-auth.json"), `${JSON.stringify(record("account"))}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(store, "device.json"), `${JSON.stringify({ device_id: "account-device", created_at: "2026-01-01T00:00:00Z" })}\n`, { mode: 0o600 });
  vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: home });
  vi.stubEnv("HOME", home);
  return home;
}

function record(tag: string): DeviceAuthRecord {
  return {
    v: 1,
    baseUrl: "http://127.0.0.1:9",
    dashboardUrl: "http://127.0.0.1:9",
    clientId: "mindgraph-omarchy",
    accessToken: `atk_${tag}`,
    refreshToken: `rtk_${tag}`,
    expiresAt: Date.now() - 1_000,
    scopes: ["graph:read"],
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

/** A MINDGRAPH_HOME inside a fresh git repository (not created yet). */
function refusedHome(): string {
  const repo = makeRepo(path.join(scratch(), "repo"));
  return path.join(repo, "scratch", "store");
}

function run(
  args: string[],
  env: Record<string, string>,
  cwd: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end("");
  });
}

describe("a refused MINDGRAPH_HOME fails closed", () => {
  it("throws home_refused from every reader and writer, and leaves the account's home unchanged", async () => {
    const home = accountHome();
    const before = snapshotTree(home);
    const refused = refusedHome();
    const env = { MINDGRAPH_HOME: refused };
    const expectRefused = (what: string, call: () => unknown) => {
      let thrown: unknown;
      try {
        call();
      } catch (error) {
        thrown = error;
      }
      expect(thrown, what).toBeInstanceOf(MindgraphHomeRefusedError);
      expect((thrown as MindgraphHomeRefusedError).code, what).toBe(HOME_REFUSED);
    };

    expectRefused("resolveMindgraphHome", () => resolveMindgraphHome(env));
    expectRefused("mindgraphConfigDir", () => mindgraphConfigDir(env));
    expectRefused("mindgraphDataDir", () => mindgraphDataDir(env));
    expectRefused("mindgraphRuntimeDir", () => mindgraphRuntimeDir(env));
    expectRefused("hookEnvPath", () => hookEnvPath(undefined, env));
    expectRefused("tokenLockPath", () => tokenLockPath(env));
    expectRefused("updateHookConfig", () => updateHookConfig((raw) => void (raw.apiKey = "mg_x"), { env }));
    expectRefused("saveDeviceAuth", () => saveDeviceAuth(record("new"), env));
    expectRefused("clearDeviceAuth", () => clearDeviceAuth(env));
    expectRefused("loadDeviceAuth", () => loadDeviceAuth(env));
    expectRefused("desktopConnectionStatus", () => desktopConnectionStatus(env));
    expectRefused("device identity", () => loadOrCreateDeviceIdentity(env));
    expectRefused("widget preferences", () => loadWidgetPreferences(env));
    expectRefused("save widget preferences", () => saveWidgetPreferences({ enabledWidgets: [], notifyBlockers: false }, env));
    expectRefused("desktop exclusions", () => loadDesktopExclusions(env));
    expectRefused("writeConsent", () => writeConsent(() => undefined, { env }));
    expectRefused("shell daemon", () => createShellDaemon({ env, notify: () => {} }));
    await expect(revokeDeviceAuth(env, async () => new Response(null, { status: 200 }))).rejects.toThrow(HOME_REFUSED);
    // Not taken for a lock that cannot be had: what would change the sign-in does not run.
    let changed = false;
    await expect(changeStoredSignIn(env, () => void (changed = true))).rejects.toThrow(HOME_REFUSED);
    expect(changed).toBe(false);
    await expect(getValidDesktopToken(env)).rejects.toThrow(HOME_REFUSED);
    await expect(resolveDesktopCredentials(env)).rejects.toThrow(HOME_REFUSED);
    // The consent store reports the refusal as "off everywhere" instead.
    expect(loadConsentStore(env)).toMatchObject({ status: "unsafe_location", detail: expect.stringContaining("git work tree") });

    // saveHookEnv and loadHookEnv resolve this process's own environment.
    vi.stubEnv("MINDGRAPH_HOME", refused);
    expectRefused("saveHookEnv", () => saveHookEnv({ apiKey: "mg_new_not_real" }));
    expectRefused("loadHookEnv", () => loadHookEnv());

    expect(snapshotTree(home)).toEqual(before);
    expect(fs.existsSync(refused)).toBe(false);
  });

  it("refuses a relative MINDGRAPH_HOME, and MINDGRAPH_REQUIRE_HOME=1 without one", () => {
    const home = accountHome();
    const before = snapshotTree(home);
    expect(() => mindgraphConfigDir({ MINDGRAPH_HOME: "relative/store" })).toThrow(/not an absolute path/);
    expect(() => saveDeviceAuth(record("x"), { MINDGRAPH_REQUIRE_HOME: "1" })).toThrow(/MINDGRAPH_REQUIRE_HOME=1/);
    expect(mindgraphHomeRefusal({ MINDGRAPH_REQUIRE_HOME: "1" })?.code).toBe(HOME_REFUSED);
    // An accepted home satisfies it; without the switch the account's home is used.
    const accepted = scratch();
    expect(mindgraphConfigDir({ MINDGRAPH_HOME: accepted, MINDGRAPH_REQUIRE_HOME: "1" }).dir).toBe(accepted);
    expect(mindgraphConfigDir({}).dir).toBe(path.join(home, ".mindgraph"));
    expect(snapshotTree(home)).toEqual(before);
  });

  it("refuses an empty MINDGRAPH_HOME instead of treating it as unset", async () => {
    // `MINDGRAPH_HOME="$dir"` with `$dir` unassigned or misspelled is still a
    // scratch run: it must not read or overwrite the account's store.
    const home = accountHome();
    const before = snapshotTree(home);
    // Resolved first without the variable, so the empty one cannot reuse it.
    expect(mindgraphConfigDir({}).dir).toBe(path.join(home, ".mindgraph"));
    const env = { MINDGRAPH_HOME: "" };
    expect(() => resolveMindgraphHome(env)).toThrow(MindgraphHomeRefusedError);
    expect(mindgraphHomeRefusal(env)?.reason).toBe("MINDGRAPH_HOME is set but empty");
    expect(() => mindgraphConfigDir(env)).toThrow(/set but empty/);
    expect(() => mindgraphDataDir(env)).toThrow(HOME_REFUSED);
    expect(() => tokenLockPath(env)).toThrow(HOME_REFUSED);
    expect(() => loadDeviceAuth(env)).toThrow(HOME_REFUSED);
    expect(() => saveDeviceAuth(record("empty"), env)).toThrow(HOME_REFUSED);
    expect(() => loadOrCreateDeviceIdentity(env)).toThrow(HOME_REFUSED);
    expect(() => updateHookConfig((raw) => void (raw.apiKey = "mg_x"), { env })).toThrow(HOME_REFUSED);
    await expect(getValidDesktopToken(env)).rejects.toThrow(HOME_REFUSED);
    expect(loadConsentStore(env)).toMatchObject({ status: "unsafe_location", detail: "MINDGRAPH_HOME is set but empty" });
    vi.stubEnv("MINDGRAPH_HOME", "");
    expect(() => saveHookEnv({ apiKey: "mg_new_not_real" })).toThrow(HOME_REFUSED);
    expect(() => loadHookEnv()).toThrow(HOME_REFUSED);
    expect(snapshotTree(home)).toEqual(before);
  });

  it("keeps the first resolution for the life of the process, so a .git appearing later changes nothing", () => {
    const base = scratch();
    const accepted = path.join(base, "store");
    expect(mindgraphConfigDir({ MINDGRAPH_HOME: accepted }).dir).toBe(accepted);
    fs.mkdirSync(path.join(base, ".git"));
    fs.writeFileSync(path.join(base, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(gitWorkTreeAbove(accepted)).toBe(base);
    expect(mindgraphConfigDir({ MINDGRAPH_HOME: accepted }).dir).toBe(accepted);
  });
});

describe("what counts as a git work tree above MINDGRAPH_HOME", () => {
  it("accepts an empty .git directory, which some sandboxes create for a moment", () => {
    const base = scratch();
    fs.mkdirSync(path.join(base, ".git"));
    expect(gitWorkTreeAbove(path.join(base, "store"))).toBeUndefined();
    expect(mindgraphConfigDir({ MINDGRAPH_HOME: path.join(base, "store") })).toEqual({
      dir: path.join(base, "store"),
      source: "override",
    });
  });

  it("refuses a .git directory holding HEAD", () => {
    const base = scratch();
    fs.mkdirSync(path.join(base, ".git"));
    fs.writeFileSync(path.join(base, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(gitWorkTreeAbove(path.join(base, "a", "store"))).toBe(base);
  });

  it.skipIf(process.getuid?.() === 0)("counts a .git directory whose HEAD cannot be checked, so a permission error fails closed", () => {
    const base = scratch();
    const marker = path.join(base, ".git");
    fs.mkdirSync(marker);
    fs.writeFileSync(path.join(marker, "HEAD"), "ref: refs/heads/main\n");
    fs.chmodSync(marker, 0o000);
    try {
      expect(gitWorkTreeAbove(path.join(base, "store"))).toBe(base);
      expect(() => mindgraphConfigDir({ MINDGRAPH_HOME: path.join(base, "store") })).toThrow(HOME_REFUSED);
    } finally {
      fs.chmodSync(marker, 0o700);
    }
  });

  it("refuses a .git file starting with gitdir: (a linked worktree), and accepts any other .git file", () => {
    const repo = makeRepo(path.join(scratch(), "repo"));
    const linked = makeWorktree(repo, "side", path.join(scratch(), "linked"));
    expect(fs.statSync(path.join(linked, ".git")).isFile()).toBe(true);
    expect(gitWorkTreeAbove(path.join(linked, "store"))).toBe(linked);
    expect(() => mindgraphConfigDir({ MINDGRAPH_HOME: path.join(linked, "store") })).toThrow(HOME_REFUSED);

    const other = scratch();
    fs.writeFileSync(path.join(other, ".git"), "not a gitdir pointer\n");
    expect(gitWorkTreeAbove(path.join(other, "store"))).toBeUndefined();
  });
});

describe("the token lock", () => {
  /** Where 0.37.0 put the lock: runtime/ under an accepted MINDGRAPH_HOME, or
   * under $HOME/.mindgraph, or MINDGRAPH_RUNTIME_DIR when set. */
  function lockBefore(env: NodeJS.ProcessEnv): string {
    const dataDir = env.MINDGRAPH_HOME || path.join(os.homedir(), ".mindgraph");
    return path.join(env.MINDGRAPH_RUNTIME_DIR || path.join(dataDir, "runtime"), "token.lock");
  }

  it("is the same file as before in the default case and under an accepted MINDGRAPH_HOME", () => {
    const home = accountHome();
    expect(tokenLockPath({})).toBe(lockBefore({}));
    expect(tokenLockPath({})).toBe(path.join(home, ".mindgraph", "runtime", "token.lock"));
    const accepted = scratch();
    expect(tokenLockPath({ MINDGRAPH_HOME: accepted })).toBe(lockBefore({ MINDGRAPH_HOME: accepted }));
  });

  it("stays beside device-auth.json when MINDGRAPH_RUNTIME_DIR moves the runtime directory", () => {
    const accepted = scratch();
    const env = { MINDGRAPH_HOME: accepted, MINDGRAPH_RUNTIME_DIR: path.join(accepted, "elsewhere") };
    expect(mindgraphRuntimeDir(env)).toBe(path.join(accepted, "elsewhere"));
    expect(tokenLockPath(env)).toBe(path.join(accepted, "runtime", "token.lock"));
  });
});

describe.runIf(built(CLI) && built(ENTRY))("spawned processes under a refused MINDGRAPH_HOME", () => {
  function machine() {
    const base = scratch();
    const home = path.join(base, "home");
    fs.mkdirSync(home);
    const repo = makeRepo(path.join(base, "repo"));
    const env = childEnv({
      PATH: process.env.PATH ?? "",
      HOME: home,
      MINDGRAPH_HOME: path.join(repo, "store"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    });
    return { base, home, repo, env };
  }

  /** The account's own store, as the child sees it (inside the sandbox, an
   * empty tmpfs home): names, sizes and times only. */
  function accountStore(): Record<string, string> {
    const store = path.join(os.userInfo().homedir, ".mindgraph");
    const out: Record<string, string> = {};
    const walk = (dir: string) => {
      for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        const full = path.join(dir, name);
        const stat = fs.lstatSync(full);
        out[full] = `${stat.size} ${stat.mtimeMs}`;
        if (stat.isDirectory()) walk(full);
      }
    };
    walk(store);
    return out;
  }

  it("install-hooks, desktop shell-daemon and the MCP server exit 78 and write nothing", async () => {
    const m = machine();
    const before = accountStore();
    for (const args of [
      [CLI, "install-hooks", "--harness", "claude-code", "--scope", "user"],
      [CLI, "desktop", "shell-daemon"],
      [CLI, "status"],
      [ENTRY],
    ]) {
      const result = await run(args, m.env, m.base);
      const label = args.slice(1).join(" ") || "server";
      expect(result.code, label).toBe(HOME_REFUSED_EXIT_CODE);
      expect(result.stderr, label).toContain(HOME_REFUSED);
      expect(result.stderr, label).toContain("inside a git work tree");
    }
    // A hook still answers its harness with an empty result.
    const hook = await run([CLI, "hook", "--harness", "claude-code"], m.env, m.base);
    expect(hook.code).toBe(HOME_REFUSED_EXIT_CODE);
    expect(hook.stdout.trim()).toBe("{}");
    expect(fs.existsSync(path.join(m.repo, "store"))).toBe(false);
    expect(snapshotTree(m.home)).toEqual({});
    expect(accountStore()).toEqual(before);
  }, 30_000);

  it("an empty MINDGRAPH_HOME stops a child even without MINDGRAPH_REQUIRE_HOME", async () => {
    const m = machine();
    const env: Record<string, string> = { ...m.env, MINDGRAPH_HOME: "" };
    delete env.MINDGRAPH_REQUIRE_HOME;
    const before = accountStore();
    for (const args of [[CLI, "status"], [CLI, "install-hooks", "--harness", "claude-code", "--scope", "user"], [ENTRY]]) {
      const result = await run(args, env, m.base);
      expect(result.code, args.join(" ")).toBe(HOME_REFUSED_EXIT_CODE);
      expect(result.stderr).toContain("MINDGRAPH_HOME is set but empty");
    }
    expect(snapshotTree(m.home)).toEqual({});
    expect(accountStore()).toEqual(before);
  }, 30_000);

  it("MINDGRAPH_REQUIRE_HOME=1 stops a child that was given no MINDGRAPH_HOME", async () => {
    const m = machine();
    const env: Record<string, string> = { ...m.env };
    delete env.MINDGRAPH_HOME;
    const before = accountStore();
    for (const args of [[CLI, "status"], [CLI, "desktop", "shell-daemon"], [ENTRY]]) {
      const result = await run(args, env, m.base);
      expect(result.code, args.join(" ")).toBe(HOME_REFUSED_EXIT_CODE);
      expect(result.stderr).toContain("MINDGRAPH_REQUIRE_HOME=1");
    }
    expect(accountStore()).toEqual(before);
  }, 30_000);
});
