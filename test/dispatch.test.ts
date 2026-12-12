import { describe, it, expect, vi, beforeEach } from "vitest";
import type { MindGraph } from "mindgraph";
import { defaultWriteIdempotencyKey, handleTool, TOOLS } from "../src/tools.js";

/** The action enum a tool advertises to the model. */
function actionEnum(name: string): string[] {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`tool not found: ${name}`);
  const enumVals = (
    tool.inputSchema as { properties?: { action?: { enum?: unknown[] } } }
  ).properties?.action?.enum;
  if (!Array.isArray(enumVals)) throw new Error(`${name} has no action enum`);
  return enumVals as string[];
}

// ─────────────────────────────────────────────────────────────────────────
// Core dispatch test: mock the underlying `mindgraph` TS client and assert
// `handleTool` routes each tool/action to the correct client method with
// correctly-mapped arguments. This is the central untested logic of the MCP
// server (R5: first tests for this repo).
//
// NOTE: tests assert WIRE-LEVEL behavior (which method, which args) — they do
// NOT change dispatch source. If a mapping looks wrong, it is reported, not
// patched (source_behavior_changed must stay false).
// ─────────────────────────────────────────────────────────────────────────

/**
 * Build a MindGraph mock where every method records its args and returns a
 * sentinel. Vitest mock fns let us assert which one was called.
 */
function makeClient() {
  const methods = [
    "capture",
    "journal",
    "distill",
    "structure",
    "entity",
    "findOrCreatePerson",
    "findOrCreateOrganization",
    "findOrCreateNation",
    "findOrCreateEvent",
    "findOrCreatePlace",
    "findOrCreateConcept",
    "argue",
    "inquire",
    "commit",
    "openDecision",
    "addOption",
    "deliberate",
    "resolveDecision",
    "getOpenDecisions",
    "plan",
    "execution",
    "governance",
    "procedure",
    "risk",
    "retrieveContext",
    "retrieve",
    "traverse",
    "getGoals",
    "getOpenQuestions",
    "getWeakClaims",
    "getPendingApprovals",
    "getContradictions",
    "getNodes",
    "ingestChunk",
    "ingestDocument",
    "ingestSession",
    "getJob",
    "listJobs",
    "signals",
    "runSynthesis",
    "listOntologySchemas",
    "getOntologySchema",
    "queryOntology",
    "searchDomainObjects",
    "listDomainObjects",
    "getDomainObject",
    "getDomainObjectContext",
    "listOntologyProposals",
    "getOntologyProposal",
    "approveOntologyProposal",
    "rejectOntologyProposal",
    "linkDomainObjects",
    "extractOntology",
    "series",
    "remember",
    "forget",
    "restore",
    "evolve",
  ] as const;

  const client = {} as Record<string, ReturnType<typeof vi.fn>>;
  for (const m of methods) {
    client[m] = vi.fn(async (...args: unknown[]) => ({ called: m, args }));
  }
  return client as unknown as MindGraph & Record<string, ReturnType<typeof vi.fn>>;
}

let client: ReturnType<typeof makeClient>;
beforeEach(() => {
  client = makeClient();
});

describe("mindgraph_memory dispatch", () => {
  it("routes through the consolidated dispatcher with runtime identity", async () => {
    const result = await handleTool(
      client,
      "mindgraph_memory",
      { action: "status", agent_id: "agent-1" },
      { serverVersion: "0.test", harness: "codex", orgId: "org-1" },
    );
    expect(result.structuredContent).toMatchObject({
      action: "status",
      profile: "M0",
      scope: { org_id: "org-1", agent_id: "agent-1" },
      integration: { harness: "codex" },
    });
  });
});

// Helper: parse the ok() text payload back to JSON.
function payload(result: { content: Array<{ text: string }>; isError?: boolean }) {
  return JSON.parse(result.content[0].text);
}

it("derives stable retry keys only from harness-bound sessions", () => {
  const args = {
    action: "observation",
    label: "A",
    invocation_context: {
      harnessSessionId: "session-1",
      harnessTurnId: "turn-2",
      cwd: "/first/path",
    },
  };
  const first = defaultWriteIdempotencyKey("mindgraph_capture", args);
  const second = defaultWriteIdempotencyKey("mindgraph_capture", {
    ...args,
    invocation_context: { ...args.invocation_context, cwd: "/other/path" },
  });
  expect(first).toBe(second);
  expect(defaultWriteIdempotencyKey("mindgraph_capture", {
    action: "observation",
    label: "A",
  })).toBeUndefined();
});

