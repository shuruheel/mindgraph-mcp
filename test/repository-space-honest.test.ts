// One naming rule for a repository's Space, write-first with an honest
// refusal, and no Space that exists only because a node was tagged into it.
// Each case runs the client's own code against the cloud-rules fake, whose
// `member-with-roles` profile refuses ensure_space even for a Space that
// exists and whose `space-creator` profile creates it.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MindGraph } from "mindgraph";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { installBoundAgentFetch } from "../src/agent-identity.js";
import {
  clearRuntimeConsentCache,
  normalizeGitOrigin,
  projectSpaceUid,
  resolveRuntimeConsent,
} from "../src/checkout-recognition.js";
import { runClaudeHook, type HookClient } from "../src/claude-hooks.js";
import { consentStatusLines } from "../src/consent-cli.js";
import { NO_REMOTE_TEXT, refusalFor } from "../src/consent-refusal.js";
import {
  AUTO_LINK_COMMAND,
  isVoidAgentLink,
  loadConsentStore,
  removeVoidAgentLinks,
  resolveConsent,
  writeConsent,
  type ConsentRoot,
  type OnDecision,
} from "../src/consent.js";
import { saveDeviceAuth } from "../src/device-auth.js";
import { CONSENT_OFF_INSTRUCTION } from "../src/instructions.js";
import { handleCodeTool } from "../src/code-tool.js";
import type { CodegraphAdapter } from "../src/codegraph.js";
import {
  clearRepositorySpaceCache,
  ensureSpaceForAnchor,
  REPOSITORY_UNLINKED_TEXT,
  repositorySpaceResult,
  RepositorySpaceUnavailable,
} from "../src/repository-space.js";
import { handleTool } from "../src/tools.js";
import { built, consentOn, git, makeRepo, tempDir } from "./fixtures/consent.js";
import { childEnv } from "./support/child-env.js";
import { CloudRulesFake, type CloudRulesFakeOptions, type RecordedRequest } from "./support/cloud-rules-fake.js";

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const ORIGIN = "github.com/acme/widgets";
/** projectSpaceUid(ORIGIN): the last origin segment and the first 12 hex
 * characters of sha256(origin). */
const SPACE = "space:project:widgets-f60ecdb16e5e";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  clearRepositorySpaceCache();
  clearRuntimeConsentCache();
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function startFake(options: CloudRulesFakeOptions = {}): Promise<CloudRulesFake> {
  const fake = await CloudRulesFake.start(options);
  cleanup.push(() => fake.close());
  return fake;
}

