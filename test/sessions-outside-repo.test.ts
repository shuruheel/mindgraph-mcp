// A session that starts outside every git repository (an app opened in the
// home folder) is not off. It works at organization level; a call that names
// a repository folder is decided for that repository exactly as a session
// started there would be. Sessions started inside a repository keep their
// rules. Runs the built server and hook runner against the cloud-rules fake.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { addExcludedDirectory, projectSpaceUid, worksAtOrganizationLevel } from "../src/checkout-recognition.js";
import { consentStatusLines } from "../src/consent-cli.js";
import { sessionConsent } from "../src/session-consent.js";
import { saveDeviceAuth, type DeviceAuthRecord } from "../src/device-auth.js";
import { folderLine, folderReport, ORGANIZATION_FOLDER_TEXT, runDesktop } from "../src/desktop.js";
import type { DesktopIo } from "../src/desktop-setup.js";
import { CONSENT_OFF_INSTRUCTION, ORGANIZATION_LEVEL_INSTRUCTION } from "../src/instructions.js";
import { loadRecognitionEntries, recordRecognition } from "../src/recognition-store.js";
import { repositoryScopedAction } from "../src/tools.js";
import { built, git, makeRepo, tempDir } from "./fixtures/consent.js";
import { childEnv } from "./support/child-env.js";
import { CloudRulesFake, type RecordedRequest } from "./support/cloud-rules-fake.js";

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const ORIGIN = "github.com/acme/widgets";
const OTHER_ORIGIN = "github.com/acme/gadgets";
const SPACE = projectSpaceUid(ORIGIN);

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function scratch(prefix: string): string {
  const dir = tempDir(prefix);
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Machine {
  fake: CloudRulesFake;
  session: DeviceAuthRecord;
  store: string;
  /** A folder outside every repository, as the home folder is. */
  home: string;
  repo: string;
  other: string;
  env: Record<string, string>;
}

function repoWithOrigin(base: string, name: string, origin: string): string {
  const repo = makeRepo(path.join(base, name));
  git(["remote", "add", "origin", `git@${origin.replace("/", ":")}.git`], repo);
  return fs.realpathSync(repo);
}

/** A desktop sign-in with automatic recognition on, and Cloud knowing both repositories. */
async function machine(): Promise<Machine> {
  const fake = await CloudRulesFake.start({
    profile: "space-creator",
    repositories: [
      { id: "repo-1", fullName: "acme/widgets" },
      { id: "repo-2", fullName: "acme/gadgets" },
    ],
  });
  cleanup.push(() => fake.close());
  const base = fs.realpathSync(scratch("mindgraph-outside-"));
  const store = path.join(base, "store");
  fs.mkdirSync(store, { mode: 0o700 });
  const home = path.join(base, "home");
  fs.mkdirSync(home);
  const repos = path.join(base, "code");
  fs.mkdirSync(repos);
  const repo = repoWithOrigin(repos, "widgets", ORIGIN);
  const other = repoWithOrigin(repos, "gadgets", OTHER_ORIGIN);
  fs.writeFileSync(
    path.join(store, "hooks.json"),
    `${JSON.stringify({ agentId: "u-0123456789ab", consent: { v: 1, acknowledged_at: "2026-11-29T00:00:00.000Z", autoRecognize: true, roots: [] } })}\n`,
    { mode: 0o600 },
  );
  const env: Record<string, string> = childEnv({
    PATH: process.env.PATH ?? "",
    HOME: home,
    MINDGRAPH_HOME: store,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    MINDGRAPH_SKIP_MCP_REGISTRATION_CHECK: "1",
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  });
  const session = fake.issueDeviceSession();
  saveDeviceAuth(session, env);
  return { fake, session, store, home, repo, other, env };
}

async function serve(m: Machine, cwd: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "desktop-agent", "claude-code"],
    cwd,
    env: m.env,
    stderr: "pipe",
  });
  const mcp = new Client({ name: "sessions-outside-repo-test", version: "0" });
  await mcp.connect(transport);
  cleanup.push(() => mcp.close());
  return mcp;
}