describe("mindgraph_remember dispatch", () => {
  it("remember -> client.remember(text, options) with custom_id as the upsert key", async () => {
    await handleTool(client, "mindgraph_remember", {
      action: "remember",
      text: "User prefers dark mode",
      custom_id: "pref:theme",
      agent_id: "mcp",
      invocation_context: { harness: "claude-code" },
    });
    expect(client.remember).toHaveBeenCalledTimes(1);
    expect(client.remember.mock.calls[0]).toEqual([
      "User prefers dark mode",
      { custom_id: "pref:theme", agent_id: "mcp" },
    ]);
  });

  it("remember never injects an idempotency_key (custom_id is the contract)", async () => {
    await handleTool(client, "mindgraph_remember", {
      action: "remember",
      text: "Deploy target is mg-prod",
    });
    const [, options] = client.remember.mock.calls[0];
    expect(options).not.toHaveProperty("idempotency_key");
    expect(options).not.toHaveProperty("invocation_context");
  });

  it.each([true, false])("preserves explicit async_embed=%s", async (async_embed) => {
    await handleTool(client, "mindgraph_remember", { action: "remember", text: "note", async_embed });
    expect(client.remember.mock.calls[0]).toEqual(["note", { async_embed }]);
  });

  it("rejects a string in place of the embedding switch before writing", async () => {
    const result = await handleTool(client, "mindgraph_remember", { action: "remember", text: "note", async_embed: "false" });
    expect(result.isError).toBe(true);
    expect(client.remember).not.toHaveBeenCalled();
  });

  it("remember rejects empty text without calling the client", async () => {
    const r = await handleTool(client, "mindgraph_remember", { action: "remember", text: "  " });
    expect(r.isError).toBe(true);
    expect(client.remember).not.toHaveBeenCalled();
  });

  it("forget by custom_id with dry_run -> client.forget({custom_id}, {dry_run})", async () => {
    await handleTool(client, "mindgraph_remember", {
      action: "forget",
      custom_id: "pref:theme",
      dry_run: true,
      agent_id: "mcp",
    });
    expect(client.forget.mock.calls[0]).toEqual([
      { custom_id: "pref:theme" },
      { agent_id: "mcp", dry_run: true },
    ]);
  });

  it("forget without confirm previews and removes nothing", async () => {
    client.forget.mockResolvedValueOnce({ dry_run: true, edge_uids: ["e1"] });
    const r = await handleTool(client, "mindgraph_remember", {
      action: "forget",
      custom_id: "pref:theme",
      reason: "stale",
    });
    expect(client.forget).toHaveBeenCalledTimes(1);
    expect(client.forget.mock.calls[0]).toEqual([
      { custom_id: "pref:theme" },
      { reason: "stale", dry_run: true },
    ]);
    expect(r.isError).toBeFalsy();
    const body = JSON.parse(r.content[0].text);
    expect(body.confirmation_required).toBe(true);
    expect(body.removed).toBe(false);
    expect(body.preview).toEqual({ dry_run: true, edge_uids: ["e1"] });
    expect(body.message).toMatch(/confirm: true/);
  });

  it("an explicit dry_run stays a preview even with confirm", async () => {
    await handleTool(client, "mindgraph_remember", {
      action: "forget",
      uid: "n1",
      dry_run: true,
      confirm: true,
    });
    expect(client.forget).toHaveBeenCalledTimes(1);
    expect(client.forget.mock.calls[0][1]).toEqual({ dry_run: true });
  });

  it("forget with confirm removes; uid takes precedence over custom_id", async () => {
    await handleTool(client, "mindgraph_remember", {
      action: "forget",
      uid: "n1",
      custom_id: "pref:theme",
      cascade: false,
      reason: "stale",
      confirm: true,
    });
    expect(client.forget.mock.calls[0]).toEqual([
      { uid: "n1" },
      { cascade: false, reason: "stale" },
    ]);
  });

  it("forget without a target is an error", async () => {
    const r = await handleTool(client, "mindgraph_remember", { action: "forget" });
    expect(r.isError).toBe(true);
    expect(client.forget).not.toHaveBeenCalled();
  });

  it("a confirmed forget says how to undo it", async () => {
    client.forget.mockResolvedValueOnce({ uid: "n1", action: "forgotten", edge_uids: ["e1"] });
    const r = await handleTool(client, "mindgraph_remember", { action: "forget", uid: "n1", confirm: true });
    const body = JSON.parse(r.content[0].text);
    expect(body.edge_uids).toEqual(["e1"]);
    expect(body.undo_hint).toMatch(/restore/);
  });

  it("restore brings back the node, then each distinct edge", async () => {
    client.restore.mockResolvedValueOnce({ uid: "n1", tombstone_at: null });
    const r = await handleTool(client, "mindgraph_remember", {
      action: "restore",
      uid: " n1 ",
      edge_uids: ["e1", "e2", "e1", ""],
      agent_id: "mcp",
    });
    expect(client.restore.mock.calls).toEqual([["n1", "mcp"]]);
    expect(client.evolve.mock.calls).toEqual([
      [{ action: "restore_edge", uid: "e1", agent_id: "mcp" }],
      [{ action: "restore_edge", uid: "e2", agent_id: "mcp" }],
    ]);
    const body = JSON.parse(r.content[0].text);
    expect(body).toMatchObject({ action: "restored", uid: "n1", edges_restored: 2 });
    expect(body.edges_failed).toBeUndefined();
  });

  it("restore reports an edge that fails and still restores the others", async () => {
    client.evolve.mockRejectedValueOnce(new Error("edge not found"));
    const r = await handleTool(client, "mindgraph_remember", {
      action: "restore",
      uid: "n1",
      edge_uids: ["gone", "e2"],
    });
    expect(r.isError).toBeFalsy();
    const body = JSON.parse(r.content[0].text);
    expect(body.edges_restored).toBe(1);
    expect(body.edges_failed).toEqual([{ uid: "gone", error: "edge not found" }]);
  });

  it("restore needs a uid and a well-formed edge list", async () => {
    expect((await handleTool(client, "mindgraph_remember", { action: "restore" })).isError).toBe(true);
    expect(
      (await handleTool(client, "mindgraph_remember", { action: "restore", uid: "n1", edge_uids: "e1" })).isError,
    ).toBe(true);
    expect(client.restore).not.toHaveBeenCalled();
  });

  it("advertises exactly the three actions", () => {
    expect(actionEnum("mindgraph_remember")).toEqual(["remember", "forget", "restore"]);
  });
});

