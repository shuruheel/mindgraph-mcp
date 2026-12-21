// The built desktop-agent, spawned the way an app launches it, with a sign-in
// that cannot be used: signed out, refused by the cloud-rules fake, or behind
// a network that does not answer. The server must start anyway, answer every
// tool with what to do, and work again, without a restart, once the person
// signs in (`desktop welcome`, run here in this process) or the network
// returns.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { runDesktop } from "../src/desktop.js";
import type { DesktopIo } from "../src/desktop-setup.js";
import { loadDeviceAuth, saveDeviceAuth, tokenLockPath } from "../src/device-auth.js";
import { CONSENT_OFF_INSTRUCTION } from "../src/instructions.js";
import { NEEDS_SIGN_IN_TEXT, UNREACHABLE_TEXT } from "../src/sign-in-refusal.js";
import { built, git, makeRepo, tempDir } from "./fixtures/consent.js";
import { childEnv } from "./support/child-env.js";
import { CloudRulesFake, PROCESS_TAG_ENV, PROCESS_TAG_PRELOAD } from "./support/cloud-rules-fake.js";

// The browser step of a sign-in, without a browser: the fake's dashboard
// approves on the visit, and the client polls quickly.
vi.mock("../src/browser-connect.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/browser-connect.js")>();
  return {
    ...actual,
    browserDeviceSignIn: (opts: Parameters<typeof actual.browserDeviceSignIn>[0] = {}) =>
      actual.browserDeviceSignIn({
        ...opts,
        openUrl: (url) => {
          void fetch(url);
        },
        pollIntervalMs: 5,
        timeoutMs: 5_000,
      }),
  };
});

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const LOCAL_AGENT = "u-0123456789ab";
const ORIGIN = "github.com/acme/widgets";
const REPO_SPACE = "space:repo:repo-1";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

type NetworkMode = "online" | "refuse" | "blackhole";

/**
 * A TCP relay in front of the fake: `online` passes traffic through,
 * `refuse` closes every connection at once, and `blackhole` accepts and never
 * answers. Changing the mode drops every open connection, so a request
 * hanging in the black hole fails as the network changes.
 */
async function networkSwitch(target: string) {
  const upstream = new URL(target);
  const open = new Set<net.Socket>();
  let mode: NetworkMode = "online";
  const track = (socket: net.Socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => socket.destroy());
  };
  const relay = net.createServer((socket) => {
    track(socket);
    if (mode === "refuse") return socket.destroy();
    if (mode === "blackhole") return;
    const out = net.connect(Number(upstream.port), upstream.hostname);
    track(out);
    out.on("close", () => socket.destroy());
    socket.on("close", () => out.destroy());
    socket.pipe(out).pipe(socket);
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", () => resolve()));
  const { port } = relay.address() as net.AddressInfo;
  const close = () => {
    for (const socket of open) socket.destroy();
    return new Promise<void>((resolve) => relay.close(() => resolve()));
  };
  cleanup.push(close);
  return {
    url: `http://127.0.0.1:${port}`,
    set(next: NetworkMode) {
      mode = next;
      for (const socket of open) socket.destroy();
    },
  };
}

interface Setup {
  fake: CloudRulesFake;
  dir: string;
  store: string;
  repo: string;
  env: Record<string, string>;
}

/** A fake Cloud that knows the repository, a private store with automatic
 * recognition on, and an unlinked checkout: under a browser sign-in the
 * session is turned on by recognition, so every tool needs the network. */
async function setup(extraEnv: Record<string, string> = {}): Promise<Setup> {
  const fake = await CloudRulesFake.start({
    repositories: [{ id: "repo-1", fullName: "acme/widgets" }],
    spaces: [REPO_SPACE],
  });
  cleanup.push(() => fake.close());
  // The sign-in step reads its Space list.
  fake.route("GET", "/nodes", () => ({ body: { items: [], has_more: false } }));
  const dir = tempDir("mindgraph-signed-out-");
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, "store");
  fs.mkdirSync(store, { mode: 0o700 });
  fs.mkdirSync(path.join(dir, "home"));
  const repo = makeRepo(path.join(dir, "widgets"));
  git(["remote", "add", "origin", `git@${ORIGIN.replace("/", ":")}.git`], repo);
  const hooks = {
    agentId: LOCAL_AGENT,
    consent: { v: 1, acknowledged_at: "2026-11-29T00:00:00.000Z", autoRecognize: true, roots: [] },
  };
  fs.writeFileSync(path.join(store, "hooks.json"), `${JSON.stringify(hooks, null, 2)}\n`, { mode: 0o600 });
  const env: Record<string, string> = childEnv({
    PATH: process.env.PATH ?? "",
    HOME: path.join(dir, "home"),
    MINDGRAPH_HOME: store,
    NODE_OPTIONS: `--require=${PROCESS_TAG_PRELOAD}`,
    [PROCESS_TAG_ENV]: "desktop-agent",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ...extraEnv,
  });
  return { fake, dir, store, repo, env };
}

