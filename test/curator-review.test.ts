import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { connectReview, reviewCuratorTurn as reviewAfterInput, type ReviewClient } from "../src/curator-review.js";
import { mindgraphConfigDir } from "../src/hook-env.js";
import { makeRepo, repoEntry, tempDir, writeStore } from "./fixtures/consent.js";
import { childEnv } from "./support/child-env.js";

const SPACE = "space:project:review";
const SOURCE = { turn: { user: "Move it to Monday if QA approves." } };
const CHANGE = { op: "replace", kind: "decision", target_uid: "r1", node_uid: "dry_rep_0", text: "Monday if approved." };
const RECORD = { uid: "r1", label: "Friday.", tombstone_at: null };
const FAKE = "mg_test_not_real_0123456789abcdefgh";

function reply(accepted: unknown[], overrides = {}) {
  return {
    dry_run: true, shadow_route: true, idempotent_replay: false, space_uid: SPACE,
    accepted_ops: accepted, refused_ops: [], escalated: false,
    undo_receipt: { node_uids: [], edge_uids: [] }, ...overrides,
  };
}

function reviewCuratorTurn(client: ReviewClient, space: string, stream: Readable) {
  return reviewAfterInput(stream, async () => ({ client, space }));
}

function mock(response = reply([CHANGE])) {
  return {
    post: vi.fn().mockResolvedValue(response),
    getNode: vi.fn().mockResolvedValue(RECORD),
  };
}

function input(value: unknown = SOURCE) {
  return Readable.from([JSON.stringify(value)]);
}