describe("mindgraph_capture dispatch", () => {
  it("entity/person -> entity create with subtype and resolution fields", async () => {
    await handleTool(client, "mindgraph_capture", {
      action: "entity",
      entity_type: "person",
      label: "Henry Kissinger",
      summary: "Diplomat",
      agent_id: "mcp",
    });
    expect(client.entity).toHaveBeenCalledTimes(1);
    expect(client.entity.mock.calls[0][0]).toMatchObject({
      action: "create",
      label: "Henry Kissinger",
      props: { entity_type: "person", description: "Diplomat" },
      agent_id: "mcp",
    });
  });

  it("entity with no entity_type defaults to concept", async () => {
    await handleTool(client, "mindgraph_capture", {
      action: "entity",
      label: "Entropy",
    });
    expect(client.entity).toHaveBeenCalledTimes(1);
    expect(client.entity.mock.calls[0][0]).toMatchObject({
      action: "create",
      label: "Entropy",
      props: { entity_type: "concept" },
    });
  });

  it("each entity_type is carried to the common entity resolver", async () => {
    const cases = ["organization", "nation", "event", "place", "concept"];
    for (const entity_type of cases) {
      const c = makeClient();
      await handleTool(c, "mindgraph_capture", {
        action: "entity",
        entity_type,
        label: "X",
      });
      expect(c.entity).toHaveBeenCalledTimes(1);
      expect(c.entity.mock.calls[0][0]).toMatchObject({
        action: "create",
        props: { entity_type },
      });
    }
  });

  it("journal -> journal(label, {content, mood, tags}, {agent_id})", async () => {
    await handleTool(client, "mindgraph_capture", {
      action: "journal",
      label: "Note",
      content: "felt good",
      mood: "happy",
      tags: ["a", "b"],
      agent_id: "mcp",
    });
    expect(client.journal).toHaveBeenCalledTimes(1);
    const [label, props, opts] = client.journal.mock.calls[0];
    expect(label).toBe("Note");
    expect(props).toEqual({ content: "felt good", mood: "happy", tags: ["a", "b"] });
    expect(opts).toEqual({ agent_id: "mcp" });
  });

  it("journal without content returns an error and calls nothing", async () => {
    const r = await handleTool(client, "mindgraph_capture", {
      action: "journal",
      label: "Note",
    });
    expect(r.isError).toBe(true);
    expect(client.journal).not.toHaveBeenCalled();
  });

  it("lesson -> distill() with the monolithic Lesson contract", async () => {
    await handleTool(client, "mindgraph_capture", {
      action: "lesson",
      label: "Retry the parser after normalizing input",
      summary: "Normalization fixed the failing parse.",
      session_uid: "session-1",
      summarizes_uids: ["execution-1", "task-1"],
      confidence: 0.9,
      agent_id: "mcp",
    });
    expect(client.distill).toHaveBeenCalledTimes(1);
    expect(client.distill.mock.calls[0][0]).toEqual({
      label: "Retry the parser after normalizing input",
      output_type: "lesson",
      summary: "Normalization fixed the failing parse.",
      confidence: 0.9,
      salience: undefined,
      session_uid: "session-1",
      summarizes_uids: ["execution-1", "task-1"],
      props: undefined,
      agent_id: "mcp",
    });
    expect(client.distill.mock.calls[0][0]).not.toHaveProperty("action");
  });

  it("skill -> distill() with caller-authored props and provenance", async () => {
    await handleTool(client, "mindgraph_capture", {
      action: "skill",
      label: "Capture parser recovery",
      summary: "Reusable parser recovery procedure",
      name: "parser-recovery",
      description: "Recover a parser after malformed input.",
      content: "# Parser recovery\n\nNormalize input, then retry.",
      license: "MIT",
      session_uid: "session-1",
      summarizes_uids: ["project-1"],
      agent_id: "mcp",
    });

    expect(client.distill).toHaveBeenCalledTimes(1);
    expect(client.distill.mock.calls[0][0]).toEqual({
      label: "Capture parser recovery",
      output_type: "skill",
      summary: "Reusable parser recovery procedure",
      confidence: undefined,
      salience: undefined,
      session_uid: "session-1",
      work_uid: undefined,
      execution_uid: undefined,
      idempotency_key: undefined,
      supersedes_uid: undefined,
      summarizes_uids: ["project-1"],
      props: {
        name: "parser-recovery",
        description: "Recover a parser after malformed input.",
        content: "# Parser recovery\n\nNormalize input, then retry.",
        license: "MIT",
      },
      agent_id: "mcp",
    });
  });

  it("skill without provenance is rejected before distill()", async () => {
    const r = await handleTool(client, "mindgraph_capture", {
      action: "skill",
      label: "Capture parser recovery",
      name: "parser-recovery",
      description: "Recover a parser after malformed input.",
      content: "# Parser recovery",
    });

    expect(r.isError).toBe(true);
    expect(payload(r).error).toContain("at least one of session_uid");
    expect(client.distill).not.toHaveBeenCalled();
  });

  it("observation -> capture({action:'observation', ...})", async () => {
    await handleTool(client, "mindgraph_capture", {
      action: "observation",
      label: "Sky is blue",
      confidence: 0.9,
    });
    expect(client.capture).toHaveBeenCalledTimes(1);
    expect(client.capture.mock.calls[0][0]).toMatchObject({
      action: "observation",
      label: "Sky is blue",
      confidence: 0.9,
    });
  });

  it("concept capture -> entity create with concept subtype", async () => {
    await handleTool(client, "mindgraph_capture", {
      action: "concept",
      label: "Justice",
    });
    expect(client.entity).toHaveBeenCalledTimes(1);
    expect(client.entity.mock.calls[0][0]).toMatchObject({
      action: "create",
      label: "Justice",
      props: { entity_type: "concept" },
    });
  });
});

describe("mindgraph_reason dispatch", () => {
  it("claim -> argue() with structured claim + evidence ARRAY (no action field)", async () => {
    await handleTool(client, "mindgraph_reason", {
      action: "claim",
      claim: { label: "X causes Y", confidence: 0.8 },
      evidence: [{ label: "study A" }, { label: "study B" }],
      warrant: { label: "because" },
      argument: { label: "top" },
      agent_id: "mcp",
    });
    expect(client.argue).toHaveBeenCalledTimes(1);
    expect(client.inquire).not.toHaveBeenCalled();
    const req = client.argue.mock.calls[0][0];
    expect(req).not.toHaveProperty("action"); // monolithic /epistemic/argument
    expect(req.claim).toEqual({ label: "X causes Y", confidence: 0.8 });
    expect(Array.isArray(req.evidence)).toBe(true);
    expect(req.evidence).toHaveLength(2);
  });

  it("claim falls back to top-level label when claim object omitted", async () => {
    await handleTool(client, "mindgraph_reason", {
      action: "claim",
      label: "Implicit claim",
      confidence: 0.6,
    });
    expect(client.argue).toHaveBeenCalledTimes(1);
    expect(client.argue.mock.calls[0][0].claim).toEqual({ label: "Implicit claim", confidence: 0.6 });
  });

  it("non-claim actions -> inquire({action, label, ...}) with action passed through", async () => {
    for (const action of ["open_question", "hypothesis", "theory", "anomaly", "assumption"]) {
      const c = makeClient();
      await handleTool(c, "mindgraph_reason", { action, label: "Q" });
      expect(c.inquire).toHaveBeenCalledTimes(1);
      expect(c.argue).not.toHaveBeenCalled();
      expect(c.inquire.mock.calls[0][0]).toMatchObject({ action, label: "Q" });
    }
  });

  it("inquiry action without a label errors and calls nothing", async () => {
    const r = await handleTool(client, "mindgraph_reason", { action: "hypothesis" });
    expect(r.isError).toBe(true);
    expect(client.inquire).not.toHaveBeenCalled();
  });
});

