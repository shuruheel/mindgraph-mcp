import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkMcpGovernance,
  createGovernanceLatch,
  GOVERNANCE_BUDGET_MS,
  governanceTarget,
  PERMIT_TTL_MS,
  resetGovernanceCapability,
  SIGN_IN_AGAIN_TEXT,
  toolMutability,
} from "../src/governance.js";

const config = {
  baseUrl: "https://api.example.test",
  apiKey: "mg_live_test",
  agentId: "agent-1",
};

describe("MCP governance checkpoint", () => {
  beforeEach(resetGovernanceCapability);

  it("classifies mixed-tool actions conservatively", () => {
    expect(toolMutability("mindgraph_plan", "get_plan")).toBe("read");
    expect(toolMutability("mindgraph_plan", "get_executions")).toBe("read");
    expect(toolMutability("mindgraph_plan", "create_task")).toBe("write");
    expect(toolMutability("mindgraph_plan", undefined)).toBe("write");
    expect(toolMutability("mindgraph_retrieve", "context")).toBe("read");
    expect(toolMutability("mindgraph_navigate", undefined)).toBe("read");
    expect(toolMutability("mindgraph_memory", "context")).toBe("read");
    expect(toolMutability("mindgraph_memory", "status")).toBe("read");
    expect(toolMutability("mindgraph_remember", "remember")).toBe("write");
    expect(toolMutability("mindgraph_remember", "forget")).toBe("write");
  });

  // MCP-29: the read set used names mindgraph_ontology does not have, so
  // every ontology read but `query` was checked as a write.
  it("classifies mindgraph_ontology by the action names its schema publishes", () => {
    for (const action of [
      "schemas",
      "schema",
      "query",
      "search",
      "objects",
      "object",
      "object_context",
      "proposals",
      "proposal",
    ]) {
      expect(toolMutability("mindgraph_ontology", action), action).toBe("read");
    }
    for (const action of ["approve", "reject", "link", "extract", undefined]) {
      expect(toolMutability("mindgraph_ontology", action), String(action)).toBe("write");
    }
    for (const stale of ["list_schemas", "get_schema", "search_objects", "get_object"]) {
      expect(toolMutability("mindgraph_ontology", stale), stale).toBe("write");
    }
  });

  it("classifies the read actions of commit, ingest and synthesize as reads", () => {
    expect(toolMutability("mindgraph_commit", "get_open_decisions")).toBe("read");
    expect(toolMutability("mindgraph_commit", "goal")).toBe("write");
    expect(toolMutability("mindgraph_commit", "resolve_decision")).toBe("write");
    expect(toolMutability("mindgraph_ingest", "document_status")).toBe("read");
    expect(toolMutability("mindgraph_ingest", "job_status")).toBe("read");
    expect(toolMutability("mindgraph_ingest", "document")).toBe("write");
    expect(toolMutability("mindgraph_synthesize", "job_status")).toBe("read");
    expect(toolMutability("mindgraph_synthesize", "signals")).toBe("read");
    expect(toolMutability("mindgraph_synthesize", "run")).toBe("write");
  });

  it("classes mindgraph_memory scope:'workspace' as a write and every other memory read as a read", () => {
    expect(toolMutability("mindgraph_memory", "context", { scope: "workspace" })).toBe("write");
    expect(toolMutability("mindgraph_memory", "context", {})).toBe("read");
    expect(toolMutability("mindgraph_memory", "open")).toBe("read");
    expect(governanceTarget("mindgraph_memory", { action: "context", mode: "resume", scope: "workspace" }).mutability)
      .toBe("write");
    expect(governanceTarget("mindgraph_memory", { action: "context", mode: "resume" }).mutability).toBe("read");
  });

  it("classifies a generated ontology tool from its manifest descriptor, not its name", () => {
    const name = "s_requirements_1a2b3c4d__requirement_search_9f8e7d6c";
    for (const mapsTo of ["search", "object", "object_context", "related", "structured_query"]) {
      expect(toolMutability(name, undefined, { generated: { maps_to: mapsTo } }), mapsTo).toBe("read");
      expect(governanceTarget(name, { query: "x" }, { maps_to: mapsTo }).mutability).toBe("read");
    }
    // An operation this client does not know, or no descriptor at all, stays a write.
    expect(toolMutability(name, undefined, { generated: { maps_to: "bulk_update" } })).toBe("write");
    expect(toolMutability(name, undefined)).toBe("write");
  });

  it("builds an action-aware target with deduplicated graph UIDs", () => {
    expect(
      governanceTarget("mindgraph_plan", {
        action: "checkpoint_iteration",
        task_uid: "task-1",
        execution_uid: "execution-1",
        related_uids: ["task-1", "symbol-1"],
      }),
    ).toEqual({
      tool_name: "mindgraph_plan",
      action: "checkpoint_iteration",
      mutability: "write",
      target_uids: ["task-1", "execution-1", "symbol-1"],
    });
  });

  it("sends action, mutability, and target_uids to the governance checkpoint", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({ decision: "permit", obligations: [], fired_policies: [] }),
        { status: 200 },
      ),
    );
    await checkMcpGovernance(
      "mindgraph_plan",
      {
        action: "complete_execution",
        execution_uid: "execution-1",
        produces_node_uid: "lesson-1",
      },
      { ...config, fetchImpl },
    );
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(String(init.body));
    expect(body.target).toEqual({
      tool_name: "mindgraph_plan",
      action: "complete_execution",
      mutability: "write",
      target_uids: ["execution-1", "lesson-1"],
    });
  });

  it("preserves behavior against a governance-less server and caches the probe", async () => {
    const fetchImpl = vi.fn(async () => new Response("unknown action", { status: 400 }));
    expect(
      await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl })
    ).toEqual({ allowed: true });
    expect(
      await checkMcpGovernance("mindgraph_capture", {}, { ...config, fetchImpl })
    ).toEqual({ allowed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("surfaces the policy name on deny", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          decision: "deny",
          obligations: [],
          fired_policies: [{ name: "No external writes" }],
        }),
        { status: 200 }
      )
    );
    const result = await checkMcpGovernance("mindgraph_capture", {}, {
      ...config,
      fetchImpl,
    });
    expect(result).toMatchObject({
      allowed: false,
      decision: "deny",
      policy: "No external writes",
    });
  });

  it("returns checkpoint approval details without pretending it can park", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          decision: "conditional",
          approval_uid: "approval-1",
          obligations: [{ duty: "require_approval" }],
          fired_policies: [{ name: "PII egress" }],
        }),
        { status: 200 }
      )
    );
    const result = await checkMcpGovernance("mindgraph_ingest", {}, {
      ...config,
      fetchImpl,
    });
    expect(result).toMatchObject({
      allowed: false,
      decision: "conditional",
      approval_uid: "approval-1",
    });
  });

  // P44: "unsupported" is a fail-open. It used to latch for the life of the
  // process, so a server that gained governance — or a probe answered by a
  // broken deployment — was never gated again.
  it("re-probes after the unsupported lease expires instead of latching forever", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response("unknown action", { status: 400 }))
      .mockResolvedValue(
        new Response(
          JSON.stringify({ decision: "deny", obligations: [], fired_policies: [] }),
          { status: 200 }
        )
      );

    expect(
      await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl })
    ).toEqual({ allowed: true });
    expect(
      await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl })
    ).toEqual({ allowed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 6 * 60 * 1000);
      const afterLease = await checkMcpGovernance(
        "mindgraph_retrieve",
        {},
        { ...config, fetchImpl }
      );
      expect(afterLease.allowed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  // P7: a blip on the probe is not a policy verdict.
  it("retries a transient failure before deciding, and permits once it clears", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response("upstream", { status: 503 }))
      .mockResolvedValue(
        new Response(
          JSON.stringify({ decision: "permit", obligations: [], fired_policies: [] }),
          { status: 200 }
        )
      );

    const result = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      fetchImpl,
      retryDelaysMs: [0, 0],
    });

    expect(result).toEqual({ allowed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("fails closed with an actionable message once the retries are exhausted", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });

    const result = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      fetchImpl,
      retryDelaysMs: [0, 0],
    });

    expect(result.allowed).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    // The refusal must read as CONNECTIVITY, not policy: the old wording
    // ("could not establish permission… set MINDGRAPH_GOVERNANCE=off")
    // steered callers toward disabling governance for a network blip that
    // disabling governance cannot fix.
    expect(result).toMatchObject({
      message: expect.stringContaining("unreachable"),
    });
    expect(String(result.message)).toContain("not a governance denial");
    expect(String(result.message)).not.toContain("MINDGRAPH_GOVERNANCE=off");
  });

  it("does not mistake a refused credential for a server without governance", async () => {
    const fetchImpl = vi.fn(async () => new Response("forbidden", { status: 403 }));

    const result = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      fetchImpl,
    });

    expect(result.allowed).toBe(false);
    expect(result).toMatchObject({
      message: expect.stringContaining("MindGraph refused this credential (HTTP 403)"),
      code: "forbidden",
      retriable: false,
    });
    expect(String((result as { message: string }).message)).not.toContain("MINDGRAPH_GOVERNANCE");
    // Must not have latched: the next call probes again.
    await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(["notify", "redact"])(
    "fails closed on a %s obligation the adapter cannot enforce",
    async (duty) => {
      const fetchImpl = vi.fn(async () =>
        new Response(
          JSON.stringify({
            decision: "conditional",
            obligations: [{ duty }],
            fired_policies: [],
          }),
          { status: 200 }
        )
      );
      const result = await checkMcpGovernance("mindgraph_retrieve", {}, {
        ...config,
        fetchImpl,
      });
      expect(result).toMatchObject({ allowed: false, decision: "conditional" });
      expect(result.message).toContain("cannot safely enforce");
    }
  );
});

