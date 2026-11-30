import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MindGraph, MindGraphError } from "mindgraph";
import type { OnDecision } from "../src/consent.js";
import {
  clearRepositorySpaceCache,
  clientWithSpace,
  ENSURE_REFUSAL_TTL_MS,
  ensureSpaceForAnchor,
  repositorySpace,
  RepositorySpaceUnavailable,
  withRepositorySpace,
} from "../src/repository-space.js";
import { handleTool } from "../src/tools.js";

const SPACE = "space:project:demo";

// What a process learned about Spaces is process-wide; each test starts clean.
beforeEach(() => clearRepositorySpaceCache());
afterEach(() => vi.restoreAllMocks());

function decision(space: string | null = SPACE): OnDecision {
  return {
    state: "on",
    reason: "consented",
    directory: "/work/demo/src",
    root: "/work",
    kind: "workspace",
    repo: { root: "/work/demo", repo_id: "github.com/acme/demo", space_uid: space },
    space_uid: space,
    repositories: [],
    storeAcknowledged: true,
  };
}

function fakeClient() {
  const calls: Array<[string, unknown[]]> = [];
  const record = (name: string) =>
    vi.fn(async (...args: unknown[]) => {
      calls.push([name, args]);
      return { uid: "n1" };
    });
  const client = {
    distill: record("distill"),
    capture: record("capture"),
    commit: record("commit"),
    deliberate: record("deliberate"),
    plan: record("plan"),
    journal: record("journal"),
    openDecision: record("openDecision"),
    addOption: record("addOption"),
    entity: record("entity"),
    memoryConfig: record("memoryConfig"),
  };
  return { client, calls, mg: client as unknown as MindGraph };
}

describe("clientWithSpace", () => {
  it("adds the Space to exactly the writes the server accepts it on", async () => {
    const { mg, calls } = fakeClient();
    const c = clientWithSpace(mg, SPACE);
    await c.distill({ output_type: "lesson", label: "l" } as never);
    await c.distill({ output_type: "skill", label: "s" } as never);
    for (const action of ["observation", "source", "snippet", "entity"]) {
      await c.capture({ action, label: action } as never);
    }
    for (const action of ["goal", "project", "milestone"]) {
      await c.commit({ action, label: action } as never);
    }
    for (const action of ["add_constraint", "resolve", "get_open"]) {
      await c.deliberate({ action } as never);
    }
    await c.plan({ action: "create_task", label: "t" } as never);
    await c.plan({ action: "update_status", target_uid: "t" } as never);
    await c.journal("j", { content: "x" }, { agent_id: "a" });
    await c.openDecision("d", { summary: "s" });
    await c.addOption("d1", "o", undefined);
    await c.entity({ action: "create", label: "e" } as never);

    const spaced = calls.map(([name, args]) => {
      const last = args[args.length - 1] as Record<string, unknown> | undefined;
      const req = (name === "distill" || name === "capture" || name === "commit" || name === "deliberate" || name === "plan" || name === "entity")
        ? (args[0] as Record<string, unknown>)
        : last;
      const label = (req?.action ?? req?.output_type ?? name) as string;
      return `${name}:${label}:${req?.space_uid ?? "-"}`;
    });
    expect(spaced).toEqual([
      `distill:lesson:${SPACE}`,
      "distill:skill:-",
      `capture:observation:${SPACE}`,
      `capture:source:${SPACE}`,
      `capture:snippet:${SPACE}`,
      "capture:entity:-",
      `commit:goal:${SPACE}`,
      `commit:project:${SPACE}`,
      `commit:milestone:${SPACE}`,
      `deliberate:add_constraint:${SPACE}`,
      "deliberate:resolve:-",
      "deliberate:get_open:-",
      `plan:create_task:${SPACE}`,
      "plan:update_status:-",
      `journal:journal:${SPACE}`,
      `openDecision:openDecision:${SPACE}`,
      `addOption:addOption:${SPACE}`,
      "entity:create:-",
    ]);
    // Other arguments pass through untouched.
    expect(calls[14][1].slice(0, 2)).toEqual(["j", { content: "x" }]);
    expect(calls[14][1][2]).toEqual({ agent_id: "a", space_uid: SPACE });
    expect(calls[16][1].slice(0, 2)).toEqual(["d1", "o"]);
  });
});

describe("repositorySpace", () => {
  it("comes only from a local consent decision with a pinned Space", () => {
    expect(repositorySpace({ consent: decision() })).toBe(SPACE);
    expect(repositorySpace({ consent: decision(), hosted: true })).toBeUndefined();
    expect(repositorySpace({ consent: decision(null) })).toBeUndefined();
    expect(repositorySpace({})).toBeUndefined();
  });
});

