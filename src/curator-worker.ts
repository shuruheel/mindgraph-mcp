import { spawn as nodeSpawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

/** Background dispatch of the per-turn session curator.
 *
 * With `curatorDispatch: "background"` (the default), a Stop, PreCompact or
 * SessionEnd hook only checks whether the transcript grew past the session's
 * committed curator offset and, if so, starts a detached worker
 * (`<runner> hook-curator-worker <event> <harness> <session id> <transcript
 * path> <cwd>`). The worker resolves consent and credentials the way the hook
 * does (from the user's own config files and the inherited environment);
 * nothing secret is ever on its command line.
 *
 * One worker per session at a time: an exclusive lock file (mode 0600) in the
 * hook's runtime directory, refreshed after every committed turn and taken
 * over when its process is gone or it has not been refreshed for
 * `CURATOR_WORKER_LOCK_STALE_MS`. Taking over a lock does not stop the worker
 * that held it, so every worker also ends itself after
 * `CURATOR_WORKER_DEADLINE_MS`; stuck workers would otherwise pile up, one
 * more each time a hook found the lock stale. */

export type CuratorDispatch = "background" | "sync";

export const CURATOR_WORKER_COMMAND = "hook-curator-worker";
/** Per-request deadline inside the worker. */
export const CURATOR_WORKER_REQUEST_TIMEOUT_MS = 15_000;
/** Turns one worker sends (or has refused) before it exits; the rest wait
 * for the next hook. */
export const CURATOR_WORKER_MAX_TURNS = 50;
/** Passes over the transcript one worker makes when turns keep arriving. */
export const CURATOR_WORKER_MAX_PASSES = 8;
/** A lock not refreshed for this long belongs to a worker that is stuck. */
export const CURATOR_WORKER_LOCK_STALE_MS = 10 * 60_000;
/** Longest a worker process may live. Above the 12.5 minutes that the most
 * turns at the full request deadline take, so only a stuck worker reaches it. */
export const CURATOR_WORKER_DEADLINE_MS = 15 * 60_000;

/** Runs in its own thread: a timer in the main thread cannot fire while that
 * thread is blocked. */
export const CURATOR_WATCHDOG_SOURCE =
  'setTimeout(() => process.kill(process.pid, "SIGKILL"), require("node:worker_threads").workerData);';

/** End this process after `ms`, even when its main thread is blocked. Does
 * not keep the process alive. Turns are committed one by one, so the next
 * worker continues after the last one handled. Never throws. */
export function startCuratorWatchdog(ms = CURATOR_WORKER_DEADLINE_MS): Worker | undefined {
  try {
    const watchdog = new Worker(CURATOR_WATCHDOG_SOURCE, { eval: true, workerData: ms });
    watchdog.on("error", () => {});
    watchdog.unref();
    return watchdog;
  } catch {
    return undefined;
  }
}

export function parseCuratorDispatch(value: unknown): CuratorDispatch | undefined {
  return value === "background" || value === "sync" ? value : undefined;
}

/** What the hook passes to the worker. None of it is secret. */
export interface CuratorWorkerArgs {
  event: string;
  harness: string;
  sessionId: string;
  transcriptPath: string;
  cwd: string;
}

export function curatorWorkerArgv(runner: string, args: CuratorWorkerArgs): string[] {
  return [
    runner,
    CURATOR_WORKER_COMMAND,
    args.event,
    args.harness,
    args.sessionId,
    args.transcriptPath,
    args.cwd,
  ];
}

export function parseCuratorWorkerArgv(positionals: string[]): CuratorWorkerArgs | undefined {
  const [event, harness, sessionId, transcriptPath, cwd] = positionals;
  if (!event || !harness || !sessionId || !transcriptPath || !cwd) return undefined;
  return { event, harness, sessionId, transcriptPath, cwd };
}

/** Start the detached worker with `node <runner> hook-curator-worker ...`.
 * Returns false when the process could not be started (the hook then sends
 * in-process, as `sync` does). Never throws. */
export function spawnCuratorWorker(
  runner: string,
  args: CuratorWorkerArgs,
  spawnImpl: typeof nodeSpawn = nodeSpawn,
): boolean {
  try {
    const child = spawnImpl(process.execPath, curatorWorkerArgv(runner, args), {
      detached: true,
      stdio: "ignore",
      env: process.env,
      windowsHide: true,
    });
    child.on("error", () => {});
    if (child.pid === undefined) return false;
    child.unref();
    return true;
  } catch {
    return false;
  }
}

interface LockRecord {
  pid: number;
  token: string;
  startedAt: number;
}

export interface CuratorWorkerLock {
  file: string;
  token: string;
}

function readLockRecord(file: string): LockRecord | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<LockRecord>;
    if (typeof parsed.pid !== "number" || typeof parsed.token !== "string") return undefined;
    return { pid: parsed.pid, token: parsed.token, startedAt: Number(parsed.startedAt) || 0 };
  } catch {
    return undefined;
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The lock at `file` is held by a live worker that refreshed it recently.
 * An unreadable lock counts as held until it ages out. */
export function curatorLockHeld(file: string, now = Date.now()): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return false;
  }
  if (now - mtimeMs > CURATOR_WORKER_LOCK_STALE_MS) return false;
  const record = readLockRecord(file);
  return record ? processAlive(record.pid) : true;
}

function createLock(file: string): CuratorWorkerLock | undefined {
  const token = crypto.randomUUID();
  let fd: number;
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw error;
  }
  try {
    const record: LockRecord = { pid: process.pid, token, startedAt: Date.now() };
    fs.writeSync(fd, JSON.stringify(record));
  } finally {
    fs.closeSync(fd);
  }
  return { file, token };
}

/** Take the session's worker lock, or undefined when a live worker holds it.
 * A stale lock is moved aside atomically before a new one is created; when
 * two workers race to replace the same stale lock, the one whose rename
 * moved a lock it did not judge stale puts it back and gives up. */
export function acquireCuratorLock(file: string, now = Date.now()): CuratorWorkerLock | undefined {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const created = createLock(file);
  if (created) return created;
  if (curatorLockHeld(file, now)) return undefined;
  const stale = readLockRecord(file);
  const aside = `${file}.${process.pid}.${crypto.randomUUID()}.stale`;
  try {
    fs.renameSync(file, aside);
  } catch {
    return undefined; // Another worker moved it first.
  }
  const moved = readLockRecord(aside);
  if (moved && moved.token !== stale?.token) {
    // A fresh lock was created between our read and our rename: restore it.
    try {
      fs.linkSync(aside, file);
    } catch {
      // Someone holds the path again already.
    }
    fs.rmSync(aside, { force: true });
    return undefined;
  }
  fs.rmSync(aside, { force: true });
  return createLock(file);
}

/** Mark the lock as recently used (after each committed turn). */
export function touchCuratorLock(lock: CuratorWorkerLock): void {
  try {
    const now = new Date();
    fs.utimesSync(lock.file, now, now);
  } catch {
    // A missing lock is recreated by the next worker; nothing to do here.
  }
}

/** Remove the lock if it is still ours. Never throws. */
export function releaseCuratorLock(lock: CuratorWorkerLock): void {
  try {
    if (readLockRecord(lock.file)?.token === lock.token) fs.unlinkSync(lock.file);
  } catch {
    // Already gone.
  }
}