describe("mindgraph_commit dispatch", () => {
  it("goal/project/milestone -> commit() with action passed through", async () => {
    for (const action of ["goal", "project", "milestone"]) {
      const c = makeClient();
      await handleTool(c, "mindgraph_commit", { action, label: "L", parent_uid: "p1" });
      expect(c.commit).toHaveBeenCalledTimes(1);
      expect(c.commit.mock.calls[0][0]).toMatchObject({ action, label: "L", parent_uid: "p1" });
    }
  });

  it("open_decision -> openDecision(label, {summary, props, agent_id})", async () => {
    await handleTool(client, "mindgraph_commit", {
      action: "open_decision",
      label: "DB choice",
      summary: "pg vs sqlite",
    });
    expect(client.openDecision).toHaveBeenCalledTimes(1);
    expect(client.openDecision.mock.calls[0][0]).toBe("DB choice");
    expect(client.openDecision.mock.calls[0][1]).toMatchObject({ summary: "pg vs sqlite" });
  });

  it("add_option -> addOption(decision_uid, label, opts)", async () => {
    await handleTool(client, "mindgraph_commit", {
      action: "add_option",
      decision_uid: "d1",
      label: "Postgres",
    });
    expect(client.addOption).toHaveBeenCalledTimes(1);
    expect(client.addOption.mock.calls[0][0]).toBe("d1");
    expect(client.addOption.mock.calls[0][1]).toBe("Postgres");
  });

  it("add_constraint -> deliberate({action:'add_constraint', decision_uid})", async () => {
    await handleTool(client, "mindgraph_commit", {
      action: "add_constraint",
      decision_uid: "d1",
      label: "budget",
    });
    expect(client.deliberate).toHaveBeenCalledTimes(1);
    expect(client.deliberate.mock.calls[0][0]).toMatchObject({
      action: "add_constraint",
      decision_uid: "d1",
    });
  });

  it("resolve_decision -> resolveDecision(decision_uid, chosen_option_uid, opts)", async () => {
    await handleTool(client, "mindgraph_commit", {
      action: "resolve_decision",
      decision_uid: "d1",
      chosen_option_uid: "o1",
      informs_uid: ["ctx1"],
      as_of_date: "2026-07-17",
      session_id: "session7",
      retrieval_trace_id: "trace7",
    });
    expect(client.resolveDecision).toHaveBeenCalledTimes(1);
    expect(client.resolveDecision.mock.calls[0][0]).toBe("d1");
    expect(client.resolveDecision.mock.calls[0][1]).toBe("o1");
    expect(client.resolveDecision.mock.calls[0][2]).toMatchObject({
      informs_uid: ["ctx1"],
      as_of_date: "2026-07-17",
      session_id: "session7",
      retrieval_trace_id: "trace7",
    });
  });

  it("get_open_decisions -> getOpenDecisions()", async () => {
    await handleTool(client, "mindgraph_commit", { action: "get_open_decisions" });
    expect(client.getOpenDecisions).toHaveBeenCalledTimes(1);
  });

  it("add_option without decision_uid errors", async () => {
    const r = await handleTool(client, "mindgraph_commit", { action: "add_option", label: "x" });
    expect(r.isError).toBe(true);
    expect(client.addOption).not.toHaveBeenCalled();
  });
});

describe("mindgraph_plan dispatch (agent plan + procedure + risk + governance)", () => {
  it("plan actions forward every server contract field without renaming", async () => {
    const args = {
      label: "L",
      summary: "S",
      confidence: 0.8,
      salience: 0.7,
      goal_uid: "goal-1",
      task_uid: "task-1",
      plan_uid: "plan-1",
      target_uid: "target-1",
      depends_on_uids: ["step-0"],
      related_uids: ["code-1"],
      status: "in_progress",
      props: { order: 1 },
      agent_id: "mcp",
    };
    for (const action of ["create_task", "create_plan", "add_step", "update_status", "get_plan"]) {
      const c = makeClient();
      await handleTool(c, "mindgraph_plan", { action, ...args });
      expect(c.plan).toHaveBeenCalledTimes(1);
      expect(c.plan.mock.calls[0][0]).toEqual({ action, ...args });
    }
  });

  it("start_execution uses plan_uid and forwards inputs/targets", async () => {
    await handleTool(client, "mindgraph_plan", {
      action: "start_execution",
      label: "Attempt 1",
      summary: "Run the focused test",
      plan_uid: "plan-1",
      executor_uid: "agent-node-1",
      affordance_uid: "affordance-1",
      related_uids: ["task-1", "symbol-1"],
      input_snapshot: { command: "npm test" },
      props: { branch: "feature" },
      agent_id: "mcp",
    });
    expect(client.execution).toHaveBeenCalledTimes(1);
    expect(client.execution.mock.calls[0][0]).toMatchObject({
      action: "start",
      plan_uid: "plan-1",
      executor_uid: "agent-node-1",
      affordance_uid: "affordance-1",
      related_uids: ["task-1", "symbol-1"],
      input_snapshot: { command: "npm test" },
    });
    expect(client.execution.mock.calls[0][0]).not.toHaveProperty("task_uid");
  });

  it("complete_execution uses execution_uid and forwards terminal evidence", async () => {
    await handleTool(client, "mindgraph_plan", {
      action: "complete_execution",
      execution_uid: "execution-1",
      produces_node_uid: "lesson-1",
      output_snapshot: { exit_code: 0 },
      side_effects: ["updated src/tools.ts"],
      outcome: "tests passed",
      agent_id: "mcp",
    });
    expect(client.execution.mock.calls[0][0]).toMatchObject({
      action: "complete",
      execution_uid: "execution-1",
      produces_node_uid: "lesson-1",
      output_snapshot: { exit_code: 0 },
      side_effects: ["updated src/tools.ts"],
      outcome: "tests passed",
    });
    expect(client.execution.mock.calls[0][0]).not.toHaveProperty("task_uid");
  });

  it("fail_execution uses execution_uid and forwards error evidence", async () => {
    await handleTool(client, "mindgraph_plan", {
      action: "fail_execution",
      execution_uid: "execution-1",
      output_snapshot: { exit_code: 1 },
      side_effects: ["none"],
      outcome: "failed",
      error: "assertion mismatch",
      agent_id: "mcp",
    });
    expect(client.execution.mock.calls[0][0]).toMatchObject({
      action: "fail",
      execution_uid: "execution-1",
      output_snapshot: { exit_code: 1 },
      side_effects: ["none"],
      outcome: "failed",
      error: "assertion mismatch",
    });
  });

  it("register_agent/get_executions expose the remaining execution reads and writes", async () => {
    await handleTool(client, "mindgraph_plan", {
      action: "register_agent",
      label: "Claude Code",
      props: { model: "claude" },
    });
    expect(client.execution.mock.calls[0][0]).toMatchObject({
      action: "register_agent",
      label: "Claude Code",
    });

    const c2 = makeClient();
    await handleTool(c2, "mindgraph_plan", {
      action: "get_executions",
      filter_plan_uid: "plan-1",
    });
    expect(c2.execution.mock.calls[0][0]).toEqual({
      action: "get_executions",
      filter_plan_uid: "plan-1",
      agent_id: undefined,
    });
  });

  it("get_decisions reads the project's decisions and links each to the dashboard", async () => {
    const c = makeClient() as ReturnType<typeof makeClient> & { request: ReturnType<typeof vi.fn> };
    c.request = vi.fn(async () => ({
      items: [
        { key: "card:a", class: "stopped", headline: "Work stopped", verb: "Review and retry", card_uid: "a" },
        { key: "approval:t", class: "approval", headline: "Allow send_email?", verb: "Allow or deny", approval_id: "t" },
        { key: "health:unassigned", class: "health", headline: "No one is working on this project", verb: "Start work" },
      ],
      counts: { stopped: 1, approval: 1, health: 1, review: 2 },
    }));
    const result = await handleTool(c, "mindgraph_plan", { action: "get_decisions", project_uid: "proj 1" });
    expect(c.request).toHaveBeenCalledWith("GET", "/v1/projects/proj%201/decisions");
    const body = JSON.parse(result.content[0].text);
    expect(body.counts.review).toBe(2);
    expect(body.items.map((i: { open_url: string }) => i.open_url)).toEqual([
      "https://mindgraph.cloud/dashboard/agents?project=proj%201&card=a",
      "https://mindgraph.cloud/dashboard/agents?project=proj%201&approval=t",
      "https://mindgraph.cloud/dashboard/agents?project=proj%201",
    ]);
  });

  it("get_decisions needs a project and never writes", async () => {
    const c = makeClient() as ReturnType<typeof makeClient> & { request: ReturnType<typeof vi.fn> };
    c.request = vi.fn();
    const result = await handleTool(c, "mindgraph_plan", { action: "get_decisions" });
    expect(result.isError).toBe(true);
    expect(c.request).not.toHaveBeenCalled();
  });

  it("governance read -> governance() with canonical action", async () => {
    const c = makeClient();
    await handleTool(c, "mindgraph_plan", { action: "get_pending", label: "L", task_uid: "t1" });
    expect(c.governance).toHaveBeenCalledTimes(1);
    expect(c.governance.mock.calls[0][0]).toMatchObject({ action: "get_pending" });
  });

  // C33 — a model must not be able to author the policy it is judged by, nor
  // raise and then clear its own approval gate. These reach the server only
  // from the dashboard, driven by a person.
  it("does not expose governance writes to the model", async () => {
    const enumVals = new Set(actionEnum("mindgraph_plan"));
    for (const forbidden of ["create_policy", "request_approval", "resolve_approval"]) {
      expect(
        enumVals.has(forbidden),
        `mindgraph_plan must not offer governance write "${forbidden}"`,
      ).toBe(false);
    }
  });

  it("refuses a governance write even if a model invents the action name", async () => {
    // The enum is advisory to the model; dispatch is the actual boundary.
    for (const forbidden of ["create_policy", "request_approval", "resolve_approval"]) {
      const c = makeClient();
      await handleTool(c, "mindgraph_plan", {
        action: forbidden,
        label: "L",
        task_uid: "t1",
        props: { approved: true },
      });
      expect(
        c.governance,
        `dispatch reached governance() for removed action "${forbidden}"`,
      ).not.toHaveBeenCalled();
    }
  });

  it("procedure: add_procedure_step remaps to /action/procedure action 'add_step'", async () => {
    await handleTool(client, "mindgraph_plan", { action: "add_procedure_step", label: "S", target_uid: "f1" });
    expect(client.procedure).toHaveBeenCalledTimes(1);
    expect(client.procedure.mock.calls[0][0]).toMatchObject({ action: "add_step", target_uid: "f1" });
  });

  it("procedure: create_flow/add_affordance/add_control pass through to procedure()", async () => {
    for (const action of ["create_flow", "add_affordance", "add_control"]) {
      const c = makeClient();
      await handleTool(c, "mindgraph_plan", { action, label: "L" });
      expect(c.procedure).toHaveBeenCalledTimes(1);
      expect(c.procedure.mock.calls[0][0]).toMatchObject({ action });
    }
  });

  it("risk: assess_risk -> risk({action:'assess'}); get_assessments -> risk({action:'get_assessments'})", async () => {
    await handleTool(client, "mindgraph_plan", { action: "assess_risk", label: "R", target_uid: "x" });
    expect(client.risk).toHaveBeenCalledTimes(1);
    expect(client.risk.mock.calls[0][0]).toMatchObject({ action: "assess", target_uid: "x" });

    const c2 = makeClient();
    await handleTool(c2, "mindgraph_plan", { action: "get_assessments", target_uid: "x" });
    expect(c2.risk.mock.calls[0][0]).toMatchObject({ action: "get_assessments" });
  });
});