describe("withRepositorySpace", () => {
  const missing = () => new MindGraphError("No Space", 404, { code: "scope_not_found" });

  it("creates an unknown Space once, by directory name, and retries the write", async () => {
    const { client, mg } = fakeClient();
    const write = vi
      .fn()
      .mockRejectedValueOnce(missing())
      .mockResolvedValueOnce("written");
    await expect(withRepositorySpace(mg, { consent: decision("space:project:once") }, write)).resolves.toBe(
      "written",
    );
    expect(write).toHaveBeenCalledTimes(2);
    expect(client.memoryConfig).toHaveBeenCalledTimes(1);
    expect(client.memoryConfig.mock.calls[0][0]).toEqual({
      action: "ensure_space",
      space_uid: "space:project:once",
      label: "repository demo",
    });
  });

  it("answers a refused ensure_space with RepositorySpaceUnavailable, and asks again only after ten minutes", async () => {
    const { client, mg } = fakeClient();
    const refusal = new MindGraphError("needs an unscoped principal", 403, { code: "unscoped_principal_required" });
    client.memoryConfig.mockRejectedValue(refusal);
    const write = vi.fn().mockRejectedValue(missing());
    const runtime = { consent: decision("space:project:refused") };

    const first = await withRepositorySpace(mg, runtime, write).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(RepositorySpaceUnavailable);
    expect(first).toMatchObject({ spaceUid: "space:project:refused", refusal: "unscoped_principal_required" });
    expect(write).toHaveBeenCalledTimes(1);
    expect(client.memoryConfig).toHaveBeenCalledTimes(1);

    // Within ten minutes every write still goes first (the Space may exist
    // by now), but the refusal is not asked again.
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start + ENSURE_REFUSAL_TTL_MS - 1_000);
    await expect(withRepositorySpace(mg, runtime, write)).rejects.toBeInstanceOf(RepositorySpaceUnavailable);
    expect(write).toHaveBeenCalledTimes(2);
    expect(client.memoryConfig).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(start + ENSURE_REFUSAL_TTL_MS + 1_000);
    await expect(withRepositorySpace(mg, runtime, write)).rejects.toBeInstanceOf(RepositorySpaceUnavailable);
    expect(client.memoryConfig).toHaveBeenCalledTimes(2);
  });

  it("succeeds without ensure_space when the write lands, even after a refusal", async () => {
    const { client, mg } = fakeClient();
    client.memoryConfig.mockRejectedValue(new MindGraphError("no", 403, { code: "unscoped_principal_required" }));
    const runtime = { consent: decision("space:project:exists-now") };
    await expect(withRepositorySpace(mg, runtime, vi.fn().mockRejectedValue(missing()))).rejects.toBeInstanceOf(
      RepositorySpaceUnavailable,
    );
    // Someone else created the Space meanwhile: the write goes first and lands.
    await expect(withRepositorySpace(mg, runtime, vi.fn().mockResolvedValue("written"))).resolves.toBe("written");
    expect(client.memoryConfig).toHaveBeenCalledTimes(1);
  });

  it("does not remember a failure that may pass, and throws it as it is", async () => {
    const { client, mg } = fakeClient();
    const unavailable = new MindGraphError("Service Unavailable", 503, {});
    client.memoryConfig.mockRejectedValueOnce(unavailable).mockResolvedValueOnce({ uid: "space:project:flaky" });
    const write = vi.fn().mockRejectedValueOnce(missing()).mockRejectedValueOnce(missing()).mockResolvedValueOnce("written");
    const runtime = { consent: decision("space:project:flaky") };
    await expect(withRepositorySpace(mg, runtime, write)).rejects.toBe(unavailable);
    await expect(withRepositorySpace(mg, runtime, write)).resolves.toBe("written");
    expect(client.memoryConfig).toHaveBeenCalledTimes(2);
  });

  it("never retries other errors, and writes unchanged without a pinned Space", async () => {
    const { client, mg } = fakeClient();
    const forbidden = new MindGraphError("read-only", 403, { code: "space_write_forbidden" });
    const write = vi.fn().mockRejectedValue(forbidden);
    await expect(withRepositorySpace(mg, { consent: decision("space:project:ro") }, write)).rejects.toBe(forbidden);
    expect(client.memoryConfig).not.toHaveBeenCalled();

    const plain = vi.fn().mockResolvedValue("ok");
    await withRepositorySpace(mg, { consent: decision(null) }, plain);
    expect(plain.mock.calls[0][0]).toBe(mg);
  });
});

