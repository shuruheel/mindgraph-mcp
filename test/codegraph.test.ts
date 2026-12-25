import fs from "node:fs";
import os from "node:os";
import path, { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MindGraphError, type MindGraph } from "mindgraph";
import {
  attachCodeRefsToToolResult,
  CODE_TOOL,
  handleCodeTool,
} from "../src/code-tool.js";
import {
  CodegraphAdapter,
  UnknownRepositoryError,
  codeRefIdentityKey,
  invocationCwd,
} from "../src/codegraph.js";
import { clearRepositorySpaceCache } from "../src/repository-space.js";

const fakeBinary = resolve("test/fixtures/fake-codegraph.mjs");

// An anchor goes only into a Space that exists: these clients answer
// GET /node/{space} with a live Space node.
const liveSpaces = () =>
  vi.fn(async (uid: string) => ({ uid, node_type: "Space", tombstone_at: null }));
beforeEach(() => clearRepositorySpaceCache());

function queryHit(overrides: Record<string, unknown> = {}) {
  return {
    node: {
      kind: "function",
      name: "target",
      qualifiedName: "module.target",
      filePath: "src/module.ts",
      language: "typescript",
      startLine: 10,
      endLine: 20,
      signature: "(value: string): Promise<void>",
      ...overrides,
    },
    score: 100,
  };
}

function adapterEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    MINDGRAPH_CODEGRAPH_BIN: fakeBinary,
    MINDGRAPH_REPO_ID: "github.com/example/repo",
    ...extra,
  };
}

