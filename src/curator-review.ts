/** Explicit, one-turn preview. Nothing here consumes a transcript, advances the
 * hook ledger or applies an operation. Never echo SDK errors or server details. */
import { randomUUID } from "node:crypto";
import { CURATOR_WORKER_REQUEST_TIMEOUT_MS } from "./curator-worker.js";
import { CURATOR_MAX_TURN_CHARS, redactSecrets, type CuratorTurnPair } from "./hook-memory.js";

export interface ReviewClient {
  post(path: "/curator/turn", body: Record<string, unknown>): Promise<unknown>;
  getNode(uid: string): Promise<unknown>;
}

export interface ReviewAccess {
  space: string;
  baseUrl: string;
  apiKey?: string;
  orgId?: string;
}

/** Never forward a turn, node path or credentials through a redirect. The
 * general SDK currently follows redirects on these two routes. */
export async function connectReview(authorize: () => Promise<ReviewAccess>) {
  const access = await authorize();
  const base = access.baseUrl.replace(/\/$/, "");
  const url = new URL(base);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Review needs a valid MindGraph server address.");
  }
  async function request(path: string, body?: unknown) {
    const response = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(CURATOR_WORKER_REQUEST_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "X-MindGraph-Request-ID": randomUUID(),
        "X-MindGraph-Surface": "mcp",
        ...(access.apiKey ? { Authorization: `Bearer ${access.apiKey}` } : {}),
        ...(access.orgId ? { "X-MindGraph-Org": access.orgId } : {}),
      },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Request refused.");
    }
    return response.json();
  }
  const client: ReviewClient = {
    post: request,
    async getNode(target) {
      const now = await authorize();
      if (
        now.space !== access.space || now.baseUrl !== access.baseUrl ||
        now.apiKey !== access.apiKey || now.orgId !== access.orgId
      ) throw new Error("Access changed during review.");
      return request("/node/" + encodeURIComponent(target));
    },
  };
  return { client, space: access.space };
}

const MAX_BYTES = 64 * 1024;
const KINDS = ["fact", "lesson", "preference", "constraint", "decision", "task"];
const BAD_INPUT = "Supply one JSON turn with user text and optional assistant text. Only prev_turn may accompany it.";
const BAD_REPLY = "Curator did not return a valid shadow preview for this Space.";
const UID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,511}$/;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pair(value: unknown): CuratorTurnPair {
  if (
    !object(value) || Object.keys(value).some((k) => k !== "user" && k !== "assistant") ||
    typeof value.user !== "string" || !value.user.trim() ||
    (value.assistant !== undefined && typeof value.assistant !== "string")
  ) throw new Error(BAD_INPUT);
  const user = redactSecrets(value.user);
  const assistant = redactSecrets(value.assistant ?? "");
  if (user.length > CURATOR_MAX_TURN_CHARS || assistant.length > CURATOR_MAX_TURN_CHARS) {
    throw new Error(`Limit each message to ${CURATOR_MAX_TURN_CHARS} characters.`);
  }
  return { user, assistant };
}

async function readSource(stream: AsyncIterable<Uint8Array | string>) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BYTES) throw new Error("Review input exceeds 64 KiB.");
    chunks.push(buf);
  }
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new Error(BAD_INPUT);
  }
  if (!object(input) || Object.keys(input).some((k) => k !== "turn" && k !== "prev_turn")) {
    throw new Error(BAD_INPUT);
  }
  return {
    ...(input.prev_turn === undefined ? {} : { prev_turn: pair(input.prev_turn) }),
    turn: pair(input.turn),
  };
}

function uid(input: unknown): string {
  if (typeof input !== "string" || !UID.test(input)) throw new Error(BAD_REPLY);
  return input;
}

function text(input: unknown): string {
  if (typeof input !== "string" || !input.trim()) throw new Error(BAD_REPLY);
  return input;
}

function kind(input: unknown): string {
  const name = text(input);
  if (!KINDS.includes(name)) throw new Error(BAD_REPLY);
  return name;
}

// Project the known fields only. Validate the entire batch before fetching any
// records. Never look up or display the prior value of a retraction.
function suggestion(raw: unknown) {
  if (!object(raw)) throw new Error(BAD_REPLY);
  const op = raw.op;
  switch (op) {
    case "remember":
      return { op, kind: kind(raw.kind), node_uid: uid(raw.node_uid), proposed: redactSecrets(text(raw.text)) } as const;
    case "replace":
      return { op, kind: kind(raw.kind), node_uid: uid(raw.node_uid), target_uid: uid(raw.target_uid), proposed: text(raw.text) } as const;
    case "resolve":
      return { op, target_uid: uid(raw.target_uid), note: raw.note == null ? null : redactSecrets(text(raw.note)) } as const;
    case "retract":
      // A generated topic can itself contain a withdrawn name or value.
      return { op, target_uid: uid(raw.target_uid) } as const;
    case "depends_on":
      return { op, target_uid: uid(raw.target_uid), on_uid: uid(raw.on_uid) } as const;
    default:
      throw new Error(BAD_REPLY);
  }
}

