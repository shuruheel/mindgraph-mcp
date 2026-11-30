import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mindgraphRuntimeDir } from "./hook-env.js";

/**
 * Repositories recognised under a browser sign-in, for the hooks.
 *
 * A hook never asks MindGraph Cloud whether a repository is recognised: it
 * reads this owner-only file instead. The MCP server writes an entry after
 * each successful recognition, and the shell service refreshes the entries
 * of active sessions. There is no time-to-live: an entry is deleted by
 * `mindgraph-mcp off`, by a desktop exclusion edit, by turning automatic
 * recognition off, by disconnecting, and by a sign-in to another server,
 * organization or account. Every opt-out is checked before this file is
 * read, so an entry never turns on a repository that was turned off.
 */

export const RECOGNITION_FILENAME = "recognition.json";

/** What an entry is keyed by: the connection and the repository. */
export interface RecognitionKey {
  baseUrl: string;
  orgId: string;
  /** The account id, else the grant id; empty when neither is known. */
  account: string;
  /** The repository's canonical root. */
  root: string;
  /** The normalized origin (`host/owner/name`). */
  origin: string;
}

export interface RecognitionEntry extends RecognitionKey {
  spaceUid: string;
  recognizedAt: string;
}

interface RecognitionFile {
  v: 1;
  entries: RecognitionEntry[];
}

export function recognitionPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphRuntimeDir(env), RECOGNITION_FILENAME);
}

function isEntry(value: unknown): value is RecognitionEntry {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return ["baseUrl", "orgId", "account", "root", "origin", "spaceUid", "recognizedAt"].every(
    (key) => typeof v[key] === "string",
  );
}

function sameKey(a: RecognitionKey, b: RecognitionKey): boolean {
  return (
    a.baseUrl === b.baseUrl &&
    a.orgId === b.orgId &&
    a.account === b.account &&
    a.root === b.root &&
    a.origin === b.origin
  );
}

/** Every entry; an unreadable or foreign file counts as none. */
export function loadRecognitionEntries(env: NodeJS.ProcessEnv = process.env): RecognitionEntry[] {
  const file = recognitionPath(env);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<RecognitionFile>;
    if (parsed?.v !== 1 || !Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter(isEntry);
  } catch {
    return [];
  }
}

export function findRecognition(
  key: RecognitionKey,
  env: NodeJS.ProcessEnv = process.env,
): RecognitionEntry | undefined {
  return loadRecognitionEntries(env).find((entry) => sameKey(entry, key));
}

function writeEntries(file: string, entries: RecognitionEntry[]): void {
  if (!entries.length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify({ v: 1, entries } satisfies RecognitionFile, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** Add or replace the entry for `entry`'s key. */
export function recordRecognition(
  entry: RecognitionEntry,
  env: NodeJS.ProcessEnv = process.env,
): void {
  // Resolved outside any try: a refused MINDGRAPH_HOME must stop the caller.
  const file = recognitionPath(env);
  const entries = loadRecognitionEntries(env).filter((current) => !sameKey(current, entry));
  entries.push(entry);
  writeEntries(file, entries);
}

/** Delete every entry `drop` selects; returns how many were deleted. */
export function removeRecognitions(
  drop: (entry: RecognitionEntry) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const file = recognitionPath(env);
  const entries = loadRecognitionEntries(env);
  const kept = entries.filter((entry) => !drop(entry));
  if (kept.length === entries.length) return 0;
  writeEntries(file, kept);
  return entries.length - kept.length;
}

/** Delete every entry; returns how many there were. */
export function clearRecognitions(env: NodeJS.ProcessEnv = process.env): number {
  return removeRecognitions(() => true, env);
}
