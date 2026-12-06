import { createHash } from "node:crypto";

export type GovernanceGateResult =
  | { allowed: true }
  | {
      allowed: false;
      message: string;
      decision?: string;
      approval_uid?: string;
      policy?: string;
      /** Why the call was refused, for callers that branch on it. */
      code?: string;
      /** The checkpoint's HTTP status, when it answered. */
      status?: number;
      /** True only when the same call may succeed if tried again unchanged. */
      retriable?: boolean;
      /** The permission a refused credential lacks. */
      scope?: string;
      plan?: string;
      limit?: number;
    };

/**
 * Where the checkpoint's credential came from. It picks the remedy a refusal
 * names: a desktop sign-in is renewed by signing in again, an API key by
 * using another key, and a hosted connector by reconnecting it.
 */
export type CredentialSource = "device_grant" | "api_key" | "hosted" | "none";

type Capability = "unknown" | "supported" | "unsupported";

// An "unsupported" verdict is a fail-open: we stop gating because the server
// told us it has no governance to gate with. Latching that for the life of the
// process means a server that gains governance — or a probe that was answered
// by a broken deployment — never starts being enforced again. The latch is
// therefore a lease, not a decision, and re-probes when it expires.
const UNSUPPORTED_LEASE_MS = 5 * 60 * 1000;

/**
 * The capability latch. The stdio server has one per process; the hosted
 * server keeps one per org so a governance-less tenant never fails another
 * tenant open.
 */
export interface GovernanceLatch {
  capability: Capability;
  unsupportedUntil: number;
  unsupportedLogged: boolean;
  /** Recent permits: check key → expiry (epoch ms). Created on first use. */
  permits?: Map<string, number>;
}

export function createGovernanceLatch(): GovernanceLatch {
  return { capability: "unknown", unsupportedUntil: 0, unsupportedLogged: false, permits: new Map() };
}

const DEFAULT_LATCH = createGovernanceLatch();

// A blip on the probe must not read as a policy verdict. Transient conditions
// are retried before the gate fails closed; anything still failing after the
// last attempt is a real failure and is refused.
const DEFAULT_RETRY_DELAYS_MS = [150, 600];

/** The whole check, every retry included, ends within this. A stalled server
 * otherwise held a tool call for undici's 300 s per attempt. */
export const GOVERNANCE_BUDGET_MS = 20_000;

/**
 * A permit is reused for the same question for this long, so a burst of
 * identical calls costs one check (each check is a metered request). A deny,
 * an approval request or a permit that carries a duty is never reused.
 */
export const PERMIT_TTL_MS = 60_000;
const PERMIT_CACHE_MAX = 512;

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Settle with `work`, or reject as soon as `signal` aborts, whichever is
 * first: a fetch implementation that ignores the signal still cannot stall. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

// `log` is discharged by the server's synchronous PolicyDecision write and
// `require_approval` is enforced by blocking with its durable handle. This
// standalone adapter has no trusted delivery channel for `notify`, so it must
// fail closed instead of pretending the duty ran.
const KNOWN_DUTIES = new Set(["log", "require_approval"]);

function headers(apiKey: string, orgId?: string): Record<string, string> {
  const value: Record<string, string> = {
    authorization: `Bearer ${apiKey}`,
    "content-type": "application/json",
  };
  if (orgId) value["x-mindgraph-org"] = orgId;
  return value;
}

/** A MindGraph error body: a JSON object whose `error` is a string. */
interface ErrorBody {
  error: string;
  code?: string;
  [key: string]: unknown;
}

function errorBody(body: string): ErrorBody | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (typeof record.error !== "string") return undefined;
    return {
      ...record,
      error: record.error,
      code: typeof record.code === "string" ? record.code : undefined,
    };
  } catch {
    return undefined;
  }
}