type CallResult = Awaited<ReturnType<Client["callTool"]>>;

function body(result: CallResult): Record<string, unknown> {
  const first = (result.content as Array<{ type: string; text: string }>)[0];
  return JSON.parse(first?.type === "text" ? first.text : "{}") as Record<string, unknown>;
}

const resolves = (requests: RecordedRequest[]) => requests.filter((r) => r.path === "/v1/checkouts/resolve");
const graph = (requests: RecordedRequest[]) =>
  requests.filter((r) => r.path !== "/v1/checkouts/resolve" && !r.path.startsWith("/oauth/") && !r.path.startsWith("/v1/ontology"));

describe.runIf(built(CLI))("a session started outside every repository", () => {
  it("says it works at organization level, not that MindGraph is off", async () => {
    const m = await machine();
    const mcp = await serve(m, m.home);
    const instructions = mcp.getInstructions() ?? "";
    expect(instructions).toContain(ORGANIZATION_LEVEL_INSTRUCTION);
    expect(instructions).not.toContain(CONSENT_OFF_INSTRUCTION);
    // The home folder itself sends nothing.
    expect(resolves(m.fake.requests)).toEqual([]);
  }, 60_000);

  it("a call that names a recognised repository folder works there and records the recognition for the hooks", async () => {
    const m = await machine();
    const mcp = await serve(m, m.home);
    expect(loadRecognitionEntries(m.env)).toEqual([]);
    const result = await mcp.callTool({
      name: "mindgraph_capture",
      arguments: { action: "journal", content: "from the home session", invocation_context: { cwd: m.repo } },
    });
    expect(result.isError, JSON.stringify(body(result))).toBeFalsy();
    expect(resolves(m.fake.requests)).toHaveLength(1);
    // The write lands in the repository's project Space (D2 a).
    expect(graph(m.fake.requests).some((r) => r.spaceUid === SPACE)).toBe(true);
    const entries = loadRecognitionEntries(m.env);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ root: m.repo, origin: ORIGIN, spaceUid: SPACE });

    // A later call in the same session may name another repository.
    const other = await mcp.callTool({
      name: "mindgraph_capture",
      arguments: { action: "journal", content: "from the other repository", invocation_context: { cwd: m.other } },
    });
    expect(other.isError, JSON.stringify(body(other))).toBeFalsy();
    expect(graph(m.fake.requests).some((r) => r.spaceUid === projectSpaceUid(OTHER_ORIGIN))).toBe(true);
    expect(loadRecognitionEntries(m.env).map((e) => e.root).sort()).toEqual([m.repo, m.other].sort());
  }, 60_000);

  it("a call that names no folder works for a Space-less read and write, with no recognition and no repository Space", async () => {
    const m = await machine();
    const mcp = await serve(m, m.home);
    const read = await mcp.callTool({ name: "mindgraph_memory", arguments: { action: "status" } });
    expect(read.isError, JSON.stringify(body(read))).toBeFalsy();
    const write = await mcp.callTool({
      name: "mindgraph_capture",
      arguments: { action: "journal", content: "an organization-level note" },
    });
    expect(write.isError, JSON.stringify(body(write))).toBeFalsy();
    expect(body(write).code).not.toBe("not_opted_in");
    expect(graph(m.fake.requests).length).toBeGreaterThan(0);
    expect(graph(m.fake.requests).some((r) => (r.spaceUid ?? "").startsWith("space:project:"))).toBe(false);
    expect(resolves(m.fake.requests)).toEqual([]);
    expect(loadRecognitionEntries(m.env)).toEqual([]);
  }, 60_000);

  it("a repository-scoped action with no folder asks for the repository folder, and sends nothing", async () => {
    const m = await machine();
    const mcp = await serve(m, m.home);
    m.fake.clearRequests();
    for (const [name, args] of [
      ["mindgraph_code", { action: "recall", code_refs: [{ path: "src/index.ts" }] }],
      ["mindgraph_sync", { action: "scan" }],
      ["mindgraph_capture", { action: "journal", content: "x", code_refs: [{ path: "src/index.ts" }] }],
      ["mindgraph_plan", { action: "create_task", label: "x", repo: "widgets" }],
      ["mindgraph_memory", { action: "index" }],
      ["mindgraph_memory", { action: "context", mode: "resume", scope: "workspace" }],
    ] as const) {
      const result = await mcp.callTool({ name, arguments: args as Record<string, unknown> });
      expect(result.isError, name).toBe(true);
      expect(body(result), name).toMatchObject({ code: "repository_folder_needed", retriable: false });
      expect(String(body(result).error), name).toContain("invocation_context.cwd");
    }
    expect(m.fake.requests).toEqual([]);
  }, 60_000);

  it("a call that names an excluded repository folder is refused, and nothing is sent", async () => {
    const m = await machine();
    addExcludedDirectory(m.repo, m.env);
    const mcp = await serve(m, m.home);
    m.fake.clearRequests();
    const result = await mcp.callTool({
      name: "mindgraph_capture",
      arguments: { action: "journal", content: "must not leave", invocation_context: { cwd: m.repo } },
    });
    expect(result.isError).toBe(true);
    expect(body(result)).toMatchObject({ code: "not_opted_in", retriable: false, directory: m.repo });
    expect(m.fake.requests).toEqual([]);
    expect(loadRecognitionEntries(m.env)).toEqual([]);
  }, 60_000);

  it("with automatic recognition off, a repository folder is refused and its origin is never sent", async () => {
    const m = await machine();
    fs.writeFileSync(
      path.join(m.store, "hooks.json"),
      `${JSON.stringify({ agentId: "u-0123456789ab", consent: { v: 1, acknowledged_at: "2026-11-29T00:00:00.000Z", roots: [] } })}\n`,
      { mode: 0o600 },
    );
    const mcp = await serve(m, m.home);
    const result = await mcp.callTool({
      name: "mindgraph_capture",
      arguments: { action: "journal", content: "must not leave", invocation_context: { cwd: m.repo } },
    });
    expect(body(result)).toMatchObject({ code: "not_opted_in", reason: "not_consented" });
    expect(resolves(m.fake.requests)).toEqual([]);
  }, 60_000);

  it("MINDGRAPH_HOOKS=off keeps the whole session off", async () => {
    const m = await machine();
    m.env.MINDGRAPH_HOOKS = "off";
    const mcp = await serve(m, m.home);
    expect(mcp.getInstructions() ?? "").toContain(CONSENT_OFF_INSTRUCTION);
    const result = await mcp.callTool({ name: "mindgraph_memory", arguments: { action: "status" } });
    expect(body(result)).toMatchObject({ code: "not_opted_in", reason: "hooks_paused" });
    expect(m.fake.requests).toEqual([]);
  }, 60_000);
});

