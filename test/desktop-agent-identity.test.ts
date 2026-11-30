// The built desktop-agent server, spawned the way an app launches it, against
// the cloud-rules fake. A browser sign-in binds the agent to the token, so the
// client must never name another one: the fake refuses a foreign agent_id
// with 403, as Cloud does. Under an API key the client's own id is the
// identity, so it must still reach the server.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { installBoundAgentFetch } from "../src/agent-identity.js";
import { projectSpaceUid } from "../src/checkout-recognition.js";
import { configureSelectedAgents } from "../src/desktop-agent.js";
import { connection, type DesktopIo } from "../src/desktop-setup.js";
import { saveDeviceAuth } from "../src/device-auth.js";
import { built, git, makeRepo, tempDir } from "./fixtures/consent.js";
import { childEnv } from "./support/child-env.js";
import { CloudRulesFake, PROCESS_TAG_ENV, PROCESS_TAG_PRELOAD, type RecordedRequest } from "./support/cloud-rules-fake.js";

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const LOCAL_AGENT = "u-0123456789ab";
const ORIGIN = "github.com/acme/widgets";
const REPO_SPACE = "space:repo:repo-1";
const REPO_IDENTITY = "repo-identity-1";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

interface Setup {
  fake: CloudRulesFake;
  dir: string;
  repo: string;
  env: Record<string, string>;
  /** The agent_id each answered /reality/entity and /agent/plan body carried. */
  sent: Array<{ process: string; call: string; agentId: unknown }>;
}

/**
 * A fake Cloud that knows the repository, a private MindGraph store and a
 * checkout of the repository. `pinned` links the checkout in the store, as
 * desktop setup has it; otherwise the session is turned on by automatic
 * linking (API key) or by checkout recognition (browser sign-in). `stamped`
 * issues sign-in tokens that carry the desktop's agent id as a claim.
 */
async function setup(mode: "device" | "apikey", options: { pinned?: boolean; stamped?: boolean } = {}): Promise<Setup> {
  const fake = await CloudRulesFake.start({
    mode,
    repositories: [{ id: "repo-1", fullName: "acme/widgets" }],
    spaces: [REPO_SPACE],
    stampAgentId: options.stamped === true,
  });
  cleanup.push(() => fake.close());
  const dir = tempDir("mindgraph-desktop-agent-");
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, "store");
  fs.mkdirSync(store, { mode: 0o700 });
  fs.mkdirSync(path.join(dir, "home"));
  const repo = makeRepo(path.join(dir, "widgets"));
  git(["remote", "add", "origin", `git@${ORIGIN.replace("/", ":")}.git`], repo);

  const env: Record<string, string> = childEnv({
    PATH: process.env.PATH ?? "",
    HOME: path.join(dir, "home"),
    MINDGRAPH_HOME: store,
    NODE_OPTIONS: `--require=${PROCESS_TAG_PRELOAD}`,
    [PROCESS_TAG_ENV]: "desktop-agent",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  });
  const roots = options.pinned
    ? [{ root: repo, kind: "repo", repositories: [{ root: repo, repo_id: ORIGIN, space_uid: REPO_SPACE }], consented_at: "2026-11-29T00:00:00.000Z" }]
    : [];
  const hooks: Record<string, unknown> = {
    agentId: LOCAL_AGENT,
    ...(mode === "apikey" ? { baseUrl: fake.baseUrl, apiKey: fake.apiKey, orgId: fake.account.org } : {}),
    consent: { v: 1, acknowledged_at: "2026-11-29T00:00:00.000Z", autoRecognize: true, roots },
  };
  fs.writeFileSync(path.join(store, "hooks.json"), `${JSON.stringify(hooks, null, 2)}\n`, { mode: 0o600 });
  if (mode === "device") saveDeviceAuth(fake.issueDeviceSession(), env);

  const sent: Setup["sent"] = [];
  const note = (request: { path: string; body: unknown; headers: Record<string, unknown> }) => {
    const body = request.body as Record<string, unknown>;
    const tag = request.headers["x-mindgraph-test-process"];
    sent.push({ process: typeof tag === "string" ? tag : "untagged", call: `${request.path} ${String(body.action)}`, agentId: body.agent_id });
  };
  // Answers the fake leaves minimal: the repository is unknown to the graph
  // unless `pinned`, and one task is ready in its Space.
  fake.route("POST", "/reality/entity", (request) => {
    note(request);
    const body = request.body as Record<string, unknown>;
    if (body.action === "resolve_identity") return { body: options.pinned ? { status: "existing", uid: REPO_IDENTITY } : { status: "absent" } };
    return { body: { uid: REPO_IDENTITY, status: "created", space_uid: request.appliedSpace ?? null } };
  });
  fake.route("POST", "/agent/plan", (request) => {
    note(request);
    const scopes = (request.body as Record<string, unknown>).scope_uids;
    return {
      body: {
        status: "selected",
        selection_reason: "next_ready",
        task: { uid: "task-1", label: "Rebase the identity fix", node_type: "Task", props: { status: "ready" } },
        task_scope_uids: Array.isArray(scopes) ? scopes : [REPO_SPACE],
      },
    };
  });
  return { fake, dir, repo, env, sent };
}