function unsupportedResponse(status: number, body: string): boolean {
  // A route the server does not have answers 404 or 405 with an empty or
  // foreign body. A MindGraph error body is the checkpoint's own answer (a
  // target this credential cannot see, say), never "no governance here".
  if (status === 404 || status === 405) return errorBody(body) === undefined;
  if (status !== 400) return false;
  // A coded 400 says exactly what failed: only an unknown action or act means
  // an older server. A malformed policy (invalid_governance_check) must never
  // fail open because its message happens to contain "unknown action".
  const code = errorBody(body)?.code;
  if (code) return code === "unknown_action" || code === "invalid_governance_action";
  const lower = body.toLowerCase();
  return (
    lower.includes("unknown governance action") ||
    lower.includes("unknown action") ||
    lower.includes("invalid_governance_action")
  );
}

/** Reset only for deterministic tests (the latch and its permit cache). */
export function resetGovernanceCapability(): void {
  Object.assign(DEFAULT_LATCH, createGovernanceLatch());
}

export interface GovernanceConfig {
  baseUrl: string;
  apiKey: string;
  orgId?: string;
  agentId: string;
  fetchImpl?: typeof fetch;
  disabled?: boolean;
  /** Extra audit context merged into the check — e.g. the resource URI. */
  context?: Record<string, unknown>;
  /** Overridden only by tests, to keep the retry path fast. */
  retryDelaysMs?: number[];
  /** Total time for the check; overridden only by tests. */
  budgetMs?: number;
  /** Capability latch to use; defaults to the process-wide one. */
  latch?: GovernanceLatch;
  /** Where `apiKey` came from. Default: `api_key` when one is set, else `none`. */
  credential?: CredentialSource;
}

export type ToolMutability = "read" | "write";

/** What a generated ontology tool does, from the manifest's descriptor. */
export interface GeneratedOperation {
  maps_to: string;
}

// Every operation the ontology manifest publishes is a read (search, point
// read, context, relation traversal, structured query). An operation this
// client does not know is treated as a write.
const GENERATED_READ_OPERATIONS = new Set([
  "search",
  "object",
  "object_context",
  "related",
  "structured_query",
]);

const PLAN_READ_ACTIONS = new Set([
  "get_plan",
  "get_executions",
  "get_pending",
  "get_decisions",
  "get_assessments",
  "resume_work",
]);
// The read actions of mindgraph_ontology, by the names its schema publishes.
// approve, reject, link and extract write.
const ONTOLOGY_READ_ACTIONS = new Set([
  "schemas",
  "schema",
  "query",
  "search",
  "objects",
  "object",
  "object_context",
  "proposals",
  "proposal",
]);

/** Conservative action-aware mutability for governance checks. */
export function toolMutability(
  toolName: string,
  action: string | undefined,
  detail: { scope?: unknown; generated?: GeneratedOperation } = {},
): ToolMutability {
  // A generated ontology tool is classified by what its descriptor maps to;
  // its name carries a hash, not a verb.
  if (detail.generated) {
    return GENERATED_READ_OPERATIONS.has(detail.generated.maps_to) ? "read" : "write";
  }
  // scope:"workspace" resolves the declared repositories and may anchor
  // their identities, so it is not a pure read.
  if (toolName === "mindgraph_memory") return detail.scope === "workspace" ? "write" : "read";
  // Every action of the hosted skill tool reads the member's own skills.
  if (toolName === "mindgraph_skill") return "read";
  if (toolName === "mindgraph_retrieve") return "read";
  // Every navigation move is a read (recursive-navigation D8).
  if (toolName === "mindgraph_navigate") return "read";
  // Hosted-mode search/fetch (D5) are graph reads.
  if (toolName === "search" || toolName === "fetch") return "read";
  // Both actions mutate: remember writes/upserts, forget tombstones.
  if (toolName === "mindgraph_remember") return "write";
  if (toolName === "mindgraph_series_query") return "read";
  if (toolName === "mindgraph_plan") {
    return action && PLAN_READ_ACTIONS.has(action) ? "read" : "write";
  }
  if (toolName === "mindgraph_commit") {
    return action === "get_open_decisions" ? "read" : "write";
  }
  if (toolName === "mindgraph_ingest") {
    return action === "job_status" || action === "document_status" ? "read" : "write";
  }
  if (toolName === "mindgraph_synthesize") {
    return action === "signals" || action === "job_status" ? "read" : "write";
  }
  if (toolName === "mindgraph_code") {
    return action === "anchor" ? "write" : "read";
  }
  if (toolName === "mindgraph_sync") {
    return action === "scan" || action === "status" ? "read" : "write";
  }
  if (toolName === "mindgraph_ontology") {
    return action && ONTOLOGY_READ_ACTIONS.has(action) ? "read" : "write";
  }
  return "write";
}

