/**
 * Request deadlines for the stdio server's MindGraph clients.
 *
 * Every request gets a deadline, so a stalled response ends instead of
 * waiting on the HTTP stack's own limits. Most calls answer in seconds (a
 * cold tenant can take about 20 s), so the default client stops at 60 s. A
 * few operations legitimately run longer: they go to a second client with a
 * 300 s deadline. The SDK lets a single call shorten its client's deadline but
 * never lengthen it, which is why the long operations need their own client.
 * Either client's request also ends when the MCP caller cancels the call
 * (call-signal.ts).
 */
import { MindGraph } from "mindgraph";

export const DEFAULT_TIMEOUT_MS = 60_000;
export const LONG_TIMEOUT_MS = 300_000;

/** Tool actions that always run on the long client: ingest submissions and
 * synthesis. */
export const LONG_OPERATIONS: Readonly<Record<string, readonly string[]>> = {
  mindgraph_ingest: ["chunk", "document", "session"],
  mindgraph_synthesize: ["signals", "run"],
};

/** Retrieval actions that run on the long client when they ask for more than
 * `LONG_READ_LIMIT` items, or ask for an exhaustive search. */
export const SIZED_READS: Readonly<Record<string, readonly string[]>> = {
  mindgraph_retrieve: ["context", "text", "semantic", "hybrid"],
  mindgraph_memory: ["context"],
};

export const LONG_READ_LIMIT = 25;

/** Whether a tool call goes to the long client. */
export function isLongOperation(name: string, args: Record<string, unknown> = {}): boolean {
  const action = typeof args.action === "string" ? args.action : "";
  if (LONG_OPERATIONS[name]?.includes(action)) return true;
  if (!SIZED_READS[name]?.includes(action)) return false;
  if (args.retrieval_mode === "exhaustive") return true;
  return typeof args.limit === "number" && args.limit > LONG_READ_LIMIT;
}

/** The default client and the long-operation client, sharing one
 * configuration apart from the deadline. */
export function createMindGraphClients(
  config: ConstructorParameters<typeof MindGraph>[0],
): { client: MindGraph; longClient: MindGraph } {
  return {
    client: new MindGraph({ ...config, timeoutMs: DEFAULT_TIMEOUT_MS }),
    longClient: new MindGraph({ ...config, timeoutMs: LONG_TIMEOUT_MS }),
  };
}