describe("CodegraphAdapter", () => {
  it("keeps symbol identity stable across within-file line moves", () => {
    const base = {
      repoId: "github.com/example/repo",
      repoRoot: "/tmp/repo",
      path: "src/module.ts",
      language: "typescript",
      kind: "function",
      qualifiedName: "module.target",
      signature: "(value: string): Promise<void>",
      startLine: 10,
      endLine: 20,
    } as const;
    expect(codeRefIdentityKey(base)).toEqual(
      codeRefIdentityKey({ ...base, startLine: 80, endLine: 90 }),
    );
  });
  it("uses an explicit workspace map to route each ref to its defining sibling repo", async () => {
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "mindgraph-workspace-"),
    );
    const engine = path.join(workspace, "engine");
    const core = path.join(workspace, "core");
    const unconfigured = path.join(workspace, "unconfigured");
    for (const root of [engine, core, unconfigured]) {
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
      fs.writeFileSync(path.join(root, "src", "module.ts"), "export {};\n");
    }
    fs.mkdirSync(path.join(workspace, ".mindgraph"));
    fs.writeFileSync(
      path.join(workspace, ".mindgraph", "workspace.json"),
      JSON.stringify({
        v: 1,
        workspace_id: "overlay",
        repositories: [
          {
            repo_id: "github.com/example/engine",
            root: "engine",
            space_uid: "space:repo:engine",
          },
          {
            repo_id: "github.com/example/core",
            root: "core",
            space_uid: "space:repo:core",
          },
        ],
      }),
    );
    try {
      const adapter = new CodegraphAdapter({
        env: adapterEnv({
          MINDGRAPH_REPO_ID: undefined,
          FAKE_CODEGRAPH_QUERY: JSON.stringify([queryHit()]),
        }),
        cwd: workspace,
      });
      const configured = await adapter.resolveRepositories();
      expect(configured.map((repo) => repo.repoId)).toEqual([
        "github.com/example/engine",
        "github.com/example/core",
      ]);
      expect(configured.map((repo) => repo.repoRoot)).not.toContain(
        unconfigured,
      );

      const result = await adapter.resolveRefs([
        {
          path: path.join(engine, "src", "module.ts"),
          symbol: "target",
        },
        {
          path: path.join(core, "src", "module.ts"),
          symbol: "target",
        },
      ]);
      expect(result.results.map((item) => item.resolved?.repoId)).toEqual([
        "github.com/example/engine",
        "github.com/example/core",
      ]);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("normalizes remote identity and persists a path-free clone fallback", async () => {
    const remoteRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "mindgraph-remote-id-"),
    );
    const localRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "mindgraph-local-id-"),
    );
    try {
      execFileSync("git", ["init", "-q", remoteRoot]);
      execFileSync("git", [
        "-C",
        remoteRoot,
        "remote",
        "add",
        "origin",
        "https://user:secret@GitHub.com/Example/Engine.git?token=hidden#fragment",
      ]);
      const remote = await new CodegraphAdapter({
        env: adapterEnv({ MINDGRAPH_REPO_ID: undefined }),
        cwd: remoteRoot,
      }).resolveRepository();
      expect(remote.repoId).toBe("github.com/Example/Engine");
      expect(remote.repoId).not.toContain("secret");
      expect(remote.repoId).not.toContain("token");

      execFileSync("git", ["init", "-q", localRoot]);
      const first = await new CodegraphAdapter({
        env: adapterEnv({ MINDGRAPH_REPO_ID: undefined }),
        cwd: localRoot,
      }).resolveRepository();
      const second = await new CodegraphAdapter({
        env: adapterEnv({ MINDGRAPH_REPO_ID: undefined }),
        cwd: localRoot,
      }).resolveRepository();
      expect(second.repoId).toBe(first.repoId);
      expect(first.repoId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(
        fs.readFileSync(
          path.join(localRoot, ".git", "mindgraph", "repository-id"),
          "utf8",
        ).trim(),
      ).toBe(first.repoId);
    } finally {
      fs.rmSync(remoteRoot, { recursive: true, force: true });
      fs.rmSync(localRoot, { recursive: true, force: true });
    }
  });

  it("resolves a typed overload by path and signature", async () => {
    const adapter = new CodegraphAdapter({
      env: adapterEnv({
        FAKE_CODEGRAPH_QUERY: JSON.stringify([
          queryHit(),
          queryHit({
            startLine: 30,
            endLine: 40,
            signature: "(value: number): Promise<void>",
          }),
        ]),
      }),
      cwd: process.cwd(),
    });
    const result = await adapter.resolveRefs([
      {
        path: "src/module.ts",
        symbol: "target",
        signature: "(value: number): Promise<void>",
      },
    ]);
    expect(result.results[0].resolved).toMatchObject({
      repoId: "github.com/example/repo",
      qualifiedName: "module.target",
      startLine: 30,
    });
  });

  it("returns candidates without choosing an ambiguous symbol", async () => {
    const adapter = new CodegraphAdapter({
      env: adapterEnv({
        FAKE_CODEGRAPH_QUERY: JSON.stringify([
          queryHit({ qualifiedName: "trait.target" }),
          queryHit({ qualifiedName: "impl.target", startLine: 30, endLine: 40 }),
        ]),
      }),
    });
    const result = await adapter.resolveRefs([{ symbol: "target" }]);
    expect(result.results[0].error).toBe("ambiguous");
    expect(result.results[0].candidates).toHaveLength(2);
    expect(result.results[0].resolved).toBeUndefined();
  });

  it("distinguishes stale, wrong-index, and timed-out states", async () => {
    const stale = new CodegraphAdapter({
      env: adapterEnv({
        FAKE_CODEGRAPH_STATUS: JSON.stringify({
          initialized: true,
          lastIndexed: "2026-07-27T00:00:00.000Z",
          pendingChanges: { added: 1, modified: 2, removed: 0 },
          worktreeMismatch: null,
          index: { state: "complete", pendingRefs: 1, reindexRecommended: true },
        }),
      }),
    });
    const staleResult = await stale.resolveRefs([{ symbol: "target" }]);
    expect(staleResult.availability.available).toBe(true);
    expect(staleResult.availability.stale).toBe(true);
    expect(staleResult.availability.caveats).toHaveLength(3);

    const wrong = new CodegraphAdapter({
      env: adapterEnv({
        FAKE_CODEGRAPH_STATUS: JSON.stringify({
          initialized: true,
          worktreeMismatch: { expected: "/a", actual: "/b" },
          index: { state: "complete" },
        }),
      }),
    });
    const wrongResult = await wrong.resolveRefs([{ symbol: "target" }]);
    expect(wrongResult.availability.reason).toBe("wrong_index");

    const timeout = new CodegraphAdapter({
      env: adapterEnv({ FAKE_CODEGRAPH_TIMEOUT: "1" }),
      timeoutMs: 25,
    });
    const timedOut = await timeout.resolveRefs([{ symbol: "target" }]);
    expect(timedOut.availability.reason).toBe("timeout");
  });

  it("never resolves an unknown repository id to the enclosing checkout", async () => {
    const adapter = new CodegraphAdapter({ env: adapterEnv(), cwd: process.cwd() });
    await expect(
      adapter.resolveRepository("github.com/example/elsewhere"),
    ).rejects.toBeInstanceOf(UnknownRepositoryError);
    const current = await adapter.resolveRepository("github.com/example/repo");
    expect(current.repoId).toBe("github.com/example/repo");
  });

  it("prefers the injected invocation cwd and falls back to the process cwd", () => {
    expect(invocationCwd({ invocation_context: { cwd: "/work/repo" } })).toBe(
      "/work/repo",
    );
    expect(invocationCwd({ invocation_context: "forged" })).toBe(process.cwd());
    expect(invocationCwd({})).toBe(process.cwd());
  });

  it("caches status for sixty seconds", async () => {
    let now = 0;
    const env = adapterEnv();
    const adapter = new CodegraphAdapter({ env, now: () => now });
    const repository = await adapter.resolveRepository();
    const first = await adapter.availability(repository);
    env.FAKE_CODEGRAPH_STATUS = JSON.stringify({
      initialized: false,
      index: { state: "missing" },
    });
    const cached = await adapter.availability(repository);
    expect(cached).toEqual(first);
    now = 60_001;
    const refreshed = await adapter.availability(repository);
    expect(refreshed.reason).toBe("index_incomplete");
  });
});

