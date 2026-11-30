import path from "node:path";
import { fileURLToPath } from "node:url";

/** The network guard preload (see network-guard.cjs). */
export const NETWORK_GUARD_PRELOAD = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "network-guard.cjs",
);

/** The `NODE_OPTIONS` entry that loads the guard. Node splits `NODE_OPTIONS`
 * on spaces outside double quotes, so the path is quoted for a checkout
 * whose path has a space in it. */
export const NETWORK_GUARD_OPTION = `--require="${NETWORK_GUARD_PRELOAD}"`;

/**
 * The environment for a spawned MindGraph process (the CLI, the MCP server,
 * a hook runner): `env` plus
 * - `MINDGRAPH_REQUIRE_HOME=1`, so the child refuses to start unless the
 *   `MINDGRAPH_HOME` it was given is set and accepted. A test of the
 *   missing-home case deletes both variables;
 * - the network guard first in `NODE_OPTIONS` (keeping any preload `env`
 *   names), and the worker's attempt log, so a child's attempt to reach a
 *   host other than 127.0.0.1 or ::1 fails the test too.
 */
export function childEnv<T extends Record<string, string | undefined>>(
  env: T,
): T & { MINDGRAPH_REQUIRE_HOME: string; NODE_OPTIONS: string } {
  const preloads = [NETWORK_GUARD_OPTION, env.NODE_OPTIONS].filter(Boolean).join(" ");
  const log = process.env.MINDGRAPH_TEST_NETWORK_LOG;
  return {
    ...env,
    MINDGRAPH_REQUIRE_HOME: "1",
    NODE_OPTIONS: preloads,
    ...(log ? { MINDGRAPH_TEST_NETWORK_LOG: log } : {}),
  };
}