describe.runIf(built(CLI))("a session started inside a repository keeps its rules", () => {
  it("refuses a call from another repository, even one MindGraph recognises", async () => {
    const m = await machine();
    const mcp = await serve(m, m.repo);
    expect(mcp.getInstructions() ?? "").not.toContain(ORGANIZATION_LEVEL_INSTRUCTION);
    const own = await mcp.callTool({ name: "mindgraph_capture", arguments: { action: "journal", content: "here" } });
    expect(own.isError, JSON.stringify(body(own))).toBeFalsy();
    const before = graph(m.fake.requests).length;
    const result = await mcp.callTool({
      name: "mindgraph_capture",
      arguments: { action: "journal", content: "wrong root", invocation_context: { cwd: m.other } },
    });
    expect(result.isError).toBe(true);
    expect(body(result)).toMatchObject({ code: "not_opted_in", reason: "outside_root", directory: m.other });
    expect(graph(m.fake.requests)).toHaveLength(before);
  }, 60_000);

  it("a call with no folder in a repository session is not organization level", async () => {
    const m = await machine();
    const mcp = await serve(m, m.repo);
    const result = await mcp.callTool({ name: "mindgraph_memory", arguments: { action: "index" } });
    expect(JSON.stringify(result.content)).not.toContain("repository_folder_needed");
  }, 60_000);
});

