import {
  clampWaitSeconds,
  isDocumentStatusPayload,
  waitForDocumentStatus,
  waitForJob,
  type DocumentStatusPayload,
  type RawDocumentStatusResponse,
  type ReadinessDimension,
  type ToolRuntime,
} from "./job-wait.js";
import { MindGraph, MindGraphError, type RememberOptions } from "mindgraph";
import { createHash } from "node:crypto";
import { toolError } from "./error-detail.js";
import { missingScope, type CredentialSource } from "./governance.js";
import type { Tool } from "@modelcontextprotocol/server";
import {
  CODE_TOOL,
  anchorRepository,
  attachCodeRefsToToolResult,
  handleCodeTool,
  type CodeClient,
} from "./code-tool.js";
import { adapterFor, CodegraphAdapter, NotOptedInRepositoryError } from "./codegraph.js";
import { refusalResult, repositoryFolderNeeded } from "./consent-refusal.js";
import {
  anchorSpaceFor,
  ensureSpaceForAnchor,
  repositoryLabel,
  repositorySpaceResult,
  withRepositorySpace,
} from "./repository-space.js";
import { handleSyncTool, SYNC_TOOL } from "./sync-tool.js";
import { handlePeersTool, PEERS_TOOL } from "./peers-tool.js";
import { proposeSkill } from "./skill-tool.js";
import {
  handleNavigateTool,
  NAVIGATE_TOOL,
  PROCESS_NAVIGATION_TOKENS,
} from "./navigate-tool.js";
import {
  handleMemoryTool,
  MEMORY_TOOL,
  type MemoryRuntimeConfig,
} from "./memory-tool.js";
import {
  renderContext,
  renderJobs,
  renderMergeCandidates,
  renderNodeList,
  renderObjectList,
  renderOntologyAnswer,
  renderSignals,
  renderTraversal,
} from "./render.js";

const RESOLUTION_PROPERTIES = {
  idempotency_key: {
    type: "string",
    description: "Stable retry key; a mismatched replay is rejected",
  },
  reuse_uid: {
    type: "string",
    description: "Reuse this live same-scope node after a duplicate response",
  },
  supersedes_uid: {
    type: "string",
    description: "Create and mark this same-scope node as superseded",
  },
  contradicts_uid: {
    type: "string",
    description: "Create and mark this same-scope node as contradicted",
  },
  confirm_new: {
    type: "boolean",
    description: "Confirm that the new fact is genuinely distinct",
  },
  on_near_duplicate: {
    type: "string",
    enum: ["create"],
    description: "Alias for confirm_new on a near-duplicate response",
  },
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function defaultWriteIdempotencyKey(
  tool: string,
  args: Record<string, unknown>,
): string | undefined {
  if (typeof args.idempotency_key === "string") return args.idempotency_key;
  const context = args.invocation_context as Record<string, unknown> | undefined;
  const sessionId = context?.harnessSessionId;
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  const canonicalArgs = Object.fromEntries(
    Object.entries(args).filter(
      ([key]) => key !== "invocation_context" && key !== "idempotency_key",
    ),
  );
  return createHash("sha256")
    .update(
      stableJson({
        harness_session_id: sessionId,
        harness_turn_id: context?.harnessTurnId ?? null,
        tool,
        action: args.action ?? null,
        args: canonicalArgs,
      }),
    )
    .digest("hex");
}

function resolutionFields(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    [
      "idempotency_key",
      "reuse_uid",
      "supersedes_uid",
      "contradicts_uid",
      "confirm_new",
      "on_near_duplicate",
    ]
      .filter((key) => args[key] !== undefined)
      .map((key) => [key, args[key]]),
  );
}

// ── Tool Definitions ──────────────────────────────────────────────────