/** Spawn the server and complete `initialize`; reports how long that took. */
async function startDesktopAgent(s: Setup, harness = "claude-code") {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "desktop-agent", harness],
    cwd: s.repo,
    env: s.env,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const mcp = new Client({ name: "signed-out-offline-test", version: "0" });
  const started = Date.now();
  await mcp.connect(transport);
  const initializeMs = Date.now() - started;
  cleanup.push(() => mcp.close());
  return { mcp, initializeMs, stderr: () => stderr };
}

async function status(mcp: Client) {
  const result = await mcp.callTool({ name: "mindgraph_memory", arguments: { action: "status" } });
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  const text = first?.type === "text" ? first.text : "";
  return { isError: result.isError === true, text, json: JSON.parse(text) as Record<string, unknown> };
}

/** `desktop welcome` at a terminal: 1 = Connect to MindGraph Cloud, then
 * Enter closes the coding-app picker. */
async function welcome(s: Setup): Promise<string[]> {
  const shown: string[] = [];
  const answers = ["1", ""];
  const io: DesktopIo = {
    cwd: s.dir,
    env: {
      PATH: process.env.PATH ?? "",
      MINDGRAPH_HOME: s.store,
      MINDGRAPH_DASHBOARD_URL: s.fake.baseUrl,
      MINDGRAPH_API_URL: s.fake.baseUrl,
    },
    stdin: { isTTY: true },
    stdout: { isTTY: true },
    out: (line) => shown.push(line),
    ask: async () => answers.shift() ?? "",
  };
  await runDesktop(["welcome"], io);
  expect(answers).toEqual([]);
  return shown;
}