function runHook(env: Record<string, string>, processCwd: string, input: Record<string, unknown>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "hook", "--harness", "claude-code"], { cwd: processCwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify({ session_id: "s-home", ...input }));
  });
}

describe.runIf(built(CLI))("hooks follow each event's folder", () => {
  it("an event in a recognised repository is on, wherever the hook process started; with no entry it is silent", async () => {
    const m = await machine();
    // The event's folder is not recognised yet: not on, nothing said, nothing sent.
    const unrecognised = await runHook(m.env, m.home, { hook_event_name: "SessionStart", source: "startup", cwd: m.repo });
    expect(unrecognised.code, unrecognised.stderr).toBe(0);
    expect(unrecognised.stdout.trim()).toBe("{}");
    expect(m.fake.requests).toEqual([]);

    recordRecognition(
      { baseUrl: m.session.baseUrl, orgId: m.session.orgId!, account: m.session.accountId!, root: m.repo, origin: ORIGIN, spaceUid: SPACE, recognizedAt: new Date().toISOString() },
      m.env,
    );
    const home = await runHook(m.env, m.repo, { hook_event_name: "SessionStart", source: "startup", cwd: m.home });
    expect(home.code, home.stderr).toBe(0);
    expect(home.stdout.trim()).toBe("{}");
    expect(m.fake.requests).toEqual([]);

    const recognised = await runHook(m.env, m.home, { hook_event_name: "SessionStart", source: "startup", cwd: m.repo });
    expect(recognised.code, recognised.stderr).toBe(0);
    expect(m.fake.requests.length).toBeGreaterThan(0);
    // The hooks never ask Cloud to recognise anything.
    expect(resolves(m.fake.requests)).toEqual([]);
  }, 60_000);
});

