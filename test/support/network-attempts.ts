import fs from "node:fs";
import { createRequire } from "node:module";
import { NETWORK_GUARD_PRELOAD } from "./child-env.js";

/** A connection the network guard refused (network-guard.cjs). */
export interface NetworkAttempt {
  host: string;
  port: number | null;
  pid: number;
}

interface GuardState {
  attempts: NetworkAttempt[];
  /** How much of the children's log has been read. */
  logOffset?: number;
}

/** The guard, installed in this process on first import. */
export const networkGuard = createRequire(import.meta.url)(NETWORK_GUARD_PRELOAD) as GuardState;

/** Every attempt since the last call: this process's own, and those its
 * children appended to `MINDGRAPH_TEST_NETWORK_LOG`. */
export function takeNetworkAttempts(): NetworkAttempt[] {
  const found = networkGuard.attempts.splice(0);
  const log = process.env.MINDGRAPH_TEST_NETWORK_LOG;
  if (!log) return found;
  let text = "";
  try {
    text = fs.readFileSync(log, "utf8");
  } catch {
    // No child has made an attempt.
  }
  const fresh = text.slice(networkGuard.logOffset ?? 0);
  networkGuard.logOffset = text.length;
  for (const line of fresh.split("\n")) {
    if (!line) continue;
    const attempt = JSON.parse(line) as NetworkAttempt;
    // This process's own attempts are already in the list.
    if (attempt.pid !== process.pid) found.push(attempt);
  }
  return found;
}

/** Throws, naming every host tried, when there was an attempt since the last
 * call. */
export function assertNoNetworkAttempts(): void {
  const attempts = takeNetworkAttempts();
  if (attempts.length === 0) return;
  const where = attempts.map((a) => `${a.host}${a.port === null ? "" : `:${a.port}`} (pid ${a.pid})`);
  throw new Error(
    `network guard: this test tried to connect to ${[...new Set(where)].join(", ")}; tests may connect only to 127.0.0.1 or ::1`,
  );
}