describe("CodegraphAdapter index completeness marker", () => {
  async function availabilityWith(extra: NodeJS.ProcessEnv) {
    const adapter = new CodegraphAdapter({ env: adapterEnv(extra) });
    return adapter.availability(await adapter.resolveRepository());
  }

  it("treats a null state with nodes as available, stale and unverified", async () => {
    const availability = await availabilityWith({
      FAKE_CODEGRAPH_INDEX_STATE: "null",
      FAKE_CODEGRAPH_NODE_COUNT: "1254",
    });
    expect(availability.available).toBe(true);
    expect(availability.reason).toBeUndefined();
    expect(availability.stale).toBe(true);
    expect(availability.caveats).toHaveLength(1);
    expect(availability.caveats[0]).toContain("this codegraph index has no completeness marker");
    expect(availability.caveats[0]).toContain("unverified");
    expect(availability.caveats[0]).toContain("the user can run `codegraph index`");
  });

  it("treats an absent state with nodes the same as a null one", async () => {
    const availability = await availabilityWith({
      FAKE_CODEGRAPH_INDEX_STATE: "absent",
      FAKE_CODEGRAPH_NODE_COUNT: "1254",
    });
    expect(availability.available).toBe(true);
    expect(availability.stale).toBe(true);
    expect(availability.caveats).toHaveLength(1);
    expect(availability.caveats[0]).toContain("this codegraph index has no completeness marker");
  });

  it("treats a status with no index block and nodes as a legacy index", async () => {
    const availability = await availabilityWith({
      FAKE_CODEGRAPH_STATUS: JSON.stringify({
        initialized: true,
        nodeCount: 12,
        worktreeMismatch: null,
      }),
    });
    expect(availability.available).toBe(true);
    expect(availability.stale).toBe(true);
    expect(availability.caveats[0]).toContain("this codegraph index has no completeness marker");
  });

  it("resolves refs against a legacy index and carries the caveat", async () => {
    const adapter = new CodegraphAdapter({
      env: adapterEnv({
        FAKE_CODEGRAPH_INDEX_STATE: "null",
        FAKE_CODEGRAPH_NODE_COUNT: "1254",
        FAKE_CODEGRAPH_QUERY: JSON.stringify([queryHit()]),
      }),
    });
    const result = await adapter.resolveRefs([{ symbol: "target" }]);
    expect(result.results[0].resolved?.qualifiedName).toBe("module.target");
    expect(result.results[0].error).toBeUndefined();
    expect(result.availability.available).toBe(true);
    expect(result.availability.stale).toBe(true);
    expect(result.availability.caveats.join(" ")).toContain("unverified");
  });

  it("names each repository when several unmarked indexes are merged", async () => {
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "mindgraph-workspace-"),
    );
    const engine = path.join(workspace, "engine");
    const core = path.join(workspace, "core");
    for (const root of [engine, core]) {
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
      fs.writeFileSync(path.join(root, "src", "module.ts"), "export {};\n");
    }
    fs.mkdirSync(path.join(workspace, ".mindgraph"));
    fs.writeFileSync(
      path.join(workspace, ".mindgraph", "workspace.json"),
      JSON.stringify({
        v: 1,
        workspace_id: "overlay",
        repositories: [
          { repo_id: "github.com/example/engine", root: "engine" },
          { repo_id: "github.com/example/core", root: "core" },
        ],
      }),
    );
    try {
      const adapter = new CodegraphAdapter({
        env: adapterEnv({
          MINDGRAPH_REPO_ID: undefined,
          FAKE_CODEGRAPH_INDEX_STATE: "null",
          FAKE_CODEGRAPH_NODE_COUNT: "1254",
          FAKE_CODEGRAPH_QUERY: JSON.stringify([queryHit()]),
        }),
        cwd: workspace,
      });
      const result = await adapter.resolveRefs([
        { path: path.join(engine, "src", "module.ts"), symbol: "target" },
        { path: path.join(core, "src", "module.ts"), symbol: "target" },
      ]);
      const roots = result.repositories.map((repo) => repo.repoRoot);
      expect(roots).toHaveLength(2);
      expect(result.availability.available).toBe(true);
      expect(result.availability.stale).toBe(true);
      expect(result.availability.caveats).toHaveLength(2);
      for (const [index, root] of roots.entries()) {
        expect(result.availability.caveats[index]).toContain(
          `the user can run \`codegraph index\` in ${root} to write the marker`,
        );
      }
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("keeps the pending and reindex caveats on a legacy index", async () => {
    // The shape `codegraph status -j` reports for an index built before the
    // marker existed and kept current by sync.
    const availability = await availabilityWith({
      FAKE_CODEGRAPH_STATUS: JSON.stringify({
        initialized: true,
        lastIndexed: "2026-11-14T00:46:06.228Z",
        nodeCount: 1635,
        pendingChanges: { added: 2, modified: 2, removed: 0 },
        worktreeMismatch: null,
        index: {
          builtWithVersion: null,
          reindexRecommended: true,
          state: null,
          pendingRefs: 3,
        },
      }),
    });
    expect(availability.available).toBe(true);
    expect(availability.stale).toBe(true);
    expect(availability.lastIndexed).toBe("2026-11-14T00:46:06.228Z");
    expect(availability.caveats).toEqual([
      expect.stringContaining("this codegraph index has no completeness marker"),
      "4 worktree changes are not indexed",
      "3 references remain pending",
      "codegraph recommends reindexing",
    ]);
  });

  it("keeps a null state with zero nodes unavailable", async () => {
    const adapter = new CodegraphAdapter({
      env: adapterEnv({
        FAKE_CODEGRAPH_INDEX_STATE: "null",
        FAKE_CODEGRAPH_NODE_COUNT: "0",
        FAKE_CODEGRAPH_QUERY: JSON.stringify([queryHit()]),
      }),
    });
    const result = await adapter.resolveRefs([{ symbol: "target" }]);
    expect(result.availability.available).toBe(false);
    expect(result.availability.reason).toBe("index_incomplete");
    expect(result.availability.stale).toBe(false);
    expect(result.availability.caveats).toEqual([
      "codegraph index has no completeness marker and reports no nodes",
    ]);
    expect(result.results[0].resolved).toBeUndefined();
    expect(result.results[0].error).toBe("index_incomplete");
  });

  it("keeps a null state with no node count unavailable", async () => {
    const availability = await availabilityWith({ FAKE_CODEGRAPH_INDEX_STATE: "null" });
    expect(availability.available).toBe(false);
    expect(availability.reason).toBe("index_incomplete");
    expect(availability.stale).toBe(false);
    expect(availability.caveats).toHaveLength(1);
    expect(availability.caveats[0]).toContain("reports no node count");
  });

  it("keeps an absent state with no node count unavailable", async () => {
    const availability = await availabilityWith({ FAKE_CODEGRAPH_INDEX_STATE: "absent" });
    expect(availability.available).toBe(false);
    expect(availability.reason).toBe("index_incomplete");
    expect(availability.caveats[0]).toContain("reports no node count");
  });

  it("does not accept a non-numeric node count as nodes", async () => {
    const availability = await availabilityWith({
      FAKE_CODEGRAPH_STATUS: JSON.stringify({
        initialized: true,
        nodeCount: "1254",
        worktreeMismatch: null,
        index: { state: null },
      }),
    });
    expect(availability.available).toBe(false);
    expect(availability.reason).toBe("index_incomplete");
  });

  it("keeps an uninitialized legacy index unavailable even with nodes", async () => {
    const availability = await availabilityWith({
      FAKE_CODEGRAPH_STATUS: JSON.stringify({
        initialized: false,
        nodeCount: 1254,
        worktreeMismatch: null,
        index: { state: null },
      }),
    });
    expect(availability.available).toBe(false);
    expect(availability.reason).toBe("index_incomplete");
    expect(availability.caveats).toEqual([
      "codegraph is not initialized for this repository",
    ]);
  });

  it("reports a worktree mismatch ahead of a legacy index with nodes", async () => {
    const availability = await availabilityWith({
      FAKE_CODEGRAPH_STATUS: JSON.stringify({
        initialized: true,
        nodeCount: 1254,
        worktreeMismatch: { expected: "/a", actual: "/b" },
        index: { state: null },
      }),
    });
    expect(availability.available).toBe(false);
    expect(availability.reason).toBe("wrong_index");
  });

  it("keeps an indexing state unavailable even with nodes", async () => {
    const availability = await availabilityWith({
      FAKE_CODEGRAPH_INDEX_STATE: "indexing",
      FAKE_CODEGRAPH_NODE_COUNT: "1254",
    });
    expect(availability.available).toBe(false);
    expect(availability.reason).toBe("index_incomplete");
    expect(availability.stale).toBe(false);
    expect(availability.caveats).toEqual(["codegraph index state is indexing"]);
  });

  it("keeps a partial state unavailable even with nodes", async () => {
    const availability = await availabilityWith({
      FAKE_CODEGRAPH_INDEX_STATE: "partial",
      FAKE_CODEGRAPH_NODE_COUNT: "1254",
    });
    expect(availability.available).toBe(false);
    expect(availability.reason).toBe("index_incomplete");
    expect(availability.stale).toBe(false);
    expect(availability.caveats).toEqual(["codegraph index state is partial"]);
  });

  it("keeps a failed state unavailable even with nodes", async () => {
    const availability = await availabilityWith({
      FAKE_CODEGRAPH_INDEX_STATE: "failed",
      FAKE_CODEGRAPH_NODE_COUNT: "1254",
    });
    expect(availability.available).toBe(false);
    expect(availability.reason).toBe("index_incomplete");
    expect(availability.stale).toBe(false);
    expect(availability.caveats).toEqual(["codegraph index state is failed"]);
  });

  it("keeps an unrecognized state string unavailable even with nodes", async () => {
    const availability = await availabilityWith({
      FAKE_CODEGRAPH_INDEX_STATE: "rebuilding-v2",
      FAKE_CODEGRAPH_NODE_COUNT: "1254",
    });
    expect(availability.available).toBe(false);
    expect(availability.reason).toBe("index_incomplete");
    expect(availability.stale).toBe(false);
    expect(availability.caveats).toEqual(["codegraph index state is rebuilding-v2"]);
  });

  it("leaves a complete index available and fresh whatever its node count", async () => {
    const plain = await availabilityWith({});
    expect(plain).toEqual({
      available: true,
      stale: false,
      caveats: [],
      lastIndexed: "2026-07-28T00:00:00.000Z",
    });
    const empty = await availabilityWith({ FAKE_CODEGRAPH_NODE_COUNT: "0" });
    expect(empty).toEqual(plain);
  });
});

describe("mindgraph_code", () => {
  it("marks replaced items in recall and lists them last, hiding nothing", async () => {
    const step = (uid: string) => ({ node_uid: uid, label: uid });
    const steps = [step("anchor"), step("old"), step("current")];
    const recall = async (answer: Record<string, unknown>) => {
      const client = { traverse: vi.fn(async () => answer) } as unknown as MindGraph;
      const args = { action: "recall", anchor_uids: ["anchor"], agent_id: "agent" };
      const result = await handleCodeTool(client, args, new CodegraphAdapter({ env: adapterEnv({}) }));
      return JSON.parse(result.content[0].text).context[0].graph;
    };
    const marked = await recall({ steps, replaced_uids: ["old"], replaced_check_complete: true });
    expect(marked).toEqual({
      steps: [step("anchor"), step("current"), { ...step("old"), replaced: true }],
    });
    const unsure = await recall({ steps, replaced_uids: [], replaced_check_complete: false });
    expect(unsure.steps).toEqual(steps);
    expect(unsure.note).toContain("the check did not finish");
    // A server that does not report replacements.
    expect(await recall({ steps })).toEqual({ steps });
  });

  it("reads two steps of the graph in recall and expand, five in affected, and marks replaced items", async () => {
    const codeRef = {
      repoId: "github.com/example/repo",
      path: "src/module.ts",
      language: "typescript",
      kind: "function",
      qualifiedName: "module.target",
      signature: null,
      startLine: 10,
      endLine: 20,
    };
    const node = { uid: "anchor", props: { attributes: { code_ref: codeRef } } };
    const steps = [{ node_uid: "old" }, { node_uid: "anchor" }];
    const marked = { steps: [{ node_uid: "anchor" }, { node_uid: "old", replaced: true }] };
    const run = async (args: Record<string, unknown>, depth: number) => {
      const traverse = vi.fn(async () => ({
        steps,
        replaced_uids: ["old"],
        replaced_check_complete: true,
      }));
      const client = {
        traverse,
        entity: vi.fn(async () => ({ status: "existing", uid: "anchor" })),
        getNode: vi.fn(async (uid: string) => (uid === "anchor" ? node : { uid, props: {} })),
      } as unknown as MindGraph;
      const related = JSON.stringify([queryHit().node]);
      const adapter = new CodegraphAdapter({
        env: adapterEnv({
          FAKE_CODEGRAPH_QUERY: JSON.stringify([queryHit()]),
          FAKE_CODEGRAPH_CALLERS: `{"callers":${related}}`,
          FAKE_CODEGRAPH_IMPACT: `{"affected":${related}}`,
        }),
      });
      const result = await handleCodeTool(client, { ...args, agent_id: "agent" }, adapter);
      expect(result.isError).not.toBe(true);
      // The server reads `max_depth` and walks five steps when it is missing.
      const requests = traverse.mock.calls as unknown as Array<[Record<string, unknown>]>;
      for (const [request] of requests) {
        expect(request).toMatchObject({ action: "neighborhood", max_depth: depth });
        expect(request).not.toHaveProperty("depth");
      }
      return { answer: JSON.parse(result.content[0].text), reads: requests.length };
    };

    const recall = await run({ action: "recall", anchor_uids: ["anchor"] }, 2);
    expect(recall.reads).toBe(1);
    expect(recall.answer.context[0].graph).toEqual(marked);

    const expand = await run({ action: "expand", anchor_uids: ["anchor"] }, 2);
    expect(expand.reads).toBe(1);
    expect(expand.answer.materialized[0].graph).toEqual(marked);

    // Once for the task, once for the code its change reaches.
    const affected = await run({ action: "affected", task_uid: "task" }, 5);
    expect(affected.reads).toBe(2);
    expect(affected.answer.graph_context).toEqual(marked);
    expect(affected.answer.materialized[0].graph).toEqual(marked);
  });

  it("does not write when resolution is ambiguous", async () => {
    const entity = vi.fn();
    const client = {
      entity,
      traverse: vi.fn(),
      getNode: liveSpaces(),
    } as unknown as MindGraph;
    const adapter = new CodegraphAdapter({
      env: adapterEnv({
        FAKE_CODEGRAPH_QUERY: JSON.stringify([
          queryHit({ qualifiedName: "trait.target" }),
          queryHit({ qualifiedName: "impl.target", startLine: 30, endLine: 40 }),
        ]),
      }),
    });
    const result = await handleCodeTool(
      client,
      {
        action: "anchor",
        code_refs: [{ symbol: "target" }],
        repo_space_uid: "space:project:repo",
        agent_id: "agent",
      },
      adapter,
    );
    expect(result.isError).not.toBe(true);
    expect(entity).not.toHaveBeenCalled();
    const payload = JSON.parse(result.content[0].text);
    expect(payload.results[0].error).toBe("ambiguous");
    expect(payload.wrote).toBe(false);
  });

  it("anchors repository and symbol then relates them", async () => {
    const entity = vi
      .fn()
      .mockResolvedValueOnce({ uid: "repo-uid", created: true, status: "created" })
      .mockResolvedValueOnce({ uid: "symbol-uid", created: true, status: "created" })
      .mockResolvedValueOnce({ uid: "edge-uid" });
    const client = {
      entity,
      traverse: vi.fn(),
      getNode: liveSpaces(),
    } as unknown as MindGraph;
    const adapter = new CodegraphAdapter({
      env: adapterEnv({
        FAKE_CODEGRAPH_QUERY: JSON.stringify([queryHit()]),
      }),
    });
    const result = await handleCodeTool(
      client,
      {
        action: "anchor",
        code_refs: [{ path: "src/module.ts", symbol: "target" }],
        repo_space_uid: "space:project:repo",
        agent_id: "agent",
      },
      adapter,
    );
    expect(result.isError).not.toBe(true);
    expect(entity).toHaveBeenCalledTimes(3);
    expect(entity.mock.calls[0][0]).toMatchObject({
      action: "create",
      identity: { namespace: "external.code", key_version: 1 },
      identity_space_uid: "space:project:repo",
    });
    expect(entity.mock.calls[2][0]).toEqual({
      action: "relate",
      source_uid: "symbol-uid",
      target_uid: "repo-uid",
      edge_type: "PART_OF",
      agent_id: "agent",
    });
  });

  it("anchors nothing into a Space that does not exist and cannot be created", async () => {
    // Failure prevented: the anchor route places a node in any Space it is
    // given, so anchoring first made a missing Space exist as a bare tag.
    const entity = vi.fn();
    const notFound = (code: string) => new MindGraphError("not found", 404, { code });
    const memoryConfig = vi.fn(async () => {
      throw new MindGraphError("needs an unscoped principal", 403, { code: "unscoped_principal_required" });
    });
    const client = {
      entity,
      traverse: vi.fn(),
      getNode: vi.fn(async () => {
        throw notFound("node_not_found");
      }),
      post: vi.fn(async () => {
        throw notFound("scope_not_found");
      }),
      memoryConfig,
    } as unknown as MindGraph;
    const adapter = new CodegraphAdapter({
      env: adapterEnv({ FAKE_CODEGRAPH_QUERY: JSON.stringify([queryHit()]) }),
    });
    const result = await handleCodeTool(
      client,
      {
        action: "anchor",
        code_refs: [{ path: "src/module.ts", symbol: "target" }],
        repo_space_uid: "space:project:repo-missing",
        agent_id: "agent",
      },
      adapter,
      { credential: "device_grant" },
    );
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      code: "repository_space_unavailable",
      space_uid: "space:project:repo-missing",
      retriable: false,
    });
    expect(memoryConfig).toHaveBeenCalledTimes(1);
    expect(entity).not.toHaveBeenCalled();
  });

  it("anchors a multi-repo batch under each defining repository and space", async () => {
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "mindgraph-anchor-workspace-"),
    );
    const engine = path.join(workspace, "engine");
    const core = path.join(workspace, "core");
    for (const root of [engine, core]) {
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
      fs.writeFileSync(path.join(root, "src", "module.ts"), "export {};\n");
    }
    fs.mkdirSync(path.join(workspace, ".mindgraph"));
    fs.writeFileSync(
      path.join(workspace, ".mindgraph", "workspace.json"),
      JSON.stringify({
        v: 1,
        repositories: [
          {
            repo_id: "engine",
            root: "engine",
            space_uid: "space:engine",
          },
          { repo_id: "core", root: "core", space_uid: "space:core" },
        ],
      }),
    );
    let symbols = 0;
    const entity = vi.fn(async (request: Record<string, unknown>) => {
      if (request.action === "relate") return { uid: `edge-${symbols}` };
      const props = request.props as Record<string, unknown>;
      if (props.entity_type === "repository") {
        return {
          uid: `repo-${(props.identifiers as Record<string, unknown>).repo_id}`,
          created: true,
        };
      }
      symbols += 1;
      return { uid: `symbol-${symbols}`, created: true };
    });
    const client = {
      entity,
      traverse: vi.fn(),
      getNode: liveSpaces(),
    } as unknown as MindGraph;
    try {
      const adapter = new CodegraphAdapter({
        env: adapterEnv({
          MINDGRAPH_REPO_ID: undefined,
          FAKE_CODEGRAPH_QUERY: JSON.stringify([queryHit()]),
        }),
        cwd: workspace,
      });
      const result = await handleCodeTool(
        client,
        {
          action: "anchor",
          code_refs: [
            {
              path: path.join(engine, "src", "module.ts"),
              symbol: "target",
            },
            {
              path: path.join(core, "src", "module.ts"),
              symbol: "target",
            },
          ],
          agent_id: "agent",
        },
        adapter,
      );
      expect(result.isError).not.toBe(true);
      const creates = entity.mock.calls
        .map(([request]) => request as Record<string, unknown>)
        .filter((request) => request.action === "create");
      expect(creates).toHaveLength(4);
      expect(
        creates.map((request) => request.identity_space_uid),
      ).toEqual([
        "space:engine",
        "space:core",
        "space:engine",
        "space:core",
      ]);
      expect(JSON.stringify(creates)).not.toContain(workspace);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("requires an explicit space before anchoring an unconfigured repository", async () => {
    const entity = vi.fn();
    const client = {
      entity,
      traverse: vi.fn(),
      getNode: liveSpaces(),
    } as unknown as MindGraph;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mindgraph-space-guard-"));
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "module.ts"), "export {};\n");
    try {
      const adapter = new CodegraphAdapter({
        env: adapterEnv({
          FAKE_CODEGRAPH_QUERY: JSON.stringify([queryHit()]),
          MINDGRAPH_CODE_SPACE_UID: undefined,
        }),
        cwd: root,
      });
      const result = await handleCodeTool(
        client,
        {
          action: "anchor",
          code_refs: [{ path: "src/module.ts", symbol: "target" }],
          agent_id: "agent",
        },
        adapter,
      );
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).code).toBe(
        "missing_repository_space",
      );
      // The local coding profile ignores MINDGRAPH_CODE_SPACE_UID, so neither
      // the error nor the schema may tell the model to set it.
      expect(result.content[0].text).not.toContain("MINDGRAPH_CODE_SPACE_UID");
      expect(JSON.stringify(CODE_TOOL.inputSchema)).not.toContain("MINDGRAPH_CODE_SPACE_UID");
      expect(entity).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("degrades expand when the anchor's repository is unavailable locally", async () => {
    const getNode = vi.fn().mockResolvedValue({
      uid: "anchor-1",
      props: {
        attributes: {
          code_ref: {
            repoId: "github.com/example/elsewhere",
            path: "src/module.ts",
            language: "typescript",
            kind: "function",
            qualifiedName: "module.target",
            signature: null,
            startLine: 10,
            endLine: 20,
          },
        },
      },
    });
    const client = {
      entity: vi.fn(),
      traverse: vi.fn(),
      getNode,
    } as unknown as MindGraph;
    const adapter = new CodegraphAdapter({ env: adapterEnv() });
    const result = await handleCodeTool(
      client,
      { action: "expand", anchor_uids: ["anchor-1"], agent_id: "agent" },
      adapter,
    );
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.code).toBe("repository_unavailable");
    expect(payload.error).toContain("github.com/example/elsewhere");
  });

  it("routes through the hook-injected invocation cwd when no adapter is supplied", async () => {
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), "mindgraph-invocation-"),
    );
    const engine = path.join(workspace, "engine");
    fs.mkdirSync(path.join(engine, "src"), { recursive: true });
    fs.writeFileSync(path.join(engine, "src", "module.ts"), "export {};\n");
    fs.mkdirSync(path.join(workspace, ".mindgraph"));
    fs.writeFileSync(
      path.join(workspace, ".mindgraph", "workspace.json"),
      JSON.stringify({
        v: 1,
        repositories: [
          { repo_id: "engine", root: "engine", space_uid: "space:repo:engine" },
        ],
      }),
    );
    const entity = vi.fn(async (request: Record<string, unknown>) =>
      request.action === "relate"
        ? { uid: "edge" }
        : { uid: "node", created: true },
    );
    const client = {
      entity,
      traverse: vi.fn(),
      getNode: liveSpaces(),
    } as unknown as MindGraph;
    vi.stubEnv("MINDGRAPH_CODEGRAPH_BIN", fakeBinary);
    vi.stubEnv("FAKE_CODEGRAPH_QUERY", JSON.stringify([queryHit()]));
    try {
      const result = await handleCodeTool(client, {
        action: "anchor",
        code_refs: [
          { path: path.join(engine, "src", "module.ts"), symbol: "target" },
        ],
        agent_id: "agent",
        invocation_context: { cwd: workspace },
      });
      expect(result.isError).not.toBe(true);
      const creates = entity.mock.calls
        .map(([request]) => request as Record<string, unknown>)
        .filter((request) => request.action === "create");
      expect(creates.map((request) => request.identity_space_uid)).toEqual([
        "space:repo:engine",
        "space:repo:engine",
      ]);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("attaches lesson code targets with ABOUT rather than generic relevance", async () => {
    const entity = vi
      .fn()
      .mockResolvedValueOnce({ uid: "repo-uid", created: true })
      .mockResolvedValueOnce({ uid: "symbol-uid", created: true })
      .mockResolvedValueOnce({ uid: "part-of-edge" })
      .mockResolvedValueOnce({ uid: "about-edge" });
    const client = {
      entity,
      traverse: vi.fn(),
      getNode: liveSpaces(),
    } as unknown as MindGraph;
    const adapter = new CodegraphAdapter({
      env: adapterEnv({
        FAKE_CODEGRAPH_QUERY: JSON.stringify([queryHit()]),
      }),
    });
    const result = await attachCodeRefsToToolResult(
      client,
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({ uid: "lesson-uid" }),
          },
        ],
      },
      {
        action: "lesson",
        code_refs: [{ path: "src/module.ts", symbol: "target" }],
        repo_space_uid: "space:project:repo",
        agent_id: "agent",
      },
      adapter,
    );
    expect(result.isError).not.toBe(true);
    expect(entity).toHaveBeenLastCalledWith({
      action: "relate",
      source_uid: "lesson-uid",
      target_uid: "symbol-uid",
      edge_type: "ABOUT",
      agent_id: "agent",
    });
  });
});