describe("which folders work at organization level", () => {
  function local(): { env: NodeJS.ProcessEnv; home: string; repo: string; noRemote: string } {
    const base = fs.realpathSync(scratch("mindgraph-outside-unit-"));
    const store = path.join(base, "store");
    fs.mkdirSync(store, { mode: 0o700 });
    const home = path.join(base, "home");
    fs.mkdirSync(home);
    const repo = repoWithOrigin(base, "widgets", ORIGIN);
    const noRemote = fs.realpathSync(makeRepo(path.join(base, "plain")));
    return { env: { ...process.env, MINDGRAPH_HOME: store }, home, repo, noRemote };
  }

  it("a folder outside every repository, never a repository or a folder inside one", () => {
    const { env, home, repo, noRemote } = local();
    const at = (dir: string) => worksAtOrganizationLevel(sessionConsent(dir, env), dir, env);
    expect(at(home)).toBe(true);
    expect(at(repo)).toBe(false);
    expect(at(noRemote)).toBe(false);
    fs.mkdirSync(path.join(repo, "src"));
    expect(at(path.join(repo, "src"))).toBe(false);
    expect(worksAtOrganizationLevel(sessionConsent("relative", env), "relative", env)).toBe(false);
    expect(worksAtOrganizationLevel(sessionConsent(home, { ...env, MINDGRAPH_HOOKS: "off" }), home, { ...env, MINDGRAPH_HOOKS: "off" })).toBe(false);
  });

  it("an excluded folder stays off", () => {
    const { env, home } = local();
    addExcludedDirectory(home, env);
    expect(worksAtOrganizationLevel(sessionConsent(home, env), home, env)).toBe(false);
  });

  it("names the repository-scoped actions", () => {
    expect(repositoryScopedAction("mindgraph_code", {})).toBeDefined();
    expect(repositoryScopedAction("mindgraph_sync", {})).toBeDefined();
    expect(repositoryScopedAction("mindgraph_capture", { code_refs: [{ path: "a" }] })).toBeDefined();
    expect(repositoryScopedAction("mindgraph_plan", { repo_space_uid: "space:project:x" })).toBeDefined();
    expect(repositoryScopedAction("mindgraph_memory", { action: "open", handle: "l:1" })).toBeDefined();
    expect(repositoryScopedAction("mindgraph_capture", { action: "journal", content: "x", code_refs: [] })).toBeUndefined();
    expect(repositoryScopedAction("mindgraph_memory", { action: "context", mode: "brief" })).toBeUndefined();
    expect(repositoryScopedAction("mindgraph_remember", { content: "x" })).toBeUndefined();
    expect(repositoryScopedAction("mindgraph_plan", { action: "create_task", label: "x" })).toBeUndefined();
  });

  it("status, desktop doctor and desktop status describe the folder by the new rules", async () => {
    const { env, home, repo } = local();
    writeStoreWithRecognition(env);
    expect(consentStatusLines(home, env)[0]).toContain("not in a repository");
    expect(consentStatusLines(home, env)[0]).toContain("organization level");
    expect(consentStatusLines(repo, env)[0]).toContain("MindGraph is off in this directory.");

    const atHome = await folderReport(home, env);
    expect(atHome).toMatchObject({ level: "organization", root: null, spaceUid: null });
    expect(folderLine(atHome)).toBe(`This folder: ${ORGANIZATION_FOLDER_TEXT}`);
    expect(await folderReport(repo, env)).toMatchObject({ level: "off", state: "off" });
    // With the hooks' recognition entry the repository reads on.
    recordRecognition({ baseUrl: BASE, orgId: "org_a", account: "acct_a", root: repo, origin: ORIGIN, spaceUid: SPACE, recognizedAt: new Date().toISOString() }, env);
    const atRepo = await folderReport(repo, env);
    expect(atRepo).toMatchObject({ level: "repository", state: "on", root: repo, spaceUid: SPACE });
    expect(folderLine(atRepo)).toBe(`This folder: on · ${SPACE}`);

    const shown: string[] = [];
    const io = {
      stdin: { isTTY: false },
      stdout: { isTTY: false },
      env: { ...env, MINDGRAPH_EVAL: "1" },
      cwd: home,
      out: (line: string) => shown.push(line),
      err: () => {},
      ask: async () => "",
    } as unknown as DesktopIo;
    await runDesktop(["status"], io);
    expect(shown).toContain(`This folder: ${ORGANIZATION_FOLDER_TEXT}`);
    shown.length = 0;
    await runDesktop(["status", "--json"], io);
    expect(JSON.parse(shown[0]).folder).toMatchObject({ path: home, level: "organization" });
  });
});

const BASE = "http://127.0.0.1:9";

/** Automatic recognition on and a stored browser sign-in, with no Cloud. */
function writeStoreWithRecognition(env: NodeJS.ProcessEnv): void {
  fs.writeFileSync(
    path.join(env.MINDGRAPH_HOME!, "hooks.json"),
    `${JSON.stringify({ agentId: "u-test", consent: { v: 1, acknowledged_at: "2026-11-29T00:00:00.000Z", autoRecognize: true, roots: [] } })}\n`,
    { mode: 0o600 },
  );
  saveDeviceAuth(
    {
      v: 1, baseUrl: BASE, dashboardUrl: BASE, orgId: "org_a", accountId: "acct_a", grantId: "grant_a",
      clientId: "mindgraph-omarchy", accessToken: "mg_test_not_real", refreshToken: "mg_test_not_real_refresh",
      expiresAt: Date.now() + 3_600_000, scopes: ["graph:read"], updatedAt: new Date().toISOString(),
    },
    env,
  );
}