function scratch(prefix: string): string {
  const dir = tempDir(prefix);
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A private MindGraph home for one test, under the sandbox's TMPDIR. */
function home(): NodeJS.ProcessEnv {
  const store = path.join(scratch("mindgraph-space-home-"), "store");
  fs.mkdirSync(store, { mode: 0o700 });
  return { ...process.env, MINDGRAPH_HOME: store };
}

/** A checkout of ORIGIN, or of no origin at all. */
function checkout(origin: string | null = `git@${ORIGIN.replace("/", ":")}.git`): string {
  const repo = makeRepo(path.join(scratch("mindgraph-space-repo-"), "widgets"));
  if (origin) git(["remote", "add", "origin", origin], repo);
  return repo;
}

function deviceClient(fake: CloudRulesFake): MindGraph {
  const record = fake.issueDeviceSession();
  return new MindGraph({ baseUrl: fake.baseUrl, apiKey: record.accessToken, orgId: record.orgId, maxRetries: 0 });
}

function onIn(repo: string, space: string | null = SPACE): OnDecision {
  return consentOn(repo, [{ root: repo, repo_id: ORIGIN, space_uid: space }]);
}

const route = (r: RecordedRequest) => [r.method, r.path, r.action ?? null, r.status, r.code ?? null];

function payloadOf(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

const capture = { action: "observation", label: "The build caches its lockfile", description: "seen in CI" };

describe("the one naming rule", () => {
  it("names one Space for every spelling of one origin", () => {
    const spellings = [
      "git@github.com:acme/widgets.git",
      "git@GITHUB.COM:acme/widgets",
      "https://github.com/acme/widgets.git",
      "https://github.com/acme/widgets",
      "https://someone@github.com/acme/widgets.git",
      "ssh://git@github.com/acme/widgets.git",
      "ssh://git@github.com:22/acme/widgets",
    ];
    for (const spelling of spellings) {
      const origin = normalizeGitOrigin(spelling);
      expect(origin, spelling).toBe(ORIGIN);
      expect(projectSpaceUid(origin!), spelling).toBe(SPACE);
    }
  });

  it("keeps the case of the origin path, so a mixed-case spelling names another Space", () => {
    // Pinned, not endorsed: only the host is lowercased today. Whether the
    // path folds too is settled by the shared origin spec before any server
    // lets a first write create these Spaces.
    const origin = normalizeGitOrigin("git@github.com:Acme/Widgets.git");
    expect(origin).toBe("github.com/Acme/Widgets");
    expect(projectSpaceUid(origin!)).not.toBe(SPACE);
  });

  it("recognition keeps a server-named project Space and names every other answer from the origin", async () => {
    const answers: Array<[Record<string, unknown>, string]> = [
      [{ status: "new_identity", spaceUid: "space:personal:0123456789abcdef" }, SPACE],
      [{ status: "matched", orgId: "org", spaceUid: "space:repo:row-1", repoUid: "row-1" }, SPACE],
      [{ status: "ambiguous", candidateCount: 2 }, SPACE],
      [{ status: "matched", orgId: "org", spaceUid: "space:project:kept-by-server", repoUid: "r" }, "space:project:kept-by-server"],
    ];
    const fake = await startFake();
    const env = home();
    saveDeviceAuth(fake.issueDeviceSession(), env);
    writeConsent((store) => { store.autoRecognize = true; }, { env });
    const repo = checkout();
    for (const [answer, expected] of answers) {
      clearRuntimeConsentCache();
      fake.route("POST", "/v1/checkouts/resolve", () => ({ body: answer }));
      const decision = await resolveRuntimeConsent(repo, { env });
      expect(decision, JSON.stringify(answer)).toMatchObject({ state: "on", space_uid: expected, repo: { repo_id: ORIGIN } });
    }
  });

  it("a repository without an origin stays off with the no-remote answer, and nothing is sent", async () => {
    const fake = await startFake();
    const env = home();
    saveDeviceAuth(fake.issueDeviceSession(), env);
    writeConsent((store) => { store.autoRecognize = true; }, { env });
    const decision = await resolveRuntimeConsent(checkout(null), { env });
    expect(decision).toMatchObject({ state: "off", reason: "no_remote" });
    expect(refusalFor(decision)).toMatchObject({ code: "not_opted_in", retriable: false });
    expect(refusalFor(decision).error).toContain(NO_REMOTE_TEXT);
    expect(fake.requests).toEqual([]);
  });

  it("recognition follows the setting: with autoRecognize off nothing is looked up", async () => {
    const fake = await startFake();
    const env = home();
    saveDeviceAuth(fake.issueDeviceSession(), env);
    const repo = checkout();
    expect(await resolveRuntimeConsent(repo, { env })).toMatchObject({ state: "off", reason: "store_missing" });
    writeConsent((store) => { store.autoRecognize = false; }, { env });
    expect(await resolveRuntimeConsent(repo, { env })).toMatchObject({ state: "off", reason: "not_consented" });
    expect(fake.requests).toEqual([]);
    // Turning it on takes effect on the next call, with no restart.
    writeConsent((store) => { store.autoRecognize = true; }, { env });
    expect(await resolveRuntimeConsent(repo, { env })).toMatchObject({ state: "on", space_uid: SPACE });
    expect(fake.count((r) => r.path === "/v1/checkouts/resolve")).toBe(1);
  });
});

describe("could not check", () => {
  it("offline or a server error is could_not_check: retriable, never on, never cached", async () => {
    const fake = await startFake();
    const env = home();
    saveDeviceAuth(fake.issueDeviceSession(), env);
    writeConsent((store) => { store.autoRecognize = true; }, { env });
    const repo = checkout();

    fake.route("POST", "/v1/checkouts/resolve", () => ({ status: 503, body: { error: "unavailable" } }));
    const busy = await resolveRuntimeConsent(repo, { env });
    expect(busy).toMatchObject({ state: "off", reason: "could_not_check" });
    expect(refusalFor(busy)).toEqual({
      error: "MindGraph could not check this repository just now (offline or slow); try again. Nothing was sent.",
      code: "could_not_check",
      retriable: true,
      state: "off",
      reason: "could_not_check",
      directory: repo,
    });

    // A definitive refusal is not "could not check".
    fake.route("POST", "/v1/checkouts/resolve", () => ({ status: 400, body: { error: "bad origin", code: "invalid_origin" } }));
    expect(await resolveRuntimeConsent(repo, { env })).toMatchObject({ state: "off", reason: "not_consented" });

    // Offline: nothing listens at the server's address any more.
    await fake.close();
    expect(await resolveRuntimeConsent(repo, { env })).toMatchObject({ state: "off", reason: "could_not_check" });
  });
});

describe("write first, then one honest refusal (member-with-roles)", () => {
  it("a repository write into a missing Space: one 404, one refused ensure_space, repository_space_unavailable", async () => {
    const fake = await startFake({ profile: "member-with-roles" });
    const client = deviceClient(fake);
    const repo = checkout();
    const result = await handleTool(client, "mindgraph_capture", capture, {}, {
      profile: "coding",
      consent: onIn(repo),
      credential: "device_grant",
    });
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toEqual({
      error:
        `This repository's Space (${SPACE}) does not exist yet, and this sign-in cannot create it until a MindGraph Cloud update ships. ` +
        "Nothing was saved. Repository memory starts working after that update, with no action from you.",
      code: "repository_space_unavailable",
      space_uid: SPACE,
      retriable: false,
    });
    expect(fake.requests.map(route)).toEqual([
      ["POST", "/reality/capture", "observation", 404, "scope_not_found"],
      ["POST", "/memory/config", "ensure_space", 403, "unscoped_principal_required"],
    ]);
    expect(fake.hasSpace(SPACE)).toBe(false);

    // The next write still goes first; the refusal is not asked again
    // within ten minutes.
    fake.clearRequests();
    await handleTool(client, "mindgraph_commit", { action: "goal", label: "Ship" }, {}, {
      profile: "coding",
      consent: onIn(repo),
      credential: "device_grant",
    });
    expect(fake.requests.map(route)).toEqual([["POST", "/intent/commitment", "goal", 404, "scope_not_found"]]);
  });

  it("a task with repository context anchors nothing into a missing Space, so no Space appears as a tag", async () => {
    const fake = await startFake({ profile: "member-with-roles" });
    const client = deviceClient(fake);
    const repo = checkout();
    const result = await handleTool(
      client,
      "mindgraph_plan",
      { action: "create_task", label: "Rebase the fix", invocation_context: { cwd: repo, repoId: ORIGIN } },
      {},
      { profile: "coding", consent: onIn(repo), credential: "device_grant" },
    );
    expect(payloadOf(result)).toMatchObject({ code: "repository_space_unavailable", space_uid: SPACE });
    expect(fake.requests.map(route)).toEqual([
      ["GET", `/node/${encodeURIComponent(SPACE)}`, null, 404, null],
      ["POST", "/memory/v1/list", null, 404, "scope_not_found"],
      ["POST", "/memory/config", "ensure_space", 403, "unscoped_principal_required"],
    ]);
    expect(fake.count((r) => r.path === "/reality/entity" || r.path === "/agent/plan")).toBe(0);
    expect(fake.hasSpace(SPACE)).toBe(false);
  });

  it("a write into a Space that exists succeeds, and no ensure_space is made", async () => {
    const fake = await startFake({ profile: "member-with-roles", spaces: [SPACE] });
    const client = deviceClient(fake);
    const result = await handleTool(client, "mindgraph_capture", capture, {}, {
      profile: "coding",
      consent: onIn(checkout()),
      credential: "device_grant",
    });
    expect(result.isError).toBeFalsy();
    expect(fake.requests.map(route)).toEqual([["POST", "/reality/capture", "observation", 200, null]]);
    expect(fake.requests[0].spaceUid).toBe(SPACE);
  });

  it("a Space-scoped API key with its granted, existing Space writes there", async () => {
    const key = "mg_live_space_scoped_test_key";
    const fake = await startFake({ mode: "apikey", spaces: [SPACE], apiKeys: [{ key, spaces: [SPACE] }] });
    const client = new MindGraph({ baseUrl: fake.baseUrl, apiKey: key, maxRetries: 0 });
    const result = await handleTool(client, "mindgraph_capture", capture, {}, {
      profile: "coding",
      consent: onIn(checkout()),
      credential: "api_key",
    });
    expect(result.isError).toBeFalsy();
    expect(fake.requests.map(route)).toEqual([["POST", "/reality/capture", "observation", 200, null]]);
  });
});

describe("space-creator: the first repository write creates the shared Space", () => {
  it("recognition names the project Space, and the write lands there after one ensure_space", async () => {
    const fake = await startFake({ profile: "space-creator" });
    const env = home();
    const record = fake.issueDeviceSession();
    saveDeviceAuth(record, env);
    writeConsent((store) => { store.autoRecognize = true; }, { env });
    const repo = checkout();

    const decision = await resolveRuntimeConsent(repo, { env });
    expect(decision).toMatchObject({ state: "on", reason: "reconnected", space_uid: SPACE });
    // Cloud answered with a per-member Space; it is not used.
    expect(fake.requests.map(route)).toEqual([["POST", "/v1/checkouts/resolve", null, 200, null]]);

    fake.clearRequests();
    const client = new MindGraph({ baseUrl: fake.baseUrl, apiKey: record.accessToken, orgId: record.orgId, maxRetries: 0 });
    const result = await handleTool(client, "mindgraph_capture", capture, {}, {
      profile: "coding",
      consent: decision as OnDecision,
      credential: "device_grant",
    });
    expect(result.isError).toBeFalsy();
    expect(fake.requests.map((r) => [r.path, r.status, r.spaceUid])).toEqual([
      ["/reality/capture", 404, SPACE],
      ["/memory/config", 200, SPACE],
      ["/reality/capture", 200, SPACE],
    ]);
    expect(fake.spaces().find((space) => space.uid === SPACE)).toMatchObject({ origin: "ensure_space", label: "repository widgets" });
    expect(fake.spaces().some((space) => space.uid.startsWith("space:personal:"))).toBe(false);
  });

  it("a task with repository context creates the Space first, then anchors the repository in it", async () => {
    const fake = await startFake({ profile: "space-creator" });
    const client = deviceClient(fake);
    const repo = checkout();
    // The desktop server strips the local agent id under a browser sign-in.
    const restore = globalThis.fetch;
    cleanup.push(() => {
      globalThis.fetch = restore;
    });
    installBoundAgentFetch();
    fake.route("POST", "/reality/entity", (request) => ({ body: { uid: "repo-identity-1", status: "created", space_uid: request.appliedSpace ?? null } }));
    const result = await handleTool(
      client,
      "mindgraph_plan",
      { action: "create_task", label: "Rebase the fix", invocation_context: { cwd: repo, repoId: ORIGIN } },
      {},
      { profile: "coding", consent: onIn(repo), credential: "device_grant" },
    );
    expect(result.isError, result.content[0].text).toBeFalsy();
    expect(fake.requests.map((r) => [r.method, r.path, r.action ?? null, r.status])).toEqual([
      ["GET", `/node/${encodeURIComponent(SPACE)}`, null, 404],
      ["POST", "/memory/v1/list", null, 404],
      ["POST", "/memory/config", "ensure_space", 200],
      ["POST", "/reality/entity", "create", 200],
      ["POST", "/agent/plan", "create_task", 200],
    ]);
    expect(fake.requests[3].spaceUid).toBe(SPACE);
    expect(fake.spaces().find((space) => space.uid === SPACE)?.origin).toBe("ensure_space");
  });
});

describe("opening a repository only resolves", () => {
  it("SessionStart in a repository with no identity makes no anchor and no ensure_space", async () => {
    // An API key that may create Spaces: even so, opening creates nothing.
    const fake = await startFake({ mode: "apikey" });
    const client = new MindGraph({ baseUrl: fake.baseUrl, apiKey: fake.apiKey, maxRetries: 0 });
    fake.route("POST", "/reality/entity", () => ({ body: { status: "absent" } }));
    const repo = checkout();
    const output = await runClaudeHook(
      { hook_event_name: "SessionStart", session_id: "space-honest-start", cwd: repo, source: "startup" },
      client as unknown as HookClient,
      { consent: onIn(repo), agentId: "u-0123456789ab", runtimeDir: scratch("mindgraph-space-runtime-") },
    );
    expect(fake.count((r) => r.path === "/reality/entity" && r.action === "create")).toBe(0);
    expect(fake.count((r) => r.action === "ensure_space")).toBe(0);
    expect(fake.count((r) => r.path === "/agent/plan")).toBe(0);
    expect(fake.hasSpace(SPACE)).toBe(false);
    expect(JSON.stringify(output)).not.toContain("Durable work was not loaded");
  });

  it("an index of a Space that does not exist yet is empty, with one note", async () => {
    const fake = await startFake();
    const client = deviceClient(fake);
    const result = await handleTool(client, "mindgraph_memory", { action: "index" }, {}, {
      profile: "coding",
      consent: onIn(checkout()),
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe("This repository has no saved memory yet.");
    expect(fake.requests.map(route)).toEqual([["POST", "/memory/v1/list", null, 404, "scope_not_found"]]);
  });
});

describe("under consent the pinned Space is the only Space", () => {
  /** A client that records every call and answers any read as a live Space. */
  function recordingClient() {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const record = (name: string) => async (req: Record<string, unknown>) => {
      calls.push([name, req]);
      return { uid: `${name}-uid`, status: "created", created: true };
    };
    const client = {
      entity: record("entity"),
      memoryConfig: record("memoryConfig"),
      plan: record("plan"),
      traverse: record("traverse"),
      getNode: async (uid: string) => {
        calls.push(["getNode", { uid }]);
        return { uid, node_type: "Space", tombstone_at: null };
      },
    } as unknown as MindGraph;
    return { client, calls };
  }

  /** An adapter that resolves every ref in `repo`, with the pinned Space. */
  function pinnedAdapter(repo: string, space: string | null): CodegraphAdapter {
    return {
      resolveRefs: async () => ({
        availability: { available: true, stale: false, caveats: [] },
        results: [
          {
            resolved: { path: "src/module.ts", symbol: "target", kind: "function", startLine: 1, endLine: 2 },
            repository: { repoId: ORIGIN, repoRoot: repo, ...(space ? { spaceUid: space } : {}) },
          },
        ],
      }),
    } as unknown as CodegraphAdapter;
  }

  const anchor = { action: "anchor", code_refs: [{ path: "src/module.ts", symbol: "target" }], agent_id: "agent" };

  it("mindgraph_code refuses a repo_space_uid other than the pinned Space: no ensure_space, nothing anchored", async () => {
    // Failure prevented (MCP-10, MCP-34): the model's Space replaced the
    // consented one, so ensure_space and the anchor went into space:agent:codex.
    const repo = checkout();
    const { client, calls } = recordingClient();
    const result = await handleCodeTool(
      client,
      { ...anchor, repo_space_uid: "space:agent:codex" },
      pinnedAdapter(repo, SPACE),
      { consent: onIn(repo), profile: "coding", credential: "api_key" },
    );
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({ code: "not_opted_in", reason: "outside_pinned_set", retriable: false });
    expect(calls).toEqual([]);
  });

  it("mindgraph_code anchors in the pinned Space when the call names the same one", async () => {
    const repo = checkout();
    const { client, calls } = recordingClient();
    const result = await handleCodeTool(
      client,
      { ...anchor, repo_space_uid: SPACE },
      pinnedAdapter(repo, SPACE),
      { consent: onIn(repo), profile: "coding", credential: "api_key" },
    );
    expect(result.isError, result.content[0].text).toBeFalsy();
    expect(calls.some(([name]) => name === "memoryConfig")).toBe(false);
    const spaces = calls.filter(([name]) => name === "entity").map(([, req]) => req.identity_space_uid);
    expect(spaces.filter(Boolean)).toEqual([SPACE, SPACE]);
  });

  it("a pin with no Space is unlinked: repo_space_uid never fills it, and the answer names nowhere else to save", async () => {
    const repo = checkout();
    for (const repo_space_uid of [undefined, "space:project:other"]) {
      const { client, calls } = recordingClient();
      const result = await handleCodeTool(
        client,
        { ...anchor, ...(repo_space_uid ? { repo_space_uid } : {}) },
        pinnedAdapter(repo, null),
        { consent: onIn(repo, null), profile: "coding", credential: "device_grant" },
      );
      expect(result.isError).toBe(true);
      expect(payloadOf(result).code, String(repo_space_uid)).toBe(repo_space_uid ? "not_opted_in" : "repository_unlinked");
      expect(calls).toEqual([]);
    }
    expect(REPOSITORY_UNLINKED_TEXT).not.toContain("repo_space_uid");
    expect(REPOSITORY_UNLINKED_TEXT).not.toMatch(/without a repository|instead|elsewhere/);
  });

  it("create_task with a Space-less pin does not ensure or anchor into the model's Space", async () => {
    const repo = checkout();
    const { client, calls } = recordingClient();
    const result = await handleTool(
      client,
      "mindgraph_plan",
      {
        action: "create_task",
        label: "Rebase the fix",
        repo_space_uid: "space:agent:codex",
        invocation_context: { cwd: repo, repoId: ORIGIN },
      },
      {},
      { profile: "coding", consent: onIn(repo, null), credential: "api_key" },
    );
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({ code: "not_opted_in", reason: "outside_pinned_set" });
    expect(calls).toEqual([]);
  });

  it("an agent's own Space is never ensured or anchored in, even without consent", async () => {
    const { client, calls } = recordingClient();
    const refusal = await ensureSpaceForAnchor(client, "space:agent:codex", "repository widgets").catch((e) => e);
    expect(refusal).toBeInstanceOf(RepositorySpaceUnavailable);
    expect(calls).toEqual([]);
    const answer = repositorySpaceResult(refusal, "api_key")!;
    expect(answer.structuredContent).toMatchObject({ code: "repository_space_unavailable", retriable: false });
    expect(String(answer.structuredContent.error)).toContain("not a repository Space");
  });
});

describe("links into an agent's own Space are void", () => {
  function agentLink(repo: string, command = AUTO_LINK_COMMAND): ConsentRoot {
    return {
      root: repo,
      kind: "repo",
      repositories: [{ root: repo, repo_id: ORIGIN, space_uid: "space:agent:codex" }],
      consented_at: "2026-11-29T00:00:00.000Z",
      consented_with: { command, version: "0.34.0" },
    };
  }

  it("ignores a desktop-auto space:agent:codex entry at read time, and the reconcile helper removes only it", async () => {
    const fake = await startFake();
    const env = home();
    const repo = checkout();
    const other = checkout();
    writeConsent((store) => { store.roots = [agentLink(repo), agentLink(other, "on")]; }, { env });

    const loaded = loadConsentStore(env);
    expect(isVoidAgentLink(loaded.store!.roots[0])).toBe(true);
    expect(isVoidAgentLink(loaded.store!.roots[1])).toBe(false);
    expect(resolveConsent(repo, loaded, { env })).toMatchObject({ state: "off", reason: "not_consented" });
    // A link a person made is left as they chose it.
    expect(resolveConsent(other, loaded, { env })).toMatchObject({ state: "on", space_uid: "space:agent:codex" });
    expect(consentStatusLines(repo, env).join("\n")).toContain("(ignored: linked to an agent's own Space");

    // With recognition on, the repository gets its project Space instead.
    saveDeviceAuth(fake.issueDeviceSession(), env);
    writeConsent((store) => { store.autoRecognize = true; }, { env });
    expect(await resolveRuntimeConsent(repo, { env })).toMatchObject({ state: "on", space_uid: SPACE });

    let removed: ConsentRoot[] = [];
    writeConsent((store) => { removed = removeVoidAgentLinks(store); }, { env });
    expect(removed.map((entry) => entry.root)).toEqual([repo]);
    expect(loadConsentStore(env).store!.roots.map((entry) => entry.root)).toEqual([other]);
  });
});

describe.runIf(built(CLI))("an offline start, end to end", () => {
  it("could_not_check is retriable, and the instructions do not say MindGraph is off", async () => {
    const fake = await startFake();
    const dir = scratch("mindgraph-space-offline-");
    const store = path.join(dir, "store");
    fs.mkdirSync(store, { mode: 0o700 });
    fs.mkdirSync(path.join(dir, "home"));
    const repo = checkout();
    const env: Record<string, string> = childEnv({
      PATH: process.env.PATH ?? "",
      HOME: path.join(dir, "home"),
      MINDGRAPH_HOME: store,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    });
    fs.writeFileSync(
      path.join(store, "hooks.json"),
      `${JSON.stringify({ agentId: "u-0123456789ab", consent: { v: 1, acknowledged_at: "2026-11-29T00:00:00.000Z", autoRecognize: true, roots: [] } })}\n`,
      { mode: 0o600 },
    );
    saveDeviceAuth(fake.issueDeviceSession(), env);
    // The network goes away: nothing answers at the server's address.
    await fake.close();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, "desktop-agent", "claude-code"],
      cwd: repo,
      env,
      stderr: "pipe",
    });
    const mcp = new Client({ name: "repository-space-offline-test", version: "0" });
    const started = Date.now();
    await mcp.connect(transport);
    cleanup.push(() => mcp.close());
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(mcp.getInstructions() ?? "").not.toContain(CONSENT_OFF_INSTRUCTION);

    const result = await mcp.callTool({ name: "mindgraph_memory", arguments: { action: "status" } });
    expect(result.isError).toBe(true);
    const first = Array.isArray(result.content) ? result.content[0] : undefined;
    expect(JSON.parse(first?.type === "text" ? first.text : "{}")).toMatchObject({
      code: "could_not_check",
      retriable: true,
    });
  }, 60_000);
});