describe("one-turn shadow review", () => {
  it("uses only the supplied redacted turns and permitted fields", async () => {
    const client = mock(reply([
      { ...CHANGE, text: `Monday if approved. ${FAKE}`, extra: "hidden" },
      { op: "remember", kind: "fact", text: "QA checks this.", node_uid: "dry_new_1" },
      { op: "depends_on", target_uid: "dry_rep_0", on_uid: "dry_new_1" },
    ], { refused_ops: [{ reason: "unknown_handle", detail: "hidden" }] }));
    const preview = await reviewCuratorTurn(client, SPACE, input({
      ...SOURCE, prev_turn: { user: FAKE, assistant: "Friday." },
    }));
    expect(client.post).toHaveBeenCalledExactlyOnceWith("/curator/turn", {
      dry_run: true, shadow_only: true, space_uid: SPACE,
      prev_turn: { user: "[REDACTED]", assistant: "Friday." },
      turn: { user: SOURCE.turn.user, assistant: "" },
    });
    expect(client.getNode).toHaveBeenCalledExactlyOnceWith("r1");
    expect(JSON.stringify(preview)).not.toContain(FAKE);
    expect(JSON.stringify(preview)).not.toContain("hidden");
    expect(preview.suggestions[0]).toMatchObject({
      prior: "Friday.", prior_source: "read_after_preview", proposed: "Monday if approved. [REDACTED]",
    });
    expect(preview.suggestions[2]).toMatchObject({ on_uid: "dry_new_1" });
    expect(preview.refused).toEqual(["unknown_handle"]);
  });

  it("suppresses verbatim previews from old servers without breaking dependencies", async () => {
    const client = mock(reply([
      { ...CHANGE, text: "  Friday.\n" },
      { op: "depends_on", target_uid: "dry_rep_0", on_uid: "r2" },
    ]));
    const result = await reviewCuratorTurn(client, SPACE, input());
    expect(result.suggestions).toEqual([{ op: "depends_on", target_uid: "r1", on_uid: "r2" }]);
    expect(result.refused).toEqual(["unchanged_text"]);
    const changed = await reviewCuratorTurn(mock(reply([{ ...CHANGE, text: "FRIDAY." }])), SPACE, input());
    expect(changed.suggestions).toHaveLength(1);
  });

  it("never fetches a withdrawn value and tolerates lost read permission", async () => {
    const client = mock(reply([
      { op: "retract", topic: "hidden personal detail", target_uid: "private", text: "hidden value" },
      { op: "resolve", note: "Completed.", target_uid: "task" },
    ]));
    client.getNode.mockRejectedValue(new Error("hidden network message"));
    const preview = await reviewCuratorTurn(client, SPACE, input());
    expect(client.getNode).toHaveBeenCalledExactlyOnceWith("task");
    expect(preview.suggestions[0]).toEqual({ op: "retract", target_uid: "private" });
    expect(preview.suggestions[1]).toMatchObject({ prior: null, prior_source: "unavailable" });
    expect(JSON.stringify(preview)).not.toContain("hidden");
  });

  it("does not describe a mismatched or deleted node as the prior", async () => {
    for (const n of [{ ...RECORD, uid: "other" }, { ...RECORD, tombstone_at: 5 }, {}]) {
      const client = mock();
      client.getNode.mockResolvedValue(n);
      const preview = await reviewCuratorTurn(client, SPACE, input());
      expect(preview.suggestions[0]).toMatchObject({ prior: null, prior_source: "unavailable" });
    }
  });

  it("rejects ambiguous inputs and request overrides before sending", async () => {
    const client = mock();
    for (const data of [
      {}, [], { ...SOURCE, space_uid: "another" }, { ...SOURCE, ops_override: [] },
      { ...SOURCE, dry_run: false }, { ...SOURCE, prev_turn: null },
      { turn: { user: " " } }, { turn: { user: "x", tool: "text" } },
      { turn: { user: "x", assistant: 5 } }, { turn: { user: "a".repeat(3001) } },
    ]) await expect(reviewCuratorTurn(client, SPACE, input(data))).rejects.toThrow();
    await expect(reviewCuratorTurn(client, " ", input())).rejects.toThrow(/consented/);
    await expect(reviewCuratorTurn(client, SPACE, Readable.from([Buffer.alloc(65537)]))).rejects.toThrow(/64 KiB/);
    await expect(reviewCuratorTurn(client, SPACE, Readable.from([FAKE]))).rejects.toThrow(/Supply one/);
    expect(client.post).not.toHaveBeenCalled();
  });

  it("rejects unexpected routes, replays and invalid operations without secondary reads", async () => {
    for (const patch of [
      { dry_run: false }, { shadow_route: undefined }, { idempotent_replay: true },
      { shadow_failure: "timeout" }, { space_uid: "other" }, { accepted_ops: null },
      { accepted_ops: [CHANGE, { ...CHANGE, target_uid: "../private" }] },
      { accepted_ops: [{ op: "unknown" }] }, { accepted_ops: Array(7).fill(CHANGE) },
      { refused_ops: "detail" }, { undo_receipt: { node_uids: ["r1"], edge_uids: [] } },
      { undo_receipt: undefined }, { accepted_ops: [CHANGE, { op: "retract", target_uid: "r1" }] },
    ]) {
      const client = mock(reply([CHANGE], patch));
      await expect(reviewCuratorTurn(client, SPACE, input())).rejects.toThrow(/valid shadow preview/);
      expect(client.getNode).not.toHaveBeenCalled();
    }
    const client = mock();
    client.post.mockRejectedValue(new Error(FAKE));
    await expect(reviewCuratorTurn(client, SPACE, input())).rejects.toThrow("Curator shadow preview failed.");
    expect(client.post).toHaveBeenCalledTimes(1);
  });
});

function runCli(cwd: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const cli = path.join(__dirname, "..", "dist", "cli.js");
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "curator-review", ...args], {
      cwd,
      env: childEnv({
        ...process.env,
        MINDGRAPH_HOOK_CURATOR: undefined,
        MINDGRAPH_API_KEY: "mg_test_not_real",
        MINDGRAPH_ORG_ID: "unused-env-org",
        ...env,
      }),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(SOURCE));
  });
}