const UID_FIELDS = [
  "uid",
  "source_uid",
  "entity_uid",
  "series_uid",
  "session_uid",
  "work_uid",
  "goal_uid",
  "project_uid",
  "task_uid",
  "plan_uid",
  "step_uid",
  "target_uid",
  "execution_uid",
  "executor_uid",
  "affordance_uid",
  "produces_node_uid",
  "filter_plan_uid",
  "parent_uid",
  "decision_uid",
  "chosen_option_uid",
  "governed_uid",
  "approval_uid",
  "requires_plan_uid",
  "start_uid",
  "end_uid",
] as const;
const UID_ARRAY_FIELDS = [
  "related_uids",
  "depends_on_uids",
  "summarizes_uids",
  "informs_uid",
  "target_uids",
  "anchor_uids",
  "scope_uids",
  "produces_node_uids",
] as const;

export function governanceTarget(
  toolName: string,
  args: Record<string, unknown>,
  generated?: GeneratedOperation,
): {
  tool_name: string;
  action?: string;
  mutability: ToolMutability;
  target_uids: string[];
} {
  const action = typeof args.action === "string" ? args.action : undefined;
  const targetUids = new Set<string>();
  for (const field of UID_FIELDS) {
    const value = args[field];
    if (typeof value === "string" && value.length > 0) targetUids.add(value);
  }
  for (const field of UID_ARRAY_FIELDS) {
    const value = args[field];
    if (!Array.isArray(value)) continue;
    for (const uid of value) {
      if (typeof uid === "string" && uid.length > 0) targetUids.add(uid);
    }
  }
  return {
    tool_name: toolName,
    ...(action ? { action } : {}),
    mutability: toolMutability(toolName, action, { scope: args.scope, generated }),
    target_uids: [...targetUids],
  };
}

// ── Refusal texts ─────────────────────────────────────────────────────
// Each names the cause the server reported and the one remedy that fits the
// credential in use. None suggests MINDGRAPH_GOVERNANCE=off: turning policy
// off cannot fix a credential the server refused.

export const SIGN_IN_AGAIN_TEXT =
  "Sign in again: open MindGraph in the app launcher, or run /usr/bin/mindgraph-mcp desktop welcome.";

/** The permission Cloud's scope gate says a credential lacks, if that is the refusal. */
export function missingScope(body: unknown): string | undefined {
  const error =
    typeof body === "string"
      ? body
      : body && typeof body === "object" && typeof (body as Record<string, unknown>).error === "string"
        ? ((body as Record<string, unknown>).error as string)
        : undefined;
  return error?.match(/lacks required '([^']+)' scope/)?.[1];
}

function credentialOf(config: GovernanceConfig): CredentialSource {
  return config.credential ?? (config.apiKey ? "api_key" : "none");
}

function quoted(error: ErrorBody | undefined, status: number): string {
  const detail = error?.error.trim();
  return `HTTP ${status}${error?.code ? ` ${error.code}` : ""}${detail ? `: ${detail}` : ""}`;
}

/** A 429 that names a plan limit: retrying cannot help until the plan changes. */
function planLimit(status: number, body: string): ErrorBody | undefined {
  if (status !== 429) return undefined;
  const error = errorBody(body);
  return error && typeof error.limit === "number" ? error : undefined;
}