async function startDesktopAgent(s: Setup) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "desktop-agent", "claude-code"],
    cwd: s.repo,
    env: s.env,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const mcp = new Client({ name: "desktop-agent-identity-test", version: "0" });
  await mcp.connect(transport);
  cleanup.push(() => mcp.close());
  return { mcp, stderr: () => stderr };
}

async function call(mcp: Client, name: string, args: Record<string, unknown>) {
  const result = await mcp.callTool({ name, arguments: args });
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  return { isError: result.isError === true, text: first?.type === "text" ? first.text : "" };
}

/** The four calls of the suite: tools/list, status, the brief and resume_work. */
async function runSuite(mcp: Client) {
  const { tools } = await mcp.listTools();
  expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["mindgraph_memory", "mindgraph_plan"]));
  const status = await call(mcp, "mindgraph_memory", { action: "status" });
  const brief = await call(mcp, "mindgraph_memory", { action: "context", mode: "brief" });
  const resume = await call(mcp, "mindgraph_plan", { action: "resume_work" });
  expect([status.isError, brief.isError, resume.isError]).toEqual([false, false, false]);
  expect(JSON.parse(status.text)).toMatchObject({ action: "status", integration: { harness: "claude-code" } });
  expect(brief.text).toContain("Rebase the identity fix");
  expect(JSON.parse(resume.text)).toMatchObject({ task: { uid: "task-1" } });
}

const route = (r: RecordedRequest) => `${r.method} ${r.path}${r.action ? ` ${r.action}` : ""}`;