describe("mindgraph_retrieve dispatch", () => {
  it("context -> retrieveContext() leaves chunk_limit to the server without include_chunks", async () => {
    await handleTool(client, "mindgraph_retrieve", { action: "context", query: "Kissinger NATO" });
    expect(client.retrieveContext).toHaveBeenCalledTimes(1);
    const request = client.retrieveContext.mock.calls[0][0];
    expect(request).toMatchObject({
      query: "Kissinger NATO",
      graph_expansion_limit: 3,
      graph_max_depth: 2,
      format: "text",
      max_tokens: 6000,
    });
    expect(request).not.toHaveProperty("chunk_limit");
  });

  it("context forwards known_on and states the bound above the evidence", async () => {
    client.retrieveContext.mockResolvedValueOnce({
      context_text: "## Dated evidence\n- Contract term is 24 months",
      known_on: { date: "2026-05-01", changed_since: 1, expansion: "skipped", pool_short: false },
    });
    const result = await handleTool(client, "mindgraph_retrieve", {
      action: "context",
      query: "contract term",
      known_on: "2026-05-01",
    });
    expect(client.retrieveContext.mock.calls[0][0]).toMatchObject({ known_on: "2026-05-01" });
    const text = result.content[0].text;
    expect(text.startsWith("Recorded-time read: what this graph held by 2026-05-01")).toBe(true);
    expect(text).toContain("1 returned item changed after that date and shows current content");
    expect(text).toContain("Related items were not followed.");
    expect(text).toContain("Contract term is 24 months");
    expect(result.isError).toBeFalsy();
  });

  it("context withholds the answer when the server ignored known_on", async () => {
    // Failure prevented: an older server drops the unknown field and returns
    // today's graph, which the model would read as the past.
    client.retrieveContext.mockResolvedValueOnce({ context_text: "## Dated evidence\n- Today's answer" });
    const result = await handleTool(client, "mindgraph_retrieve", {
      action: "context",
      query: "contract term",
      known_on: "2026-05-01",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("known_on_ignored");
    expect(result.content[0].text).not.toContain("Today's answer");
  });

  it("context without known_on sends none and adds no note", async () => {
    client.retrieveContext.mockResolvedValueOnce({ context_text: "## Dated evidence\n- A" });
    const result = await handleTool(client, "mindgraph_retrieve", { action: "context", query: "q" });
    expect(client.retrieveContext.mock.calls[0][0].known_on).toBeUndefined();
    expect(result.content[0].text.startsWith("## Dated evidence")).toBe(true);
  });

  it("context include_chunks=true sets a nonzero chunk_limit", async () => {
    await handleTool(client, "mindgraph_retrieve", { action: "context", query: "q", include_chunks: true, limit: 3 });
    expect(client.retrieveContext.mock.calls[0][0]).toMatchObject({ chunk_limit: 3 });
  });

  it("context include_chunks=false sends an explicit chunk_limit 0", async () => {
    await handleTool(client, "mindgraph_retrieve", { action: "context", query: "q", include_chunks: false });
    expect(client.retrieveContext.mock.calls[0][0]).toMatchObject({ chunk_limit: 0 });
  });

  // RD2: the HTTP body itself, through the real SDK. An omitted chunk_limit is
  // what lets MINDGRAPH_CONTEXT_SOURCE_DEFAULT apply; an explicit value wins.
  it.each([
    [{}, undefined],
    [{ include_chunks: true }, 5],
    [{ include_chunks: true, limit: 4 }, 4],
    [{ include_chunks: false }, 0],
  ])("context %j sends chunk_limit %s on the wire", async (extra, expected) => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, options: RequestInit) => {
        bodies.push(JSON.parse(String(options.body)));
        return new Response(JSON.stringify({ graph: { nodes: [], edges: [] } }), { status: 200 });
      }),
    );
    try {
      const { MindGraph } = await import("mindgraph");
      const real = new MindGraph({ baseUrl: "https://offline.invalid" });
      await handleTool(real, "mindgraph_retrieve", { action: "context", query: "q", ...extra });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(bodies).toHaveLength(1);
    if (expected === undefined) expect(bodies[0]).not.toHaveProperty("chunk_limit");
    else expect(bodies[0].chunk_limit).toBe(expected);
    expect(bodies[0]).toMatchObject({ format: "text", max_tokens: 6000 });
  });

  it("context forwards explicit graph expansion budgets", async () => {
    await handleTool(client, "mindgraph_retrieve", {
      action: "context",
      query: "q",
      graph_expansion_limit: 8,
      graph_max_depth: 4,
    });
    expect(client.retrieveContext.mock.calls[0][0]).toMatchObject({
      graph_expansion_limit: 8,
      graph_max_depth: 4,
    });
  });

  it("context without query errors and does not call retrieveContext", async () => {
    const r = await handleTool(client, "mindgraph_retrieve", { action: "context" });
    expect(r.isError).toBe(true);
    expect(client.retrieveContext).not.toHaveBeenCalled();
  });

  it("text/semantic/hybrid -> retrieve() with the matching action", async () => {
    for (const action of ["text", "semantic", "hybrid"]) {
      const c = makeClient();
      await handleTool(c, "mindgraph_retrieve", { action, query: "q" });
      expect(c.retrieve).toHaveBeenCalledTimes(1);
      expect(c.retrieve.mock.calls[0][0]).toMatchObject({ action, query: "q" });
    }
  });

  it("structured retrieves route through generic retrieve() and forward limit", async () => {
    // The no-argument SDK conveniences (getGoals etc.) silently dropped the
    // limit/offset the tool schema advertised — five actions ignored them.
    const actions = [
      "active_goals",
      "open_questions",
      "weak_claims",
      "pending_approvals",
      "unresolved_contradictions",
      "stale_derivations",
    ];
    for (const action of actions) {
      const c = makeClient();
      await handleTool(c, "mindgraph_retrieve", { action, limit: 7 });
      expect(c.retrieve, `${action} -> retrieve`).toHaveBeenCalledTimes(1);
      expect(c.retrieve.mock.calls[0][0]).toMatchObject({ action, limit: 7 });
    }
  });

  it("preferences with query passes query+k; layer requires layer; recent passes filters", async () => {
    await handleTool(client, "mindgraph_retrieve", { action: "preferences", query: "hotels", limit: 5 });
    expect(client.retrieve.mock.calls[0][0]).toMatchObject({ action: "preferences", query: "hotels" });

    const c2 = makeClient();
    const rErr = await handleTool(c2, "mindgraph_retrieve", { action: "layer" });
    expect(rErr.isError).toBe(true);
    const c3 = makeClient();
    await handleTool(c3, "mindgraph_retrieve", { action: "layer", layer: "reality" });
    expect(c3.retrieve.mock.calls[0][0]).toMatchObject({ action: "layer", layer: "reality" });
  });

  it("document_index -> getNodes({node_type:'Document'})", async () => {
    await handleTool(client, "mindgraph_retrieve", { action: "document_index" });
    expect(client.getNodes).toHaveBeenCalledTimes(1);
    expect(client.getNodes.mock.calls[0][0]).toMatchObject({ node_type: "Document" });
  });

  it("traversal: neighborhood/path/subgraph route to traverse() with start_uid/end_uid field names", async () => {
    await handleTool(client, "mindgraph_retrieve", {
      action: "neighborhood",
      start_uid: "n1",
      max_nodes: 42,
      exclude_edge_types: ["CONTAINS"],
    });
    expect(client.traverse.mock.calls[0][0]).toMatchObject({
      action: "neighborhood",
      start_uid: "n1",
      max_nodes: 42,
      exclude_edge_types: ["CONTAINS"],
    });

    const c2 = makeClient();
    await handleTool(c2, "mindgraph_retrieve", { action: "path", start_uid: "a", end_uid: "b" });
    const req = c2.traverse.mock.calls[0][0];
    expect(req).toMatchObject({ action: "path", start_uid: "a", end_uid: "b" });
    expect(req).not.toHaveProperty("from_uid");
    expect(req).not.toHaveProperty("to_uid");
    expect(req).not.toHaveProperty("uid");
  });

  it("path without end_uid errors", async () => {
    const r = await handleTool(client, "mindgraph_retrieve", { action: "path", start_uid: "a" });
    expect(r.isError).toBe(true);
    expect(client.traverse).not.toHaveBeenCalled();
  });

  it("neighborhood without start_uid errors", async () => {
    const r = await handleTool(client, "mindgraph_retrieve", { action: "neighborhood" });
    expect(r.isError).toBe(true);
    expect(client.traverse).not.toHaveBeenCalled();
  });
});

