import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installCallSignalFetch } from "../src/call-signal.js";
import { clearGeneratedToolCache, createGeneratedToolsEntry } from "../src/generated-tools.js";
import { createGovernanceLatch } from "../src/governance.js";
import {
  createMindGraphClients,
  DEFAULT_TIMEOUT_MS,
  isLongOperation,
  LONG_OPERATIONS,
  LONG_READ_LIMIT,
  LONG_TIMEOUT_MS,
  SIZED_READS,
} from "../src/long-operations.js";
import { buildMindGraphServer } from "../src/server.js";
import { CloudRulesFake } from "./support/cloud-rules-fake.js";

// Every MindGraph request has a deadline: 60 s on the default client, 300 s
// on the client that serves the long operations. A cancelled tool call aborts
// its requests on either client. The fake holds a response open until the
// test releases it; the SDK's deadline runs on fake timers, so a 90 s
// response takes no real time.

const fakes: CloudRulesFake[] = [];
const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  clearGeneratedToolCache();
});

afterEach(async () => {
  vi.useRealTimers();
  globalThis.fetch = ORIGINAL_FETCH;
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
});

/** A route whose answer waits until `release()`. */
function stalled(fake: CloudRulesFake, path: string, body: unknown) {
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (entered = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  fake.route("POST", path, async () => {
    entered();
    await released;
    return { status: 200, body };
  });
  return { reached, release };
}

async function connect() {
  const fake = await CloudRulesFake.start();
  fakes.push(fake);
  const clients = createMindGraphClients({
    baseUrl: fake.baseUrl,
    apiKey: fake.apiKey,
    orgId: fake.account.org,
    maxRetries: 0,
  });
  const server = buildMindGraphServer({
    ...clients,
    serverVersion: "test",
    instructions: "",
    profile: "general",
    agentId: "agent-1",
    governance: {
      baseUrl: fake.baseUrl,
      apiKey: fake.apiKey,
      orgId: fake.account.org,
      agentId: "agent-1",
      disabled: true,
      latch: createGovernanceLatch(),
    },
    memory: { profile: "general" },
    generatedTools: createGeneratedToolsEntry(),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const mcp = new Client({ name: "sdk-timeouts-test", version: "0" });
  await mcp.connect(clientSide);
  return { fake, mcp };
}

const INGEST = { name: "mindgraph_ingest", arguments: { action: "document", content: "A long document.", title: "Long" } };
const CONTEXT = { name: "mindgraph_retrieve", arguments: { action: "context", query: "deadlines", limit: 5 } };

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ text: string }>)[0].text;
}

describe("which operations run on the long client", () => {
  it("pins the deadlines and the list", () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(60_000);
    expect(LONG_TIMEOUT_MS).toBe(300_000);
    expect(LONG_OPERATIONS).toEqual({
      mindgraph_ingest: ["chunk", "document", "session"],
      mindgraph_synthesize: ["signals", "run"],
    });
    expect(SIZED_READS).toEqual({
      mindgraph_retrieve: ["context", "text", "semantic", "hybrid"],
      mindgraph_memory: ["context"],
    });
    expect(LONG_READ_LIMIT).toBe(25);
  });

  it("classifies calls", () => {
    expect(isLongOperation("mindgraph_ingest", { action: "document" })).toBe(true);
    expect(isLongOperation("mindgraph_ingest", { action: "session" })).toBe(true);
    expect(isLongOperation("mindgraph_ingest", { action: "job_status" })).toBe(false);
    expect(isLongOperation("mindgraph_synthesize", { action: "run" })).toBe(true);
    expect(isLongOperation("mindgraph_synthesize", { action: "job_status" })).toBe(false);
    expect(isLongOperation("mindgraph_retrieve", { action: "context", limit: 5 })).toBe(false);
    expect(isLongOperation("mindgraph_retrieve", { action: "context" })).toBe(false);
    expect(isLongOperation("mindgraph_retrieve", { action: "context", limit: 26 })).toBe(true);
    expect(isLongOperation("mindgraph_retrieve", { action: "hybrid", retrieval_mode: "exhaustive" })).toBe(true);
    expect(isLongOperation("mindgraph_retrieve", { action: "neighborhood", limit: 500 })).toBe(false);
    expect(isLongOperation("mindgraph_memory", { action: "context", limit: 50 })).toBe(true);
    expect(isLongOperation("mindgraph_memory", { action: "status" })).toBe(false);
    expect(isLongOperation("mindgraph_capture", { action: "entity" })).toBe(false);
  });
});

describe("request deadlines", () => {
  it("a 90 s ingest completes on the long client", async () => {
    const { fake, mcp } = await connect();
    const route = stalled(fake, "/ingest/document", { job_id: "job-90s", status: "queued" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const call = mcp.callTool(INGEST, { timeout: 600_000 });
    await route.reached;
    await vi.advanceTimersByTimeAsync(90_000);
    route.release();
    const result = await call;
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("job-90s");
    await mcp.close();
  });

  it("an ordinary call stalled for 60 s ends on the default client", async () => {
    const { fake, mcp } = await connect();
    const route = stalled(fake, "/retrieve/context", { nodes: [] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const call = mcp.callTool(CONTEXT, { timeout: 600_000 });
    await route.reached;
    await vi.advanceTimersByTimeAsync(59_000);
    let settled = false;
    void call.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await call;
    route.release();
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("timed out after 60000ms");
    await mcp.close();
  });
});

describe("cancelling a tool call", () => {
  /** Records the signal each request to the fake was sent with. */
  function recordSignals(): AbortSignal[] {
    const seen: AbortSignal[] = [];
    const inner = ORIGINAL_FETCH;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) seen.push(init.signal);
      return inner(input, init);
    }) as typeof fetch;
    installCallSignalFetch();
    return seen;
  }

  for (const [label, call, path, body] of [
    ["a long ingest", INGEST, "/ingest/document", { job_id: "job-cancelled" }],
    ["an ordinary read", CONTEXT, "/retrieve/context", { nodes: [] }],
  ] as const) {
    it(`aborts ${label} in flight`, async () => {
      const { fake, mcp } = await connect();
      const route = stalled(fake, path, body);
      const seen = recordSignals();
      const controller = new AbortController();
      const pending = mcp.callTool(call, { signal: controller.signal });
      await route.reached;
      const inFlight = seen.at(-1);
      expect(inFlight?.aborted).toBe(false);
      controller.abort("cancelled by the test");
      await expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(inFlight?.aborted).toBe(true));
      route.release();
      await mcp.close();
    });
  }
});