describe("ensureSpaceForAnchor", () => {
  const notFound = (code: string) => new MindGraphError("not found", 404, { code });

  function readsClient(node: unknown, list: unknown) {
    const { client, mg } = fakeClient();
    const getNode = vi.fn(async () => {
      if (node instanceof Error) throw node;
      return node;
    });
    const post = vi.fn(async () => {
      if (list instanceof Error) throw list;
      return list;
    });
    Object.assign(client, { getNode, post });
    return { client, mg, getNode, post };
  }

  it("confirms a live Space node from one read, and asks nothing again", async () => {
    const space = "space:project:live";
    const { client, mg, getNode, post } = readsClient({ uid: space, node_type: "Space", tombstone_at: null }, undefined);
    await ensureSpaceForAnchor(mg, space, "repository live");
    await ensureSpaceForAnchor(mg, space, "repository live");
    expect(getNode).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    expect(client.memoryConfig).not.toHaveBeenCalled();
  });

  it("counts a Space the memory list admits, though it has no node of its own", async () => {
    const space = "space:project:tagged";
    const { client, mg, post } = readsClient(notFound("node_not_found"), { items: [] });
    await ensureSpaceForAnchor(mg, space, "repository tagged");
    expect(post).toHaveBeenCalledWith("/memory/v1/list", { scope: { space_uid: space }, limit: 1 });
    expect(client.memoryConfig).not.toHaveBeenCalled();
  });

  it("asks ensure_space only for a missing Space, and a refusal anchors nothing", async () => {
    const space = "space:project:missing";
    const { client, mg } = readsClient(notFound("node_not_found"), notFound("scope_not_found"));
    client.memoryConfig.mockRejectedValue(new MindGraphError("no", 403, { code: "unscoped_principal_required" }));
    await expect(ensureSpaceForAnchor(mg, space, "repository missing")).rejects.toBeInstanceOf(RepositorySpaceUnavailable);
    expect(client.memoryConfig.mock.calls[0][0]).toEqual({ action: "ensure_space", space_uid: space, label: "repository missing" });

    const creator = readsClient(notFound("node_not_found"), notFound("scope_not_found"));
    await ensureSpaceForAnchor(creator.mg, "space:project:created", "repository created");
    expect(creator.client.memoryConfig).toHaveBeenCalledTimes(1);
  });
});

describe("handleTool", () => {
  it("answers a repository write whose Space cannot be created with repository_space_unavailable", async () => {
    const { client, mg } = fakeClient();
    client.capture.mockRejectedValue(new MindGraphError("No Space", 404, { code: "scope_not_found" }));
    client.memoryConfig.mockRejectedValue(new MindGraphError("no", 403, { code: "unscoped_principal_required" }));
    const args = { action: "observation", label: "Saw it", description: "x" };
    const signedIn = await handleTool(mg, "mindgraph_capture", args, {}, { consent: decision(), credential: "device_grant" });
    expect(signedIn.isError).toBe(true);
    const payload = JSON.parse(signedIn.content[0].text);
    expect(payload).toEqual({
      error:
        `This repository's Space (${SPACE}) does not exist yet, and this sign-in cannot create it until a MindGraph Cloud update ships. ` +
        "Nothing was saved. Repository memory starts working after that update, with no action from you.",
      code: "repository_space_unavailable",
      space_uid: SPACE,
      retriable: false,
    });
    // Nothing suggests saving the item somewhere else.
    expect(payload.error).not.toMatch(/space:org|elsewhere|instead/);

    const keyed = await handleTool(mg, "mindgraph_capture", args, {}, { consent: decision(), credential: "api_key" });
    expect(JSON.parse(keyed.content[0].text)).toMatchObject({
      code: "repository_space_unavailable",
      error: expect.stringContaining("this server refused to create it with this credential"),
    });
  });

  it("sends the consented Space on a Lesson and ignores one the model supplies", async () => {
    const { client, mg } = fakeClient();
    const result = await handleTool(
      mg,
      "mindgraph_capture",
      { action: "lesson", label: "Use the pristine deploy copy", space_uid: "space:org" },
      {},
      { consent: decision() },
    );
    expect(result.isError).toBeFalsy();
    expect(client.distill).toHaveBeenCalledTimes(1);
    expect((client.distill.mock.calls[0][0] as Record<string, unknown>).space_uid).toBe(SPACE);
  });

  it("sends nothing extra outside a consented coding call", async () => {
    const { client, mg } = fakeClient();
    await handleTool(mg, "mindgraph_commit", { action: "goal", label: "Ship" }, {}, {});
    expect((client.commit.mock.calls[0][0] as Record<string, unknown>).space_uid).toBeUndefined();
  });
});