describe("mindgraph_series_query dispatch", () => {
  it("delegates read-only actions to the canonical series endpoint", async () => {
    await handleTool(client, "mindgraph_series_query", {
      action: "window",
      series_uid: "s1",
      from: 10,
      to: 20,
      limit: 5,
    });
    expect(client.series).toHaveBeenCalledWith({
      action: "window",
      series_uid: "s1",
      from: 10,
      to: 20,
      limit: 5,
    });
  });

  it("rejects writes and missing action-specific coordinates", async () => {
    const append = await handleTool(client, "mindgraph_series_query", {
      action: "append",
      series_uid: "s1",
      points: [],
    });
    expect(append.isError).toBe(true);
    const aggregate = await handleTool(client, "mindgraph_series_query", {
      action: "aggregate",
      series_uid: "s1",
      from: 0,
      to: 1,
    });
    expect(aggregate.isError).toBe(true);
    expect(client.series).not.toHaveBeenCalled();
  });
});

describe("mindgraph_ingest dispatch", () => {
  it("chunk/document/session route to their ingest methods; require content", async () => {
    const map: Array<[string, string]> = [
      ["chunk", "ingestChunk"],
      ["document", "ingestDocument"],
      ["session", "ingestSession"],
    ];
    for (const [action, method] of map) {
      const c = makeClient();
      await handleTool(c, "mindgraph_ingest", { action, content: "text", title: "T" });
      expect(c[method]).toHaveBeenCalledTimes(1);

      const cErr = makeClient();
      const r = await handleTool(cErr, "mindgraph_ingest", { action });
      expect(r.isError).toBe(true);
      expect(cErr[method]).not.toHaveBeenCalled();
    }
  });

  // C15 — "ontology" was advertised in the layers enum and forwarded raw. The
  // server's cognitive_pass_layers strips it and returns an empty extraction
  // when the list empties, so the document was chunked, embedded, billed and
  // reported successful with nothing extracted. The dashboard already performed
  // this translation; MCP was the only client sending it through unchanged.
  it("strips 'ontology' from layers and drives Layer-7 off ontology_schema_id", async () => {
    const c = makeClient();
    await handleTool(c, "mindgraph_ingest", {
      action: "document",
      content: "text",
      layers: ["reality", "epistemic", "ontology"],
      ontology_schema_id: "schema-a",
    });
    const sent = c.ingestDocument.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.layers).toEqual(["reality", "epistemic"]);
    expect(sent.ontology_schema_id).toBe("schema-a");
    expect(sent.ontology_only).toBeUndefined();
  });

  it("'ontology' alone means domain objects only, not zero extraction", async () => {
    const c = makeClient();
    await handleTool(c, "mindgraph_ingest", {
      action: "document",
      content: "text",
      layers: ["ontology"],
      ontology_schema_id: "schema-a",
    });
    const sent = c.ingestDocument.mock.calls[0][0] as Record<string, unknown>;
    // Omitted rather than [] so the server does not fall back to its
    // per-document-type cognitive defaults.
    expect(sent.layers).toBeUndefined();
    expect(sent.ontology_only).toBe(true);
    expect(sent.ontology_schema_id).toBe("schema-a");
  });

  it("rejects 'ontology' with no schema id instead of silently extracting nothing", async () => {
    for (const action of ["document", "session", "chunk"]) {
      const c = makeClient();
      const r = await handleTool(c, "mindgraph_ingest", {
        action,
        content: "text",
        layers: ["ontology"],
      });
      expect(r.isError).toBe(true);
      expect(c.ingestDocument).not.toHaveBeenCalled();
      expect(c.ingestSession).not.toHaveBeenCalled();
      expect(c.ingestChunk).not.toHaveBeenCalled();
    }
  });

  it("leaves a request that never mentions ontology untouched", async () => {
    const c = makeClient();
    await handleTool(c, "mindgraph_ingest", {
      action: "session",
      content: "text",
      layers: ["reality", "memory"],
    });
    const sent = c.ingestSession.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.layers).toEqual(["reality", "memory"]);
    expect(sent.ontology_only).toBeUndefined();
  });

  it("job_status with job_id -> getJob(id); without -> listJobs()", async () => {
    await handleTool(client, "mindgraph_ingest", { action: "job_status", job_id: "j1" });
    expect(client.getJob).toHaveBeenCalledWith("j1");

    const c2 = makeClient();
    await handleTool(c2, "mindgraph_ingest", { action: "job_status" });
    expect(c2.listJobs).toHaveBeenCalledTimes(1);
  });
});