describe("a sign-in from welcome", () => {
  it("is stored holding the token lock: a lock that a process which is gone left behind is cleared away", async () => {
    const s = await setup();
    const lock = tokenLockPath(s.env);
    fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    fs.writeFileSync(lock, "999999:crashed\n", { mode: 0o600 });
    await welcome(s);
    expect(loadDeviceAuth(s.env)?.baseUrl).toBe(s.fake.baseUrl);
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe.runIf(built(CLI))("desktop-agent with no usable sign-in", () => {
  it.each(["claude-code", "codex"])(
    "%s: an expired token behind a dead network starts within 5 s, answers unreachable, then works when the network returns",
    async (harness) => {
      const s = await setup();
      const network = await networkSwitch(s.fake.baseUrl);
      // The stored sign-in goes through the switch, and is due for a refresh.
      const record = s.fake.issueDeviceSession();
      saveDeviceAuth(
        {
          ...record,
          baseUrl: network.url,
          dashboardUrl: network.url,
          tokenEndpoint: `${network.url}/oauth/token`,
          revocationEndpoint: `${network.url}/oauth/revoke`,
          expiresAt: Date.now() - 1_000,
        },
        s.env,
      );

      // Connections are accepted and never answered: the worst case.
      network.set("blackhole");
      const { mcp, initializeMs, stderr } = await startDesktopAgent(s, harness);
      expect(initializeMs, stderr()).toBeLessThan(5_000);
      // Whether MindGraph is on here is not known yet, so the instructions
      // do not say it is off.
      expect(mcp.getInstructions()).not.toContain(CONSENT_OFF_INSTRUCTION);

      // No network at all: the refresh fails at once.
      network.set("refuse");
      const { tools } = await mcp.listTools();
      expect(tools.map((tool) => tool.name)).toContain("mindgraph_memory");
      const offline = await status(mcp);
      expect(offline.isError).toBe(true);
      expect(offline.json).toEqual({ error: UNREACHABLE_TEXT, code: "unreachable", retriable: true });
      expect(s.fake.requests).toEqual([]);
      expect(loadDeviceAuth(s.env)?.accessToken).toBe(record.accessToken);

      // The network returns: the same session refreshes and works.
      network.set("online");
      const online = await status(mcp);
      expect(online.isError, online.text).toBe(false);
      expect(online.json).toMatchObject({ action: "status", integration: { harness } });
      expect(loadDeviceAuth(s.env)?.accessToken).not.toBe(record.accessToken);
      const requests = s.fake.requests;
      expect(requests.every((r) => r.status === 200), stderr()).toBe(true);
      expect(requests.filter((r) => r.path !== "/oauth/token").every((r) => r.credential === "device")).toBe(true);
      expect(requests.map((r) => `${r.path} ${r.action ?? ""}`.trim())).toEqual(
        expect.arrayContaining(["/oauth/token refresh_token", "/v1/checkouts/resolve", "/agent/governance check"]),
      );
    },
    60_000,
  );

  it("a refused refresh: the server starts, tools answer the sign-in text, welcome signs in again, tools work without a restart", async () => {
    const s = await setup();
    saveDeviceAuth({ ...s.fake.issueDeviceSession(), expiresAt: Date.now() - 1_000 }, s.env);
    s.fake.revokeRefreshFamilies();

    const { mcp, stderr } = await startDesktopAgent(s);
    expect(mcp.getInstructions()).not.toContain(CONSENT_OFF_INSTRUCTION);
    const { tools } = await mcp.listTools();
    expect(tools.map((tool) => tool.name)).toContain("mindgraph_memory");
    const refused = await status(mcp);
    expect(refused.isError).toBe(true);
    expect(refused.json).toEqual({ error: NEEDS_SIGN_IN_TEXT, code: "needs_sign_in", retriable: false });
    // Only token calls: nothing was looked up or sent with a dead token.
    expect(s.fake.requests.length).toBeGreaterThan(0);
    expect(s.fake.requests.every((r) => r.path === "/oauth/token" && r.code === "invalid_grant")).toBe(true);
    expect(stderr()).toContain("MindGraph sign-in is not usable (needs_sign_in)");

    // The refused sign-in leads straight into a new one.
    const shown = await welcome(s);
    expect(shown).toContain("Your MindGraph sign-in has expired or was revoked. Choose 1 to sign in again.");
    expect(shown).toContain("1. Connect to MindGraph Cloud");
    expect(shown.join("\n")).not.toContain("Use saved MindGraph connection");
    expect(s.fake.count((r) => r.path === "/oauth/token" && r.action === "authorization_code" && r.status === 200)).toBe(1);

    s.fake.clearRequests();
    const working = await status(mcp);
    expect(working.isError, working.text).toBe(false);
    expect(s.fake.requests.length).toBeGreaterThan(0);
    expect(s.fake.requests.every((r) => r.status === 200 && r.credential === "device"), stderr()).toBe(true);
    expect(stderr()).toContain("MindGraph sign-in is usable again.");
  }, 60_000);

  it("signed out: the server starts, sends nothing (no unauthenticated lookup), and works after welcome without a restart", async () => {
    // The Cloud welcome signs in to is where a signed-out session waits.
    const s = await setup();
    s.env.MINDGRAPH_API_URL = s.fake.baseUrl;

    const { mcp, stderr } = await startDesktopAgent(s);
    expect(mcp.getInstructions()).not.toContain(CONSENT_OFF_INSTRUCTION);
    const { tools } = await mcp.listTools();
    expect(tools.map((tool) => tool.name)).toContain("mindgraph_memory");
    const signedOut = await status(mcp);
    expect(signedOut.json).toEqual({ error: NEEDS_SIGN_IN_TEXT, code: "needs_sign_in", retriable: false });
    // Not even the automatic link's lookup goes out without a credential.
    expect(s.fake.requests).toEqual([]);
    expect(stderr()).not.toContain("MINDGRAPH_API_KEY environment variable is required");

    const shown = await welcome(s);
    expect(shown).toContain("1. Connect to MindGraph Cloud");
    expect(loadDeviceAuth(s.env)?.baseUrl).toBe(s.fake.baseUrl);

    s.fake.clearRequests();
    const working = await status(mcp);
    expect(working.isError, working.text).toBe(false);
    expect(s.fake.requests.length).toBeGreaterThan(0);
    expect(s.fake.requests.every((r) => r.status === 200 && r.credential === "device"), stderr()).toBe(true);
  }, 60_000);

  it("a hook in a linked repository fails open on an expired token without refreshing it, records why, and sends nothing", async () => {
    const s = await setup();
    const file = path.join(s.store, "hooks.json");
    const hooks = JSON.parse(fs.readFileSync(file, "utf8")) as { consent: { roots: unknown[] } };
    hooks.consent.roots = [
      { root: s.repo, kind: "repo", repositories: [{ root: s.repo, repo_id: ORIGIN, space_uid: REPO_SPACE }], consented_at: "2026-11-29T00:00:00.000Z" },
    ];
    fs.writeFileSync(file, `${JSON.stringify(hooks, null, 2)}\n`, { mode: 0o600 });
    saveDeviceAuth({ ...s.fake.issueDeviceSession(), expiresAt: Date.now() - 1_000 }, s.env);
    s.fake.revokeRefreshFamilies();

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, "hook", "--harness", "claude-code"], {
        cwd: s.repo,
        env: { ...s.env, MINDGRAPH_SKIP_MCP_REGISTRATION_CHECK: "1" },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", session_id: "s-1", cwd: s.repo, source: "startup" }));
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("{}");
    // A hook never refreshes: the shell service renews the token ahead of
    // expiry, and a hook may be killed mid-refresh.
    expect(result.stderr).toMatch(/mindgraph-hook: token-expired/);
    const health = JSON.parse(fs.readFileSync(path.join(s.store, "runtime", "hook-health.json"), "utf8")) as Record<string, unknown>;
    expect(health).toMatchObject({ harness: "claude-code", consecutiveFailures: 1 });
    expect(String(health.lastError)).toContain("token-expired");
    expect(s.fake.requests).toEqual([]);
  }, 60_000);
});