function planLimitRefusal(error: ErrorBody): GovernanceGateResult {
  const limit = error.limit as number;
  const plan = typeof error.plan === "string" && error.plan ? error.plan : undefined;
  const its = plan ? `its ${plan}` : "its";
  const base = { allowed: false as const, status: 429, retriable: false, limit, ...(plan ? { plan } : {}) };
  if (error.error === "monthly API call limit exceeded") {
    return {
      ...base,
      code: "quota_exceeded",
      message:
        `This organization has used ${its} allowance of ${limit} API calls this month. ` +
        `Nothing was saved. MindGraph works again when the allowance resets or the plan changes.`,
    };
  }
  if (error.error === "node limit exceeded") {
    return {
      ...base,
      code: "node_limit_exceeded",
      message:
        `This organization has reached ${its} limit of ${limit} nodes, so MindGraph refuses ` +
        `tool calls. Nothing was saved. Remove nodes or change the plan.`,
    };
  }
  if (error.error === "storage limit exceeded") {
    return {
      ...base,
      code: "storage_limit_exceeded",
      message:
        `This organization has reached ${its} storage limit (${limit} bytes), so MindGraph ` +
        `refuses tool calls. Nothing was saved. Remove data or change the plan.`,
    };
  }
  return {
    ...base,
    code: error.code ?? "limit_exceeded",
    message: `MindGraph refused this call: ${error.error} (limit ${limit}). Nothing was saved.`,
  };
}

function refusal(
  status: number,
  body: string,
  config: GovernanceConfig,
): GovernanceGateResult & { allowed: false } {
  const error = errorBody(body);
  const credential = credentialOf(config);
  const notRun = "The tool call was not run.";
  if (status === 401) {
    const base = { allowed: false as const, status, retriable: false };
    if (credential === "device_grant") {
      return { ...base, code: "needs_sign_in", message: SIGN_IN_AGAIN_TEXT };
    }
    if (credential === "hosted") {
      return {
        ...base,
        code: "needs_sign_in",
        message: `Your MindGraph sign-in has expired (${quoted(error, status)}). Reconnect MindGraph in this app, then try again.`,
      };
    }
    if (credential === "api_key") {
      return {
        ...base,
        code: "invalid_credential",
        message: `MindGraph rejected this API key (${quoted(error, status)}). It may be revoked or mistyped; use a valid key. ${notRun}`,
      };
    }
    return {
      ...base,
      code: "invalid_credential",
      message: `MindGraph at ${config.baseUrl} requires a credential (${quoted(error, status)}). Set MINDGRAPH_API_KEY to a key for that server. ${notRun}`,
    };
  }
  if (status === 403) {
    const base = { allowed: false as const, status, retriable: false };
    if (error?.code === "agent_identity_mismatch") {
      const message =
        credential === "device_grant"
          ? "This MindGraph client sent an agent id this sign-in does not allow. Update MindGraph."
          : credential === "hosted"
            ? `This MindGraph connector sent an agent id this sign-in does not allow. ${notRun}`
            : "This API key is bound to a managed agent. Use an unbound key, or set MINDGRAPH_AGENT_ID to the bound agent's id.";
      return { ...base, code: "agent_identity_mismatch", message };
    }
    const scope = missingScope(error);
    if (scope) {
      return {
        ...base,
        code: "missing_scope",
        scope,
        message: `This credential lacks the '${scope}' permission (a read-only key cannot run tools).`,
      };
    }
    return {
      ...base,
      code: error?.code ?? "forbidden",
      message: `MindGraph refused this credential (${quoted(error, status)}). ${notRun}`,
    };
  }
  if (status === 400 && error?.code === "invalid_governance_check") {
    // The checkpoint could not evaluate the call. A suspended agent is the
    // one cause the policy text would misname.
    if (/suspended or tombstoned/.test(error.error)) {
      return {
        allowed: false,
        status,
        retriable: false,
        code: "agent_suspended",
        message: `This agent is suspended or archived in MindGraph, so its tool calls are refused. Ask an admin to reactivate it. ${notRun}`,
      };
    }
    return {
      allowed: false,
      status,
      retriable: false,
      code: "invalid_governance_check",
      message:
        "A policy in this organization is malformed, so tool calls cannot be checked. Ask an admin." +
        (error.error ? ` (${error.error})` : ""),
    };
  }
  return {
    allowed: false,
    status,
    retriable: isTransientStatus(status),
    code: error?.code ?? "governance_check_failed",
    message: `MindGraph governance check failed (${quoted(error, status)}). ${notRun}`,
  };
}