async function readPrior(client: ReviewClient, target: string): Promise<string | null> {
  try {
    const record = await client.getNode(target);
    if (object(record) && record.uid === target && record.tombstone_at === null) {
      return text(record.label);
    }
  } catch {
    // Includes permission changes and concurrent deletion. Do not retry.
  }
  return null;
}

export async function reviewCuratorTurn(
  stream: AsyncIterable<Uint8Array | string>,
  connect: () => Promise<{ client: ReviewClient; space: string }>,
) {
  const source = await readSource(stream);
  // A pipe can stay open indefinitely. Read consent, mode and sign-in after EOF.
  const { client, space } = await connect();
  if (!space.trim()) throw new Error("Review needs a consented Space.");
  let result: unknown;
  try {
    result = await client.post("/curator/turn", {
      ...source, space_uid: space, dry_run: true, shadow_only: true,
    });
  } catch {
    throw new Error("Curator shadow preview failed. Check your sign-in and shadow access.");
  }
  if (
    !object(result) || result.dry_run !== true || result.shadow_route !== true ||
    result.idempotent_replay !== false || result.space_uid !== space || result.shadow_failure != null ||
    typeof result.escalated !== "boolean" || !object(result.undo_receipt) ||
    !Array.isArray(result.undo_receipt.node_uids) || result.undo_receipt.node_uids.length !== 0 ||
    !Array.isArray(result.undo_receipt.edge_uids) || result.undo_receipt.edge_uids.length !== 0 ||
    !Array.isArray(result.accepted_ops) || result.accepted_ops.length > 6 ||
    !Array.isArray(result.refused_ops)
  ) throw new Error(BAD_REPLY);
  const ops = result.accepted_ops.map(suggestion);
  const refused = result.refused_ops.map((r: unknown) => {
    if (!object(r) || typeof r.reason !== "string") throw new Error(BAD_REPLY);
    return [
      "unchanged_text", "review_required", "invalid_kind", "unknown_handle", "target_not_current",
      "text_too_long", "resolve_non_task", "dependency_cycle", "self_dependency", "invalid_note",
      "empty_text", "too_many_ops", "unknown_op", "malformed_op", "retract_topic_contains_item_text",
    ].includes(r.reason) ? r.reason : "refused";
  });
  const inactive = new Set<string>();
  for (const op of ops) {
    if (op.op === "retract" || op.op === "resolve" || op.op === "replace") {
      if (inactive.has(op.target_uid)) throw new Error(BAD_REPLY);
      inactive.add(op.target_uid);
    }
  }
  const endpoints = new Map<string, string>();
  const suggestions = [];
  const links = [];
  for (const op of ops) {
    if (op.op === "depends_on") {
      links.push(op);
    } else if (op.op === "replace" || op.op === "resolve") {
      const prior = await readPrior(client, op.target_uid);
      if (op.op === "replace" && prior !== null && prior.trim() === op.proposed.trim()) {
        // Older servers can return unchanged proposals. Preserve link endpoints.
        endpoints.set(op.node_uid, op.target_uid);
        inactive.delete(op.target_uid);
        refused.push("unchanged_text");
        continue;
      }
      if (op.op === "replace") endpoints.set(op.target_uid, op.node_uid);
      suggestions.push({
        ...op,
        ...(op.op === "replace" ? { proposed: redactSecrets(op.proposed) } : {}),
        prior: prior === null ? null : redactSecrets(prior),
        prior_source: prior === null ? "unavailable" : "read_after_preview",
      });
    } else {
      suggestions.push(op);
    }
  }
  // A link may precede an edit. Resolve both ends against the entire batch.
  const pairs = new Set<string>();
  for (const link of links) {
    const target = endpoints.get(link.target_uid) ?? link.target_uid;
    const on = endpoints.get(link.on_uid) ?? link.on_uid;
    const key = target + "/" + on;
    if (inactive.has(target) || inactive.has(on) || target === on || pairs.has(key)) continue;
    pairs.add(key);
    suggestions.push({ op: link.op, target_uid: target, on_uid: on });
  }
  return {
    review_only: true,
    space_uid: space,
    check: "Verify the speaker, responsibility, scope, conditions, timing and completion against the turn. Recheck the latest record before editing.",
    source,
    suggestions,
    escalated: result.escalated,
    refused,
  };
}