export const TOOLS: Tool[] = [
  {
    name: "mindgraph_capture",
    description:
      "Capture knowledge into the graph. Use 'entity' for people/orgs/places/events/nations/concepts (auto-deduplicates — safe to call even if already exists), 'observation' for factual statements, 'source' for documents/URLs, 'snippet' for quotes from a source, and 'concept' for abstract ideas. Use 'journal' for quick personal notes, 'lesson' for a durable learning, and 'skill' for a reusable procedure authored from completed work. Skill capture always creates a candidate requiring admin review; it never publishes. Skill names must be 1-64 lowercase a-z, digits, or hyphens, with no leading/trailing/consecutive hyphens and no 'anthropic' or 'claude'. Provide at least one provenance field and write instructions, not a transcript dump.",
    inputSchema: {
      type: "object" as const,
      properties: {
        action: {
          type: "string",
          enum: [
            "entity",
            "observation",
            "source",
            "snippet",
            "concept",
            "journal",
            "lesson",
            "skill",
          ],
          description: "Type of knowledge to capture",
        },
        label: {
          type: "string",
          description: "Name, title, or brief heading",
        },
        summary: {
          type: "string",
          description: "Description or summary text (for entity/observation/source/snippet/concept)",
        },
        content: {
          type: "string",
          maxLength: 65_536,
          description:
            "Journal body (action=journal) or complete SKILL.md instructions, at most 64 KiB UTF-8 (action=skill)",
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern:
            "^(?!.*(?:anthropic|claude))(?!-)(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$",
          description:
            "Stable skill identifier using lowercase a-z, digits, and hyphens (for action=skill)",
        },
        description: {
          type: "string",
          minLength: 1,
          maxLength: 1_024,
          description:
            "When the skill should be used; XML tags are rejected (for action=skill)",
        },
        license: {
          type: "string",
          description: "Optional skill license (for action=skill)",
        },
        session_uid: {
          type: "string",
          minLength: 1,
          description: "Session UID that produced a lesson or skill",
        },
        work_uid: {
          type: "string",
          description: "Durable Task/work UID this capture is relevant to",
        },
        execution_uid: {
          type: "string",
          description: "Material Execution that produced the lesson",
        },
        ...RESOLUTION_PROPERTIES,
        summarizes_uids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description:
            "Source node UIDs the lesson or skill was learned from",
        },
        entity_type: {
          type: "string",
          enum: ["person", "organization", "place", "event", "nation", "concept"],
          description: "Entity subtype (only for action=entity)",
        },
        source_uid: {
          type: "string",
          description: "Source node UID (for snippets)",
        },
        mood: {
          type: "string",
          description: "Emotional tone or mood tag (for action=journal)",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Categorization tags (for action=journal)",
        },
        confidence: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Confidence score (0-1)",
        },
        salience: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Importance/salience score (0-1)",
        },
        props: {
          type: "object",
          description: "Type-specific properties (e.g. birth_date for person, coordinates for place)",
        },
        code_refs: {
          type: "array",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  repo: { type: "string" },
                  path: { type: "string" },
                  line: { type: "integer", minimum: 1 },
                  symbol: { type: "string" },
                  kind: { type: "string" },
                  language: { type: "string" },
                  signature: { type: "string" },
                },
              },
            ],
          },
          description: "Typed code targets to anchor and attach to the captured node",
        },
        repo: { type: "string", description: "Configured repository id or root" },
        repo_space_uid: {
          type: "string",
          description: "Writable shared repository/Project Space for new code anchors",
        },
        agent_id: {
          type: "string",
          description: "Agent identity",
        },
      },
      required: ["action", "label"],
      allOf: [
        {
          if: {
            properties: { action: { const: "skill" } },
            required: ["action"],
          },
          then: {
            required: ["name", "description", "content"],
            anyOf: [
              { required: ["session_uid"] },
              { required: ["work_uid"] },
              { required: ["execution_uid"] },
              { required: ["summarizes_uids"] },
            ],
          },
        },
      ],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "mindgraph_reason",
    description:
      "Record reasoning, claims, and open questions. Use 'claim' when the user states something as true/false with reasoning — creates interconnected Claim + Evidence + Warrant nodes. Set confidence by evidence: 0.9+ for well-sourced, 0.5-0.8 for plausible, <0.5 for speculation. Use 'open_question' for questions worth tracking, 'hypothesis' for testable predictions, 'theory' for explanatory frameworks, 'anomaly' for things that don't fit, 'assumption' for unstated beliefs. Prefer 'claim' when evidence exists, other actions when it doesn't yet.",
    inputSchema: {
      type: "object" as const,
      properties: {
        ...RESOLUTION_PROPERTIES,
        action: {
          type: "string",
          enum: [
            "claim",
            "question",
            "open_question",
            "hypothesis",
            "theory",
            "paradigm",
            "anomaly",
            "assumption",
          ],
          description: "Type of reasoning to record",
        },
        label: {
          type: "string",
          description: "The claim, question, or hypothesis statement (used for non-claim actions, or as fallback for claim if claim object omitted)",
        },
        summary: {
          type: "string",
          description: "Expanded description or context (for non-claim actions)",
        },
        claim: {
          type: "object",
          properties: {
            label: { type: "string", description: "Claim statement" },
            content: { type: "string", description: "Detailed claim content" },
            confidence: {
              type: "number",
              minimum: 0,
              maximum: 1,
              description: "How likely this claim is true (0-1)",
            },
          },
          required: ["label"],
          description: "The central claim being argued (for action=claim)",
        },
        evidence: {
          type: "array",
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              description: { type: "string" },
            },
            required: ["label"],
          },
          description: "Supporting evidence items (for action=claim)",
        },
        warrant: {
          type: "object",
          properties: {
            label: { type: "string" },
            content: { type: "string" },
          },
          description: "Logical warrant connecting evidence to claim (for action=claim)",
        },
        argument: {
          type: "object",
          properties: {
            label: { type: "string" },
          },
          description: "Top-level argument container (for action=claim)",
        },
        confidence: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Confidence level (for non-claim actions)",
        },
        salience: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Importance score (for non-claim actions)",
        },
        props: {
          type: "object",
          description: "Type-specific properties",
        },
        agent_id: {
          type: "string",
          description: "Agent identity",
        },
      },
      required: ["action"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "mindgraph_commit",
    description:
      "Track goals, projects, milestones, and decisions. Use 'goal' for desired outcomes ('I want to learn Rust'), 'project' for organized efforts, 'milestone' for checkpoints. Link milestones to projects and projects to goals via parent_uid. Use 'open_decision' when facing a choice ('Postgres vs SQLite?'), 'add_option'/'add_constraint' to build out alternatives, 'resolve_decision' to pick one, 'get_open_decisions' to review pending choices.",
    inputSchema: {
      type: "object" as const,
      properties: {
        ...RESOLUTION_PROPERTIES,
        action: {
          type: "string",
          enum: [
            "goal",
            "project",
            "milestone",
            "open_decision",
            "add_option",
            "add_constraint",
            "resolve_decision",
            "get_open_decisions",
          ],
          description: "Commitment or decision action",
        },
        label: {
          type: "string",
          description: "Name of the goal, project, milestone, decision, option, or constraint",
        },
        summary: {
          type: "string",
          description: "Description, success criteria, or rationale",
        },
        parent_uid: {
          type: "string",
          description: "Parent goal/project UID to link under (for goal/project/milestone)",
        },
        decision_uid: {
          type: "string",
          description: "Decision UID (for add_option, add_constraint, resolve_decision)",
        },
        chosen_option_uid: {
          type: "string",
          description: "UID of the chosen option (for resolve_decision)",
        },
        informs_uid: {
          type: "array",
          items: { type: "string" },
          description: "Decision-time context UIDs to link with dated INFORMS edges",
        },
        as_of_date: {
          type: "string",
          description: "ISO 8601 date when the decision context was available",
        },
        session_id: {
          type: "string",
          description: "Session whose retrieval context informed the decision",
        },
        retrieval_trace_id: {
          type: "string",
          description: "Identifier of the decision-time retrieval trace",
        },
        confidence: {
          type: "number",
          minimum: 0,
          maximum: 1,
        },
        salience: {
          type: "number",
          minimum: 0,
          maximum: 1,
        },
        props: {
          type: "object",
          description: "Type-specific properties (e.g. status, priority, deadline, horizon for goals)",
        },
        code_refs: {
          type: "array",
          items: { oneOf: [{ type: "string" }, { type: "object" }] },
          description: "Typed code targets to anchor and attach to the created commitment",
        },
        repo: { type: "string", description: "Configured repository id or root" },
        repo_space_uid: {
          type: "string",
          description: "Writable shared repository/Project Space for new code anchors",
        },
        agent_id: {
          type: "string",
          description: "Agent identity",
        },
      },
      required: ["action"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "mindgraph_plan",
    description:
      "Authoritative durable engineering work and execution evidence. Use create_task/create_plan/add_step for work that must survive sessions; resume_work for the deterministic bounded brief; claim_task + heartbeat for the fenced lease; and start_iteration/checkpoint_iteration/block_task/complete_task/abandon_iteration for idempotent material attempts. Every composite write needs task version, Session, lease epoch, and an idempotency key. Use the harness-native todo list only for local coordination; never maintain the same authoritative Task in both systems.",
    inputSchema: {
      type: "object" as const,
      properties: {
        action: {
          type: "string",
          enum: [
            "create_task",
            "create_plan",
            "add_step",
            "update_status",
            "get_plan",
            "resume_work",
            "claim_task",
            "heartbeat",
            "start_iteration",
            "checkpoint_iteration",
            "block_task",
            "complete_task",
            "abandon_iteration",
            "start_execution",
            "complete_execution",
            "fail_execution",
            "register_agent",
            "get_executions",
            // C33: governance WRITES are deliberately not exposed here.
            // `create_policy` let a model author the rules it is judged by;
            // `request_approval` + `resolve_approval` let it raise and then
            // clear its own gate, which defeats the human-in-the-loop control
            // entirely. Authoring and resolving happen in the dashboard, by a
            // person. `get_pending` stays — reading the queue is safe and is
            // what an agent needs in order to wait correctly.
            "get_pending",
            // Agents workspace W6: what on a project waits for a person (read-only;
            // a person answers in the dashboard, where card changes need sign-in).
            "get_decisions",
            "create_flow",
            "add_procedure_step",
            "add_affordance",
            "add_control",
            "assess_risk",
            "get_assessments",
          ],
          description: "Planning, procedure, or governance action",
        },
        label: {
          type: "string",
          description: "Task, plan, step, flow, policy, or risk label",
        },
        project_uid: {
          type: "string",
          description: "Project UID (for get_decisions)",
        },
        summary: {
          type: "string",
          description: "Description",
        },
        plan_uid: {
          type: "string",
          description: "Plan UID (for create_plan execution link, add_step, get_plan)",
        },
        task_uid: {
          type: "string",
          description: "Task UID (for create_plan and graph-managed work actions)",
        },
        step_uid: {
          type: "string",
          description: "PlanStep UID for an iteration/checkpoint",
        },
        session_uid: {
          type: "string",
          description: "Durable Session UID that owns the task lease",
        },
        goal_uid: {
          type: "string",
          description: "Goal UID targeted by a task or plan",
        },
        target_uid: {
          type: "string",
          description:
            "Task/plan/step UID for update_status, or parent/target node for procedure and risk actions",
        },
        execution_uid: {
          type: "string",
          description: "Execution UID (required for complete_execution/fail_execution)",
        },
        executor_uid: {
          type: "string",
          description: "Agent node UID that executed the work",
        },
        affordance_uid: {
          type: "string",
          description: "Affordance invoked by start_execution",
        },
        produces_node_uid: {
          type: "string",
          description: "Node produced by a completed execution",
        },
        filter_plan_uid: {
          type: "string",
          description: "Restrict get_executions to one plan",
        },
        depends_on_uids: {
          type: "array",
          items: { type: "string" },
          description: "Plan-step UIDs that an added step depends on",
        },
        related_uids: {
          type: "array",
          items: { type: "string" },
          description: "Target node UIDs to link to created work or an execution",
        },
        status: {
          type: "string",
          description: "New status value (for update_status)",
        },
        task_status: {
          type: "string",
          description: "Task status requested by a checkpoint or abandon action",
        },
        step_status: {
          type: "string",
          description: "PlanStep status requested by a checkpoint",
        },
        execution_status: {
          type: "string",
          enum: ["completed", "failed", "abandoned"],
          description: "Terminal Execution status for checkpoint_iteration",
        },
        expected_version: {
          type: "number",
          description: "Current Task node version used as the optimistic fence",
        },
        lease_epoch: {
          type: "number",
          description: "Current monotonic task-lease epoch",
        },
        lease_ttl_secs: {
          type: "number",
          minimum: 1,
          description: "Requested server-time lease lifetime (default 300s)",
        },
        idempotency_key: {
          type: "string",
          description: "Caller-stable key required for every composite work mutation",
        },
        allow_takeover: {
          type: "boolean",
          description: "Governed claim override for a live lease owned by another agent",
        },
        release_lease: {
          type: "boolean",
          description: "Explicitly release or retain the lease after block/abandon/checkpoint",
        },
        override_reason: {
          type: "string",
          description: "Explicit completion reason when no terminal Execution evidence exists",
        },
        scope_uids: {
          type: "array",
          items: { type: "string" },
          description:
            "Required target UIDs for create_task and ordinary target UIDs that bound deterministic resume selection",
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: 1,
          description: "Resume returns one authoritative Task",
        },
        input_snapshot: {
          type: "object",
          description: "Structured inputs captured when an execution starts",
        },
        output_snapshot: {
          type: "object",
          description: "Structured outputs captured when an execution completes or fails",
        },
        outcome: {
          type: "string",
          description: "Execution outcome",
        },
        error: {
          type: "string",
          description: "Execution error detail (for fail_execution)",
        },
        side_effects: {
          type: "array",
          items: { type: "string" },
          description: "Observable side effects of the execution",
        },
        next_action: {
          type: "string",
          description: "Recommended next action retained on terminal Execution evidence",
        },
        checkpoint_summary: {
          type: "string",
          description: "Bounded material-attempt checkpoint summary",
        },
        test_summary: {
          type: "string",
          description: "Test commands/results retained on the Execution",
        },
        produces_node_uids: {
          type: "array",
          items: { type: "string" },
          description: "Nodes produced by checkpoint_iteration",
        },
        confidence: {
          type: "number",
          minimum: 0,
          maximum: 1,
        },
        salience: {
          type: "number",
          minimum: 0,
          maximum: 1,
        },
        props: {
          type: "object",
          description: "Additional properties (e.g. likelihood, impact, mitigation for risks)",
        },
        code_refs: {
          type: "array",
          items: { oneOf: [{ type: "string" }, { type: "object" }] },
          description: "Typed code targets to anchor and attach to created work or execution",
        },
        repo: { type: "string", description: "Configured repository id or root" },
        repo_space_uid: {
          type: "string",
          description: "Writable shared repository/Project Space for new code anchors",
        },
        agent_id: {
          type: "string",
          description: "Agent identity",
        },
      },
      required: ["action"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "mindgraph_retrieve",
    description:
      "Search and explore the knowledge graph. NOT for work state: for 'what was I working on' or resuming work, use mindgraph_plan action resume_work (structural, deterministic) — this tool is semantic/keyword recall over ALL knowledge. Use 'context' (default) for direct keyword retrieval with optional graph expansion — returns graph nodes (labels, summaries, types, confidence), plus source text when the server includes it by default; include_chunks=true forces source text, false excludes it. Pass 1-3 discriminating keywords, not sentences. GOOD: 'Kissinger NATO'. BAD: 'What is Kissinger\\'s view on NATO?'. Use 'document_index' to list all ingested documents (titles, dates, UIDs) for orientation. Use 'semantic' when keywords return nothing — conceptual/fuzzy queries. Use 'hybrid' for keyword + semantic. Use 'text' for fast keyword-only. Use 'neighborhood'/'chain'/'path'/'subgraph' for graph traversal (to explore step by step from chosen items, mindgraph_navigate is usually better) — traversal steps carry the cheapest witness path_cost (lower = stronger connection; sum of -ln(edge weight)), path_confidence, and witness depth. Use 'preferences' for advice or recommendation requests ('suggest a hotel', 'what should I read?') — it returns the user's stated/learned preferences relevant to the query (pass the topic as 'query'), so your answer reflects what they actually like instead of being generic. Use 'forage' to find evidence across topics. Use 'curation_counts' for inbox totals or 'merge_candidates' for possible duplicates (20 pairs by default). These reads never resolve duplicates. Use structured actions only when the user explicitly asks.",
    inputSchema: {
      type: "object" as const,
      properties: {
        action: {
          type: "string",
          enum: [
            "text",
            "context",
            "semantic",
            "hybrid",
            "forage",
            "active_goals",
            "open_questions",
            "weak_claims",
            "pending_approvals",
            "unresolved_contradictions",
            "stale_derivations",
            "merge_candidates",
            "curation_counts",
            "preferences",
            "layer",
            "recent",
            "chain",
            "neighborhood",
            "path",
            "subgraph",
            "top_k_paths",
            "epistemic_support",
            "pareto_paths",
            "atms_support",
            "cycles",
            "thematic_highways",
            "document_index",
          ],
          description: "Retrieval or traversal strategy",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description:
            "Output format (default 'text'): a compact rendered context block — labels, uids, summaries, status tags, relationships. Pass 'json' for the raw server response (full props, source-chunk offsets, retrieval metadata).",
        },
        max_output_chars: {
          type: "integer",
          minimum: 512,
          maximum: 24_000,
          description:
            "Hard character budget for rendered text output (512-24000; default 24000). Normal per-field clipping still applies. Whole evidence items are then kept or omitted rather than cut to satisfy this budget; the final marker reports omissions. Ignored when format='json'.",
        },
        query: {
          type: "string",
          description:
            "Search query — for 'text'/'context': 1-3 BM25 keywords, drop filler words. For 'semantic'/'hybrid': natural language is OK since it uses vector similarity.",
        },
        start_uid: {
          type: "string",
          description:
            "Starting node UID (for chain, neighborhood, path, subgraph, top_k_paths, epistemic_support, pareto_paths, atms_support, cycles, thematic_highways)",
        },
        end_uid: {
          type: "string",
          description: "Target node UID (for path, top_k_paths, optional for pareto_paths)",
        },
        target_uids: {
          type: "array",
          items: { type: "string" },
          description: "Additional target/seed node UIDs (for atms_support, cycles; max 50 total)",
        },
        max_depth: {
          type: "number",
          description:
            "Maximum traversal depth / hops (for chain, neighborhood, path, subgraph, top_k_paths, epistemic_support, pareto_paths, atms_support, cycles)",
        },
        direction: {
          type: "string",
          enum: ["outgoing", "incoming", "both"],
          description: "Traversal direction (for neighborhood, subgraph)",
        },
        edge_types: {
          type: "array",
          items: { type: "string" },
          description: "Filter by edge types (for traversal actions)",
        },
        exclude_edge_types: {
          type: "array",
          items: { type: "string" },
          description: "Denylist edge types (for traversal actions)",
        },
        include_provenance: {
          type: "boolean",
          description: "Include ingestion/provenance edges in traversal (default false)",
        },
        max_nodes: {
          type: "number",
          description: "Global distinct-node traversal budget, including the seed (default 500)",
        },
        node_types: {
          type: "array",
          items: { type: "string" },
          description: "Filter by node types (e.g. ['Claim', 'Entity', 'Observation'])",
        },
        layer: {
          type: "string",
          enum: ["reality", "epistemic", "intent", "action", "memory", "agent"],
          description: "Filter by cognitive layer",
        },
        limit: {
          type: "number",
          description: "Maximum results. The default for merge_candidates is 20 pairs. Other defaults depend on the action.",
        },
        offset: {
          type: "number",
          description: "Pagination offset for stale_derivations or merge_candidates",
        },
        include_documents: {
          type: "boolean",
          description:
            "Include ingested documents and wiki articles in context results. The coding profile defaults these OFF so engineering questions aren't answered from unrelated ingested content; pass true when the question is about a document, spec, or article — or false in any profile to drop the article leg.",
        },
        article_limit: {
          type: "number",
          description:
            "Max wiki articles in context results (default 3; 0 disables the article leg). An explicit value overrides profile defaults, including the coding profile's articles-off default.",
        },
        valid_at: {
          type: "string",
          description:
            "ISO-8601 date (e.g. '2021-06') for context: nodes with validity windows are annotated as of this date instead of today",
        },
        as_of: {
          type: "string",
          description:
            "ISO-8601 date for context: answer with what had been STATED by this date (a node is admitted when one of its sources was stated on or before it; fact dates never exclude it). Use for 'what did we know / what was the value as of <date>' questions.",
        },
        known_on: {
          type: "string",
          description:
            "UTC date ('2026-05-01', read as the end of that day) or date-time for context: answer from what had been RECORDED in this graph by then, of what is still kept. Later items, links and sources are left out; kept items show current content. Deleted items stay deleted at every date. Use for 'what did the graph hold on <date>'; use as_of for when something was stated in its source.",
        },
        retrieval_mode: {
          type: "string",
          enum: ["normal", "exhaustive"],
          description:
            "context: 'exhaustive' widens retrieval for list/count questions ('how many different … across', 'what two …'); omitted lets the server's cue decide.",
        },
        created_after: {
          type: "number",
          description: "Unix seconds — 'recent' action: only nodes ingested after this time",
        },
        created_before: {
          type: "number",
          description: "Unix seconds — 'recent' action: only nodes ingested before this time",
        },
        explain: {
          type: "boolean",
          description: "hybrid action: include per-leg retrieval scoring (legs) in the response",
        },
        k: {
          type: "number",
          description:
            "top_k_paths / epistemic_support / forage / thematic_highways: result count cap",
        },
        max_cost: {
          type: "number",
          description: "top_k_paths action: optional cost ceiling for returned paths",
        },
        max_distance: {
          type: "number",
          description: "thematic_highways action: max upper-layer HNSW cosine distance (default 0.55)",
        },
        include_forage: {
          type: "boolean",
          description:
            "For context, request or disable graph foraging. Omit to use the server default. Use JSON format for telemetry.",
        },
        include_chunks: {
          type: "boolean",
          description: "Source document text in context results. Omit to let the server decide (it may include some by default); true fetches full chunk text for citations or deep reading; false excludes it.",
        },
        include_graph: {
          type: "boolean",
          description: "Include graph nodes in context results (default: true)",
        },
        graph_expansion_limit: {
          type: "number",
          description: "Graph neighbor slots within the context node budget (default 0, direct matches only)",
        },
        graph_max_depth: {
          type: "number",
          description: "Context-only graph expansion hop limit (default 2)",
        },
        confidence_min: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Minimum confidence filter (for recent action)",
        },
        salience_min: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Minimum salience filter (for recent action)",
        },
        agent_id: {
          type: "string",
          description: "Agent identity",
        },
      },
      required: ["action"],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "mindgraph_series_query",
    description:
      "Read dense numeric time series without placing raw points in general retrieval context. Use list_for_entity to discover series, latest for cached statistics, window for [from,to) keyset pages, and aggregate for bounded calendar buckets.",
    inputSchema: {
      type: "object" as const,
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          enum: ["list_for_entity", "latest", "window", "aggregate"],
        },
        entity_uid: { type: "string" },
        series_uid: { type: "string" },
        from: { type: "number" },
        to: { type: "number" },
        cursor: { type: "number" },
        limit: { type: "number", minimum: 1, maximum: 10000 },
        bucket: {
          type: "string",
          enum: ["year", "quarter", "month", "week", "day", "hour"],
        },
        agg: {
          type: "string",
          enum: ["sum", "mean", "min", "max", "count", "std_dev", "last"],
        },
        fill: { type: "string", enum: ["none", "null", "prev"] },
      },
      required: ["action"],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "mindgraph_ingest",
    description:
      "Ingest long-form content (articles, transcripts, documents, meeting notes) into the knowledge graph. The pipeline automatically chunks the text, extracts entities/claims/relationships via LLM, and deduplicates against existing nodes. Use 'chunk' for a single passage (synchronous), 'document' for full documents (async — returns a job ID and document_uid), 'session' for conversation transcripts. Use 'document_status' for read-only authoritative document readiness (lexical, vector, extraction) by document_uid, or 'job_status' for in-memory job progress. For short individual facts, use the specific cognitive tools instead.",
    inputSchema: {
      type: "object" as const,
      properties: {
        action: {
          type: "string",
          enum: ["chunk", "document", "session", "job_status", "document_status"],
          description: "Ingestion action",
        },
        content: {
          type: "string",
          description: "Text content to ingest (for chunk/document/session)",
        },
        title: {
          type: "string",
          description: "Document or session title",
        },
        source_uri: {
          type: "string",
          description: "Source URL or reference",
        },
        content_type: {
          type: "string",
          enum: ["article", "meeting_notes", "report", "journal", "transcript"],
          description:
            "Semantic type that drives default extraction layers. IMPORTANT: for conversation transcripts, use action 'session' OR content_type 'transcript' — otherwise Decisions, Options, and Constraints are NOT extracted.",
        },
        document_type: {
          type: "string",
          description: "Free-form document type label (e.g. 'note', 'spec').",
        },
        layers: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "reality",
              "epistemic",
              "intent",
              "action",
              "memory",
              "agent",
              "ontology",
            ],
          },
          description:
            "Cognitive layers to extract (defaults vary by action). 'ontology' is a targeting flag rather than a cognitive layer: include it only alongside ontology_schema_id, and list it alone to extract domain objects without any cognitive extraction.",
        },
        ontology_schema_id: {
          type: "string",
          description:
            "When set, run typed Layer-7 (domain-object) extraction against this schema in addition to the cognitive layers. This field alone drives domain-object extraction — listing 'ontology' in layers without it extracts nothing.",
        },
        participants: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              organization: { type: "string" },
              role: { type: "string" },
            },
            required: ["name"],
          },
          description:
            "Named conversation participants. Maps generic speaker labels ('Interviewer:') to real people so claims/demands attribute to the named person.",
        },
        occurred_at: {
          type: "string",
          description: "When the conversation/document occurred (ISO-8601).",
        },
        context: {
          type: "string",
          description: "Free-text context grounding attribution during extraction.",
        },
        document_uid: {
          type: "string",
          description:
            "chunk action: the parent Document uid, so this chunk joins that document's provenance chain. document_status action: the Document uid to inspect (read-only).",
        },
        chunk_index: {
          type: "number",
          description: "chunk action: 0-based index of this chunk within its document.",
        },
        chunk_size: {
          type: "integer",
          minimum: 50,
          maximum: 32000,
          description:
            "Optional fixed passage token ceiling override for document or session ingestion. Omit to use dynamic structure-aware chunking.",
        },
        chunk_overlap: {
          type: "number",
          minimum: 0,
          maximum: 0.9,
          description:
            "Optional fractional overlap between adjacent chunks (0.0 to 0.9). Omit to use dynamic zero-overlap chunking.",
        },
        job_id: {
          type: "string",
          description: "Job ID to check status (for job_status action)",
        },
        attempt_id: {
          type: "string",
          description:
            "document_status with wait_seconds: optional attempt_id from the ingest receipt to pin; stops with document_superseded if a newer attempt replaces it.",
        },
        until: {
          type: "string",
          enum: ["lexical", "vector", "extraction"],
          description:
            "document_status with wait_seconds: target readiness dimension to wait for (default: 'extraction').",
        },
        wait_seconds: {
          type: "number",
          minimum: 0,
          maximum: 50,
          description:
            "job_status with job_id, or document_status with document_uid: wait up to this many seconds (max 50) reporting progress instead of returning at once. If still running at the end, returns still_running: true; call again to keep waiting.",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description:
            "job_status without job_id: 'text' (default) renders the 20 most recent jobs; 'json' returns the full raw list.",
        },
        agent_id: {
          type: "string",
          description: "Agent identity",
        },
      },
      required: ["action"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "mindgraph_synthesize",
    description:
      "Work with Projects — scoped document corpora — and run cross-document synthesis over them. Use 'signals' to mine structural signals (entity bridges, claim hubs, theory support gaps, concept clusters, analogy candidates, dialectical pairs) without any LLM calls; useful for orientation before a full synthesis. Use 'run' to spawn a background synthesis job that turns the top idea clusters into Article nodes linked via Covers edges. Both operate on a Project's corpus, where documents are linked to the Project via PartOfProject edges (create the project with mindgraph_commit action 'project', then link docs via the ingest flow or add_link). Use 'job_status' to poll a synthesis job.",
    inputSchema: {
      type: "object" as const,
      properties: {
        action: {
          type: "string",
          enum: ["signals", "run", "job_status"],
          description: "Synthesis action",
        },
        project_uid: {
          type: "string",
          description: "UID of the Project node (required for signals/run)",
        },
        signals: {
          type: "string",
          description:
            "Comma-separated subset of signal names to compute, e.g. 'clustered_claim_hubs,dialectical_pairs'. If omitted, all signals run. (Only for action='signals'.)",
        },
        target_types: {
          type: "string",
          description:
            "Comma-separated node types used to filter entity_bridges and claim_hubs (e.g. 'Person,Organization,Theory'). (Only for action='signals'.)",
        },
        job_id: {
          type: "string",
          description: "Job ID to poll (for action='job_status')",
        },
        wait_seconds: {
          type: "number",
          minimum: 0,
          maximum: 50,
          description:
            "job_status with job_id: wait up to this many seconds (max 50) for the job to finish, reporting progress, instead of returning at once. A job still running at the end comes back with still_running: true; call again to keep waiting.",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description:
            "signals action: 'text' (default) renders signal sections; 'json' returns the raw payload.",
        },
        agent_id: {
          type: "string",
          description: "Agent identity",
        },
      },
      required: ["action"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "mindgraph_ontology",
    description:
      "Work with the Operational Ontology (Layer 7) — workspace-specific domain objects typed by a user-approved schema (e.g. Client, Contract, Patient, Experiment). Use 'schemas'/'schema' to discover what object and relation types exist before anything else. Use 'query' for natural-language retrieval of typed objects with cognitive context (claims, decisions, risks about them) and source provenance; 'search' for hybrid search over objects; 'objects'/'object'/'object_context' to browse instances. Extraction proposes new objects/relations into a review queue rather than writing directly: use 'proposals'/'proposal' to inspect the queue, and 'approve'/'reject' ONLY when the user explicitly asks — proposal review is the human-in-the-loop boundary. Use 'link' to relate two existing objects, 'extract' to run schema-typed extraction over already-ingested sources.",
    inputSchema: {
      type: "object" as const,
      properties: {
        action: {
          type: "string",
          enum: [
            "schemas",
            "schema",
            "query",
            "search",
            "objects",
            "object",
            "object_context",
            "proposals",
            "proposal",
            "approve",
            "reject",
            "link",
            "extract",
          ],
          description: "Ontology operation",
        },
        schema_id: {
          type: "string",
          description:
            "Ontology schema ID (required for query/objects/extract; optional filter for proposals). Get it from action='schemas'.",
        },
        query: {
          type: "string",
          description: "Natural-language query (for action=query) or search text (for action=search)",
        },
        object_types: {
          type: "array",
          items: { type: "string" },
          description: "Restrict to these object type names, e.g. ['Client'] (for query/search)",
        },
        object_type: {
          type: "string",
          description: "Single object type name filter (for objects/proposals)",
        },
        uid: {
          type: "string",
          description: "Domain object UID (for object/object_context)",
        },
        depth: {
          type: "number",
          description: "Traversal depth for context (for query/object_context, default 1)",
        },
        include_cognitive_context: {
          type: "boolean",
          description: "Include linked cognitive nodes — claims, decisions, risks (for action=query, default true)",
        },
        include_sources: {
          type: "boolean",
          description: "Include source provenance entries (for action=query, default true)",
        },
        limit: {
          type: "number",
          description: "Max results (for query/search/objects/proposals)",
        },
        status: {
          type: "string",
          enum: ["pending", "approved", "approval_required", "rejected", "applied", "apply_failed"],
          description: "Review-status filter (for action=proposals, default 'pending')",
        },
        proposal_id: {
          type: "string",
          description: "Proposal ID (for proposal/approve/reject)",
        },
        feedback: {
          type: "string",
          description: "Reviewer feedback to record (for action=approve)",
        },
        reason: {
          type: "string",
          description: "Rejection reason (for action=reject)",
        },
        from_uid: {
          type: "string",
          description: "Source domain object UID (for action=link)",
        },
        to_uid: {
          type: "string",
          description: "Target domain object UID (for action=link)",
        },
        relation_type: {
          type: "string",
          description: "Relation type name from the schema (for action=link)",
        },
        fields: {
          type: "object",
          description: "Relation field values (for action=link)",
        },
        source_uids: {
          type: "array",
          items: { type: "string" },
          description: "Chunk/document UIDs to extract from (for action=extract)",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description:
            "Output format for the read actions query/search/objects/object/object_context (default 'text'): a compact rendered block. Pass 'json' for the raw server response.",
        },
        agent_id: {
          type: "string",
          description: "Agent identity",
        },
      },
      required: ["action"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "mindgraph_remember",
    description:
      "Small-text memory fast path. 'remember' stores one fact, preference, decision or note; it is searchable by text the moment the call returns and by meaning shortly after (the response's searchable field says which). Pass a stable custom_id (e.g. 'pref:theme', 'deploy:target') so re-sending the same key UPDATES the same memory instead of creating a duplicate — that is the idempotency contract; without custom_id an exact duplicate is reused. 'forget' reversibly removes a memory by uid or custom_id (tombstone plus connected edges): the first call returns a preview of the edge uids it would remove and changes nothing; call it again with confirm=true to remove. 'restore' undoes a forget: pass the uid and the edge_uids the forget returned. Use mindgraph_capture for typed entities, sources and skills, and mindgraph_ingest for documents longer than a few paragraphs.",
    inputSchema: {
      type: "object" as const,
      properties: {
        action: {
          type: "string",
          enum: ["remember", "forget", "restore"],
          description:
            "remember = store/upsert one small text; forget = reversible removal, two steps: call once to preview, then again with confirm: true; restore = undo a forget",
        },
        text: {
          type: "string",
          description: "remember: the memory text (≤ 8 KiB). Use mindgraph_ingest for longer content.",
        },
        async_embed: {
          type: "boolean",
          description: "For remember, set false to wait for vector indexing or true to request background indexing. Omit for the server default. Check searchable.vector_pending and bands_evaluated before interpreting duplicate results.",
        },
        custom_id: {
          type: "string",
          description:
            "Caller-owned key. remember: re-sending it edits the same memory (version bump, history kept). forget: the memory to remove.",
        },
        label: {
          type: "string",
          description: "remember: optional short title; defaults to the first line of text",
        },
        uid: {
          type: "string",
          description:
            "forget: node uid to remove (alternative to custom_id). restore: the uid a forget returned",
        },
        edge_uids: {
          type: "array",
          items: { type: "string" },
          maxItems: 500,
          description:
            "restore: the edge_uids the forget returned, to bring the memory's connections back with it",
        },
        dry_run: {
          type: "boolean",
          description: "forget: preview the affected edge uids without changing anything",
        },
        confirm: {
          type: "boolean",
          description:
            "forget: must be true to remove anything. Without it, forget returns a preview of what would be removed and changes nothing.",
        },
        cascade: {
          type: "boolean",
          description: "forget: also tombstone connected edges (default true)",
        },
        reason: {
          type: "string",
          description: "forget: why (recorded on the tombstone)",
        },
        space_uid: {
          type: "string",
          description: "remember: explicit target Space (default: the org space)",
        },
        on_near_duplicate: {
          type: "string",
          enum: ["reuse", "create"],
          description:
            "remember without custom_id: on an exact duplicate, reuse the existing memory (default) or create anyway",
        },
        props: {
          type: "object",
          description: "remember: extra Observation props",
        },
        agent_id: {
          type: "string",
          description: "Agent identifier (default: configured agent)",
        },
      },
      required: ["action"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  MEMORY_TOOL,
  NAVIGATE_TOOL,
  SYNC_TOOL,
  CODE_TOOL,
  PEERS_TOOL,
];

const INVOCATION_CONTEXT_SCHEMA = {
  type: "object",
  description:
    "Adapter-owned invocation context. Models should omit it; compatible hooks replace forged or absent values. cwd is consumed locally and never sent to the API.",
  properties: {
    harness: { type: "string", enum: ["claude-code", "codex", "generic"] },
    harnessSessionId: { type: "string" },
    harnessTurnId: { type: "string" },
    cwd: { type: "string" },
    repoId: { type: "string" },
    branch: { type: "string" },
    commit: { type: "string" },
    worktreeState: { type: "string", enum: ["clean", "dirty"] },
    model: { type: "string" },
    injectedBy: { type: "string", enum: ["hook", "mcp-process", "caller"] },
  },
};

for (const tool of TOOLS) {
  if (tool.name === "mindgraph_retrieve" || tool.name === "mindgraph_memory") continue;
  const schema = tool.inputSchema as {
    properties?: Record<string, unknown>;
  };
  if (schema.properties && !schema.properties.invocation_context) {
    schema.properties.invocation_context = INVOCATION_CONTEXT_SCHEMA;
  }
}

/** Tools that read the local checkout, run git, or talk to the local peer
 * broker: listed, and runnable, only in the local coding profile. */
const LOCAL_CODING_TOOLS = new Set(["mindgraph_code", "mindgraph_sync", "mindgraph_peers"]);

export function toolsForProfile(
  profile = process.env.MINDGRAPH_PROFILE || "general",
): Tool[] {
  if (profile === "coding") return TOOLS;
  return TOOLS.filter((tool) => !LOCAL_CODING_TOOLS.has(tool.name));
}

/** True only for the local coding profile: the one setup in which a tool may
 * read the checkout, run git or codegraph, or treat a caller path as local. */
function runsLocalCode(context: { profile?: string; hosted?: boolean }): boolean {
  return context.profile === "coding" && !context.hosted;
}

/**
 * The refusal for `mindgraph_code` / `mindgraph_sync` called by name outside
 * the local coding profile (hiding them from `tools/list` alone does not stop
 * a client calling them). `undefined` means the call may proceed. The profile
 * and hosted flag come from the server wiring, never from `process.env`.
 */
export function localCodingToolRefusal(
  name: string,
  context: { profile?: string; hosted?: boolean },
): ToolResult | undefined {
  if (!LOCAL_CODING_TOOLS.has(name)) return undefined;
  if (runsLocalCode(context)) return undefined;
  const payload = {
    error:
      name === "mindgraph_peers"
        ? "mindgraph_peers runs only in the local coding setup (npx -y mindgraph-mcp@latest install-code)."
        : "mindgraph_code and mindgraph_sync run only in the local coding setup (npx -y mindgraph-mcp@latest install-code).",
    code: "not_available",
    retriable: false,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

/** What a call at organization level asks for that needs a repository, or
 * undefined when it needs none: the code and sync tools, code refs, a named
 * repository or repository Space, and memory over a repository's own Space
 * (`open`, `index`, `scope: "workspace"`). */
export function repositoryScopedAction(name: string, args: Record<string, unknown>): string | undefined {
  if (name === "mindgraph_code" || name === "mindgraph_sync" || name === "mindgraph_peers") return name;
  if (Array.isArray(args.code_refs) && args.code_refs.length > 0) return "A call with code_refs";
  if (typeof args.repo === "string" && args.repo) return "A call that names repo";
  if (typeof args.repo_space_uid === "string" && args.repo_space_uid) return "A call that names repo_space_uid";
  if (name === "mindgraph_memory") {
    if (args.action === "open" || args.action === "index") return `mindgraph_memory action '${args.action}'`;
    if (args.scope === "workspace") return "mindgraph_memory scope 'workspace'";
  }
  return undefined;
}

/** Outside the local coding profile no code refs resolve: resolving them
 * reads the filesystem and runs git and codegraph. The write itself stands;
 * the caveat says why no anchor was attached (same shape as
 * `attachCodeRefsToToolResult`). */
function unresolvedCodeRefsCaveat(
  result: ToolResult,
  args: Record<string, unknown>,
  caveat: string,
): ToolResult {
  if (result.isError || !Array.isArray(args.code_refs) || args.code_refs.length === 0) {
    return result;
  }
  return ok({
    result: JSON.parse(result.content[0]?.text ?? "null") as unknown,
    code_anchors: {
      wrote: false,
      caveat,
    },
  });
}

// ── Tool Handlers ─────────────────────────────────────────────────────

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function ok(data: unknown): ToolResult {
  // Compact on purpose: 2-space pretty-printing roughly doubled the token
  // cost of every JSON response a model reads, for zero benefit.
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
  };
}

// Rendered-by-default for read surfaces; `format: "json"` is the raw escape,
// and any response shape the renderer doesn't recognize falls back to raw.
/**
 * One line that states a recorded-time read above its evidence, from the
 * server's `known_on` block. `undefined` when the block is missing: the server
 * ignored the field.
 */
export function knownOnNote(response: unknown): string | undefined {
  const block = (response as { known_on?: unknown } | null | undefined)?.known_on;
  if (!block || typeof block !== "object") return undefined;
  const { date, changed_since, expansion, pool_short } = block as Record<string, unknown>;
  if (typeof date !== "string" || !date) return undefined;
  const parts = [`Recorded-time read: what this graph held by ${date}, of what is still kept.`];
  if (typeof changed_since === "number" && changed_since > 0) {
    parts.push(
      `${changed_since} returned item${changed_since === 1 ? "" : "s"} changed after that date and ${changed_since === 1 ? "shows" : "show"} current content, not the earlier wording.`,
    );
  }
  if (expansion === "skipped") parts.push("Related items were not followed.");
  if (pool_short === true) parts.push("Fewer items than requested: the date left out later candidates.");
  return parts.join(" ");
}

function renderedResult(
  format: string | undefined,
  raw: unknown,
  render: (value: unknown) => string | undefined,
): ToolResult {
  if (format === "json") return ok(raw);
  const text = render(raw);
  return text !== undefined ? { content: [{ type: "text", text }] } : ok(raw);
}

function err(message: string): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: message }) }],
    isError: true,
  };
}

/** A desktop sign-in holds no 'evolve' permission until a MindGraph Cloud
 * update grants it, and the grant reaches a new sign-in only. */
export const FORGET_NOT_YET_TEXT =
  "This sign-in cannot forget yet; a MindGraph Cloud update will allow it, after which you sign in again once.";
const RESTORE_NOT_YET_TEXT =
  "This sign-in cannot restore forgotten memories yet; a MindGraph Cloud update will allow it, after which you sign in again once.";

/**
 * A route refused the credential for a permission it lacks (the server's
 * scope gate, whose text says "API key" for every credential). The answer
 * names the permission and, where there is one, the remedy for this
 * credential.
 */
function missingScopeResult(
  e: unknown,
  name: string,
  args: Record<string, unknown>,
  credential: CredentialSource | undefined,
): ToolResult | undefined {
  if (!(e instanceof MindGraphError) || e.status !== 403) return undefined;
  const scope = missingScope(e.body);
  if (!scope) return undefined;
  const action = typeof args.action === "string" ? args.action : undefined;
  let message: string;
  if (
    scope === "evolve" &&
    credential === "device_grant" &&
    name === "mindgraph_remember" &&
    (action === "forget" || action === "restore")
  ) {
    message = action === "forget" ? FORGET_NOT_YET_TEXT : RESTORE_NOT_YET_TEXT;
  } else {
    message =
      `This credential lacks the '${scope}' permission, which ${name}${action ? ` ${action}` : ""} needs. Nothing was changed.` +
      (credential === "api_key" ? ` Use an API key that has the '${scope}' scope.` : "");
  }
  const payload = { error: message, code: "missing_scope", scope, status: 403, retriable: false };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

export async function handleTool(
  client: MindGraph,
  name: string,
  args: Record<string, unknown>,
  memoryConfig: MemoryRuntimeConfig = {},
  runtime: ToolRuntime = {},
): Promise<ToolResult> {
  // Defence in depth: server.ts refuses these first, but any other caller of
  // handleTool must say it is the local coding profile to run them.
  const refusal = localCodingToolRefusal(name, runtime);
  if (refusal) return refusal;
  const folderNeeded = runtime.organization && !runtime.hosted ? repositoryScopedAction(name, args) : undefined;
  if (folderNeeded) return refusalResult(repositoryFolderNeeded(folderNeeded));
  try {
    if (
      ["mindgraph_capture", "mindgraph_reason", "mindgraph_commit"].includes(name) &&
      args.action !== "get_open_decisions"
    ) {
      const key = defaultWriteIdempotencyKey(name, args);
      if (key) args = { ...args, idempotency_key: key };
      const dispositions = [
        args.reuse_uid,
        args.supersedes_uid,
        args.contradicts_uid,
        args.confirm_new === true ? true : undefined,
        args.on_near_duplicate,
      ].filter((value) => value !== undefined);
      if (dispositions.length > 1) {
        return err("resolution dispositions are mutually exclusive");
      }
    }
    let result: ToolResult;
    switch (name) {
      case "mindgraph_capture": {
        // In a chat app a skill is saved as a suggestion for the member,
        // where their organization has personal skills. Anywhere else, and
        // where it does not, it is a candidate for the organization as before.
        const proposed =
          runtime.hosted && args.action === "skill" ? await proposeSkill(client, args) : undefined;
        result = proposed ?? (await withRepositorySpace(client, runtime, (c) => handleCapture(c, args)));
        break;
      }
      case "mindgraph_reason":
        result = await handleReason(client, args);
        break;
      case "mindgraph_commit":
        result = await withRepositorySpace(client, runtime, (c) => handleCommit(c, args));
        break;
      case "mindgraph_plan":
        // At organization level no repository is resolved from the call.
        result = await withRepositorySpace(client, runtime, (c) =>
          handlePlan(c, args, !runsLocalCode(runtime) || runtime.organization === true, runtime),
        );
        break;
      case "mindgraph_retrieve":
        result = await handleRetrieve(client, args, memoryConfig.profile);
        break;
      case "mindgraph_navigate":
        // Hosted: one process serves many members and conversations, so no
        // token is held there (navigate-tool.ts).
        result = await handleNavigateTool(client, args, {
          tokens: runtime.hosted ? undefined : PROCESS_NAVIGATION_TOKENS,
        });
        break;
      case "mindgraph_memory":
        result = await handleMemoryTool(client, args, runtime.consent && !runtime.hosted ? { ...memoryConfig, consent: runtime.consent } : memoryConfig);
        break;
      case "mindgraph_remember":
        result = await handleRemember(client, args);
        break;
      case "mindgraph_series_query":
        result = await handleSeriesQuery(client, args);
        break;
      case "mindgraph_ingest":
        result = await handleIngest(client, args, runtime);
        break;
      case "mindgraph_synthesize":
        result = await handleSynthesize(client, args, runtime);
        break;
      case "mindgraph_ontology":
        result = await handleOntology(client, args);
        break;
      case "mindgraph_code":
        result = await handleCodeTool(client, args, undefined, runtime);
        break;
      case "mindgraph_sync":
        result = await handleSyncTool(client, args, runtime);
        break;
      case "mindgraph_peers":
        result = await handlePeersTool(args, {
          harness: memoryConfig.harness || "generic",
          baseUrl: memoryConfig.baseUrl,
          orgId: memoryConfig.orgId,
          consent: runtime.consent,
          signal: runtime.signal,
        });
        break;
      default:
        result = err(`Unknown tool: ${name}`);
    }
    const action = typeof args.action === "string" ? args.action : "";
    const attach =
      name === "mindgraph_capture" ||
      (name === "mindgraph_commit" && action !== "get_open_decisions") ||
      (name === "mindgraph_plan" &&
        ![
          "get_plan",
          "get_executions",
          "get_pending",
          "get_decisions",
          "get_assessments",
          "resume_work",
          "heartbeat",
        ].includes(action));
    if (!attach) return result;
    if (runtime.hosted) {
      return unresolvedCodeRefsCaveat(result, args, "code refs resolve only in the local server");
    }
    if (!runsLocalCode(runtime)) {
      return unresolvedCodeRefsCaveat(
        result,
        args,
        "code refs resolve only in the local coding setup (npx -y mindgraph-mcp@latest install-code)",
      );
    }
    return await attachCodeRefsToToolResult(client, result, args, undefined, runtime);
  } catch (e: unknown) {
    if (e instanceof NotOptedInRepositoryError) return refusalResult(e.payload);
    const spaceRefusal = repositorySpaceResult(e, runtime.credential);
    if (spaceRefusal) return spaceRefusal;
    const scopeRefusal = missingScopeResult(e, name, args, runtime.credential);
    if (scopeRefusal) return scopeRefusal;
    const cardUid =
      name === "mindgraph_plan"
        ? (["task_uid", "target_uid", "plan_uid", "step_uid"]
            .map((key) => args[key])
            .find((val): val is string => typeof val === "string" && val.length > 0))
        : undefined;
    return toolError(e, undefined, cardUid ? { cardUid } : undefined);
  }
}

async function handleSeriesQuery(
  client: MindGraph,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const action = typeof args.action === "string" ? args.action : "";
  if (!["list_for_entity", "latest", "window", "aggregate"].includes(action)) {
    return err(`Unknown series query action: ${action}`);
  }
  if (action === "list_for_entity" && typeof args.entity_uid !== "string") {
    return err("entity_uid is required for action='list_for_entity'");
  }
  if (action !== "list_for_entity" && typeof args.series_uid !== "string") {
    return err(`series_uid is required for action='${action}'`);
  }
  if (
    (action === "window" || action === "aggregate") &&
    (typeof args.from !== "number" || typeof args.to !== "number")
  ) {
    return err(`from and to are required for action='${action}'`);
  }
  if (
    action === "aggregate" &&
    (typeof args.bucket !== "string" || typeof args.agg !== "string")
  ) {
    return err("bucket and agg are required for action='aggregate'");
  }
  return ok(
    await client.series(args as Parameters<typeof client.series>[0]),
  );
}

// ── Capture (+ Journal) ──────────────────────────────────────────────

/**
 * `mindgraph_remember`: the small-text fast path. `remember` maps 1:1 onto
 * the SDK's `remember(text, options)` (POST /memory/remember); `forget` onto
 * `forget(target, options)` (POST /memory/forget). No idempotency key is
 * injected here: `custom_id` IS the idempotency contract, and a forget is
 * naturally idempotent (a second call is a 404 `already_forgotten`).
 */
async function handleRemember(
  client: MindGraph,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const {
    action,
    text,
    custom_id,
    label,
    uid,
    dry_run,
    confirm,
    edge_uids,
    cascade,
    reason,
    space_uid,
    async_embed,
    on_near_duplicate,
    props,
    agent_id,
    // Adapter-owned; consumed locally, never sent to the API.
    invocation_context: _invocationContext,
    ...rest
  } = args as Record<string, unknown>;
  void _invocationContext;
  void rest;

  switch (action) {
    case "remember": {
      if (typeof text !== "string" || !text.trim()) {
        return err("remember requires non-empty text");
      }
      const options: RememberOptions = {};
      if (async_embed !== undefined) {
        if (typeof async_embed !== "boolean") return err("async_embed must be a boolean");
        options.async_embed = async_embed;
      }
      if (typeof custom_id === "string" && custom_id.trim()) options.custom_id = custom_id.trim();
      if (typeof label === "string" && label.trim()) options.label = label;
      if (typeof space_uid === "string" && space_uid.trim()) options.space_uid = space_uid;
      if (on_near_duplicate === "reuse" || on_near_duplicate === "create") {
        options.on_near_duplicate = on_near_duplicate;
      }
      if (props && typeof props === "object" && !Array.isArray(props)) options.props = props as Record<string, unknown>;
      if (typeof agent_id === "string") options.agent_id = agent_id;
      return ok(await client.remember(text, options));
    }
    case "forget": {
      const target =
        typeof uid === "string" && uid.trim()
          ? { uid: uid.trim() }
          : typeof custom_id === "string" && custom_id.trim()
            ? { custom_id: custom_id.trim() }
            : null;
      if (!target) return err("forget requires uid or custom_id");
      const options: Record<string, unknown> = {};
      if (typeof cascade === "boolean") options.cascade = cascade;
      if (typeof reason === "string" && reason.trim()) options.reason = reason;
      if (typeof agent_id === "string") options.agent_id = agent_id;
      // Removal takes two calls: a model that reaches for forget by mistake
      // gets a preview back, not a tombstone. An explicit dry_run wins over
      // confirm, so a preview can never remove anything.
      if (dry_run === true || confirm !== true) {
        const preview = await client.forget(target, { ...options, dry_run: true });
        if (dry_run === true) return ok(preview);
        return ok({
          confirmation_required: true,
          removed: false,
          message:
            "Nothing was removed. This is a preview of what forget would remove. Call forget again with the same target and confirm: true to remove it.",
          preview,
        });
      }
      const forgotten = await client.forget(target, options);
      return ok({
        ...forgotten,
        undo_hint:
          "To undo: mindgraph_remember action restore with this uid and these edge_uids.",
      });
    }
    case "restore": {
      if (typeof uid !== "string" || !uid.trim()) {
        return err("restore requires the uid the forget returned");
      }
      if (edge_uids !== undefined && !Array.isArray(edge_uids)) {
        return err("restore: edge_uids must be an array of edge uids");
      }
      const edges = [...new Set((edge_uids ?? []).filter(
        (edge): edge is string => typeof edge === "string" && edge.trim() !== "",
      ))];
      if (edges.length > 500) return err("restore: at most 500 edge_uids per call");
      const actor = typeof agent_id === "string" ? agent_id : undefined;
      const node = await client.restore(uid.trim(), actor);
      // The node is back at this point. An edge that fails to restore is
      // reported by uid so the caller can retry it; it never hides the rest.
      const failed: Array<{ uid: string; error: string }> = [];
      let restored = 0;
      for (const edge of edges) {
        try {
          await client.evolve({
            action: "restore_edge",
            uid: edge,
            ...(actor ? { agent_id: actor } : {}),
          });
          restored += 1;
        } catch (error) {
          failed.push({
            uid: edge,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return ok({
        action: "restored",
        uid: uid.trim(),
        node,
        edges_restored: restored,
        ...(failed.length > 0 ? { edges_failed: failed } : {}),
      });
    }
    default:
      return err(`Unknown remember action: ${String(action)}`);
  }
}

async function handleCapture(
  client: MindGraph,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const {
    action,
    label,
    summary,
    content,
    name,
    description,
    license,
    session_uid,
    work_uid,
    execution_uid,
    idempotency_key,
    reuse_uid,
    supersedes_uid,
    contradicts_uid,
    confirm_new,
    on_near_duplicate,
    summarizes_uids,
    entity_type,
    source_uid,
    mood,
    tags,
    confidence,
    salience,
    props,
    agent_id,
  } = args as {
    action: string;
    label: string;
    summary?: string;
    content?: string;
    name?: string;
    description?: string;
    license?: string;
    session_uid?: string;
    work_uid?: string;
    execution_uid?: string;
    idempotency_key?: string;
    reuse_uid?: string;
    supersedes_uid?: string;
    contradicts_uid?: string;
    confirm_new?: boolean;
    on_near_duplicate?: "create";
    summarizes_uids?: string[];
    entity_type?: string;
    source_uid?: string;
    mood?: string;
    tags?: string[];
    confidence?: number;
    salience?: number;
    props?: Record<string, unknown>;
    agent_id?: string;
  };

  switch (action) {
    case "lesson":
      return ok(
        await client.distill({
          label,
          output_type: "lesson",
          summary,
          confidence,
          salience,
          session_uid,
          work_uid,
          execution_uid,
          idempotency_key,
          reuse_uid,
          supersedes_uid,
          contradicts_uid,
          confirm_new,
          on_near_duplicate,
          summarizes_uids,
          props,
          agent_id,
        } as any)
      );
    case "skill": {
      if (!name) return err("name is required for action=skill");
      if (!description) return err("description is required for action=skill");
      if (content === undefined) return err("content is required for action=skill");
      const hasProvenance =
        [session_uid, work_uid, execution_uid].some(
          (uid) => typeof uid === "string" && uid.length > 0,
        ) ||
        (Array.isArray(summarizes_uids) &&
          summarizes_uids.some((uid) => typeof uid === "string" && uid.length > 0));
      if (!hasProvenance) {
        return err(
          "at least one of session_uid, work_uid, execution_uid, or summarizes_uids is required for action=skill",
        );
      }
      return ok(
        await client.distill({
          label,
          output_type: "skill",
          summary,
          confidence,
          salience,
          session_uid,
          work_uid,
          execution_uid,
          idempotency_key,
          supersedes_uid,
          summarizes_uids,
          props: {
            name,
            description,
            content,
            ...(license ? { license } : {}),
          },
          agent_id,
        }),
      );
    }
    case "journal": {
      if (!content) return err("content is required for action=journal");
      const journalProps: Record<string, unknown> = { content };
      if (mood) journalProps.mood = mood;
      if (tags) journalProps.tags = tags;
      return ok(await client.journal(label, journalProps, {
        agent_id,
        idempotency_key,
        reuse_uid,
        supersedes_uid,
        contradicts_uid,
        confirm_new,
        on_near_duplicate,
      } as any));
    }
    case "entity": {
      const type = entity_type || "concept";
      const entityProps = { ...props };
      if (summary) entityProps.description = summary;
      return ok(await client.entity({
        action: "create",
        label,
        props: { ...entityProps, entity_type: type },
        agent_id,
        idempotency_key,
        reuse_uid,
        supersedes_uid,
        contradicts_uid,
        confirm_new,
        on_near_duplicate,
      } as any));
    }
    case "observation":
      return ok(
        await client.capture({
          action: "observation",
          label,
          summary,
          confidence,
          salience,
          props,
          agent_id,
          idempotency_key,
          reuse_uid,
          supersedes_uid,
          contradicts_uid,
          confirm_new,
          on_near_duplicate,
        } as any)
      );
    case "source":
      return ok(
        await client.capture({
          action: "source",
          label,
          summary,
          confidence,
          salience,
          props,
          agent_id,
          idempotency_key,
          reuse_uid,
          supersedes_uid,
          contradicts_uid,
          confirm_new,
          on_near_duplicate,
        } as any)
      );
    case "snippet":
      return ok(
        await client.capture({
          action: "snippet",
          label,
          summary,
          source_uid,
          confidence,
          salience,
          props,
          agent_id,
          idempotency_key,
          reuse_uid,
          supersedes_uid,
          contradicts_uid,
          confirm_new,
          on_near_duplicate,
        } as any)
      );
    case "concept":
      return ok(await client.entity({
        action: "create",
        label,
        props: {
          ...props,
          entity_type: "concept",
          ...(summary ? { description: summary } : {}),
        },
        agent_id,
        idempotency_key,
        reuse_uid,
        supersedes_uid,
        contradicts_uid,
        confirm_new,
        on_near_duplicate,
      } as any));
    default:
      return err(`Unknown capture action: ${action}`);
  }
}

// ── Reason (Argue + Inquire) ─────────────────────────────────────────

async function handleReason(
  client: MindGraph,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const resolution = resolutionFields(args);
  const {
    action,
    label,
    summary,
    claim,
    evidence,
    warrant,
    argument,
    confidence,
    salience,
    props,
    agent_id,
  } = args as {
    action: string;
    label?: string;
    summary?: string;
    claim?: { label: string; content?: string; confidence?: number };
    evidence?: Array<{ label: string; description?: string }>;
    warrant?: { label: string; content?: string };
    argument?: { label: string };
    confidence?: number;
    salience?: number;
    props?: Record<string, unknown>;
    agent_id?: string;
  };

  if (action === "claim") {
    // Build claim object: prefer explicit claim, fall back to top-level label.
    // The server's ArgumentRequest carries prose in props ({label, confidence,
    // props}) — a top-level `content` key is silently dropped by serde, so
    // map the schema's content/description fields into props here (claims
    // landed with empty content in the 2026-07-29 live import).
    const claimObj = claim
      ? {
          label: claim.label,
          confidence: claim.confidence,
          ...(claim.content ? { props: { content: claim.content } } : {}),
        }
      : label
        ? { label, confidence }
        : null;
    if (!claimObj) return err("claim object or label is required for action=claim");
    return ok(
      await client.argue({
        claim: claimObj,
        evidence: evidence?.map((e) => ({
          label: e.label,
          ...(e.description ? { props: { description: e.description } } : {}),
        })),
        warrant: warrant
          ? {
              label: warrant.label,
              ...(warrant.content ? { props: { content: warrant.content } } : {}),
            }
          : undefined,
        argument,
        agent_id,
        ...resolution,
      } as any)
    );
  }

  // All other actions → inquire
  if (!label) return err(`label is required for action=${action}`);
  return ok(
    await client.inquire({
      action: action as any,
      label,
      summary,
      confidence,
      salience,
      props,
      agent_id,
      ...resolution,
    } as any)
  );
}

// ── Commit (+ Decide) ────────────────────────────────────────────────

async function handleCommit(
  client: MindGraph,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const resolution = resolutionFields(args);
  const {
    action,
    label,
    summary,
    parent_uid,
    decision_uid,
    chosen_option_uid,
    informs_uid,
    as_of_date,
    session_id,
    retrieval_trace_id,
    confidence,
    salience,
    props,
    agent_id,
  } = args as {
    action: string;
    label?: string;
    summary?: string;
    parent_uid?: string;
    decision_uid?: string;
    chosen_option_uid?: string;
    informs_uid?: string[];
    as_of_date?: string;
    session_id?: string;
    retrieval_trace_id?: string;
    confidence?: number;
    salience?: number;
    props?: Record<string, unknown>;
    agent_id?: string;
  };

  switch (action) {
    case "goal":
    case "project":
    case "milestone":
      if (!label) return err(`label is required for action=${action}`);
      return ok(
        await client.commit({
          action: action as any,
          label,
          summary,
          parent_uid,
          confidence,
          salience,
          props,
          agent_id,
          ...resolution,
        } as any)
      );

    case "open_decision":
      if (!label) return err("label is required for open_decision");
      return ok(await client.openDecision(label, { summary, props, agent_id, ...resolution } as any));

    case "add_option":
      if (!decision_uid) return err("decision_uid is required for add_option");
      if (!label) return err("label is required for add_option");
      return ok(await client.addOption(decision_uid, label, { summary, props, agent_id, ...resolution } as any));

    case "add_constraint":
      if (!decision_uid) return err("decision_uid is required for add_constraint");
      return ok(
        await client.deliberate({
          action: "add_constraint",
          label,
          decision_uid,
          summary,
          props,
          agent_id,
          ...resolution,
        } as any)
      );

    case "resolve_decision":
      if (!decision_uid) return err("decision_uid is required for resolve_decision");
      if (!chosen_option_uid) return err("chosen_option_uid is required for resolve_decision");
      return ok(
        await client.resolveDecision(decision_uid, chosen_option_uid, {
          summary,
          props,
          informs_uid,
          as_of_date,
          session_id,
          retrieval_trace_id,
          agent_id,
          ...resolution,
        } as any)
      );

    case "get_open_decisions":
      return ok(await client.getOpenDecisions());

    default:
      return err(`Unknown commit action: ${action}`);
  }
}

// ── Plan (+ Action/Procedure/Risk) ───────────────────────────────────

async function repositoryScopeUidsForTask(
  client: MindGraph,
  options: {
    scopeUids?: string[];
    repo?: string;
    repoSpaceUid?: string;
    invocationContext?: { cwd?: string; repoId?: string };
    agentId?: string;
    /** Set in hosted mode and in every profile but the local coding one:
     * `repo` and `invocation_context` are caller-chosen paths, and resolving
     * them would probe the filesystem, run git and may write a repository id.
     * Only `scope_uids` count. */
    noLocalRepo?: boolean;
    /** The server's runtime: an on decision pins the adapter. */
    runtime?: ToolRuntime;
  },
): Promise<string[] | undefined> {
  if (options.noLocalRepo) return options.scopeUids;
  const scopeUids = [...new Set(options.scopeUids ?? [])];
  const cwd = options.invocationContext?.cwd;
  const repoId = options.invocationContext?.repoId;
  if (!options.repo && !cwd && !repoId) {
    return options.scopeUids;
  }

  const agentId = options.agentId ?? process.env.MINDGRAPH_AGENT_ID ?? "mcp";
  // No private fallback Space: an agent's own Space is not the repository's,
  // and no server lets this client create one. A repository with no Space
  // is reported as unlinked.
  // Under an on decision the pin alone names the Space (anchorSpaceFor).
  const consent = options.runtime?.consent;
  const fallbackSpaceUid = consent?.state === "on" ? undefined : options.repoSpaceUid;
  let adapter: CodegraphAdapter;
  if (options.runtime?.consent || runsLocalCode(options.runtime ?? {})) {
    // Inside consent the pin decides; the caller's cwd and repoId do not.
    adapter = adapterFor({}, options.runtime);
  } else {
    const env = { ...process.env };
    if (!options.repo && repoId) {
      env.MINDGRAPH_REPO_ID = repoId;
    }
    adapter = new CodegraphAdapter({
      cwd: cwd ?? process.cwd(),
      env,
    });
  }
  const repository = await adapter.resolveRepository(options.repo, fallbackSpaceUid);
  const space = anchorSpaceFor(consent, repository, options.repoSpaceUid);
  // The anchor places a node in the Space it names, so the Space must exist
  // first; a refused ensure_space anchors nothing.
  await ensureSpaceForAnchor(client, space, repositoryLabel(repository.repoRoot));
  const anchored = await anchorRepository(
    client as unknown as CodeClient,
    repository,
    space,
    agentId,
  );
  if (!anchored.uid) {
    throw new Error(
      `repository scope ${repository.repoId} could not be materialized (${anchored.status ?? "missing uid"})`,
    );
  }
  scopeUids.push(anchored.uid);
  return [...new Set(scopeUids)];
}

/**
 * `mindgraph_plan get_decisions`: everything on a project that waits for a person
 * (cloud `GET /v1/projects/{p}/decisions`, agents workspace D5/W6), each with a link
 * that opens it in the dashboard. Read-only: answering, approving and reviewing stay
 * with a signed-in person there.
 */
export async function getDecisions(client: MindGraph, projectUid: unknown): Promise<ToolResult> {
  if (typeof projectUid !== "string" || !projectUid.trim()) {
    return err("project_uid is required for get_decisions");
  }
  const transport = client as unknown as {
    request?: <T>(method: string, path: string) => Promise<T>;
  };
  if (typeof transport.request !== "function") {
    return err("get_decisions needs the MindGraph HTTP client");
  }
  const uid = projectUid.trim();
  type Decision = {
    key: string;
    class: string;
    headline: string;
    subject?: string;
    lane_name?: string | null;
    verb: string;
    card_uid?: string | null;
    approval_id?: string | null;
  };
  let read: { items?: Decision[]; counts?: Record<string, number> };
  try {
    read = (await transport.request.call(client, "GET", `/v1/projects/${encodeURIComponent(uid)}/decisions`)) as typeof read;
  } catch (error) {
    if (error instanceof MindGraphError && error.status === 404) {
      return err("This MindGraph server does not have the decisions read yet (or the project was not found).");
    }
    throw error;
  }
  const dashboard = (process.env.MINDGRAPH_DASHBOARD_URL || "https://mindgraph.cloud").replace(/\/+$/, "");
  const base = `${dashboard}/dashboard/agents?project=${encodeURIComponent(uid)}`;
  const items = (read.items ?? []).map((item) => ({
    ...item,
    open_url: item.approval_id
      ? `${base}&approval=${encodeURIComponent(item.approval_id)}`
      : item.card_uid
        ? `${base}&card=${encodeURIComponent(item.card_uid)}`
        : base,
  }));
  return ok({ project_uid: uid, counts: read.counts ?? {}, items });
}

async function handlePlan(
  client: MindGraph,
  args: Record<string, unknown>,
  noLocalRepo = false,
  runtime: ToolRuntime = {},
): Promise<ToolResult> {
  const {
    action,
    label,
    summary,
    plan_uid,
    task_uid,
    step_uid,
    session_uid,
    goal_uid,
    target_uid,
    execution_uid,
    executor_uid,
    affordance_uid,
    produces_node_uid,
    filter_plan_uid,
    depends_on_uids,
    related_uids,
    status,
    task_status,
    step_status,
    execution_status,
    expected_version,
    lease_epoch,
    lease_ttl_secs,
    idempotency_key,
    allow_takeover,
    release_lease,
    override_reason,
    scope_uids,
    repo,
    repo_space_uid,
    invocation_context,
    limit,
    confidence,
    salience,
    input_snapshot,
    output_snapshot,
    side_effects,
    outcome,
    error,
    next_action,
    checkpoint_summary,
    test_summary,
    produces_node_uids,
    props,
    agent_id,
  } = args as {
    action: string;
    label?: string;
    summary?: string;
    plan_uid?: string;
    task_uid?: string;
    step_uid?: string;
    session_uid?: string;
    goal_uid?: string;
    target_uid?: string;
    execution_uid?: string;
    executor_uid?: string;
    affordance_uid?: string;
    produces_node_uid?: string;
    filter_plan_uid?: string;
    depends_on_uids?: string[];
    related_uids?: string[];
    status?: string;
    task_status?: string;
    step_status?: string;
    execution_status?: string;
    expected_version?: number;
    lease_epoch?: number;
    lease_ttl_secs?: number;
    idempotency_key?: string;
    allow_takeover?: boolean;
    release_lease?: boolean;
    override_reason?: string;
    scope_uids?: string[];
    repo?: string;
    repo_space_uid?: string;
    invocation_context?: {
      cwd?: string;
      repoId?: string;
    };
    limit?: number;
    confidence?: number;
    salience?: number;
    input_snapshot?: Record<string, unknown>;
    output_snapshot?: Record<string, unknown>;
    side_effects?: string[];
    outcome?: string;
    error?: string;
    next_action?: string;
    checkpoint_summary?: string;
    test_summary?: string;
    produces_node_uids?: string[];
    props?: Record<string, unknown>;
    agent_id?: string;
  };

  switch (action) {
    // Agent planning
    case "create_task":
    case "create_plan":
    case "add_step":
    case "update_status":
    case "get_plan":
    case "resume_work":
    case "claim_task":
    case "heartbeat":
    case "start_iteration":
    case "checkpoint_iteration":
    case "block_task":
    case "complete_task":
    case "abandon_iteration": {
      const resolvedScopeUids =
        action === "create_task"
          ? await repositoryScopeUidsForTask(client, {
              scopeUids: scope_uids,
              repo,
              repoSpaceUid: repo_space_uid,
              invocationContext: invocation_context,
              noLocalRepo,
              agentId: agent_id,
              runtime,
            })
          : scope_uids;
      return ok(
        await client.plan({
          action: action as any,
          label,
          summary,
          confidence,
          salience,
          goal_uid,
          plan_uid,
          task_uid,
          step_uid,
          session_uid,
          target_uid,
          depends_on_uids,
          related_uids,
          status,
          task_status,
          step_status,
          execution_status,
          execution_uid,
          expected_version,
          lease_epoch,
          lease_ttl_secs,
          idempotency_key,
          allow_takeover,
          release_lease,
          override_reason,
          scope_uids: resolvedScopeUids,
          limit,
          input_snapshot,
          output_snapshot,
          side_effects,
          outcome,
          error,
          next_action,
          checkpoint_summary,
          test_summary,
          produces_node_uids,
          props,
          agent_id,
        } as any)
      );
    }

    // Execution tracking
    case "start_execution":
      return ok(
        await client.execution({
          action: "start",
          label,
          summary,
          confidence,
          salience,
          plan_uid,
          executor_uid,
          affordance_uid,
          related_uids,
          input_snapshot,
          props,
          agent_id,
        } as any)
      );
    case "complete_execution":
      return ok(
        await client.execution({
          action: "complete",
          execution_uid,
          produces_node_uid,
          output_snapshot,
          side_effects,
          outcome,
          props,
          agent_id,
        } as any)
      );
    case "fail_execution":
      return ok(
        await client.execution({
          action: "fail",
          execution_uid,
          output_snapshot,
          side_effects,
          outcome,
          error,
          props,
          agent_id,
        } as any)
      );
    case "register_agent":
      return ok(
        await client.execution({
          action: "register_agent",
          label,
          summary,
          confidence,
          salience,
          props,
          agent_id,
        } as any)
      );
    case "get_executions":
      return ok(
        await client.execution({
          action: "get_executions",
          filter_plan_uid,
          agent_id,
        } as any)
      );

    // Governance — read-only from MCP by design (C33). The write actions were
    // removed rather than repaired: `resolve_approval` here also sent
    // `task_uid` where the server requires `approval_uid`, and never sent
    // `approved` at all, so the server's `unwrap_or(false)` would have silently
    // DENIED every approval an agent tried to resolve. Wiring that correctly
    // would have meant building a working self-approval path — the hole itself.
    case "get_pending":
      return ok(await client.governance({ action: "get_pending", agent_id } as any));

    case "get_decisions":
      return getDecisions(client, args.project_uid);

    // Procedures (merged from mindgraph_action)
    case "create_flow":
    case "add_affordance":
    case "add_control":
      return ok(
        await client.procedure({
          action: action as any,
          label,
          summary,
          target_uid,
          props,
          agent_id,
        } as any)
      );
    case "add_procedure_step":
      return ok(
        await client.procedure({
          action: "add_step" as any,
          label,
          summary,
          target_uid,
          props,
          agent_id,
        } as any)
      );

    // Risk assessment (merged from mindgraph_action)
    case "assess_risk":
      return ok(
        await client.risk({
          action: "assess",
          label,
          summary,
          target_uid,
          props,
          agent_id,
        } as any)
      );
    case "get_assessments":
      return ok(
        await client.risk({
          action: "get_assessments",
          target_uid,
          agent_id,
        } as any)
      );

    default:
      return err(`Unknown plan action: ${action}`);
  }
}

// ── Retrieve (+ Traverse + Semantic/Hybrid) ──────────────────────────

async function handleRetrieve(
  client: MindGraph,
  args: Record<string, unknown>,
  profile?: string,
): Promise<ToolResult> {
  const {
    action,
    format,
    max_output_chars,
    query,
    start_uid,
    end_uid,
    max_depth,
    direction,
    edge_types,
    exclude_edge_types,
    include_provenance,
    max_nodes,
    node_types,
    layer,
    limit,
    offset,
    include_chunks,
    include_documents,
    include_graph,
    graph_expansion_limit,
    graph_max_depth,
    confidence_min,
    salience_min,
    article_limit,
    valid_at,
    as_of,
    known_on,
    retrieval_mode,
    created_after,
    created_before,
    explain,
    k,
    max_cost,
    max_distance,
    target_uids,
    include_forage,
    agent_id,
  } = args as {
    action: string;
    format?: string;
    max_output_chars?: number;
    query?: string;
    start_uid?: string;
    end_uid?: string;
    target_uids?: string[];
    max_depth?: number;
    direction?: string;
    edge_types?: string[];
    exclude_edge_types?: string[];
    include_provenance?: boolean;
    max_nodes?: number;
    node_types?: string[];
    layer?: string;
    limit?: number;
    offset?: number;
    include_chunks?: boolean;
    include_documents?: boolean;
    include_graph?: boolean;
    include_forage?: boolean;
    graph_expansion_limit?: number;
    graph_max_depth?: number;
    confidence_min?: number;
    salience_min?: number;
    article_limit?: number;
    valid_at?: string;
    as_of?: string;
    known_on?: string;
    retrieval_mode?: "normal" | "exhaustive";
    created_after?: number;
    created_before?: number;
    explain?: boolean;
    k?: number;
    max_cost?: number;
    max_distance?: number;
    agent_id?: string;
  };

  // Rendered-by-default for models; `format: "json"` is the raw escape, and
  // anything the renderer doesn't recognize falls back to the raw response.
  const rendered = (
    raw: unknown,
    render: (value: unknown) => string | undefined,
  ): ToolResult => renderedResult(format, raw, render);

  switch (action) {
    case "context": {
      if (!query) return err("query is required for context retrieval");
      const knownOn = typeof known_on === "string" && known_on.trim() ? known_on.trim() : undefined;
      const response = await client.retrieveContext({
          query,
          node_limit: limit,
          node_types,
          layer,
          // RD2: no include_chunks lets the server decide whether a text read
          // carries source text (MINDGRAPH_CONTEXT_SOURCE_DEFAULT; an omitted
          // chunk_limit is 0 on servers without it). An explicit choice wins.
          ...(include_chunks === undefined || include_chunks === null
            ? {}
            : { chunk_limit: include_chunks ? (limit ?? 5) : 0 }),
          // Scoped by default, never walled: the coding profile drops the
          // document/article leg (the "Bob Work" class of noise) unless the
          // model opts in for a genuinely document-shaped question. Any
          // profile can drop it with include_documents: false (previously a
          // silent no-op outside coding). An EXPLICIT article_limit is at
          // least as clear an opt-in as include_documents:true — it always
          // wins over profile defaults (a coding-profile model reaching for
          // the advertised knob must not get a silent no-op).
          ...(article_limit !== undefined
            ? { article_limit }
            : include_documents === false ||
                (profile === "coding" && !include_documents)
              ? { article_limit: 0 }
              : {}),
          valid_at,
          as_of,
          known_on: knownOn,
          retrieval_mode,
          include_graph,
          ...(include_forage !== undefined ? { include_forage } : {}),
          graph_expansion_limit: graph_expansion_limit ?? 0,
          graph_max_depth: graph_max_depth ?? 2,
          // Evidence plan R2: the server's canonical rendering under a token
          // budget derived from the character budget; the local renderer is
          // the fallback for servers that predate it.
          ...(format === "json"
            ? {}
            : { format: "text", max_tokens: Math.max(256, Math.floor((max_output_chars ?? 24_000) / 4)) }),
      });
      if (knownOn === undefined) return rendered(response, (raw) => renderContext(raw, max_output_chars));
      // A server that predates known_on ignores the field and answers from
      // today's graph. Refuse that answer rather than present it under a date.
      const note = knownOnNote(response);
      if (note === undefined) {
        return err(
          "known_on was ignored: this server does not support the recorded-time read, so its answer is today's graph and is withheld (code: known_on_ignored). Retry without known_on for the current answer.",
        );
      }
      // The server's text does not state the bound; say it above the evidence.
      return rendered(response, (raw) => {
        const body = renderContext(raw, max_output_chars);
        return body === undefined ? undefined : `${note}\n\n${body}`;
      });
    }

    case "text":
      if (!query) return err("query is required for text search");
      return rendered(
        await client.retrieve({
          action: "text",
          query,
          limit,
          node_types,
          layer,
          explain,
          agent_id,
        } as any),
        (raw) => renderNodeList(raw, `Text search: ${query}`, undefined, max_output_chars),
      );

    case "semantic":
      if (!query) return err("query is required for semantic search");
      return rendered(
        await client.retrieve({
          action: "semantic",
          query,
          k: limit,
          node_types,
          layer,
          explain,
          agent_id,
        } as any),
        (raw) => renderNodeList(raw, `Semantic search: ${query}`, undefined, max_output_chars),
      );

    case "hybrid":
      if (!query) return err("query is required for hybrid search");
      return rendered(
        await client.retrieve({
          action: "hybrid",
          query,
          k: limit,
          node_types,
          layer,
          explain,
          agent_id,
        } as any),
        // With explain, per-leg scoring must survive — raw JSON only.
        explain
          ? () => undefined
          : (raw) => renderNodeList(raw, `Hybrid search: ${query}`, undefined, max_output_chars),
      );

    // Structured queries. These go through the generic /retrieve action
    // dispatch rather than the SDK's no-argument convenience methods — the
    // conveniences silently dropped `limit`/`offset` (the tool advertised
    // them; five actions ignored them).
    case "active_goals":
    case "open_questions":
    case "weak_claims":
    case "pending_approvals":
    case "unresolved_contradictions":
      return rendered(
        await client.retrieve({
          action,
          limit,
          offset,
          agent_id,
        } as any),
        (raw) => renderNodeList(raw, action.replace(/_/g, " "), limit, max_output_chars),
      );

    case "curation_counts":
      return ok(await client.retrieve({ action }));

    case "merge_candidates":
      return rendered(
        await client.retrieve({ action, limit: limit ?? 20, offset }),
        (raw) => renderMergeCandidates(raw, max_output_chars),
      );

    case "stale_derivations":
      return rendered(
        await client.retrieve({
          action: "stale_derivations",
          limit,
          offset,
        }),
        (raw) => renderNodeList(raw, "stale derivations", limit, max_output_chars),
      );

    case "preferences":
      // With a query, returns topic-relevant preferences (the semantic leg
      // bridges low lexical overlap); without one, all preferences, most
      // salient first.
      return rendered(
        await client.retrieve({
          action: "preferences",
          ...(query ? { query, k: limit } : {}),
          limit,
          agent_id,
        } as any),
        (raw) => renderNodeList(raw, "Preferences", limit, max_output_chars),
      );

    case "layer":
      if (!layer) return err("layer is required for layer retrieval");
      return rendered(
        await client.retrieve({
          action: "layer",
          layer,
          limit,
          node_types,
          agent_id,
        } as any),
        (raw) => renderNodeList(raw, `Layer: ${layer}`, limit, max_output_chars),
      );

    case "recent":
      return rendered(
        await client.retrieve({
          action: "recent",
          limit,
          node_types,
          confidence_min,
          salience_min,
          created_after,
          created_before,
          agent_id,
        } as any),
        (raw) => renderNodeList(raw, "Recently ingested", limit, max_output_chars),
      );

    // Document inventory
    case "document_index":
      return rendered(
        await client.getNodes({
          node_type: "Document",
          limit: limit ?? 100,
        }),
        (raw) => renderNodeList(raw, "Ingested documents", undefined, max_output_chars),
      );

    // Graph traversal
    case "chain":
      if (!start_uid) return err("start_uid is required for chain traversal");
      return rendered(
        await client.traverse({
          action: "chain",
          start_uid,
          max_depth,
          exclude_edge_types,
          include_provenance,
          max_nodes,
        } as any),
        (raw) => renderTraversal(raw, max_output_chars),
      );

    case "neighborhood":
      if (!start_uid) return err("start_uid is required for neighborhood traversal");
      return rendered(
        await client.traverse({
          action: "neighborhood",
          start_uid,
          max_depth,
          direction,
          edge_types,
          exclude_edge_types,
          include_provenance,
          max_nodes,
        } as any),
        (raw) => renderTraversal(raw, max_output_chars),
      );

    case "path":
      if (!start_uid) return err("start_uid is required for path traversal");
      if (!end_uid) return err("end_uid is required for path traversal");
      return rendered(
        await client.traverse({
          action: "path",
          start_uid,
          end_uid,
          max_depth,
          direction,
          edge_types,
          exclude_edge_types,
          include_provenance,
          max_nodes,
        } as any),
        (raw) => renderTraversal(raw, max_output_chars),
      );

    case "subgraph":
      if (!start_uid) return err("start_uid is required for subgraph traversal");
      return rendered(
        await client.traverse({
          action: "subgraph",
          start_uid,
          max_depth,
          direction,
          edge_types,
          exclude_edge_types,
          include_provenance,
          max_nodes,
        } as any),
        (raw) => renderTraversal(raw, max_output_chars),
      );

    case "top_k_paths":
      if (!start_uid) return err("start_uid is required for top_k_paths");
      if (!end_uid) return err("end_uid is required for top_k_paths");
      return rendered(
        await client.traverse({
          action: "top_k_paths",
          start_uid,
          end_uid,
          k,
          max_hops: max_depth,
          max_cost,
          edge_types,
          exclude_edge_types,
        } as any),
        (raw) => renderTraversal(raw, max_output_chars),
      );

    case "epistemic_support":
      if (!start_uid) return err("start_uid is required for epistemic_support");
      return rendered(
        await client.traverse({
          action: "epistemic_support",
          start_uid,
          k,
          max_hops: max_depth,
        } as any),
        (raw) => renderTraversal(raw, max_output_chars),
      );

    case "forage": {
      if (!query) return err("query is required for forage retrieval");
      const trimmedAsOf = typeof as_of === "string" ? as_of.trim() : "";
      const occurredBefore = trimmedAsOf
        ? /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(trimmedAsOf)
          ? `${trimmedAsOf}~`
          : trimmedAsOf
        : undefined;
      return rendered(
        await client.retrieve({
          action: "forage",
          query,
          k: k ?? limit,
          ...(occurredBefore ? { occurred_before: occurredBefore } : {}),
        }),
        (raw) => renderTraversal(raw, max_output_chars),
      );
    }

    case "pareto_paths":
      if (!start_uid) return err("start_uid is required for pareto_paths");
      return rendered(
        await client.traverse({
          action: "pareto_paths",
          start_uid,
          end_uid,
          max_hops: max_depth,
        }),
        (raw) => renderTraversal(raw, max_output_chars),
      );

    case "atms_support":
      if (!start_uid) return err("start_uid is required for atms_support");
      return rendered(
        await client.traverse({
          action: "atms_support",
          start_uid,
          target_uids,
          max_hops: max_depth,
        }),
        (raw) => renderTraversal(raw, max_output_chars),
      );

    case "cycles":
      if (!start_uid) return err("start_uid is required for cycles");
      return rendered(
        await client.traverse({
          action: "cycles",
          start_uid,
          target_uids,
          edge_types,
          max_hops: max_depth,
        }),
        (raw) => renderTraversal(raw, max_output_chars),
      );

    case "thematic_highways":
      if (!start_uid) return err("start_uid is required for thematic_highways");
      return rendered(
        await client.traverse({
          action: "thematic_highways",
          start_uid,
          k: k ?? limit,
          max_distance,
        }),
        (raw) => renderTraversal(raw, max_output_chars),
      );

    default:
      return err(`Unknown retrieve action: ${action}`);
  }
}

// ── Ingest ────────────────────────────────────────────────────────────

/** `job_status` for one job: an immediate read, or a bounded wait with
 * progress when `wait_seconds` is given. */
async function jobStatus(
  client: MindGraph,
  jobId: string,
  waitSeconds: unknown,
  runtime: ToolRuntime,
): Promise<ToolResult> {
  const wait = clampWaitSeconds(waitSeconds, runtime.maxWaitSeconds);
  if (wait === 0) return ok(await client.getJob(jobId));
  const waited = await waitForJob(() => client.getJob(jobId), wait, runtime);
  const job = waited.job && typeof waited.job === "object" ? waited.job : { job: waited.job };
  return ok({
    ...job,
    waited_seconds: waited.waited_seconds,
    ...(waited.still_running
      ? {
          still_running: true,
          next: "The job is still running. Call job_status again with wait_seconds to keep waiting.",
        }
      : {}),
  });
}

/** Read-only `document_status` (`document-status.v1`): immediate read, or a
 * bounded wait with progress and attempt pinning when `wait_seconds` is given. */
async function documentStatus(
  client: MindGraph,
  documentUid: string,
  args: { attempt_id?: unknown; until?: unknown; wait_seconds?: unknown },
  runtime: ToolRuntime,
): Promise<ToolResult> {
  if (
    args.until !== undefined &&
    args.until !== "lexical" &&
    args.until !== "vector" &&
    args.until !== "extraction"
  ) {
    return err("until must be one of 'lexical', 'vector', or 'extraction'");
  }
  if (args.attempt_id !== undefined && (typeof args.attempt_id !== "string" || !args.attempt_id)) {
    return err("attempt_id must be a non-empty string when provided");
  }

  const statusClient = client as unknown as {
    baseUrl?: unknown;
    headers?: unknown;
    telemetrySurface?: unknown;
    getDocumentStatus?: (
      uid: string,
      opts?: { signal?: AbortSignal },
    ) => Promise<DocumentStatusPayload>;
    request?: <T>(method: string, path: string) => Promise<T>;
  };

  const hasDirectTransport =
    typeof statusClient.baseUrl === "string" &&
    !!statusClient.headers &&
    typeof statusClient.headers === "object" &&
    !Array.isArray(statusClient.headers) &&
    !Object.prototype.hasOwnProperty.call(client, "getDocumentStatus");

  const statusPath = `/ingest/document/${encodeURIComponent(documentUid)}/status`;

  const fetchStatusRawOnce = async (
    remainingMs: number,
    signal?: AbortSignal,
  ): Promise<RawDocumentStatusResponse> => {
    const baseUrl = (statusClient.baseUrl as string).replace(/\/$/, "");
    const headers: Record<string, string> = {
      ...(statusClient.headers as Record<string, string>),
      ...(typeof statusClient.telemetrySurface === "string"
        ? { "X-MindGraph-Surface": statusClient.telemetrySurface }
        : {}),
    };
    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, remainingMs);
    try {
      const res = await fetch(`${baseUrl}${statusPath}`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = text;
      }
      return {
        status: res.status,
        body: parsed,
        retryAfter: res.headers.get("retry-after"),
      };
    } catch (error) {
      if (timedOut && !signal?.aborted) {
        throw new MindGraphError(`GET ${statusPath} timed out after ${remainingMs}ms`, 0, {
          code: "timeout",
          retriable: false,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
    }
  };

  const fetchStatus = async (
    remainingMs: number,
    signal?: AbortSignal,
  ): Promise<RawDocumentStatusResponse | DocumentStatusPayload> => {
    if (hasDirectTransport) {
      return fetchStatusRawOnce(remainingMs, signal);
    }
    let raw: unknown;
    if (typeof statusClient.getDocumentStatus === "function") {
      raw = await statusClient.getDocumentStatus(documentUid, { signal });
    } else if (typeof statusClient.request === "function") {
      // Compatibility bridge while npm still resolves mindgraph ^0.18.0.
      raw = await statusClient.request("GET", statusPath);
    } else {
      throw new Error("Document status inspection requires mindgraph SDK >= 0.19.0");
    }
    if (!isDocumentStatusPayload(raw)) {
      throw new MindGraphError("Incompatible document status response", 200, {
        code: "incompatible_response",
        retriable: false,
      });
    }
    return raw;
  };

  const wait = clampWaitSeconds(args.wait_seconds, runtime.maxWaitSeconds);
  if (wait === 0) {
    if (hasDirectTransport) {
      const res = await fetchStatusRawOnce(30_000, runtime.signal);
      if (res.status !== 200) {
        throw new MindGraphError(
          `GET ${statusPath} failed: ${res.status}`,
          res.status,
          res.body,
        );
      }
      if (!isDocumentStatusPayload(res.body)) {
        throw new MindGraphError("Incompatible document status response", 200, {
          code: "incompatible_response",
          retriable: false,
        });
      }
      return ok(res.body);
    }
    return ok(await fetchStatus(30_000, runtime.signal));
  }

  const outcome = await waitForDocumentStatus(
    documentUid,
    fetchStatus,
    wait,
    {
      attemptId: args.attempt_id as string | undefined,
      until: args.until as ReadinessDimension | undefined,
    },
    runtime,
  );

  if (outcome.kind === "ready") {
    return ok({
      ...outcome.status,
      waited_seconds: outcome.waited_seconds,
    });
  }
  if (outcome.kind === "still_running") {
    return ok({
      ...outcome.status,
      waited_seconds: outcome.waited_seconds,
      still_running: true,
      next: "The document is still processing. Call document_status again with document_uid, attempt_id, and wait_seconds to keep waiting.",
    });
  }

  const payload = {
    error: outcome.message,
    code: outcome.code,
    document_uid: outcome.document_uid,
    ...(outcome.expected_attempt_id !== undefined
      ? { expected_attempt_id: outcome.expected_attempt_id }
      : {}),
    ...(outcome.observed_attempt_id !== undefined
      ? { observed_attempt_id: outcome.observed_attempt_id }
      : {}),
    ...(outcome.dimension !== undefined ? { dimension: outcome.dimension } : {}),
    last_status: outcome.last_status,
    waited_seconds: outcome.waited_seconds,
    retriable: false,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

async function handleIngest(
  client: MindGraph,
  args: Record<string, unknown>,
  runtime: ToolRuntime = {},
): Promise<ToolResult> {
  const {
    action,
    content,
    title,
    source_uri,
    source, // deprecated alias for source_uri (kept for cached tool schemas)
    content_type,
    document_type,
    layers,
    ontology_schema_id,
    participants,
    occurred_at,
    context,
    document_uid,
    chunk_index,
    chunk_size,
    chunk_overlap,
    job_id,
    format,
    agent_id,
  } = args as {
    action: string;
    content?: string;
    title?: string;
    source_uri?: string;
    source?: string;
    content_type?: string;
    document_type?: string;
    layers?: string[];
    ontology_schema_id?: string;
    participants?: Array<{ name: string; organization?: string; role?: string }>;
    occurred_at?: string;
    context?: string;
    document_uid?: string;
    chunk_index?: number;
    chunk_size?: number;
    chunk_overlap?: number;
    job_id?: string;
    format?: string;
    agent_id?: string;
  };

  const src = source_uri ?? source;

  // C15: "ontology" is a targeting flag, not a cognitive layer. The server's
  // `cognitive_pass_layers` strips it and returns an empty extraction when the
  // list empties, so forwarding it raw produced a green job over an empty graph:
  // `["reality", "epistemic", "ontology"]` ran cognitive extraction but zero
  // domain-object extraction, and `["ontology"]` alone chunked, embedded, billed
  // and reported `nodes_created: 0` with no error at all. The dashboard already
  // performs this translation (ingest/layer-selection.ts); MCP was the only
  // client forwarding it unchanged.
  const targetsOntology = Array.isArray(layers) && layers.includes("ontology");
  const cognitiveLayers = targetsOntology
    ? (layers as string[]).filter((layer) => layer !== "ontology")
    : layers;
  if (targetsOntology && !ontology_schema_id) {
    return err(
      "layers included 'ontology' but no ontology_schema_id was supplied. " +
        "Typed Layer-7 extraction is driven by ontology_schema_id, not by the " +
        "layers list — pass the schema id, or drop 'ontology' from layers."
    );
  }
  // Only cognitive layers reach the server. Omit the list entirely when the
  // caller asked for domain objects alone, and say so with ontology_only, so
  // the server does not fall back to its per-document-type defaults.
  const forwardedLayers =
    Array.isArray(cognitiveLayers) && cognitiveLayers.length === 0
      ? undefined
      : cognitiveLayers;
  const ontologyOnly = targetsOntology && forwardedLayers === undefined;

  switch (action) {
    case "chunk":
      if (!content) return err("content is required for chunk ingestion");
      return ok(
        await client.ingestChunk({
          content,
          label: title,
          document_uid,
          chunk_index,
          // `/ingest/chunk` runs its ontology pass inline from
          // ontology_schema_id alone and has no ontology_only switch.
          layers: forwardedLayers,
          agent_id,
          ontology_schema_id,
        } as any)
      );

    case "document":
      if (!content) return err("content is required for document ingestion");
      return ok(
        await client.ingestDocument({
          content,
          title,
          source_uri: src,
          content_type,
          document_type,
          layers: forwardedLayers,
          ontology_schema_id,
          ...(ontologyOnly ? { ontology_only: true } : {}),
          participants,
          occurred_at,
          context,
          chunk_size,
          chunk_overlap,
          agent_id,
        } as any)
      );

    case "session":
      if (!content) return err("content is required for session ingestion");
      return ok(
        await client.ingestSession({
          content,
          title,
          layers: forwardedLayers,
          ontology_schema_id,
          ...(ontologyOnly ? { ontology_only: true } : {}),
          participants,
          occurred_at,
          context,
          chunk_size,
          chunk_overlap,
          agent_id,
        } as any)
      );

    case "job_status":
      if (job_id) {
        return jobStatus(client, job_id, args.wait_seconds, runtime);
      }
      // The bare list was unbounded raw JSON of every job ever; render it
      // newest-first and capped (format:"json" returns the full raw list).
      return renderedResult(format, await client.listJobs(), renderJobs);

    case "document_status":
      if (!document_uid) {
        return err("document_uid is required for action='document_status'");
      }
      return documentStatus(
        client,
        document_uid,
        {
          attempt_id: args.attempt_id,
          until: args.until,
          wait_seconds: args.wait_seconds,
        },
        runtime,
      );

    default:
      return err(`Unknown ingest action: ${action}`);
  }
}

async function handleSynthesize(
  client: MindGraph,
  args: Record<string, unknown>,
  runtime: ToolRuntime = {},
): Promise<ToolResult> {
  const { action, project_uid, signals, target_types, job_id, format } =
    args as {
      action: string;
      project_uid?: string;
      signals?: string;
      target_types?: string;
      job_id?: string;
      format?: string;
    };

  switch (action) {
    case "signals":
      if (!project_uid)
        return err("project_uid is required for action='signals'");
      return renderedResult(
        format,
        await client.signals(project_uid, { signals, target_types }),
        renderSignals,
      );

    case "run":
      if (!project_uid)
        return err("project_uid is required for action='run'");
      return ok(await client.runSynthesis(project_uid));

    case "job_status":
      if (!job_id) return err("job_id is required for action='job_status'");
      return jobStatus(client, job_id, (args as { wait_seconds?: unknown }).wait_seconds, runtime);

    default:
      return err(`Unknown synthesize action: ${action}`);
  }
}

// ── Ontology (Layer 7) ───────────────────────────────────────────────

async function handleOntology(
  client: MindGraph,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const {
    action,
    schema_id,
    query,
    object_types,
    object_type,
    uid,
    depth,
    include_cognitive_context,
    include_sources,
    limit,
    status,
    proposal_id,
    feedback,
    reason,
    from_uid,
    to_uid,
    relation_type,
    fields,
    source_uids,
    format,
    agent_id,
  } = args as {
    action: string;
    schema_id?: string;
    query?: string;
    object_types?: string[];
    object_type?: string;
    uid?: string;
    depth?: number;
    include_cognitive_context?: boolean;
    include_sources?: boolean;
    limit?: number;
    status?: string;
    proposal_id?: string;
    feedback?: string;
    reason?: string;
    from_uid?: string;
    to_uid?: string;
    relation_type?: string;
    fields?: Record<string, unknown>;
    source_uids?: string[];
    format?: string;
    agent_id?: string;
  };

  switch (action) {
    case "schemas":
      return ok(await client.listOntologySchemas());

    case "schema":
      if (!schema_id) return err("schema_id is required for action='schema'");
      return ok(await client.getOntologySchema(schema_id));

    case "query": {
      if (!query) return err("query is required for action='query'");
      if (!schema_id) {
        return err(
          "schema_id is required for action='query' (use action='schemas' to find the active schema)"
        );
      }
      return renderedResult(
        format,
        await client.queryOntology({
          query,
          schema_id,
          object_types,
          include_cognitive_context: include_cognitive_context ?? true,
          include_sources: include_sources ?? true,
          depth,
          limit,
        }),
        renderOntologyAnswer,
      );
    }

    case "search":
      if (!query) return err("query is required for action='search'");
      return renderedResult(
        format,
        await client.searchDomainObjects(query, {
          schema_id,
          object_types,
          limit,
        }),
        (raw) => renderObjectList(raw, `Domain search: ${query}`),
      );

    case "objects":
      if (!schema_id) return err("schema_id is required for action='objects'");
      return renderedResult(
        format,
        await client.listDomainObjects({ schema_id, object_type, limit }),
        (raw) => renderObjectList(raw, `Domain objects${object_type ? `: ${object_type}` : ""}`),
      );

    case "object":
      if (!uid) return err("uid is required for action='object'");
      return renderedResult(
        format,
        await client.getDomainObject(uid),
        (raw) => renderNodeList([raw], "Domain object"),
      );

    case "object_context":
      if (!uid) return err("uid is required for action='object_context'");
      return renderedResult(
        format,
        await client.getDomainObjectContext(uid, depth),
        renderOntologyAnswer,
      );

    case "proposals":
      return ok(
        await client.listOntologyProposals({
          status: status ?? "pending",
          schema_id,
          object_type,
          limit,
        })
      );

    case "proposal":
      if (!proposal_id) return err("proposal_id is required for action='proposal'");
      return ok(await client.getOntologyProposal(proposal_id));

    case "approve":
      if (!proposal_id) return err("proposal_id is required for action='approve'");
      return ok(await client.approveOntologyProposal(proposal_id, { feedback }));

    case "reject":
      if (!proposal_id) return err("proposal_id is required for action='reject'");
      return ok(await client.rejectOntologyProposal(proposal_id, reason));

    case "link": {
      if (!from_uid || !to_uid || !relation_type) {
        return err(
          "from_uid, to_uid, and relation_type are required for action='link'"
        );
      }
      return ok(
        await client.linkDomainObjects({
          from_uid,
          to_uid,
          relation_type,
          fields,
          agent_id,
        })
      );
    }

    case "extract": {
      if (!schema_id) return err("schema_id is required for action='extract'");
      if (!source_uids?.length) {
        return err("source_uids is required for action='extract'");
      }
      return ok(
        await client.extractOntology({
          ontology_schema_id: schema_id,
          source_uids,
        })
      );
    }

    default:
      return err(`Unknown ontology action: ${action}`);
  }
}