describe("mindgraph_synthesize dispatch", () => {
  it("signals -> signals(project_uid, {signals,target_types}); requires project_uid", async () => {
    await handleTool(client, "mindgraph_synthesize", { action: "signals", project_uid: "p1", signals: "x" });
    expect(client.signals).toHaveBeenCalledTimes(1);
    expect(client.signals.mock.calls[0][0]).toBe("p1");

    const c2 = makeClient();
    const r = await handleTool(c2, "mindgraph_synthesize", { action: "signals" });
    expect(r.isError).toBe(true);
    expect(c2.signals).not.toHaveBeenCalled();
  });

  it("run -> runSynthesis(project_uid)", async () => {
    await handleTool(client, "mindgraph_synthesize", { action: "run", project_uid: "p1" });
    expect(client.runSynthesis).toHaveBeenCalledWith("p1");
  });

  it("job_status -> getJob(job_id); requires job_id", async () => {
    const r = await handleTool(client, "mindgraph_synthesize", { action: "job_status" });
    expect(r.isError).toBe(true);
    const c2 = makeClient();
    await handleTool(c2, "mindgraph_synthesize", { action: "job_status", job_id: "j1" });
    expect(c2.getJob).toHaveBeenCalledWith("j1");
  });
});

describe("mindgraph_ontology dispatch", () => {
  it("schemas/schema route to schema methods; schema requires schema_id", async () => {
    await handleTool(client, "mindgraph_ontology", { action: "schemas" });
    expect(client.listOntologySchemas).toHaveBeenCalledTimes(1);

    const r = await handleTool(makeClient(), "mindgraph_ontology", { action: "schema" });
    expect(r.isError).toBe(true);

    const c2 = makeClient();
    await handleTool(c2, "mindgraph_ontology", { action: "schema", schema_id: "s1" });
    expect(c2.getOntologySchema).toHaveBeenCalledWith("s1");
  });

  it("query -> queryOntology() with cognitive/source defaults true; requires query+schema_id", async () => {
    await handleTool(client, "mindgraph_ontology", { action: "query", query: "clients in NY", schema_id: "s1" });
    expect(client.queryOntology).toHaveBeenCalledTimes(1);
    expect(client.queryOntology.mock.calls[0][0]).toMatchObject({
      query: "clients in NY",
      schema_id: "s1",
      include_cognitive_context: true,
      include_sources: true,
    });

    const rNoSchema = await handleTool(makeClient(), "mindgraph_ontology", { action: "query", query: "x" });
    expect(rNoSchema.isError).toBe(true);
  });

  it("approve/reject require proposal_id and route to their methods", async () => {
    await handleTool(client, "mindgraph_ontology", { action: "approve", proposal_id: "p1", feedback: "ok" });
    expect(client.approveOntologyProposal).toHaveBeenCalledWith("p1", { feedback: "ok" });

    const c2 = makeClient();
    await handleTool(c2, "mindgraph_ontology", { action: "reject", proposal_id: "p1", reason: "bad" });
    expect(c2.rejectOntologyProposal).toHaveBeenCalledWith("p1", "bad");

    const r = await handleTool(makeClient(), "mindgraph_ontology", { action: "approve" });
    expect(r.isError).toBe(true);
  });

  it("link requires from_uid+to_uid+relation_type", async () => {
    const r = await handleTool(client, "mindgraph_ontology", { action: "link", from_uid: "a" });
    expect(r.isError).toBe(true);
    expect(client.linkDomainObjects).not.toHaveBeenCalled();

    const c2 = makeClient();
    await handleTool(c2, "mindgraph_ontology", {
      action: "link",
      from_uid: "a",
      to_uid: "b",
      relation_type: "WORKS_AT",
    });
    expect(c2.linkDomainObjects.mock.calls[0][0]).toMatchObject({
      from_uid: "a",
      to_uid: "b",
      relation_type: "WORKS_AT",
    });
  });

  it("extract requires schema_id and non-empty source_uids", async () => {
    const r1 = await handleTool(client, "mindgraph_ontology", { action: "extract", schema_id: "s1" });
    expect(r1.isError).toBe(true);
    const c2 = makeClient();
    await handleTool(c2, "mindgraph_ontology", { action: "extract", schema_id: "s1", source_uids: ["u1"] });
    expect(c2.extractOntology.mock.calls[0][0]).toMatchObject({ ontology_schema_id: "s1", source_uids: ["u1"] });
  });
});