// ── Permit cache ──────────────────────────────────────────────────────

/** One key per exact question: server, org, credential (hashed with the rest,
 * never stored), and the whole check body (agent, tool, action, mutability,
 * target uids and audit context). A permit for one target is not one for
 * another. */
function permitKey(config: GovernanceConfig, checkBody: string): string {
  return createHash("sha256")
    .update(JSON.stringify([config.baseUrl, config.orgId ?? "", config.apiKey, checkBody]))
    .digest("hex");
}

function cachedPermit(latch: GovernanceLatch, key: string, now: number): boolean {
  const until = latch.permits?.get(key);
  if (until === undefined) return false;
  if (now < until) return true;
  latch.permits!.delete(key);
  return false;
}

function rememberPermit(latch: GovernanceLatch, key: string, now: number): void {
  const permits = (latch.permits ??= new Map());
  permits.delete(key);
  permits.set(key, now + PERMIT_TTL_MS);
  if (permits.size <= PERMIT_CACHE_MAX) return;
  for (const [entry, until] of permits) {
    if (until <= now) permits.delete(entry);
  }
  // Still full: drop the oldest entries (a Map iterates in insertion order).
  for (const entry of permits.keys()) {
    if (permits.size <= PERMIT_CACHE_MAX) break;
    permits.delete(entry);
  }
}

