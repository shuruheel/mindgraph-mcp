import fs from "node:fs";

/**
 * Per-prompt recall and transcript capture for the Claude Code hooks (N17).
 *
 * Mirrors the Hermes provider: `prefetch` is a bounded topic recall through
 * `/retrieve/context` (5 items, 4,000 characters) for the current message,
 * and `on_pre_compress`/`on_session_end` ingest the user and assistant text
 * turns as a session transcript through `/ingest/session`. Tool calls and
 * tool output are never sent; secrets are redacted before anything leaves
 * the machine.
 */

export const PROMPT_RECALL_LIMIT = 5;
export const PROMPT_RECALL_MAX_CHARS = 4_000;
export const MIN_PROMPT_RECALL_CHARS = 12;
export const PROMPT_RECALL_HEADER =
  "MindGraph recall (partial summary — source text is authoritative for exact values and unlisted details):";
/** Upper bound on one transcript ingest; the most recent turns are kept. */
export const CAPTURE_MAX_CHARS = 200_000;

const STOPWORDS = new Set(
  (
    "a an and are as at be but by can could did do does for from had has have how i if in into is it its " +
    "me my of on or our please should so that the their them then there these they this to us was we were " +
    "what when where which who why will with would you your about just also any some tell know want need " +
    "let lets like get got make " +
    // Function words that matched unrelated memory on their own (0.24.0).
    "yes no not ok okay sure may might must up down out off over under again after before while " +
    "without within including include use using used keep now next here than very more most " +
    "other each both all one two been being am done going go"
  ).split(" "),
);
const WORD = /[A-Za-z0-9][A-Za-z0-9_.\-/#+]*/g;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED]"],
  [/\b(?:mg|sk|pk|rk)[_-](?:live[_-]|test[_-]|ant[_-]|proj[_-])?[A-Za-z0-9_-]{16,}/g, "[REDACTED]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})/g, "[REDACTED]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [REDACTED]"],
  [
    /\b((?:api[_-]?key|secret|token|password|passwd|access[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*)["']?[^\s"',;]{8,}["']?/gi,
    "$1[REDACTED]",
  ],
];

/** Redact obvious secrets (API keys, tokens, private keys, key=value
 * credentials). Pattern-based and deliberately conservative: it catches
 * key-shaped strings, not every secret a person could type. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Whether `text` holds anything `redactSecrets` would redact. Used by the
 * notes import to leave a note out entirely rather than send it redacted. */
export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some(([pattern]) => new RegExp(pattern.source, pattern.flags).test(text));
}

/** Discriminating keywords for BM25 topic recall (port of Hermes
 * `topic_query`): a full sentence dilutes the query with words every node
 * shares. Returns "" for prompts too short or slash commands. */
export function promptRecallQuery(prompt: unknown, maxTerms = 8, words = WORD): string {
  if (typeof prompt !== "string") return "";
  const trimmed = prompt.trim();
  if (trimmed.length < MIN_PROMPT_RECALL_CHARS || trimmed.startsWith("/")) return "";
  const seen = new Set<string>();
  for (const match of redactSecrets(trimmed.slice(0, 600)).matchAll(words)) {
    const key = match[0].toLowerCase().replace(/^[.\-/]+|[.\-/]+$/g, "");
    if (key.length < 2 || STOPWORDS.has(key) || key === "redacted" || seen.has(key)) continue;
    seen.add(key);
    if (seen.size >= maxTerms) break;
  }
  return [...seen].join(" ");
}

/** The `/retrieve/context` request Hermes `prefetch` sends. */
export function promptRecallRequest(query: string): Record<string, unknown> {
  return {
    query,
    node_limit: PROMPT_RECALL_LIMIT,
    chunk_limit: 0,
    graph_expansion_limit: 0,
    graph_max_depth: 2,
  };
}

/** Alphanumeric parts of a text, lowercased: `hook-core.ts` → hook, core, ts. */
function wordParts(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

const sameWord = (left: string, right: string): boolean =>
  left === right ||
  (left.length >= 4 && right.length >= 4 && (left.startsWith(right) || right.startsWith(left)));

/** How many distinct query terms a recalled item actually mentions. A term
 * counts when one of its parts of three or more characters appears in the
 * text as a word (or as the stem of one: `update` ~ `updates`). Bare numbers
 * and two-letter fragments never count: "items 2-4" matched "n = 4". */
export function recallTermOverlap(query: string, text: string): { matched: number; usable: number } {
  const hay = wordParts(text);
  let matched = 0;
  let usable = 0;
  for (const term of new Set(query.split(/\s+/).filter(Boolean))) {
    const parts = wordParts(term).filter((part) => part.length >= 3 && !/^\d+$/.test(part));
    if (parts.length === 0) continue;
    usable += 1;
    if (parts.some((part) => hay.some((word) => sameWord(word, part)))) matched += 1;
  }
  return { matched, usable };
}

/** Relevance floor for an every-prompt injection: an item must mention two
 * distinct query terms. A single shared word let book notes about "the
 * Roadmap" answer an engineering prompt, and a prompt that yields only one
 * usable term is nearly always an acknowledgement ("Yes, please go ahead"
 * recalled passages containing "ahead"), so it injects nothing. */
function relevant(query: string | undefined, text: string): boolean {
  if (query === undefined) return true;
  const { matched, usable } = recallTermOverlap(query, text);
  return usable >= 2 && matched >= 2;
}

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : undefined;
const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const oneLine = (value: string, max: number): string => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};
const INFRA_TYPES = new Set(["Chunk", "Document", "Article", "Session"]);

function nodeType(node: Rec): string {
  const plain = str(node.node_type);
  return (
    (plain && plain !== "Custom" ? plain : undefined) ??
    str(rec(node.node_type)?.Custom) ??
    plain ??
    "Node"
  );
}

/** Render a `/retrieve/context` response as a compact recall block: one line
 * per item (type, label, one-line summary, source document title), at most
 * PROMPT_RECALL_LIMIT items and PROMPT_RECALL_MAX_CHARS characters. Returns
 * undefined when nothing is worth injecting. With `query` (the keywords the
 * request was built from) items below the relevance floor are dropped. With
 * `shown`, it receives one entry per rendered line, in order: the item's uid
 * (or label) and its space as the response reported it ("" when absent). */
export function renderPromptRecall(
  response: unknown,
  query?: string,
  shown?: Array<[string, string]>,
): string | undefined {
  const payload = rec(response);
  if (!payload) return undefined;
  const lines: string[] = [];
  const items: Array<[string, string]> = [];
  const spaceOf = (item: Rec): string => str(item.space_uid) ?? str(rec(item.props)?.space_uid) ?? "";
  const nodes = Array.isArray(rec(payload.graph)?.nodes) ? (rec(payload.graph)!.nodes as unknown[]) : [];
  for (const raw of nodes) {
    const node = rec(raw);
    if (!node || lines.length >= PROMPT_RECALL_LIMIT) continue;
    const type = nodeType(node);
    if (INFRA_TYPES.has(type)) continue;
    const props = rec(node.props);
    const label = str(node.label) ?? str(props?.label) ?? str(props?.name);
    if (!label) continue;
    const summary = str(node.summary) ?? str(props?.summary) ?? str(props?.description) ?? str(props?.content);
    const informative = summary && summary !== label ? summary : undefined;
    // A bare entity name (`_active_session_uid`, a file path) tells the model
    // nothing and takes one of five slots.
    if (!informative && type === "Entity") continue;
    if (!relevant(query, `${label} ${informative ?? ""}`)) continue;
    const docs = Array.isArray(node.source_documents) ? node.source_documents : [];
    const source = str(rec(docs[0])?.title);
    let line = `- [${type}] ${oneLine(label, 140)}`;
    // `true` from /retrieve, an object naming the replacement from /retrieve/context.
    if (node.superseded) line += " (superseded)";
    if (summary && summary !== label) line += ` — ${oneLine(summary, 240)}`;
    if (source) line += ` (source: ${oneLine(source, 100)})`;
    lines.push(line);
    items.push([str(node.uid) ?? label, spaceOf(node)]);
  }
  const articles = Array.isArray(payload.articles) ? payload.articles : [];
  for (const raw of articles) {
    const article = rec(raw);
    if (!article || lines.length >= PROMPT_RECALL_LIMIT) continue;
    const label = str(article.label);
    if (!label) continue;
    const content = str(article.content);
    if (!relevant(query, `${label} ${content ?? ""}`)) continue;
    lines.push(`- [Article] ${oneLine(label, 140)}${content ? ` — ${oneLine(content, 240)}` : ""}`);
    items.push([str(article.uid) ?? label, spaceOf(article)]);
  }
  if (lines.length === 0) return undefined;
  let block = PROMPT_RECALL_HEADER;
  for (const [i, line] of lines.entries()) {
    if (block.length + 1 + line.length > PROMPT_RECALL_MAX_CHARS) break;
    block += `\n${line}`;
    shown?.push(items[i]);
  }
  return block;
}

export interface TranscriptTurn {
  role: "user" | "assistant";
  text: string;
}

/** Text of a transcript message, or undefined when it carries none. Only
 * `text` blocks count: tool_use, tool_result, thinking and image blocks are
 * skipped entirely. */
function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .map((block) => rec(block))
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block!.text as string);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/** Harness-injected text that is not conversation: slash-command echoes,
 * local command output, and system reminders. */
function stripHarnessNoise(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<local-command-(stdout|stderr)>[\s\S]*?<\/local-command-\1>/g, "")
    .replace(/<command-(name|message|args)>[\s\S]*?<\/command-\1>/g, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "")
    .trim();
}