function answering(status: number, body: unknown) {
  return vi.fn(async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
  );
}

const PERMIT = { decision: "permit", obligations: [], fired_policies: [] };

function refusedMessage(result: Awaited<ReturnType<typeof checkMcpGovernance>>): string {
  expect(result.allowed).toBe(false);
  return (result as { message: string }).message;
}

describe("governance refusals name the server's cause (MCP-29)", () => {
  beforeEach(resetGovernanceCapability);

  it("asks a desktop sign-in to sign in again after a 401, and an API key for a valid key", async () => {
    const body = { error: "invalid or expired token" };
    const device = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      credential: "device_grant",
      fetchImpl: answering(401, body),
    });
    expect(device).toMatchObject({ code: "needs_sign_in", status: 401, retriable: false });
    expect(refusedMessage(device)).toBe(SIGN_IN_AGAIN_TEXT);
    expect(SIGN_IN_AGAIN_TEXT).toBe(
      "Sign in again: open MindGraph in the app launcher, or run /usr/bin/mindgraph-mcp desktop welcome.",
    );

    const key = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      credential: "api_key",
      fetchImpl: answering(401, { error: "invalid API key" }),
    });
    expect(key).toMatchObject({ code: "invalid_credential" });
    expect(refusedMessage(key)).toContain("MindGraph rejected this API key (HTTP 401: invalid API key)");
  });

  it("names the identity mismatch by credential source", async () => {
    const body = {
      error: "agent_id 'u-1' does not match the authenticated agent",
      code: "agent_identity_mismatch",
    };
    const device = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      credential: "device_grant",
      fetchImpl: answering(403, body),
    });
    expect(refusedMessage(device)).toBe(
      "This MindGraph client sent an agent id this sign-in does not allow. Update MindGraph.",
    );
    expect(device).toMatchObject({ code: "agent_identity_mismatch", status: 403 });

    const key = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      credential: "api_key",
      fetchImpl: answering(403, body),
    });
    expect(refusedMessage(key)).toBe(
      "This API key is bound to a managed agent. Use an unbound key, or set MINDGRAPH_AGENT_ID to the bound agent's id.",
    );
  });

  it("says which permission a read-only credential lacks", async () => {
    const result = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      fetchImpl: answering(403, { error: "API key lacks required 'write' scope" }),
    });
    expect(result).toMatchObject({ code: "missing_scope", scope: "write", retriable: false });
    expect(refusedMessage(result)).toBe(
      "This credential lacks the 'write' permission (a read-only key cannot run tools).",
    );
  });

  it("reports a malformed policy, and a suspended agent, from invalid_governance_check", async () => {
    const policy = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      fetchImpl: answering(400, {
        error: "validation error: policy rules_v2 could not be read",
        code: "invalid_governance_check",
      }),
    });
    expect(policy).toMatchObject({ code: "invalid_governance_check", retriable: false });
    expect(refusedMessage(policy)).toMatch(
      /^A policy in this organization is malformed, so tool calls cannot be checked\. Ask an admin\./,
    );

    const suspended = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      fetchImpl: answering(400, {
        error: "validation error: governance agent is suspended or tombstoned",
        code: "invalid_governance_check",
      }),
    });
    expect(suspended).toMatchObject({ code: "agent_suspended" });
    expect(refusedMessage(suspended)).not.toContain("malformed");
  });

  it("never fails open on a malformed policy whose message mentions an unknown action", async () => {
    const fetchImpl = answering(400, {
      error: "validation error: rule 2 names an unknown action",
      code: "invalid_governance_check",
    });
    const first = await checkMcpGovernance("mindgraph_capture", {}, { ...config, fetchImpl });
    expect(first.allowed).toBe(false);
    const second = await checkMcpGovernance("mindgraph_capture", {}, { ...config, fetchImpl });
    expect(second.allowed).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not retry a monthly quota 429 and says what the allowance is", async () => {
    const fetchImpl = answering(429, { error: "monthly API call limit exceeded", plan: "free", limit: 10000 });
    const result = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      fetchImpl,
      retryDelaysMs: [0, 0],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ code: "quota_exceeded", plan: "free", limit: 10000, retriable: false });
    expect(refusedMessage(result)).toBe(
      "This organization has used its free allowance of 10000 API calls this month. Nothing was saved. MindGraph works again when the allowance resets or the plan changes.",
    );
  });

  it("names a node limit as a node limit, not as an API-call allowance", async () => {
    const fetchImpl = answering(429, { error: "node limit exceeded", plan: "free", limit: 5000 });
    const result = await checkMcpGovernance("mindgraph_capture", {}, {
      ...config,
      fetchImpl,
      retryDelaysMs: [0, 0],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ code: "node_limit_exceeded", retriable: false });
    expect(refusedMessage(result)).toContain("limit of 5000 nodes");
    expect(refusedMessage(result)).not.toContain("API calls");
  });

  it("still retries a 429 that names no plan limit", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "slow down" }), { status: 429 }))
      .mockResolvedValue(new Response(JSON.stringify(PERMIT), { status: 200 }));
    const result = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      fetchImpl,
      retryDelaysMs: [0, 0],
    });
    expect(result).toEqual({ allowed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("never suggests turning governance off after a 401 or 403", async () => {
    const answers: Array<[number, unknown]> = [
      [401, { error: "invalid or expired token" }],
      [401, "unauthorized"],
      [403, { error: "agent_id 'x' does not match the authenticated agent", code: "agent_identity_mismatch" }],
      [403, { error: "API key lacks required 'write' scope" }],
      [403, { error: "x-mindgraph-org does not match the token's organization" }],
      [403, "forbidden"],
    ];
    for (const credential of ["device_grant", "api_key", "hosted", "none"] as const) {
      for (const [status, body] of answers) {
        resetGovernanceCapability();
        const result = await checkMcpGovernance("mindgraph_retrieve", {}, {
          ...config,
          credential,
          fetchImpl: answering(status, body),
        });
        const message = refusedMessage(result);
        expect(message, `${credential} ${status} ${JSON.stringify(body)}`).not.toMatch(/MINDGRAPH_GOVERNANCE/);
        expect(message).not.toMatch(/ungoverned/);
      }
    }
  });
});