export async function checkMcpGovernance(
  toolName: string,
  args: Record<string, unknown>,
  config: GovernanceConfig,
  generated?: GeneratedOperation,
): Promise<GovernanceGateResult> {
  if (config.disabled) return { allowed: true };
  const latch = config.latch ?? DEFAULT_LATCH;
  if (latch.capability === "unsupported") {
    if (Date.now() < latch.unsupportedUntil) return { allowed: true };
    // Lease expired — probe again rather than stay ungoverned forever.
    latch.capability = "unknown";
  }
  const checkBody = JSON.stringify({
    action: "check",
    act: "tool_invoke",
    agent_id: String(args.agent_id || config.agentId),
    target: governanceTarget(toolName, args, generated),
    context: { adapter: "mindgraph-mcp", ...config.context },
    tier: "checkpoint",
  });
  const key = permitKey(config, checkBody);
  if (cachedPermit(latch, key, Date.now())) return { allowed: true };

  const fetchImpl = config.fetchImpl ?? fetch;
  const retryDelays = config.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const budgetMs = config.budgetMs ?? GOVERNANCE_BUDGET_MS;
  const deadline = AbortSignal.timeout(budgetMs);
  let response: Response | undefined;
  let body = "";
  let lastFailure = "";
  let attempts = 0;

  for (let attempt = 0; attempt <= retryDelays.length && !deadline.aborted; attempt++) {
    attempts = attempt + 1;
    try {
      const candidate = await untilAborted(
        fetchImpl(`${config.baseUrl.replace(/\/$/, "")}/agent/governance`, {
          method: "POST",
          headers: headers(config.apiKey, config.orgId),
          body: checkBody,
          signal: deadline,
        }),
        deadline,
      );
      const candidateBody = await untilAborted(candidate.text(), deadline);
      if (
        isTransientStatus(candidate.status) &&
        !planLimit(candidate.status, candidateBody) &&
        attempt < retryDelays.length
      ) {
        lastFailure = `HTTP ${candidate.status}`;
        await sleep(retryDelays[attempt], deadline);
        continue;
      }
      response = candidate;
      body = candidateBody;
      break;
    } catch (error) {
      if (deadline.aborted) break;
      lastFailure = error instanceof Error ? error.message : String(error);
      if (attempt < retryDelays.length) {
        await sleep(retryDelays[attempt], deadline);
        continue;
      }
    }
  }

  if (!response) {
    // Unreachable after retries. The adapter cannot tell "permitted" from
    // "denied", so it refuses — an unevaluated policy is not a permit. The
    // message must name CONNECTIVITY, not policy: the old wording read as a
    // governance denial and steered callers toward MINDGRAPH_GOVERNANCE=off,
    // which cannot help when the server itself is down — the graph call
    // would fail identically.
    const cause = deadline.aborted
      ? `no answer within ${budgetMs / 1000} s${lastFailure ? `; last: ${lastFailure}` : ""}`
      : lastFailure;
    return {
      allowed: false,
      code: "unreachable",
      retriable: true,
      message:
        `MindGraph at ${config.baseUrl} is unreachable (${cause}; ` +
        `${attempts} ${attempts === 1 ? "attempt" : "attempts"}). The tool call was NOT evaluated ` +
        `against policy and NOT executed — this is a connectivity failure, ` +
        `not a governance denial. Check the network and MINDGRAPH_BASE_URL, ` +
        `then retry.`,
    };
  }

  if (!response.ok) {
    if (latch.capability === "unknown" && unsupportedResponse(response.status, body)) {
      latch.capability = "unsupported";
      latch.unsupportedUntil = Date.now() + UNSUPPORTED_LEASE_MS;
      if (!latch.unsupportedLogged) {
        latch.unsupportedLogged = true;
        console.error(
          `[mindgraph-mcp] This MindGraph server does not implement the governance ` +
            `checkpoint (HTTP ${response.status}); tool calls proceed ungoverned. ` +
            `Re-probing every ${Math.round(UNSUPPORTED_LEASE_MS / 60000)} minutes.`
        );
      }
      return { allowed: true };
    }
    // Distinct from "no governance here": the server has a checkpoint and
    // refused this call or this credential. Failing open would hand the
    // caller exactly the bypass the policy exists to prevent.
    const limited = planLimit(response.status, body);
    return limited ? planLimitRefusal(limited) : refusal(response.status, body, config);
  }
  latch.capability = "supported";
  latch.unsupportedLogged = false;

  let decision: Record<string, unknown>;
  try {
    decision = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return { allowed: false, message: "MindGraph governance returned an invalid decision" };
  }
  const obligations = Array.isArray(decision.obligations) ? decision.obligations : [];
  const unknownDuty = obligations.find((obligation) => {
    if (!obligation || typeof obligation !== "object") return true;
    const duty = (obligation as Record<string, unknown>).duty;
    return typeof duty !== "string" || !KNOWN_DUTIES.has(duty);
  });
  if (unknownDuty) {
    return {
      allowed: false,
      decision: String(decision.decision || "conditional"),
      message: "MindGraph governance returned an obligation this adapter cannot safely enforce",
    };
  }

  const verdict = String(decision.decision || "deny");
  if (verdict === "permit") {
    // A duty (log, say) is owed per call, so only a bare permit is reused.
    if (obligations.length === 0) rememberPermit(latch, key, Date.now());
    return { allowed: true };
  }
  const fired = Array.isArray(decision.fired_policies) ? decision.fired_policies : [];
  const first = fired[0] as Record<string, unknown> | undefined;
  const policy = first && typeof first.name === "string" ? first.name : undefined;
  const approvalUid =
    typeof decision.approval_uid === "string" ? decision.approval_uid : undefined;
  return {
    allowed: false,
    decision: verdict,
    approval_uid: approvalUid,
    policy,
    message:
      verdict === "conditional"
        ? `Approval is required${policy ? ` by policy ${policy}` : ""}${
            approvalUid ? ` (approval ${approvalUid})` : ""
          }`
        : `Denied by MindGraph governance${policy ? ` policy ${policy}` : ""}`,
  };
}