/** Extract user and assistant text turns from Claude Code JSONL transcript
 * lines. Tool calls and tool results, meta lines, sidechains (subagents) and
 * compaction summaries are excluded. */
export function extractTranscriptTurns(jsonl: string): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let entry: Rec | undefined;
    try {
      entry = rec(JSON.parse(line));
    } catch {
      continue;
    }
    if (!entry || (entry.type !== "user" && entry.type !== "assistant")) continue;
    if (entry.isMeta === true || entry.isSidechain === true || entry.isCompactSummary === true) continue;
    const message = rec(entry.message);
    const raw = messageText(message?.content);
    if (!raw) continue;
    const text = stripHarnessNoise(raw);
    if (!text) continue;
    turns.push({ role: entry.type, text });
  }
  return turns;
}

/** Render turns the way Hermes renders a session batch ("User: …" /
 * "Assistant: …"), redacted and bounded to the most recent CAPTURE_MAX_CHARS. */
export function renderTranscript(turns: TranscriptTurn[]): string {
  const rendered = turns
    .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${redactSecrets(turn.text)}`)
    .join("\n\n");
  if (rendered.length <= CAPTURE_MAX_CHARS) return rendered;
  const tail = rendered.slice(rendered.length - CAPTURE_MAX_CHARS);
  const start = tail.search(/\n\n(User|Assistant): /);
  return start >= 0 ? tail.slice(start + 2) : tail;
}

/** The bytes of `file` from `offset` to its end, and the offset they start at
 * (0 for a file that shrank below `offset`). Only those bytes are read:
 * transcripts of long sessions reach hundreds of megabytes, and every hook
 * and worker pass reads one. */
function readFileFrom(file: string, offset: number): { buffer: Buffer; start: number } {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const start = offset > size ? 0 : offset;
    const buffer = Buffer.alloc(size - start);
    let filled = 0;
    while (filled < buffer.length) {
      const count = fs.readSync(fd, buffer, filled, buffer.length - filled, start + filled);
      if (count === 0) break; // Truncated while it was read.
      filled += count;
    }
    return { buffer: buffer.subarray(0, filled), start };
  } finally {
    fs.closeSync(fd);
  }
}

/** Read complete JSONL lines appended after `offset` bytes. Returns the text
 * and the new offset (end of the last complete line). A transcript that
 * shrank below the stored offset (rewritten file) is read from the start. */
export function readTranscriptSince(
  file: string,
  offset = 0,
): { text: string; nextOffset: number } {
  const { buffer, start } = readFileFrom(file, offset);
  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline < 0) return { text: "", nextOffset: start };
  return {
    text: buffer.subarray(0, lastNewline + 1).toString("utf8"),
    nextOffset: start + lastNewline + 1,
  };
}

/** The exact `/ingest/session` body capture would send, or undefined when
 * there is no new text. Shared by the hook and `hooks preview`. */
export function buildCaptureRequest(
  transcriptPath: string,
  sessionId: string,
  offset: number,
  ids: { sessionUid?: string; agentId?: string },
): { body?: Record<string, unknown>; nextOffset: number; turns: number } {
  const { text, nextOffset } = readTranscriptSince(transcriptPath, offset);
  const turns = extractTranscriptTurns(text);
  const content = renderTranscript(turns);
  if (!content) return { nextOffset, turns: 0 };
  return {
    body: {
      content,
      title: `Claude Code session ${sessionId}`,
      ...(ids.sessionUid ? { session_uid: ids.sessionUid } : {}),
      ...(ids.agentId ? { agent_id: ids.agentId } : {}),
    },
    nextOffset,
    turns: turns.length,
  };
}

// ---- Per-turn session curator hook helpers (Step S5) -------------------------

export const CURATOR_MAX_TURN_CHARS = 3_000;
export const CURATOR_DEFAULT_MAX_TURNS_PER_DISPATCH = 4;
export const CURATOR_TARGET_WRITE_RATE = 0.55;
export const CURATOR_THROTTLE_WARMUP_TURNS = 8;

export interface CuratorTurnPair {
  user: string;
  assistant: string;
}

export interface CuratorThrottleState {
  turnsEvaluated: number;
  acceptedOps: number;
}

const ACK_PHRASE =
  "(?:yes|yeah|yep|yup|no|nope|ok|okay|sure|thanks|thank you|got it|sounds good|looks good|lgtm|continue|proceed|go ahead|do it|run it|ship it|next|done|approved|merge|stop|cancel|please|let'?s go|let'?s start)";
const TRIVIAL_CODING_ACK = new RegExp(`^${ACK_PHRASE}(?:[,;\\s]+${ACK_PHRASE})*[.!?, ]*$`, "i");

const AFFIRMATIVE_ACK_WORD =
  "(?:yes|yeah|yep|yup|ok|okay|sure|sounds good|looks good|lgtm|proceed|go ahead|do it|run it|ship it|approved|merge)";
const AFFIRMATIVE_POLITE_FILLER = "(?:please|thanks|thank you)";
const AFFIRMATIVE_ACK_TOKEN = `(?:${AFFIRMATIVE_ACK_WORD}|${AFFIRMATIVE_POLITE_FILLER})`;
const AFFIRMATIVE_CODING_ACK = new RegExp(
  `^${AFFIRMATIVE_ACK_TOKEN}(?:[,;\\s]+${AFFIRMATIVE_ACK_TOKEN})*[.!?, ]*$`,
  "i",
);
const HAS_AFFIRMATIVE_ACK_WORD = new RegExp(`\\b${AFFIRMATIVE_ACK_WORD}\\b`, "i");

export const CURATOR_PROPOSAL_TAIL_CHARS = 400;
const PROPOSAL_TRAILING_QUESTION = /\?[\s*_)"'`\]]*$/;
const PROPOSAL_TAIL_CUE =
  /\b(?:recommend(?:ation)?|propos(?:e|al)|suggest(?:ion)?|shall (?:i|we)|should (?:i|we)|would you like|do you want|if you(?:'d| would)? like|let me know if you|if you approve|awaiting your (?:approval|decision|ruling)|option [a-c1-3])\b/i;

const DURABLE_INTENT_SIGNAL =
  /\b(?:decid(?:e|ed|ing|ion)|prefer(?:s|red|ence)?|constraint|standing rule|always|never|must not|do not|don'?t|forget|retract|remove|delete|instead|switch(?:ed|ing)? to|replac(?:e|ed|ing)|chang(?:e|ed|ing) to|no longer|deprecated|requirement|policy|architecture|freeze|frozen|pin(?:ned)?|agreed|lesson|invariant|budget|cap|deadline|target|rollout|shadow|consent)\b/i;

export const CURATOR_CLIP_MARKER = "\n...[truncated]...\n";

/** Redact, trim and clip one side of a curator turn pair.
 *
 * Text of at most `maxChars` UTF-16 code units is returned unchanged. Longer
 * text keeps its first `floor(maxChars / 2)` and last `maxChars - head` units
 * joined by `CURATOR_CLIP_MARKER`, so end-of-turn summaries (where deferred
 * follow-ups and conclusions sit) and closing notification tags survive. A cut
 * never splits a surrogate pair: the head ends one unit earlier when its last
 * unit is a high surrogate, and the tail starts one unit later when its first
 * unit is a low surrogate. The curator's training-data pipeline applies the
 * same rule byte for byte, so keep the two in step. */
export function clipCuratorText(text: string, maxChars = CURATOR_MAX_TURN_CHARS): string {
  const scrubbed = redactSecrets(text).trim();
  if (scrubbed.length <= maxChars) return scrubbed;
  const headLen = Math.floor(maxChars / 2);
  const tailLen = maxChars - headLen;
  let headEnd = headLen;
  if (headEnd > 0 && isHighSurrogate(scrubbed.charCodeAt(headEnd - 1))) headEnd -= 1;
  let tailStart = scrubbed.length - tailLen;
  if (isLowSurrogate(scrubbed.charCodeAt(tailStart))) tailStart += 1;
  return `${scrubbed.slice(0, headEnd)}${CURATOR_CLIP_MARKER}${scrubbed.slice(tailStart)}`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Pair user/assistant text turns into curator turn pairs with secret redaction
 * and per-side length caps. Tool calls/output are already excluded by
 * `extractTranscriptTurns`. */
export function pairTranscriptTurns(
  turns: TranscriptTurn[],
  maxChars = CURATOR_MAX_TURN_CHARS,
): CuratorTurnPair[] {
  const pairs: CuratorTurnPair[] = [];
  let curUser: string | undefined;
  let asstParts: string[] = [];

  const flush = (): void => {
    if (curUser !== undefined) {
      const user = clipCuratorText(curUser, maxChars);
      const assistant = clipCuratorText(asstParts.join("\n"), maxChars);
      if (user) pairs.push({ user, assistant });
    }
    curUser = undefined;
    asstParts = [];
  };

  for (const turn of turns) {
    if (turn.role === "user") {
      flush();
      curUser = turn.text;
    } else if (curUser !== undefined) {
      asstParts.push(turn.text);
    }
  }
  flush();
  return pairs;
}

export function isTrivialCodingAck(userText: string): boolean {
  const trimmed = userText.trim();
  return trimmed.length === 0 || (trimmed.length <= 28 && TRIVIAL_CODING_ACK.test(trimmed));
}

/** Whether a short acknowledgement expresses affirmative acceptance (for
 * example "yes", "sounds good", "approved", "yes, please") rather than a flow
 * instruction ("continue", "next", "done", "let's go"), a receipt ("thanks",
 * "got it"), or a refusal ("no", "stop", "cancel"). */
export function isAffirmativeCodingAck(userText: string): boolean {
  const trimmed = userText.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 28 &&
    AFFIRMATIVE_CODING_ACK.test(trimmed) &&
    HAS_AFFIRMATIVE_ACK_WORD.test(trimmed)
  );
}

/** Whether an assistant message ends with a question or proposal that a short
 * affirmative reply on the next turn could accept (checked over the trailing
 * `CURATOR_PROPOSAL_TAIL_CHARS` UTF-16 code units). */
export function endsWithProposal(assistantText: string): boolean {
  const trimmed = assistantText.trim();
  if (!trimmed) return false;
  const tail =
    trimmed.length <= CURATOR_PROPOSAL_TAIL_CHARS
      ? trimmed
      : trimmed.slice(trimmed.length - CURATOR_PROPOSAL_TAIL_CHARS);
  return PROPOSAL_TRAILING_QUESTION.test(tail) || PROPOSAL_TAIL_CUE.test(tail);
}

/** Deterministic cross-turn acceptance rule (plan S3c): an affirmative
 * acknowledgement whose previous turn in the same transcript ends with a
 * proposal is admitted; flow words ("continue"), standalone receipts, negative
 * replies, and transcripts opening with "yes" are not. */
export function isProposalAcceptance(userText: string, prevAssistantText?: string): boolean {
  return Boolean(
    prevAssistantText &&
      isAffirmativeCodingAck(userText) &&
      endsWithProposal(prevAssistantText),
  );
}

export function hasDurableIntentSignal(pair: CuratorTurnPair): boolean {
  return DURABLE_INTENT_SIGNAL.test(pair.user);
}

/** Why an evaluated turn was not sent to `POST /curator/turn`. */
export type CuratorSkipReason = "trivial_ack" | "write_rate_throttle" | "dispatch_cap";

/** Decide whether a coding-session turn should be sent to `POST /curator/turn`.
 * Admits affirmative acknowledgements whose previous turn in the same
 * transcript ended with a proposal (`proposal_acceptance`, plan S3c), skips all
 * other empty turns and trivial acknowledgements (including flow words like
 * "continue" and transcripts opening with "yes"), always admits turns with
 * explicit durable/update/retraction user cues, and throttles routine
 * engineering turns once session write rate reaches `CURATOR_TARGET_WRITE_RATE`
 * (keeping coding-session writes <= 60/100 turns). `throttle: false` (shadow
 * mode) turns the write-rate throttle off so every eligible turn is sent.
 * Mirrored byte for byte in `cognitive_rl.curator_data.shadow_replay`. */
export function shouldCurateTurn(
  pair: CuratorTurnPair,
  state: CuratorThrottleState,
  opts: { throttle?: boolean; prevTurn?: CuratorTurnPair; targetWriteRate?: number } = {},
): {
  send: boolean;
  reason: "trivial_ack" | "proposal_acceptance" | "durable_signal" | "write_rate_throttle" | "eligible";
} {
  if (isTrivialCodingAck(pair.user)) {
    if (isProposalAcceptance(pair.user, opts.prevTurn?.assistant)) {
      return { send: true, reason: "proposal_acceptance" };
    }
    return { send: false, reason: "trivial_ack" };
  }
  if (hasDurableIntentSignal(pair)) {
    return { send: true, reason: "durable_signal" };
  }
  const targetRate =
    typeof opts.targetWriteRate === "number" &&
    Number.isFinite(opts.targetWriteRate) &&
    opts.targetWriteRate > 0
      ? opts.targetWriteRate
      : CURATOR_TARGET_WRITE_RATE;
  if (
    opts.throttle !== false &&
    state.turnsEvaluated >= CURATOR_THROTTLE_WARMUP_TURNS &&
    state.acceptedOps / Math.max(1, state.turnsEvaluated) >= targetRate
  ) {
    return { send: false, reason: "write_rate_throttle" };
  }
  return { send: true, reason: "eligible" };
}

export interface PreparedCuratorTurns {
  requests: Array<{
    seq: number;
    pair: CuratorTurnPair;
    body: Record<string, unknown>;
    /** Exact transcript byte offset after this turn pair (for safe partial-batch progress). */
    endOffset: number;
    /** Number of evaluated turns (including any skipped/throttled turns immediately preceding this one) covered up through `endOffset`. */
    evaluatedThrough: number;
    /** Number of throttled/skipped turns covered up through `endOffset`. */
    throttledThrough: number;
  }>;
  /** One entry per evaluated turn, in transcript order: its sequence number,
   * idempotency key, end offset and why it was not sent (`null` when it is
   * in `requests`). Carries no turn text; shadow receipts are built from it. */
  decisions: Array<{
    seq: number;
    idempotencyKey: string;
    endOffset: number;
    skipReason: CuratorSkipReason | null;
  }>;
  nextOffset: number;
  evaluated: number;
  throttled: number;
  lastPair?: CuratorTurnPair;
  nextSeq: number;
}

interface OffsetTranscriptTurn extends TranscriptTurn {
  startOffset: number;
  endOffset: number;
}

/** Extract user/assistant text turns with exact starting and ending byte offsets inside the transcript file. */
function extractTranscriptTurnsWithOffsets(
  file: string,
  offset = 0,
): { turns: OffsetTranscriptTurn[]; nextOffset: number } {
  const { buffer, start } = readFileFrom(file, offset);
  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline < 0) return { turns: [], nextOffset: start };

  const turns: OffsetTranscriptTurn[] = [];
  let pos = 0; // Within `buffer`; the offsets returned are within the file.
  while (pos <= lastNewline) {
    const lineStart = pos;
    const nl = buffer.indexOf(0x0a, pos);
    if (nl < 0 || nl > lastNewline) break;
    const lineEnd = nl + 1;
    const line = buffer.subarray(pos, nl).toString("utf8");
    pos = lineEnd;
    if (!line.trim()) continue;
    let entry: Rec | undefined;
    try {
      entry = rec(JSON.parse(line));
    } catch {
      continue;
    }
    if (!entry || (entry.type !== "user" && entry.type !== "assistant")) continue;
    if (entry.isMeta === true || entry.isSidechain === true || entry.isCompactSummary === true) continue;
    const message = rec(entry.message);
    const raw = messageText(message?.content);
    if (!raw) continue;
    const text = stripHarnessNoise(raw);
    if (!text) continue;
    turns.push({ role: entry.type, text, startOffset: start + lineStart, endOffset: start + lineEnd });
  }
  return { turns, nextOffset: start + lastNewline + 1 };
}

function pairOffsetTranscriptTurns(
  turns: OffsetTranscriptTurn[],
  maxChars = CURATOR_MAX_TURN_CHARS,
  flushOpenUser = true,
): {
  pairs: Array<{ pair: CuratorTurnPair; endOffset: number }>;
  leadingAssistant: string;
  heldBackOffset?: number;
} {
  const pairs: Array<{ pair: CuratorTurnPair; endOffset: number }> = [];
  const leadingAsstParts: string[] = [];
  let curUser: string | undefined;
  let curStartOffset = 0;
  let curEndOffset = 0;
  let asstParts: string[] = [];

  const flush = (): void => {
    if (curUser !== undefined) {
      const user = clipCuratorText(curUser, maxChars);
      const assistant = clipCuratorText(asstParts.join("\n"), maxChars);
      if (user) pairs.push({ pair: { user, assistant }, endOffset: curEndOffset });
    }
    curUser = undefined;
    curStartOffset = 0;
    curEndOffset = 0;
    asstParts = [];
  };

  for (const turn of turns) {
    if (turn.role === "user") {
      flush();
      curUser = turn.text;
      curStartOffset = turn.startOffset;
      curEndOffset = turn.endOffset;
    } else if (curUser !== undefined) {
      asstParts.push(turn.text);
      curEndOffset = turn.endOffset;
    } else {
      leadingAsstParts.push(turn.text);
    }
  }
  let heldBackOffset: number | undefined;
  if (curUser !== undefined && asstParts.length === 0 && !flushOpenUser) {
    heldBackOffset = curStartOffset;
  } else {
    flush();
  }
  return {
    pairs,
    leadingAssistant: leadingAsstParts.join("\n"),
    heldBackOffset,
  };
}

/** Build bounded `POST /curator/turn` payloads from transcript bytes appended
 * since `offset`, applying secret redaction, coding-session write throttling,
 * fail-closed space scoping (`spaceUid` required), and shadow (`dry_run: true`)
 * vs live (`dry_run: false`) mode.
 *
 * `shadow: true` marks a shadow-mode request: the body carries
 * `shadow_only: true` with `dry_run: true` (whatever `dryRun` says), omits
 * `prompt_version` (the server's shadow seat pins its own), and the
 * write-rate throttle is off so every eligible turn is sent. */
export function buildCuratorTurnRequests(
  transcriptPath: string,
  sessionId: string,
  offset: number,
  opts: {
    spaceUid: string;
    sessionUid?: string;
    dryRun: boolean;
    shadow?: boolean;
    promptVersion?: string;
    startSeq?: number;
    prevTurn?: CuratorTurnPair;
    throttleState?: CuratorThrottleState;
    flushOpenUser?: boolean;
    maxTurnsPerDispatch?: number;
    targetWriteRate?: number;
    nowIso?: string;
  },
): PreparedCuratorTurns {
  const spaceUid = opts.spaceUid.trim();
  if (!spaceUid) {
    throw new Error("buildCuratorTurnRequests requires a non-empty spaceUid");
  }
  const { turns, nextOffset: rawNextOffset } = extractTranscriptTurnsWithOffsets(transcriptPath, offset);
  const { pairs: offsetPairs, leadingAssistant, heldBackOffset } = pairOffsetTranscriptTurns(
    turns,
    CURATOR_MAX_TURN_CHARS,
    opts.flushOpenUser ?? true,
  );
  const nextOffset = heldBackOffset ?? rawNextOffset;
  const maxTurns = opts.maxTurnsPerDispatch ?? CURATOR_DEFAULT_MAX_TURNS_PER_DISPATCH;
  const startSeq = opts.startSeq ?? 0;
  const nowIso = opts.nowIso ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const shadow = opts.shadow === true;
  const dryRun = shadow || opts.dryRun;
  const promptVersion = opts.promptVersion ?? "v3";
  const throttle = {
    turnsEvaluated: opts.throttleState?.turnsEvaluated ?? 0,
    acceptedOps: opts.throttleState?.acceptedOps ?? 0,
  };

  let prev = opts.prevTurn;
  if (prev && leadingAssistant) {
    const merged = prev.assistant ? `${prev.assistant}\n${leadingAssistant}` : leadingAssistant;
    prev = { user: prev.user, assistant: clipCuratorText(merged, CURATOR_MAX_TURN_CHARS) };
  }
  let seq = startSeq;
  let evaluated = 0;
  let throttled = 0;
  const requests: PreparedCuratorTurns["requests"] = [];
  const decisions: PreparedCuratorTurns["decisions"] = [];

  for (const { pair, endOffset } of offsetPairs) {
    const verdict = shouldCurateTurn(pair, throttle, {
      throttle: !shadow,
      prevTurn: prev,
      targetWriteRate: opts.targetWriteRate,
    });
    throttle.turnsEvaluated += 1;
    evaluated += 1;
    seq += 1;
    const idempotencyKey = `mcp-curator:${sessionId}:${seq}`;
    if (!verdict.send) {
      throttled += 1;
      decisions.push({
        seq,
        idempotencyKey,
        endOffset,
        skipReason: verdict.reason === "trivial_ack" ? "trivial_ack" : "write_rate_throttle",
      });
      prev = pair;
      continue;
    }
    decisions.push({ seq, idempotencyKey, endOffset, skipReason: null });
    const body: Record<string, unknown> = {
      space_uid: spaceUid,
      session_uid: opts.sessionUid || `claude-code:${sessionId}`,
      idempotency_key: idempotencyKey,
      occurred_at: nowIso,
      ...(prev ? { prev_turn: { user: prev.user, assistant: prev.assistant, occurred_at: nowIso } } : {}),
      turn: { user: pair.user, assistant: pair.assistant },
      ...(shadow ? {} : { prompt_version: promptVersion }),
      dry_run: dryRun,
      ...(shadow ? { shadow_only: true } : {}),
    };
    requests.push({
      seq,
      pair,
      body,
      endOffset,
      evaluatedThrough: evaluated,
      throttledThrough: throttled,
    });
    prev = pair;
  }

  // Bound per-hook dispatch to the most recent `maxTurns` selected turns so
  // hooks remain fast and non-blocking even after long uninterrupted bursts.
  const dropped = Math.max(0, requests.length - maxTurns);
  const bounded = dropped > 0 ? requests.slice(dropped) : requests;
  if (dropped > 0) {
    for (const r of bounded) r.throttledThrough += dropped;
    throttled += dropped;
    const droppedSeqs = new Set(requests.slice(0, dropped).map((r) => r.seq));
    for (const d of decisions) {
      if (droppedSeqs.has(d.seq)) d.skipReason = "dispatch_cap";
    }
  }

  return {
    requests: bounded,
    decisions,
    nextOffset,
    evaluated,
    throttled,
    lastPair: prev,
    nextSeq: seq,
  };
}