it("the bundled command follows consent, pins its destination and cannot apply a change", async () => {
  const home = mindgraphConfigDir().dir;
  const root = makeRepo(tempDir());
  const entry = repoEntry(root);
  entry.repositories[0].space_uid = SPACE;
  const requests: { method?: string; url?: string; org?: unknown; body?: unknown }[] = [];
  const server = http.createServer(async (req, res) => {
    let buf = "";
    for await (const chunk of req) buf += chunk;
    requests.push({
      method: req.method, url: req.url, org: req.headers["x-mindgraph-org"],
      ...(buf ? { body: JSON.parse(buf) } : {}),
    });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.method === "GET" ? RECORD : reply([{ ...CHANGE, text: "Monday \u202eif approved." }])));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing test listener");
    const settings = { orgId: "review-org", baseUrl: `http://127.0.0.1:${addr.port}`, curatorMode: "live" };
    writeStore(home, [], settings);
    expect((await runCli(root)).stderr).toContain("consented Space");
    writeStore(home, [entry], { ...settings, curatorMode: "off" });
    expect((await runCli(root)).stderr).toContain("curator is off");
    const config = writeStore(home, [entry], settings);
    const before = fs.readFileSync(config, "utf8");
    expect((await runCli(root, [], { MINDGRAPH_HOOK_CURATOR: "off" })).code).toBe(1);
    expect((await runCli(root, ["--curator-live"])).code).toBe(1);
    expect(requests).toEqual([]);

    const result = await runCli(root);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("\u202e");
    expect(JSON.parse(result.stdout)).toMatchObject({
      review_only: true, suggestions: [{ prior: RECORD.label, proposed: "Monday \u202eif approved." }],
    });
    expect(requests).toEqual([
      { method: "POST", url: "/curator/turn", org: settings.orgId, body: {
        turn: { ...SOURCE.turn, assistant: "" }, space_uid: SPACE, shadow_only: true, dry_run: true,
      } },
      { method: "GET", url: "/node/r1", org: settings.orgId },
    ]);
    expect(fs.readFileSync(config, "utf8")).toEqual(before);
    expect(fs.existsSync(path.join(home, "runtime", "curator-shadow-receipts.jsonl"))).toBe(false);
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it("resolves access only after the input pipe closes", async () => {
  const client = mock();
  let active = true;
  async function* slowInput() {
    yield JSON.stringify(SOURCE);
    active = false;
  }
  await expect(reviewAfterInput(slowInput(), async () => {
    if (!active) throw new Error("disabled while open");
    return { client, space: SPACE };
  })).rejects.toThrow("disabled while open");
  expect(client.post).not.toHaveBeenCalled();
});

it("resolves both dependency endpoints even when the mutations appear last", async () => {
  const link = { op: "depends_on", target_uid: "r2", on_uid: "r1" };
  const reverse = { ...link, target_uid: "r1", on_uid: "r2" };
  for (const dep of [link, reverse]) {
    const client = mock(reply([dep, CHANGE, dep]));
    const out = await reviewCuratorTurn(client, SPACE, input());
    expect(out.suggestions).toHaveLength(2);
    expect(out.suggestions[1]).toEqual({
      op: "depends_on",
      target_uid: dep.target_uid === "r1" ? CHANGE.node_uid : "r2",
      on_uid: dep.on_uid === "r1" ? CHANGE.node_uid : "r2",
    });
    for (const op of ["resolve", "retract"]) {
      const closed = mock(reply([dep, { op, target_uid: "r1" }]));
      const preview = await reviewCuratorTurn(closed, SPACE, input());
      expect(preview.suggestions).toHaveLength(1);
      expect(preview.suggestions[0].op).toBe(op);
    }
  }
});

async function listen(server: http.Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener");
  return `http://127.0.0.1:${address.port}`;
}

it("refuses redirects on both requests and rechecks access before reading a target", async () => {
  let leaked = 0;
  let reads = 0;
  let redirectPost = true;
  const sink = http.createServer((_req, res) => {
    leaked++;
    res.end("{}");
  });
  const location = await listen(sink);
  const api = http.createServer((req, res) => {
    if (req.method === "GET") reads++;
    if (req.method === "GET" || redirectPost) {
      res.writeHead(req.method === "GET" ? 308 : 307, { location });
      res.end();
    } else {
      res.end(JSON.stringify(reply([CHANGE])));
    }
  });
  try {
    const access = { baseUrl: await listen(api), space: SPACE, orgId: "test-org", apiKey: "mg_test_not_real" };
    const connect = () => connectReview(async () => access);
    await expect(reviewAfterInput(input(), connect)).rejects.toThrow(/preview failed/);
    redirectPost = false;
    const preview = await reviewAfterInput(input(), connect);
    expect(preview.suggestions[0]).toMatchObject({ prior_source: "unavailable" });
    expect(reads).toBe(1);
    let grants = 0;
    const changed = await reviewAfterInput(input(), () =>
      connectReview(async () => (++grants === 1 ? access : { ...access, orgId: "new-org" })),
    );
    expect(changed.suggestions[0]).toMatchObject({ prior_source: "unavailable" });
    expect(reads).toBe(1);
    expect(leaked).toBe(0);
  } finally {
    for (const server of [api, sink]) {
      server.closeAllConnections();
      server.close();
    }
  }
});
