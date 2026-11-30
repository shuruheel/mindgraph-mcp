import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MindGraphError, type MindGraph } from "mindgraph";
import { clearRepositorySpaceCache, RepositorySpaceUnavailable } from "../src/repository-space.js";
import {
  AUTO_LINK_COMMAND,
  autoLinkCheckout,
  createGraphRemoteResolver,
  projectSpaceUid,
} from "../src/auto-link.js";
import type { RemoteLookupInput, RemoteLookupResult } from "../src/checkout-recognition.js";
import { loadConsentStore, writeConsent } from "../src/consent.js";
import { runOff, type ConsentIo } from "../src/consent-cli.js";
import { nodeGit } from "../src/consent-plan.js";
import { sessionConsent } from "../src/session-consent.js";
import { git, makeRepo, makeWorktree, repoEntry, tempDir, writeStore } from "./fixtures/consent.js";

let tmp: string;
let storeDir: string;
let env: NodeJS.ProcessEnv;
const gitRunner = nodeGit({ ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
const ORIGIN = "github.com/acme/widgets";
const SPACE = "space:project:widgets-abc";

function repoWithOrigin(name: string, url = "git@github.com:acme/widgets.git"): string {
  const repo = makeRepo(path.join(tmp, name));
  git(["-C", repo, "remote", "add", "origin", url]);
  return repo;
}

function enable(on = true): void {
  writeConsent((store) => {
    if (on) store.autoRecognize = true;
    else delete store.autoRecognize;
  }, { env });
}

function resolver(result: RemoteLookupResult | Error = { status: "new_identity", spaceUid: SPACE }) {
  const calls: Array<{ root: string; input: RemoteLookupInput }> = [];
  const resolverFor = (root: string) => async (input: RemoteLookupInput) => {
    calls.push({ root, input });
    if (result instanceof Error) throw result;
    return result;
  };
  return { calls, resolverFor };
}

function link(cwd: string, r: ReturnType<typeof resolver>, extraEnv: NodeJS.ProcessEnv = {}) {
  return autoLinkCheckout(cwd, {
    env: { ...env, ...extraEnv },
    resolverFor: r.resolverFor,
    git: gitRunner,
    version: "9.9.9",
    now: () => new Date("2026-11-28T12:00:00.000Z"),
  });
}

function offIo(cwd: string): ConsentIo {
  return { stdin: { isTTY: true }, stdout: { isTTY: true }, env, cwd, out: () => {}, err: () => {}, ask: async () => "" };
}

const roots = () => loadConsentStore(env).store?.roots ?? [];

beforeEach(() => {
  tmp = tempDir("mg-auto-link-");
  storeDir = path.join(tmp, "mindgraph-home");
  env = { PATH: process.env.PATH, MINDGRAPH_HOME: storeDir, MINDGRAPH_EVAL: "1" };
  writeStore(storeDir, []);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("autoLinkCheckout", () => {
  it("does nothing, and asks nothing, until a person turned recognition on", async () => {
    const repo = repoWithOrigin("widgets");
    const r = resolver();
    expect(await link(repo, r)).toEqual({ linked: false, reason: "recognition_off" });
    expect(r.calls).toEqual([]);
    expect(roots()).toEqual([]);
  });

  it("links a plain repository as an ordinary consent entry, sending only its origin", async () => {
    enable();
    const repo = repoWithOrigin("widgets");
    fs.mkdirSync(path.join(repo, "src"));
    const r = resolver();
    expect(await link(path.join(repo, "src"), r)).toEqual({
      linked: true, root: repo, repoId: ORIGIN, spaceUid: SPACE, provisioned: true,
    });
    expect(r.calls).toEqual([{ root: repo, input: { normalizedOrigin: ORIGIN } }]);
    expect(roots()).toEqual([{
      root: repo,
      kind: "repo",
      repositories: [{ root: repo, repo_id: ORIGIN, space_uid: SPACE }],
      consented_at: "2026-11-28T12:00:00.000Z",
      consented_with: { command: AUTO_LINK_COMMAND, version: "9.9.9" },
    }]);
    // Hooks and the consent gate read it with no further lookup.
    const decision = sessionConsent(repo, env);
    expect(decision.state).toBe("on");
    expect(decision.state === "on" && decision.space_uid).toBe(SPACE);
    // A second session finds the link and asks nothing.
    const again = resolver();
    expect(await link(repo, again)).toEqual({ linked: false, reason: "already_on" });
    expect(again.calls).toEqual([]);
  });

  it("uses an existing Space without marking it new", async () => {
    enable();
    const repo = repoWithOrigin("widgets");
    const result = await link(repo, resolver({ status: "matched", orgId: "o", spaceUid: "space:team:core", repoUid: "ent_1" }));
    expect(result).toMatchObject({ linked: true, spaceUid: "space:team:core", provisioned: false });
  });

  it("stays off after `off`, before or after a link, with no further lookup", async () => {
    enable();
    const never = repoWithOrigin("never", "git@github.com:acme/never.git");
    expect(await runOff(undefined, offIo(never))).toBe(0);
    const first = resolver();
    expect(await link(never, first)).toEqual({ linked: false, reason: "directory_excluded" });
    expect(first.calls).toEqual([]);

    const repo = repoWithOrigin("widgets");
    expect((await link(repo, resolver())).linked).toBe(true);
    expect(await runOff(undefined, offIo(repo))).toBe(0);
    expect(roots()).toEqual([]);
    const second = resolver();
    expect(await link(repo, second)).toEqual({ linked: false, reason: "directory_excluded" });
    expect(second.calls).toEqual([]);
  });

  it("is paused by MINDGRAPH_HOOKS=off", async () => {
    enable();
    const r = resolver();
    expect(await link(repoWithOrigin("widgets"), r, { MINDGRAPH_HOOKS: "off" })).toEqual({ linked: false, reason: "hooks_paused" });
    expect(r.calls).toEqual([]);
  });

  it("leaves a repository without an origin, and a plain folder, alone", async () => {
    enable();
    const r = resolver();
    expect(await link(makeRepo(path.join(tmp, "local-only")), r)).toEqual({ linked: false, reason: "no_origin" });
    const folder = path.join(tmp, "notes");
    fs.mkdirSync(folder);
    expect(await link(folder, r)).toEqual({ linked: false, reason: "not_consented" });
    expect(r.calls).toEqual([]);
    expect(roots()).toEqual([]);
  });

  it("never links a repository nested in a consented one", async () => {
    const outer = makeRepo(path.join(tmp, "outer"));
    writeStore(storeDir, [repoEntry(outer)]);
    enable();
    const inner = makeRepo(path.join(outer, "vendor", "inner"));
    git(["-C", inner, "remote", "add", "origin", "git@github.com:acme/inner.git"]);
    const r = resolver();
    expect(await link(inner, r)).toEqual({ linked: false, reason: "undeclared_repository" });
    expect(r.calls).toEqual([]);
  });

  it("leaves a linked worktree of an unlinked repository for the person", async () => {
    enable();
    const repo = repoWithOrigin("widgets");
    const worktree = makeWorktree(repo, "wt", path.join(tmp, "widgets-wt"));
    const r = resolver();
    expect(await link(worktree, r)).toEqual({ linked: false, reason: "not_a_plain_repository" });
    expect(r.calls).toEqual([]);
  });

  it("does not link where the two origin normalizers disagree", async () => {
    enable();
    const repo = repoWithOrigin("widgets", "ssh://git@github.com:22/acme/widgets.git");
    const r = resolver();
    expect(await link(repo, r)).toEqual({ linked: false, reason: "origin_mismatch" });
    expect(r.calls).toEqual([]);
  });

  it("writes nothing when the lookup fails, is ambiguous, or returns a bad Space", async () => {
    enable();
    const repo = repoWithOrigin("widgets");
    expect(await link(repo, resolver(new Error("HTTP 503")))).toEqual({ linked: false, reason: "lookup_failed", detail: "HTTP 503" });
    expect(await link(repo, resolver({ status: "ambiguous", candidateCount: 2 }))).toEqual({ linked: false, reason: "ambiguous" });
    expect(await link(repo, resolver({ status: "new_identity", spaceUid: "not a space" }))).toMatchObject({ linked: false, reason: "lookup_failed" });
    expect(roots()).toEqual([]);
  });

  it("drops the link when recognition was turned off during the lookup", async () => {
    enable();
    const repo = repoWithOrigin("widgets");
    const result = await autoLinkCheckout(repo, {
      env,
      git: gitRunner,
      resolverFor: () => async () => {
        enable(false);
        return { status: "new_identity", spaceUid: SPACE };
      },
    });
    expect(result).toEqual({ linked: false, reason: "recognition_off" });
    expect(roots()).toEqual([]);
  });
});

describe("createGraphRemoteResolver", () => {
  const connection = { baseUrl: "http://127.0.0.1:9", apiKey: "k", orgId: "org_1", agentId: "u-test" };

  /** A graph with no repository Space yet: GET /node and the memory list
   * both answer 404, unless `space` names one that exists. */
  function fakeClient(identity: Record<string, unknown>, space?: string) {
    const entity = vi.fn(async (req: Record<string, unknown>) =>
      req.action === "resolve_identity" ? identity : { uid: "ent_new", status: "created" });
    const memoryConfig = vi.fn(async () => ({ created: true }));
    const getNode = vi.fn(async (uid: string) => {
      if (uid === space) return { uid, node_type: "Space", tombstone_at: null };
      throw new MindGraphError("node not found", 404, { error: "node not found" });
    });
    const post = vi.fn(async () => {
      throw new MindGraphError("scope not found", 404, { code: "scope_not_found" });
    });
    return { client: { entity, memoryConfig, getNode, post } as unknown as MindGraph, entity, memoryConfig };
  }

  afterEach(() => clearRepositorySpaceCache());

  it("uses a project Space that already exists without asking to create it", async () => {
    const spaceUid = projectSpaceUid(ORIGIN);
    const { client, entity, memoryConfig } = fakeClient({ status: "absent" }, spaceUid);
    const resolve = createGraphRemoteResolver({ client, connection, root: "/work/widgets" });
    expect(await resolve({ normalizedOrigin: ORIGIN })).toEqual({ status: "new_identity", spaceUid });
    expect(memoryConfig).not.toHaveBeenCalled();
    expect(entity.mock.calls.map((c) => c[0].action)).toEqual(["resolve_identity", "create"]);
  });

  it("anchors nothing when the missing Space may not be created", async () => {
    const { client, entity, memoryConfig } = fakeClient({ status: "absent" });
    memoryConfig.mockRejectedValue(new MindGraphError("no", 403, { code: "unscoped_principal_required" }));
    const resolve = createGraphRemoteResolver({ client, connection, root: "/work/widgets" });
    await expect(resolve({ normalizedOrigin: ORIGIN })).rejects.toBeInstanceOf(RepositorySpaceUnavailable);
    expect(entity.mock.calls.map((c) => c[0].action)).toEqual(["resolve_identity"]);
  });

  it("creates a project Space and anchors the identity for an unknown repository", async () => {
    const { client, entity, memoryConfig } = fakeClient({ status: "absent" });
    const fetchImpl = vi.fn();
    const resolve = createGraphRemoteResolver({ client, connection, root: "/work/widgets", fetchImpl: fetchImpl as unknown as typeof fetch });
    const spaceUid = projectSpaceUid(ORIGIN);
    expect(spaceUid).toMatch(/^space:project:widgets-[0-9a-f]{12}$/);
    expect(await resolve({ normalizedOrigin: ORIGIN })).toEqual({ status: "new_identity", spaceUid });
    expect(memoryConfig).toHaveBeenCalledWith({ action: "ensure_space", space_uid: spaceUid, label: "repository widgets" });
    const create = entity.mock.calls.map((c) => c[0]).find((req) => req.action === "create");
    expect(create).toMatchObject({
      identity_space_uid: spaceUid,
      identity: { namespace: "external.code", key: { v: 1, kind: "repository", repo_id: ORIGIN } },
    });
    // No local path leaves the machine.
    expect(JSON.stringify([entity.mock.calls, memoryConfig.mock.calls])).not.toContain("/work/widgets");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("creates nothing for an unknown repository when the credential may not create a Space", async () => {
    const { client, entity, memoryConfig } = fakeClient({ status: "absent" });
    const resolve = createGraphRemoteResolver({ client, connection, root: "/work/widgets", canCreateSpace: false });
    expect(await resolve({ normalizedOrigin: ORIGIN })).toEqual({ status: "ambiguous", candidateCount: 0 });
    expect(memoryConfig).not.toHaveBeenCalled();
    expect(entity).toHaveBeenCalledTimes(1);
  });

  it("returns the Space that already owns a known repository, creating nothing", async () => {
    const { client, entity, memoryConfig } = fakeClient({ status: "existing", uid: "ent_1" });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ node: { uid: "ent_1", space_uid: "space:team:core" } })));
    const resolve = createGraphRemoteResolver({ client, connection, root: "/work/widgets", fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await resolve({ normalizedOrigin: ORIGIN })).toEqual({ status: "matched", orgId: "org_1", spaceUid: "space:team:core", repoUid: "ent_1" });
    expect(memoryConfig).not.toHaveBeenCalled();
    expect(entity).toHaveBeenCalledTimes(1);
  });

  it("does not choose a Space for an identity that has none", async () => {
    const { client, memoryConfig } = fakeClient({ status: "existing", uid: "ent_1" });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ node: { uid: "ent_1" } })));
    const resolve = createGraphRemoteResolver({ client, connection, root: "/work/widgets", fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await resolve({ normalizedOrigin: ORIGIN })).toEqual({ status: "ambiguous", candidateCount: 1 });
    expect(memoryConfig).not.toHaveBeenCalled();
  });

  it("does not link a repository into an agent's own Space", async () => {
    const { client, memoryConfig } = fakeClient({ status: "existing", uid: "ent_1" });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ node: { uid: "ent_1", space_uid: "space:agent:codex" } })));
    const resolve = createGraphRemoteResolver({ client, connection, root: "/work/widgets", fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await resolve({ normalizedOrigin: ORIGIN })).toEqual({ status: "ambiguous", candidateCount: 1 });
    expect(memoryConfig).not.toHaveBeenCalled();
  });
});

it("skips a repository that contains a consented root before looking anything up", async () => {
  const outer = repoWithOrigin("outer", "git@github.com:acme/outer.git");
  const inner = makeRepo(path.join(outer, "packages", "inner"));
  writeStore(storeDir, [repoEntry(inner)]);
  enable();
  const r = resolver();
  expect(await link(outer, r)).toEqual({ linked: false, reason: "contains_consented_root" });
  expect(r.calls).toEqual([]);
});
