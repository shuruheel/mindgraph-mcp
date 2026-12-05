/**
 * Personal skill sync: the starter.
 *
 * The MCP server calls this once as it begins serving and once as it exits.
 * It does one thing: start a detached, low-priority `skills sync` process
 * with no stdio. It never waits, never reads a skill folder and never calls
 * the server. On a device where sync is not turned on it costs one `stat`.
 *
 * Kept in its own small module so the server's startup loads nothing else
 * of sync.
 */

import { spawn as nodeSpawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { mindgraphConfigDir } from "./hook-env.js";

/** Present while skill sync is turned on for this device. */
export const SYNC_ON_FILENAME = "skill-sync.on";

export function syncOnPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphConfigDir(env).dir, SYNC_ON_FILENAME);
}

export interface StartOptions {
  env?: NodeJS.ProcessEnv;
  /** The command-line entry to run; defaults to `cli.js` beside this file. */
  runner?: string;
  spawn?: typeof nodeSpawn;
}

/** Start one background pass if sync is on. Returns whether it started one.
 * Never throws. */
export function startSkillSync(opts: StartOptions = {}): boolean {
  const env = opts.env ?? process.env;
  try {
    // Never in an evaluation run, and never when switched off for the shell.
    if (env.MINDGRAPH_EVAL === "1" || env.MINDGRAPH_SKILL_SYNC === "off") return false;
    if (!fs.existsSync(syncOnPath(env))) return false;
    const runner = opts.runner ?? path.join(__dirname, "cli.js");
    if (!fs.existsSync(runner)) return false;
    const child = (opts.spawn ?? nodeSpawn)(process.execPath, [runner, "skills", "sync", "--background"], {
      detached: true,
      stdio: "ignore",
      env,
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