describe("unknown tool / unknown action handling", () => {
  it("unknown tool name returns an error result (not a throw)", async () => {
    const r = await handleTool(client, "mindgraph_nonexistent", {});
    expect(r.isError).toBe(true);
    expect(payload(r).error).toMatch(/Unknown tool/i);
  });

  it("unknown action within a known tool returns an error result", async () => {
    const r = await handleTool(client, "mindgraph_capture", { action: "bogus", label: "x" });
    expect(r.isError).toBe(true);
  });

  it("a thrown client error is caught and returned as an isError result", async () => {
    client.retrieve.mockRejectedValueOnce(new Error("boom"));
    const r = await handleTool(client, "mindgraph_retrieve", { action: "active_goals" });
    expect(r.isError).toBe(true);
    expect(payload(r).error).toBe("boom");
  });
});

describe("recursive-Datalog retrieve/traverse dispatch", () => {
  it("reads curation counts as an object and preserves both sides of duplicate pairs", async () => {
    const counts = { contradictions: 1, merge_candidates: 3, stale_derivations: 2 };
    const pairs = [{ edge_uid: "e", node_a_uid: "a", node_b_uid: "b" }];
    client.retrieve.mockResolvedValueOnce(counts).mockResolvedValueOnce(pairs);
    const a = await handleTool(client, "mindgraph_retrieve", { action: "curation_counts", limit: 8 });
    const b = await handleTool(client, "mindgraph_retrieve", { action: "merge_candidates", limit: 4, offset: 2, format: "json" });
    expect(JSON.parse(a.content[0].text)).toEqual(counts);
    expect(JSON.parse(b.content[0].text)).toEqual(pairs);
    expect(client.retrieve.mock.calls).toEqual([
      [{ action: "curation_counts" }], [{ action: "merge_candidates", limit: 4, offset: 2 }],
    ]);
    await handleTool(client, "mindgraph_retrieve", { action: "merge_candidates" });
    expect(client.retrieve.mock.calls[2][0].limit).toBe(20);
  });

  it("keeps duplicate pairs together within the requested text budget", async () => {
    const pairs = Array.from({ length: 10 }, (_, n) => ({
      edge_uid: `edge-${n}`, node_a_uid: `left-${n}`, node_b_uid: `right-${n}`,
      node_a_label: "a".repeat(900), node_b_label: "b".repeat(900),
      node_a_summary: "s".repeat(1200), node_b_summary: "z".repeat(1200),
      node_a_truth_status: "refuted", node_b_truth_status: "verified",
    }));
    client.retrieve.mockResolvedValue(pairs);
    const args = { action: "merge_candidates", max_output_chars: 512 };
    const result = await handleTool(client, "mindgraph_retrieve", args);
    const text = result.content[0].text;
    expect(text.length).toBeLessThanOrEqual(512);
    expect(text).toContain("[edge-0]");
    expect(text).toContain("[left-0] (refuted)");
    expect(text).toContain("[right-0] (verified)");
    expect(text).toContain("item(s) omitted");
    for (const pair of pairs) {
      expect(text.includes(pair.node_a_uid)).toBe(text.includes(pair.node_b_uid));
    }
    const raw = await handleTool(client, "mindgraph_retrieve", { ...args, format: "json" });
    expect(JSON.parse(raw.content[0].text)).toEqual(pairs);
  });

  it("dispatches forage (with date-only as_of normalization), pareto_paths, atms_support, cycles, thematic_highways, and context include_forage", async () => {
    await handleTool(client, "mindgraph_retrieve", {
      action: "forage",
      query: "Zephyr Harbor",
      k: 8,
      as_of: "2026-09-01",
    });
    expect(client.retrieve).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "forage",
        query: "Zephyr Harbor",
        k: 8,
        occurred_before: "2026-09-01~",
      }),
    );

    await handleTool(client, "mindgraph_retrieve", {
      action: "context",
      query: "Zephyr Harbor",
      include_forage: false,
    });
    expect(client.retrieveContext).toHaveBeenCalledWith(
      expect.objectContaining({ query: "Zephyr Harbor", include_forage: false }),
    );

    await handleTool(client, "mindgraph_retrieve", {
      action: "pareto_paths",
      start_uid: "n1",
      end_uid: "n2",
      max_depth: 4,
    });
    expect(client.traverse).toHaveBeenCalledWith(
      expect.objectContaining({ action: "pareto_paths", start_uid: "n1", end_uid: "n2", max_hops: 4 }),
    );

    await handleTool(client, "mindgraph_retrieve", {
      action: "atms_support",
      start_uid: "n1",
      target_uids: ["n2"],
      max_depth: 6,
    });
    expect(client.traverse).toHaveBeenCalledWith(
      expect.objectContaining({ action: "atms_support", start_uid: "n1", target_uids: ["n2"], max_hops: 6 }),
    );

    await handleTool(client, "mindgraph_retrieve", {
      action: "cycles",
      start_uid: "n1",
      edge_types: ["SUPERSEDES"],
      max_depth: 8,
    });
    expect(client.traverse).toHaveBeenCalledWith(
      expect.objectContaining({ action: "cycles", start_uid: "n1", edge_types: ["SUPERSEDES"], max_hops: 8 }),
    );

    await handleTool(client, "mindgraph_retrieve", {
      action: "thematic_highways",
      start_uid: "n1",
      k: 5,
      max_distance: 0.45,
    });
    expect(client.traverse).toHaveBeenCalledWith(
      expect.objectContaining({ action: "thematic_highways", start_uid: "n1", k: 5, max_distance: 0.45 }),
    );
  });
});
