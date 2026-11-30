import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mindgraphRuntimeDir } from "./hook-env.js";

/**
 * The hook health marker, `<runtime>/hook-health.json`. Hooks fail open, so
 * this file (and one stderr line per failure) is the only trace of a hook
 * that keeps failing. Each harness has its own record; the top-level fields
 * repeat the record written last, as earlier versions read them.
 *
 * A failure is cleared only after a hook's authenticated request succeeded:
 * an event that made no request (a local-only event, a repository that is
 * off) proves nothing about the sign-in and leaves the last error in place.
 */

export const HOOK_HEALTH_FILENAME = "hook-health.json";

export interface HarnessHealth {
  harness: string;
  consecutiveFailures: number;
  lastError?: string;
  lastFailureAt?: string;
  lastOkAt?: string;
}

interface HookHealthFile extends HarnessHealth {
  v: 2;
  harnesses: Record<string, HarnessHealth>;
}

export function hookHealthPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphRuntimeDir(env), HOOK_HEALTH_FILENAME);
}

function record(value: unknown, harness: string): HarnessHealth | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  return {
    harness: typeof v.harness === "string" ? v.harness : harness,
    consecutiveFailures: Number(v.consecutiveFailures) || 0,
    ...(typeof v.lastError === "string" ? { lastError: v.lastError } : {}),
    ...(typeof v.lastFailureAt === "string" ? { lastFailureAt: v.lastFailureAt } : {}),
    ...(typeof v.lastOkAt === "string" ? { lastOkAt: v.lastOkAt } : {}),
  };
}

/** Every harness's record. A marker from an earlier version (one record)
 * counts for the harness it names. Undefined when there is none. */
export function readHookHealth(env: NodeJS.ProcessEnv = process.env): Record<string, HarnessHealth> | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(hookHealthPath(env), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  }
  const parsed = raw as Partial<HookHealthFile>;
  const out: Record<string, HarnessHealth> = {};
  if (parsed?.harnesses && typeof parsed.harnesses === "object") {
    for (const [harness, value] of Object.entries(parsed.harnesses)) {
      const entry = record(value, harness);
      if (entry) out[harness] = entry;
    }
  } else {
    const legacy = record(raw, typeof parsed?.harness === "string" ? parsed.harness : "unknown");
    if (legacy) out[legacy.harness] = legacy;
  }
  return out;
}

function update(harness: string, change: (current: HarnessHealth) => HarnessHealth | undefined, env: NodeJS.ProcessEnv): void {
  const file = hookHealthPath(env);
  let all: Record<string, HarnessHealth> = {};
  try {
    all = readHookHealth(env) ?? {};
  } catch {
    // An unreadable marker is replaced.
  }
  const next = change(all[harness] ?? { harness, consecutiveFailures: 0 });
  if (!next) return;
  all[harness] = next;
  const body: HookHealthFile = { v: 2, ...next, harnesses: all };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(body)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** Count one more failure for `harness`. Never throws. */
export function recordHookFailure(harness: string, error: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    update(harness, (current) => ({
      harness,
      consecutiveFailures: current.consecutiveFailures + 1,
      lastError: error.slice(0, 500),
      lastFailureAt: new Date().toISOString(),
      ...(current.lastOkAt ? { lastOkAt: current.lastOkAt } : {}),
    }), env);
  } catch {
    // Health reporting must never break the fail-open contract.
  }
}

/** Clear `harness`'s failures after an authenticated request succeeded.
 * Writes nothing when it had none. Never throws. */
export function recordHookSuccess(harness: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    update(harness, (current) =>
      current.consecutiveFailures
        ? { harness, consecutiveFailures: 0, lastOkAt: new Date().toISOString() }
        : undefined,
    env);
  } catch {
    // Health reporting must never break the fail-open contract.
  }
}