describe("the unsupported latch (MCP-29)", () => {
  beforeEach(resetGovernanceCapability);

  it("treats a 404 with a MindGraph error body as an answer, not as a server without governance", async () => {
    const fetchImpl = answering(404, { error: "node not found" });
    const result = await checkMcpGovernance("mindgraph_retrieve", { uid: "n-1" }, { ...config, fetchImpl });
    expect(result.allowed).toBe(false);
    expect(refusedMessage(result)).toContain("HTTP 404: node not found");
    // Not latched: the next call is checked again, and refused again.
    expect((await checkMcpGovernance("mindgraph_retrieve", { uid: "n-1" }, { ...config, fetchImpl })).allowed)
      .toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    resetGovernanceCapability();
    const coded = answering(404, { error: "No Space with this ID is visible", code: "scope_not_found" });
    expect((await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl: coded })).allowed).toBe(false);
  });

  it.each([
    ["an empty body", 404, ""],
    ["a proxy page", 404, "<html>Not Found</html>"],
    ["a JSON body that is not a MindGraph error", 405, JSON.stringify({ message: "Method Not Allowed" })],
  ])("still latches on a 404 or 405 with %s", async (_label, status, body) => {
    const fetchImpl = answering(status, body);
    expect(await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl })).toEqual({ allowed: true });
    expect(await checkMcpGovernance("mindgraph_capture", {}, { ...config, fetchImpl })).toEqual({ allowed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("still latches on an older server's coded unknown-action 400", async () => {
    const fetchImpl = answering(400, { error: "unknown governance action: check", code: "unknown_action" });
    expect(await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl })).toEqual({ allowed: true });
  });
});