/** Wait for work the server does in the background after it answers. */
async function until(done: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for background work");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe.runIf(built(CLI))("the bound agent identity, end to end", () => {
  it("browser sign-in: desktop-agent names no agent on any call, and auto-link creates no Space", async () => {
    const s = await setup("device");
    const { mcp, stderr } = await startDesktopAgent(s);
    await runSuite(mcp);
    // Under a browser sign-in auto-link's lookup runs in the background once
    // the server answers, after the startup recognition lookup.
    await until(() => s.fake.count((r) => r.action === "resolve_identity") > 0);

    const requests = s.fake.requests;
    expect(requests.every((r) => r.status === 200), stderr()).toBe(true);
    expect(requests.every((r) => r.credential === "device" && r.process === "desktop-agent")).toBe(true);
    // Every top-level agent_id is gone, so the server uses the bound agent.
    expect(s.fake.count((r) => r.agentId === "foreign")).toBe(0);
    expect(s.fake.count((r) => r.agentIdSources.length > 0)).toBe(0);
    expect(s.sent.map((entry) => entry.agentId)).toEqual([undefined, undefined, undefined]);
    const routes = requests.map(route);
    expect(routes[0]).toBe("POST /v1/checkouts/resolve");
    expect(routes.filter((r) => r === "POST /reality/entity resolve_identity")).toHaveLength(1);
    expect(routes.filter((r) => r === "POST /agent/governance check")).toHaveLength(3);
    expect(routes.filter((r) => r === "POST /agent/plan resume_work")).toHaveLength(2);
    // A browser sign-in may not create a Space, so auto-link asks for none.
    expect(s.fake.count((r) => r.action === "ensure_space")).toBe(0);
    expect(s.fake.spaces().map((space) => space.uid).sort()).toEqual([REPO_SPACE, "space:org"].sort());
  }, 60_000);

  it("browser sign-in with a stamped token: every carried id is the token's own", async () => {
    const s = await setup("device", { stamped: true });
    const { mcp, stderr } = await startDesktopAgent(s);
    await runSuite(mcp);
    await until(() => s.fake.count((r) => r.action === "resolve_identity") > 0);

    const requests = s.fake.requests;
    expect(requests.every((r) => r.status === 200), stderr()).toBe(true);
    expect(s.fake.boundAgent).not.toBe(LOCAL_AGENT);
    expect(s.fake.count((r) => r.agentId === "foreign")).toBe(0);
    const carried = requests.filter((r) => r.agentIdSources.length > 0);
    expect(carried.length).toBeGreaterThan(0);
    expect(carried.every((r) => r.agentId === "bound")).toBe(true);
    expect(s.sent.map((entry) => entry.agentId)).toEqual([s.fake.boundAgent, s.fake.boundAgent, s.fake.boundAgent]);
  }, 60_000);

  it("API key: desktop-agent sends the local agent id, which the server honours", async () => {
    const s = await setup("apikey");
    const { mcp, stderr } = await startDesktopAgent(s);
    await runSuite(mcp);

    // Before anchoring, auto-link reads whether the repository's Space
    // exists; both reads answer 404 for a new one, and nothing else fails.
    const ensureAt = s.fake.requests.findIndex((r) => r.action === "ensure_space");
    expect(s.fake.requests.slice(ensureAt - 2, ensureAt).map((r) => [route(r), r.status])).toEqual([
      [`GET /node/${encodeURIComponent(projectSpaceUid(ORIGIN))}`, 404],
      ["POST /memory/v1/list", 404],
    ]);
    const requests = s.fake.requests.filter((_, i) => i !== ensureAt - 2 && i !== ensureAt - 1);
    expect(requests.every((r) => r.status === 200), stderr()).toBe(true);
    expect(requests.every((r) => r.credential === "apikey")).toBe(true);
    expect(s.fake.count((r) => r.agentId === "foreign")).toBe(0);
    // An unbound key: every carried id is the client's, and nothing removed it.
    expect(requests.filter((r) => r.agentIdSources.length > 0).map(route)).toEqual([
      "POST /reality/entity resolve_identity",
      "POST /reality/entity create",
      "POST /agent/governance check",
      "POST /agent/governance check",
      "POST /agent/plan resume_work",
      "POST /agent/governance check",
      "POST /agent/plan resume_work",
    ]);
    expect(requests.filter((r) => r.agentIdSources.length > 0).every((r) => r.agentId === "unbound")).toBe(true);
    expect(s.sent.map((entry) => entry.agentId)).toEqual([LOCAL_AGENT, LOCAL_AGENT, LOCAL_AGENT, LOCAL_AGENT]);
    // An API key may create the repository's Space, so auto-link does.
    expect(s.fake.count((r) => r.action === "ensure_space" && r.status === 200)).toBe(1);
    expect(stderr()).toContain(`linked ${ORIGIN} to space:project:widgets-`);
  }, 60_000);

  // #109's setup check (verifyAgentTools) asks the graph for the work brief,
  // then asks the registered server for the same brief. In the CLI it runs
  // inside main(), which installs the wrapper first. Desktop setup needs a
  // person at a terminal, so here the check runs in this process with the
  // wrapper installed the same way; the server it starts is the built CLI.
  async function setupCheck(s: Setup) {
    const restoreFetch = globalThis.fetch;
    cleanup.push(() => {
      globalThis.fetch = restoreFetch;
    });
    installBoundAgentFetch();
    const restoreArgv = process.argv[1];
    process.argv[1] = CLI;
    cleanup.push(() => {
      process.argv[1] = restoreArgv;
    });
    const shown: string[] = [];
    const io: DesktopIo = {
      cwd: s.repo,
      // An evaluation run registers this build, never an installed package.
      env: { ...s.env, MINDGRAPH_EVAL: "1", OPENCODE_CONFIG_DIR: path.join(s.dir, "opencode") },
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      out: (line) => shown.push(line),
      ask: async () => "",
    };
    const repo = { root: s.repo, repo_id: ORIGIN, space_uid: REPO_SPACE };
    const result = await configureSelectedAgents(io, connection(io), repo, ["opencode"]);
    expect(result).toEqual({ selection: ["opencode"], configured: ["opencode"], failed: [] });
    expect(shown).toContain("The coding tools read task task-1 from this checkout.");
  }

  it("browser sign-in: the setup check names no agent, in setup or in the server it starts", async () => {
    const s = await setup("device", { pinned: true });
    await setupCheck(s);

    expect(s.fake.requests.every((r) => r.status === 200 && r.credential === "device")).toBe(true);
    expect(s.fake.count((r) => r.agentId === "foreign")).toBe(0);
    expect(s.fake.count((r) => r.agentIdSources.length > 0)).toBe(0);
    expect(s.sent).toEqual([
      { process: "untagged", call: "/reality/entity resolve_identity", agentId: undefined },
      { process: "untagged", call: "/agent/plan resume_work", agentId: undefined },
      { process: "desktop-agent", call: "/agent/plan resume_work", agentId: undefined },
    ]);
  }, 60_000);

  it("API key: the setup check sends the local agent id from both processes", async () => {
    const s = await setup("apikey", { pinned: true });
    await setupCheck(s);

    expect(s.fake.requests.every((r) => r.status === 200 && r.credential === "apikey")).toBe(true);
    expect(s.fake.count((r) => r.agentId === "foreign")).toBe(0);
    expect(s.sent).toEqual([
      { process: "untagged", call: "/reality/entity resolve_identity", agentId: LOCAL_AGENT },
      { process: "untagged", call: "/agent/plan resume_work", agentId: LOCAL_AGENT },
      { process: "desktop-agent", call: "/agent/plan resume_work", agentId: LOCAL_AGENT },
    ]);
  }, 60_000);
});