describe("attach degradation keeps the primary write", () => {
  it("returns the committed write with a caveat when a relate edge fails", async () => {
    // The attach contract (code-tool.ts) promises degradation "never
    // rewrites or rolls back the already-successful memory/work operation" —
    // but an uncaught relate throw escaped into handleTool's catch and
    // repainted the whole call as an ERROR, losing the lesson UID the model
    // had just created.
    const entity = vi
      .fn()
      .mockResolvedValueOnce({ uid: "repo-uid", created: true })
      .mockResolvedValueOnce({ uid: "symbol-uid", created: true })
      .mockResolvedValueOnce({ uid: "part-of-edge" })
      .mockRejectedValueOnce(new Error("edge write refused"));
    const client = {
      entity,
      traverse: vi.fn(),
      getNode: liveSpaces(),
    } as unknown as MindGraph;
    const adapter = new CodegraphAdapter({
      env: adapterEnv({
        FAKE_CODEGRAPH_QUERY: JSON.stringify([queryHit()]),
      }),
    });
    const result = await attachCodeRefsToToolResult(
      client,
      {
        content: [
          { type: "text", text: JSON.stringify({ uid: "lesson-uid" }) },
        ],
      },
      {
        action: "lesson",
        code_refs: [{ path: "src/module.ts", symbol: "target" }],
        repo_space_uid: "space:project:repo",
        agent_id: "agent",
      },
      adapter,
    );
    expect(result.isError).not.toBe(true);
    const payload = JSON.parse(result.content[0].text) as {
      result: { uid: string };
      code_anchors: { caveat?: string };
    };
    expect(payload.result.uid).toBe("lesson-uid");
    expect(payload.code_anchors.caveat).toContain("relate edge(s) failed");
    expect(payload.code_anchors.caveat).toContain("edge write refused");
  });
});