describe("the governance budget (MCP-31)", () => {
  beforeEach(resetGovernanceCapability);

  it("is 20 s across every attempt, and the signal reaches the request", async () => {
    expect(GOVERNANCE_BUDGET_MS).toBe(20_000);
    const fetchImpl = answering(200, PERMIT);
    await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl });
    const init = (fetchImpl.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("gives up on a stalled server within the budget, even if the request ignores the signal", async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));
    const started = Date.now();
    const result = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      budgetMs: 200,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ allowed: false, code: "unreachable", retriable: true });
    expect(refusedMessage(result)).toContain("no answer within 0.2 s");
    expect(refusedMessage(result)).toContain("not a governance denial");
  });

  it("stops retrying when the budget runs out between attempts", async () => {
    const fetchImpl = answering(503, "upstream");
    const started = Date.now();
    const result = await checkMcpGovernance("mindgraph_retrieve", {}, {
      ...config,
      fetchImpl,
      retryDelaysMs: [5_000, 5_000],
      budgetMs: 150,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ allowed: false, code: "unreachable" });
  });
});

describe("the permit cache (MCP-24)", () => {
  beforeEach(resetGovernanceCapability);
  afterEach(() => vi.useRealTimers());

  it("reuses a permit for the same question and asks again after about a minute", async () => {
    expect(PERMIT_TTL_MS).toBe(60_000);
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetchImpl = answering(200, PERMIT);
    const args = { action: "context", mode: "brief" };
    expect(await checkMcpGovernance("mindgraph_memory", args, { ...config, fetchImpl })).toEqual({ allowed: true });
    expect(await checkMcpGovernance("mindgraph_memory", args, { ...config, fetchImpl })).toEqual({ allowed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + PERMIT_TTL_MS - 1_000);
    await checkMcpGovernance("mindgraph_memory", args, { ...config, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 2_000);
    await checkMcpGovernance("mindgraph_memory", args, { ...config, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keys a permit by credential, tool, action and target", async () => {
    const fetchImpl = answering(200, PERMIT);
    const check = (tool: string, args: Record<string, unknown>, apiKey = config.apiKey) =>
      checkMcpGovernance(tool, args, { ...config, apiKey, fetchImpl });
    await check("mindgraph_plan", { action: "get_plan", plan_uid: "plan-1" });
    await check("mindgraph_plan", { action: "get_plan", plan_uid: "plan-1" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await check("mindgraph_plan", { action: "get_plan", plan_uid: "plan-2" });
    await check("mindgraph_plan", { action: "resume_work", plan_uid: "plan-1" });
    await check("mindgraph_retrieve", { action: "get_plan", plan_uid: "plan-1" });
    await check("mindgraph_plan", { action: "get_plan", plan_uid: "plan-1" }, "mg_live_other");
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it("never caches a deny, an approval request or a permit that carries a duty", async () => {
    for (const decision of [
      { decision: "deny", obligations: [], fired_policies: [{ name: "No writes" }] },
      { decision: "conditional", approval_uid: "a-1", obligations: [{ duty: "require_approval" }], fired_policies: [] },
      { decision: "permit", obligations: [{ duty: "log" }], fired_policies: [] },
    ]) {
      resetGovernanceCapability();
      const fetchImpl = answering(200, decision);
      const first = await checkMcpGovernance("mindgraph_capture", {}, { ...config, fetchImpl });
      await checkMcpGovernance("mindgraph_capture", {}, { ...config, fetchImpl });
      expect(fetchImpl, decision.decision).toHaveBeenCalledTimes(2);
      expect(first.allowed).toBe(decision.decision === "permit");
    }
  });

  it("asks again after a refusal: an error answer is not a permit", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "invalid or expired token" }), { status: 401 }))
      .mockResolvedValue(new Response(JSON.stringify(PERMIT), { status: 200 }));
    expect((await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl })).allowed).toBe(false);
    expect(await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl })).toEqual({ allowed: true });
    expect(await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl })).toEqual({ allowed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps permits in the latch it is given, so hosted orgs never share them", async () => {
    const fetchImpl = answering(200, PERMIT);
    const orgA = createGovernanceLatch();
    const orgB = createGovernanceLatch();
    await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl, latch: orgA });
    await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl, latch: orgA });
    await checkMcpGovernance("mindgraph_retrieve", {}, { ...config, fetchImpl, latch: orgB });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(orgA.permits?.size).toBe(1);
    // The cache holds hashes only, never the credential.
    expect([...orgA.permits!.keys()].join(" ")).not.toContain(config.apiKey);
  });
});
