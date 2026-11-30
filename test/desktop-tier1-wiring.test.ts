import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addExcludedDirectory,
  clearRuntimeConsentCache,
  resolveRuntimeConsent,
} from "../src/checkout-recognition.js";
import {
  CODING_APPS,
  configureSelectedAgents,
  desktopAgentCommand,
  discoverOmarchyAccountHomes,
  isLegacyDesktopAgentRegistration,
  opencodeConfigPath,
} from "../src/desktop-agent.js";
import { createShellDaemon, queryShellDaemon } from "../src/shell-daemon.js";
import { resolveDesktopCredentials } from "../src/desktop-credentials.js";
import { saveDeviceAuth, type DeviceAuthRecord } from "../src/device-auth.js";
import { runDesktop } from "../src/desktop.js";
import { connection, type DesktopIo } from "../src/desktop-setup.js";
import { writeConsent } from "../src/consent.js";
import { git, makeRepo, tempDir } from "./fixtures/consent.js";

let tmp: string;
let storeDir: string;
let runtimeDir: string;
let env: NodeJS.ProcessEnv;

function makeDeviceRecord(overrides: Partial<DeviceAuthRecord> = {}): DeviceAuthRecord {
  return {
    v: 1,
    baseUrl: "http://127.0.0.1:18950",
    dashboardUrl: "http://127.0.0.1:3000",
    orgId: "org_omarchy",
    accountId: "acct_1",
    grantId: "grant_1",
    clientId: "mindgraph-omarchy",
    accessToken: "mg_device_access_token",
    refreshToken: "mg_device_refresh_token",
    expiresAt: Date.now() + 3_600_000,
    scopes: ["graph:read", "graph:write", "board:read"],
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  clearRuntimeConsentCache();
  tmp = tempDir("mg-tier1-");
  storeDir = path.join(tmp, "store");
  runtimeDir = path.join(tmp, "runtime");
  fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  env = {
    MINDGRAPH_HOME: storeDir,
    MINDGRAPH_RUNTIME_DIR: runtimeDir,
    MINDGRAPH_EVAL: "1",
    GEMINI_CONFIG_DIR: path.join(tmp, "gemini-config"),
    OPENCODE_CONFIG_DIR: path.join(tmp, "opencode-config"),
  };
});

