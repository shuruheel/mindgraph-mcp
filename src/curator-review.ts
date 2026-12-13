/** Explicit, one-turn preview. Nothing here consumes a transcript, advances the
 * hook ledger or applies an operation. Never echo SDK errors or server details. */
import { CURATOR_MAX_TURN_CHARS, redactSecrets, type CuratorTurnPair } from "./hook-memory.js";

export interface ReviewClient {
  post(path: "/curator/turn", body: Record<string, unknown>): Promise<unknown>;
  getNode(uid: string): Promise<unknown>;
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
      return { op, target_uid: uid(raw.target_uid), topic: redactSecrets(text(raw.topic)) } as const;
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
  client: ReviewClient,
  space: string,
  stream: AsyncIterable<Uint8Array | string>,
) {
  if (!space.trim()) throw new Error("Review needs a consented Space.");
  const source = await readSource(stream);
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
    typeof result.escalated !== "boolean" ||
    !Array.isArray(result.accepted_ops) || result.accepted_ops.length > 6 ||
    !Array.isArray(result.refused_ops)
  ) throw new Error(BAD_REPLY);
  const ops = result.accepted_ops.map(suggestion);
  const refused = result.refused_ops.map((r: unknown) => {
    if (!object(r) || typeof r.reason !== "string") throw new Error(BAD_REPLY);
    return /^[a-z_]{1,48}$/.test(r.reason) ? r.reason : "refused";
  });
  const withdrawn = new Set(ops.flatMap((op) => op.op === "retract" ? [op.target_uid] : []));
  const unchanged = new Map<string, string>();
  const suggestions = [];
  const links = [];
  for (const op of ops) {
    if (op.op === "depends_on") {
      links.push(op);
    } else if (op.op === "replace" || op.op === "resolve") {
      if (withdrawn.has(op.target_uid)) throw new Error(BAD_REPLY);
      const prior = await readPrior(client, op.target_uid);
      if (op.op === "replace" && prior !== null && prior.trim() === op.proposed.trim()) {
        // Older servers can return unchanged proposals. Preserve link endpoints.
        unchanged.set(op.node_uid, op.target_uid);
        refused.push("unchanged_text");
        continue;
      }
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
  for (const link of links) {
    suggestions.push({
      op: link.op,
      target_uid: unchanged.get(link.target_uid) ?? link.target_uid,
      on_uid: unchanged.get(link.on_uid) ?? link.on_uid,
    });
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