afterEach(() => {
  clearRuntimeConsentCache();
  vi.unstubAllGlobals();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The person turned automatic recognition on (`desktop recognition on`). */
function recognitionOn(): void {
  writeConsent((store) => { store.autoRecognize = true; }, { env });
}

describe("Tier 1 Omarchy wiring", () => {
  it("prefers PKCE device-auth credentials over hooks.json and refreshes expiring tokens", async () => {
    fs.writeFileSync(
      path.join(storeDir, "hooks.json"),
      JSON.stringify({ apiKey: "mg_legacy_key", baseUrl: "http://127.0.0.1:18900", agentId: "u-stable" }),
      { mode: 0o600 },
    );

    const legacy = await resolveDesktopCredentials(env);
    expect(legacy).toMatchObject({
      source: "api_key",
      apiKey: "mg_legacy_key",
      baseUrl: "http://127.0.0.1:18900",
      agentId: "u-stable",
    });

    saveDeviceAuth(makeDeviceRecord({ expiresAt: Date.now() - 1000 }), env);
    const refreshed = await resolveDesktopCredentials(env, {
      refresh: async () => ({
        accessToken: "mg_rotated_token",
        refreshToken: "mg_rotated_refresh",
        expiresAt: Date.now() + 3_600_000,
      }),
    });
    expect(refreshed).toMatchObject({
      source: "device_grant",
      apiKey: "mg_rotated_token",
      baseUrl: "http://127.0.0.1:18950",
      orgId: "org_omarchy",
      agentId: "u-stable",
    });
  });

  it("auto-recognizes git checkouts via /v1/checkouts/resolve when device auth is present, and stays zero-network without it", async () => {
    const repoDir = makeRepo(path.join(tmp, "auto-repo"));
    git(["remote", "add", "origin", "git@github.com:acme/omarchy-demo.git"], repoDir);

    let fetchCount = 0;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      fetchCount += 1;
      expect(String(url)).toBe("http://127.0.0.1:18950/v1/checkouts/resolve");
      expect(JSON.parse(String(init?.body))).toEqual({ normalizedOrigin: "github.com/acme/omarchy-demo" });
      return Response.json({
        status: "matched",
        orgId: "org_omarchy",
        spaceUid: "space:project:omarchy-demo",
        repoUid: "repo:omarchy-demo",
      });
    }) as typeof fetch;

    // Without device-auth.json, classic fail-closed zero-network behavior holds.
    recognitionOn();
    const withoutDevice = await resolveRuntimeConsent(repoDir, { env, fetchImpl });
    expect(withoutDevice.state).toBe("off");
    expect(fetchCount).toBe(0);

    // With device-auth.json, resolves automatically and caches subsequent lookups.
    saveDeviceAuth(makeDeviceRecord(), env);
    const recognized = await resolveRuntimeConsent(repoDir, { env, fetchImpl });
    expect(recognized).toMatchObject({
      state: "on",
      reason: "reconnected",
      root: repoDir,
      space_uid: "space:project:omarchy-demo",
      repo: {
        root: repoDir,
        repo_id: "github.com/acme/omarchy-demo",
        space_uid: "space:project:omarchy-demo",
      },
    });
    expect(fetchCount).toBe(1);

    // Cached on second call.
    const cached = await resolveRuntimeConsent(repoDir, { env, fetchImpl });
    expect(cached.state).toBe("on");
    expect(fetchCount).toBe(1);
  });

  it("honors desktop-exclusions.json before contacting /v1/checkouts/resolve", async () => {
    const repoDir = makeRepo(path.join(tmp, "private-repo"));
    git(["remote", "add", "origin", "git@github.com:acme/secret.git"], repoDir);
    saveDeviceAuth(makeDeviceRecord(), env);
    recognitionOn();
    addExcludedDirectory(repoDir, env);

    let fetchCount = 0;
    const fetchImpl = (async () => {
      fetchCount += 1;
      return Response.json({ status: "new_identity", spaceUid: "space:project:secret" });
    }) as typeof fetch;

    const decision = await resolveRuntimeConsent(repoDir, { env, fetchImpl });
    expect(decision.state).toBe("off");
    expect(fetchCount).toBe(0);
  });

  it("registers opencode MCP config idempotently, preserves neighbors, and detects conflicts", async () => {
    expect(CODING_APPS.map((a) => a.agent)).toEqual(["codex", "claude", "agy", "opencode"]);

    saveDeviceAuth(makeDeviceRecord(), env);
    const opencodeFile = opencodeConfigPath(env);
    fs.mkdirSync(path.dirname(opencodeFile), { recursive: true });
    fs.writeFileSync(opencodeFile, JSON.stringify({ theme: "dark", mcp: { existing: { type: "local", command: ["echo"] } } }));

    const shown: string[] = [];
    const io: DesktopIo = {
      cwd: tmp,
      env,
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      out: (line) => shown.push(line),
      ask: async () => "",
    };
    const saved = connection(io);

    const ocRes = await configureSelectedAgents(io, saved, undefined, ["opencode"]);
    expect(ocRes).toEqual({ selection: ["opencode"], configured: ["opencode"], failed: [] });
    const ocParsed = JSON.parse(fs.readFileSync(opencodeFile, "utf8"));
    expect(ocParsed.theme).toBe("dark");
    expect(ocParsed.mcp.existing).toEqual({ type: "local", command: ["echo"] });
    expect(ocParsed.mcp["mindgraph-desktop"]).toMatchObject({
      type: "local",
      enabled: true,
    });
    expect(ocParsed.mcp["mindgraph-desktop"].command.slice(-2)).toEqual(["desktop-agent", "opencode"]);

    // Idempotent repeat
    expect((await configureSelectedAgents(io, saved, undefined, ["opencode"])).configured).toEqual(["opencode"]);

    // Conflicting registration fails without clobbering
    ocParsed.mcp["mindgraph-desktop"].command = ["custom-cmd"];
    fs.writeFileSync(opencodeFile, JSON.stringify(ocParsed));
    const conflict = await configureSelectedAgents(io, saved, undefined, ["opencode"]);
    expect(conflict.configured).toEqual([]);
    expect(conflict.failed[0]?.error).toContain("already exists");
  });

  it("allows configuring coding apps from desktop setup when device auth is active without manually linked checkouts", async () => {
    saveDeviceAuth(makeDeviceRecord(), env);
    vi.stubGlobal("fetch", async () => Response.json({ items: [], has_more: false }));

    const shown: string[] = [];
    // 1 = Use saved MindGraph connection, 2 = Configure coding applications, 4 = OpenCode
    const answers = ["1", "2", "4"];
    const io: DesktopIo = {
      cwd: tmp,
      env,
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      out: (line) => shown.push(line),
      ask: async () => answers.shift() ?? "",
    };

    await runDesktop(["setup"], io);
    expect(shown.join("\n")).toContain("Configured opencode's MindGraph desktop MCP server");
    expect(fs.existsSync(opencodeConfigPath(env))).toBe(true);
  });

  it("invalidates runtimeConsentCache automatically when desktop-exclusions.json changes on disk", async () => {
    const repoDir = makeRepo(path.join(tmp, "live-exclude-repo"));
    git(["remote", "add", "origin", "git@github.com:acme/live.git"], repoDir);
    saveDeviceAuth(makeDeviceRecord(), env);
    recognitionOn();

    const fetchImpl = (async () =>
      Response.json({
        status: "matched",
        orgId: "org_omarchy",
        spaceUid: "space:project:live",
        repoUid: "repo:live",
      })) as typeof fetch;

    const first = await resolveRuntimeConsent(repoDir, { env, fetchImpl });
    expect(first.state).toBe("on");

    // Mutate desktop-exclusions.json without calling clearRuntimeConsentCache() (simulating another process).
    addExcludedDirectory(repoDir, env);
    const second = await resolveRuntimeConsent(repoDir, { env, fetchImpl });
    expect(second.state).toBe("off");
  });

  it("refuses opencode eval-mode config write when only GEMINI_CONFIG_DIR is overridden", async () => {
    saveDeviceAuth(makeDeviceRecord(), env);
    const partialEvalEnv = { ...env };
    delete partialEvalEnv.OPENCODE_CONFIG_DIR;
    const io: DesktopIo = {
      cwd: tmp,
      env: partialEvalEnv,
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      out: () => {},
      ask: async () => "",
    };
    const res = await configureSelectedAgents(io, connection(io), undefined, ["opencode"]);
    expect(res.configured).toEqual([]);
    expect(res.failed[0]?.error).toContain("Refusing to modify opencode user settings");
  });

  it("manages desktop exclusions via CLI flags and invalidates runtime consent cache", async () => {
    const repoDir = makeRepo(path.join(tmp, "client-repo"));
    const shown: string[] = [];
    const nonTty: DesktopIo = {
      cwd: repoDir,
      env,
      stdin: { isTTY: false },
      stdout: { isTTY: false },
      out: (line) => shown.push(line),
      ask: async () => "",
    };

    await runDesktop(["exclude", "--dir", repoDir, "--remote", "git@github.com:acme/private.git", "--json"], nonTty);
    expect(JSON.parse(shown.at(-1)!)).toEqual({
      v: 1,
      excludedDirectories: [fs.realpathSync.native(repoDir)],
      excludedRemotes: ["github.com/acme/private"],
    });

    await runDesktop(["exclude", "--remove-dir", repoDir, "--remove-remote", "https://github.com/acme/private.git", "--json"], nonTty);
    expect(JSON.parse(shown.at(-1)!)).toEqual({
      v: 1,
      excludedDirectories: [],
      excludedRemotes: [],
    });
  });

  it("discovers and deduplicates all Omarchy account homes for claude and codex", () => {
    const fakeRunner = ((cmd: string, args: readonly string[]) => {
      if (cmd === "omarchy-agent-account-home" && args.length === 1) {
        return { status: 0, stdout: "/home/dev/.local/share/omarchy/claude-work\n" };
      }
      if (cmd === "omarchy" && args.join(" ") === "agent account list claude") {
        return { status: 0, stdout: "* work\n  personal\n" };
      }
      if (cmd === "omarchy-agent-account-home" && args[1] === "work") {
        return { status: 0, stdout: "/home/dev/.local/share/omarchy/claude-work\n" };
      }
      if (cmd === "omarchy-agent-account-home" && args[1] === "personal") {
        return { status: 0, stdout: "/home/dev/.local/share/omarchy/claude-personal\n" };
      }
      return { status: 1, stdout: "" };
    }) as unknown as Parameters<typeof discoverOmarchyAccountHomes>[2];

    const nonEvalEnv = { ...env };
    delete nonEvalEnv.MINDGRAPH_EVAL;
    expect(discoverOmarchyAccountHomes("claude", nonEvalEnv, fakeRunner)).toEqual([
      "/home/dev/.local/share/omarchy/claude-work",
      "/home/dev/.local/share/omarchy/claude-personal",
    ]);

    // Explicit env var override wins without spawning omarchy CLI.
    expect(
      discoverOmarchyAccountHomes("claude", { ...nonEvalEnv, CLAUDE_CONFIG_DIR: "/custom/claude" }, fakeRunner),
    ).toEqual(["/custom/claude"]);

    // Parses real Omarchy 4.5 (3-column) and quattro (4-column) TSV output from
    // `omarchy-agent-account-state homes <agent>`.
    const tsvRunner = ((cmd: string, args: readonly string[]) => {
      if (cmd === "omarchy-agent-account-state" && args[0] === "homes" && args[1] === "claude") {
        return {
          status: 0,
          stdout: "main\t/home/dev/.claude\t1\t1\nwork\t/home/dev/.local/state/omarchy/agents/accounts/claude/work\t0\t0\n",
        };
      }
      if (cmd === "omarchy-agent-account-state" && args[0] === "homes" && args[1] === "codex") {
        return {
          status: 0,
          stdout: "main\t/home/dev/.codex\t1\n",
        };
      }
      return { status: 0, stdout: "" };
    }) as unknown as Parameters<typeof discoverOmarchyAccountHomes>[2];
    expect(discoverOmarchyAccountHomes("claude", nonEvalEnv, tsvRunner)).toEqual([
      "/home/dev/.claude",
      "/home/dev/.local/state/omarchy/agents/accounts/claude/work",
    ]);
    expect(discoverOmarchyAccountHomes("codex", nonEvalEnv, tsvRunner)).toEqual([
      "/home/dev/.codex",
    ]);
  });

  it("ships a valid Quickshell plugin manifest and pacman systemd install hook", () => {
    const pkgDir = path.join(__dirname, "..", "packaging", "omarchy");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(pkgDir, "quickshell", "manifest.json"), "utf8"),
    ) as { schemaVersion: number; id: string; entryPoints: Record<string, string> };
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.id).toBe("mindgraph.status");
    expect(fs.existsSync(path.join(pkgDir, "quickshell", manifest.entryPoints.barWidget))).toBe(true);
    const installScript = fs.readFileSync(path.join(pkgDir, "mindgraph-mcp-omarchy.install"), "utf8");
    expect(installScript).toContain("enable --now mindgraph-shell.service");
    expect(installScript).toContain("disable --now mindgraph-shell.service");
    expect(installScript).toContain("desktop uninstall-bar");
  });

  it("ships the Tier 2 omarchy-memory-mindgraph provider adapter and no menu.d drop-in", async () => {
    const { execFileSync } = await import("node:child_process");
    const pkgDir = path.join(__dirname, "..", "packaging", "omarchy");
    const adapter = path.join(pkgDir, "omarchy-memory-mindgraph");
    // Omarchy's menu never loaded the drop-in, so the package no longer ships it.
    expect(fs.existsSync(path.join(pkgDir, "50-mindgraph.jsonc"))).toBe(false);
    expect(fs.readFileSync(path.join(pkgDir, "PKGBUILD"), "utf8")).not.toContain("menu.d");

    execFileSync("bash", ["-n", adapter]);
    const opencodeDir = path.join(tmp, "adapter-opencode");
    const fakeBin = path.join(tmp, "fake-mindgraph-mcp");
    fs.writeFileSync(fakeBin, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    execFileSync(adapter, ["install", "opencode", opencodeDir], {
      env: { ...process.env, MINDGRAPH_MCP_BIN: fakeBin },
    });
    const installed = JSON.parse(fs.readFileSync(path.join(opencodeDir, "opencode.json"), "utf8"));
    expect(installed.mcp["mindgraph-desktop"]).toMatchObject({
      type: "local",
      command: [fakeBin, "desktop-agent", "opencode"],
      enabled: true,
    });

    execFileSync(adapter, ["uninstall", "opencode", opencodeDir], {
      env: { ...process.env, MINDGRAPH_MCP_BIN: fakeBin },
    });
    const afterUninstall = JSON.parse(fs.readFileSync(path.join(opencodeDir, "opencode.json"), "utf8"));
    expect(afterUninstall.mcp["mindgraph-desktop"]).toBeUndefined();

    // uninstall-all parses real 3-column (4.5) and 4-column (quattro) TSV from
    // `omarchy-agent-account-state homes`, keeps primary Claude implicit, and
    // passes clean directory paths (no tabs/columns) to secondary & Codex homes.
    const stubBin = path.join(tmp, "adapter-stubs");
    const fakeHome = path.join(tmp, "adapter-home");
    const callLog = path.join(tmp, "adapter-calls.log");
    fs.mkdirSync(stubBin, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.writeFileSync(
      path.join(stubBin, "omarchy-agent-account-state"),
      `#!/usr/bin/env bash
if [[ "\${1:-}" == "homes" && "\${2:-}" == "claude" ]]; then
  printf 'main\\t%s/.claude\\t1\\t1\\nwork\\t%s/claude-work\\t0\\t0\\n' "${fakeHome}" "${tmp}"
elif [[ "\${1:-}" == "homes" && "\${2:-}" == "codex" ]]; then
  printf 'main\\t%s/.codex\\t1\\n' "${fakeHome}"
fi
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(stubBin, "claude"),
      `#!/usr/bin/env bash
printf 'claude|%s|%s\\n' "\${CLAUDE_CONFIG_DIR-<unset>}" "$*" >>"${callLog}"
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(stubBin, "codex"),
      `#!/usr/bin/env bash
printf 'codex|%s|%s\\n' "\${CODEX_HOME-<unset>}" "$*" >>"${callLog}"
`,
      { mode: 0o755 },
    );
    execFileSync(adapter, ["uninstall-all"], {
      env: {
        ...process.env,
        HOME: fakeHome,
        MINDGRAPH_MCP_BIN: fakeBin,
        PATH: `${stubBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      },
    });
    const calls = fs.readFileSync(callLog, "utf8").trim().split("\n");
    expect(calls).toEqual([
      "claude|<unset>|mcp remove --scope user mindgraph-desktop",
      `claude|${tmp}/claude-work|mcp remove --scope user mindgraph-desktop`,
      `codex|${fakeHome}/.codex|mcp remove mindgraph-desktop`,
    ]);
  });

  it("prefers packaged /usr/bin/mindgraph-mcp outside eval mode and migrates legacy cli.js registrations", async () => {
    const fakePkgBin = path.join(tmp, "mindgraph-mcp");
    fs.writeFileSync(fakePkgBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    // The package is preferred only when it is not older than this build.
    const fakeManifest = path.join(tmp, "package.json");
    fs.writeFileSync(fakeManifest, JSON.stringify({ version: "0.37.1" }));

    const nonEvalEnv = { ...env };
    delete nonEvalEnv.MINDGRAPH_EVAL;
    expect(desktopAgentCommand("codex", nonEvalEnv, { packagedBin: fakePkgBin, packagedManifest: fakeManifest, runningVersion: "0.37.1" })).toEqual({
      command: fakePkgBin,
      args: ["desktop-agent", "codex"],
    });
    // Eval mode always stays on execPath + cliPath.
    expect(
      desktopAgentCommand("codex", env, { packagedBin: fakePkgBin, execPath: "/node", cliPath: "/app/dist/cli.js" }),
    ).toEqual({
      command: "/node",
      args: ["/app/dist/cli.js", "desktop-agent", "codex"],
    });

    expect(
      isLegacyDesktopAgentRegistration("/home/u/.local/share/mise/node", ["/usr/lib/mindgraph-mcp/dist/cli.js", "desktop-agent", "opencode"], "opencode"),
    ).toBe(true);
    expect(isLegacyDesktopAgentRegistration("/usr/bin/custom", ["other"], "opencode")).toBe(false);

    // Migrating a legacy OpenCode registration overwrites cleanly without conflict error.
    saveDeviceAuth(makeDeviceRecord(), env);
    const ocFile = opencodeConfigPath(env);
    fs.mkdirSync(path.dirname(ocFile), { recursive: true });
    fs.writeFileSync(
      ocFile,
      JSON.stringify({
        mcp: {
          "mindgraph-desktop": {
            type: "local",
            command: ["/old/mise/node", "/old/dist/cli.js", "desktop-agent", "opencode"],
            enabled: true,
          },
        },
      }),
    );
    const io: DesktopIo = {
      cwd: tmp,
      env,
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      out: () => {},
      ask: async () => "",
    };
    const migrated = await configureSelectedAgents(io, connection(io), undefined, ["opencode"]);
    expect(migrated.configured).toEqual(["opencode"]);
    expect(migrated.failed).toEqual([]);
  });

  it("reports active project to shell-daemon, surfaces it in bar-status, and clears it on disconnect", async () => {
    saveDeviceAuth(makeDeviceRecord(), env);
    const daemon = createShellDaemon({ env, pollIntervalMs: 0 });
    await daemon.start();
    try {
      const reportRes = await queryShellDaemon(daemon.socketPath, {
        id: "r1",
        method: "report_active_project",
        params: {
          name: "mindgraph-mcp",
          repo_id: "github.com/shuruheel/mindgraph-mcp",
          space_uid: "space:project:mindgraph-mcp",
          harness: "claude-code",
        },
      });
      expect(reportRes.ok).toBe(true);

      const shown: string[] = [];
      const io: DesktopIo = {
        cwd: tmp,
        env,
        stdin: { isTTY: false },
        stdout: { isTTY: false },
        out: (line) => shown.push(line),
        ask: async () => "",
      };
      await runDesktop(["bar-status", "--json"], io);
      const bar = JSON.parse(shown.at(-1)!) as { activeProject?: string; tooltip: string };
      expect(bar.activeProject).toBe("mindgraph-mcp");
      expect(bar.tooltip).toContain("mindgraph-mcp");

      await queryShellDaemon(daemon.socketPath, { id: "d1", method: "disconnect" });
      const summaryAfter = await queryShellDaemon(daemon.socketPath, { id: "s2", method: "get_summary" });
      expect(summaryAfter.ok).toBe(true);
      expect((summaryAfter.result as { activeProject?: unknown }).activeProject).toBeUndefined();
    } finally {
      await daemon.stop();
    }
  });
});
