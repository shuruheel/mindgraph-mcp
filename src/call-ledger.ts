/*
 * Side channel between the Claude Code PreToolUse hook and the stdio MCP
 * server (roadmap H1).
 *
 * The hook used to return `updatedInput` carrying the session, task, lease
 * and invocation fields. Claude Code's auto permission mode reviews the input
 * the MODEL wrote and refuses a call whose input a hook changed afterwards
 * ("a hook changed this call's input after auto mode reviewed it"), so every
 * MindGraph tool was closed in the default mode of the host.
 *
 * Nothing documented carries a per-call id from the hook into the server
 * process, so the two sides correlate on what both can see: the tool name and
 * the arguments exactly as the model wrote them. The hook writes the fields it
 * would have injected under that key; the server reads them at call time.
 *
 * Fail closed: when records from more than one harness session match the same
 * call and the project directory cannot tell them apart, nothing is applied
 * and the call proceeds untagged, exactly as it does with no hook installed.
 * A fenced action without its lease fields is then refused by the server.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mindgraphRuntimeDir } from "./hook-env.js";

/** A hook runs before a permission prompt the person may take minutes to
 * answer, so the record must outlive the prompt. */
const TTL_MS = 10 * 60_000;

interface PendingCall {
  harnessSessionId: string;
  projectDir?: string;
  toolUseId?: string;
  fills: Record<string, unknown>;
  createdAt: number;
}

export interface CallLedgerOptions {
  runtimeDir?: string;
  now?: () => number;
  projectDir?: string;
  /** Exact Claude Code tool_use_id (`PreToolUse.tool_use_id` <-> `_meta["claudecode/toolUseId"]`). */
  toolUseId?: string;
  /** Remove the matched record atomically on resolve (used for peer calls). */
  consume?: boolean;
  /** Server side: apply a record only when its project directory is known
   * and is this server's (an organization-level session, whose hooks record
   * nothing, must never pick up another session's record). */
  requireProjectDir?: boolean;
}

function callsDir(options: CallLedgerOptions): string {
  return path.join(
    options.runtimeDir || mindgraphRuntimeDir(),
    "calls",
  );
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** `mcp__mindgraph__mindgraph_plan` (hook) and `mindgraph_plan` (server) are
 * the same tool. */
function bareToolName(name: string): string {
  const cut = name.lastIndexOf("__");
  return cut === -1 ? name : name.slice(cut + 2);
}

function callKey(toolName: string, toolInput: Record<string, unknown>): string {
  return crypto
    .createHash("sha256")
    .update(`${bareToolName(toolName)}\0${stableJson(toolInput)}`)
    .digest("hex");
}

function sessionKey(sessionId: string): string {
  return crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

function toolUseKey(toolUseId: string): string {
  return `tool-use-${crypto.createHash("sha256").update(toolUseId).digest("hex")}.json`;
}

function prune(dir: string, now: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > TTL_MS) fs.unlinkSync(file);
    } catch {
      // Another process pruned it first.
    }
  }
}

/** Hook side: record the fields this call should carry. Never throws — a
 * failed write leaves the call untagged, which is the fail-closed outcome. */
export function recordPendingCall(
  toolName: string,
  toolInput: Record<string, unknown>,
  harnessSessionId: string,
  fills: Record<string, unknown>,
  options: CallLedgerOptions = {},
): void {
  const now = (options.now ?? Date.now)();
  const dir = callsDir(options);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    prune(dir, now);
    const record: PendingCall = {
      harnessSessionId,
      projectDir: options.projectDir ?? process.env.CLAUDE_PROJECT_DIR,
      ...(options.toolUseId ? { toolUseId: options.toolUseId } : {}),
      fills,
      createdAt: now,
    };
    const serialized = JSON.stringify(record);
    const file = path.join(
      dir,
      `${callKey(toolName, toolInput)}.${sessionKey(harnessSessionId)}.json`,
    );
    const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temporary, serialized, { mode: 0o600 });
    fs.renameSync(temporary, file);
    if (options.toolUseId) {
      const toolUseFile = path.join(dir, toolUseKey(options.toolUseId));
      const tmpToolUse = `${toolUseFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tmpToolUse, serialized, { mode: 0o600 });
      fs.renameSync(tmpToolUse, toolUseFile);
    }
  } catch {
    // Disposable bookkeeping.
  }
}

export interface ResolvedToolUseCall {
  harnessSessionId: string;
  projectDir?: string;
  fills: Record<string, unknown>;
}

/**
 * Exact lookup by Claude Code `tool_use_id` (`PreToolUse.tool_use_id` <-> `_meta["claudecode/toolUseId"]`).
 * Consumes (unlinks) the record when `options.consume` is true (default true for peer correlation).
 */
export function resolvePendingCallByToolUseId(
  toolUseId: string,
  options: CallLedgerOptions = {},
): ResolvedToolUseCall | undefined {
  if (!toolUseId) return undefined;
  const now = (options.now ?? Date.now)();
  const dir = callsDir(options);
  const file = path.join(dir, toolUseKey(toolUseId));
  let record: PendingCall;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8")) as PendingCall;
  } catch {
    return undefined;
  }
  if (
    typeof record.createdAt !== "number" ||
    now - record.createdAt > TTL_MS ||
    typeof record.harnessSessionId !== "string" ||
    !record.harnessSessionId ||
    !record.fills ||
    typeof record.fills !== "object"
  ) {
    return undefined;
  }
  const projectDir = options.projectDir ?? process.env.CLAUDE_PROJECT_DIR;
  if (options.requireProjectDir) {
    if (!projectDir || !record.projectDir || !sameDirectory(record.projectDir, projectDir)) {
      return undefined;
    }
  } else if (projectDir && record.projectDir && !sameDirectory(record.projectDir, projectDir)) {
    return undefined;
  }
  if (options.consume !== false) {
    try {
      fs.unlinkSync(file);
    } catch {
      // Another concurrent caller consumed it first: fail closed for single-use correlation.
      return undefined;
    }
  }
  return {
    harnessSessionId: record.harnessSessionId,
    projectDir: record.projectDir,
    fills: record.fills,
  };
}

/**
 * Verify and consume a session-specific pending call record (used to confirm
 * Codex `PreToolUse.updatedInput` even when two tabs issue identical argument-less calls).
 */
export function consumePendingCallForSession(
  toolName: string,
  toolInput: Record<string, unknown>,
  harnessSessionId: string,
  options: CallLedgerOptions = {},
): ResolvedToolUseCall | undefined {
  if (!harnessSessionId) return undefined;
  const now = (options.now ?? Date.now)();
  const dir = callsDir(options);
  const file = path.join(
    dir,
    `${callKey(toolName, toolInput)}.${sessionKey(harnessSessionId)}.json`,
  );
  let record: PendingCall;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8")) as PendingCall;
  } catch {
    return undefined;
  }
  if (
    record.harnessSessionId !== harnessSessionId ||
    typeof record.createdAt !== "number" ||
    now - record.createdAt > TTL_MS ||
    !record.fills ||
    typeof record.fills !== "object"
  ) {
    return undefined;
  }
  const projectDir = options.projectDir ?? process.env.CLAUDE_PROJECT_DIR;
  if (projectDir && record.projectDir && !sameDirectory(record.projectDir, projectDir)) {
    return undefined;
  }
  if (options.consume !== false) {
    try {
      fs.unlinkSync(file);
    } catch {
      return undefined;
    }
  }
  return {
    harnessSessionId: record.harnessSessionId,
    projectDir: record.projectDir,
    fills: record.fills,
  };
}

export type UniquePendingCallResult =
  | { status: "unique"; call: ResolvedToolUseCall }
  | { status: "ambiguous" }
  | { status: "none" };

/**
 * Consume a pending call record when it uniquely identifies one session in
 * `projectDir` (used for Antigravity `PreToolUse` correlation where MCP
 * `tools/call` carries no `_meta` tool-use ID). Fails closed when >1 session
 * has a matching pending record.
 */
export function consumeUniquePendingCall(
  toolName: string,
  toolInput: Record<string, unknown>,
  options: CallLedgerOptions = {},
): UniquePendingCallResult {
  const now = (options.now ?? Date.now)();
  const dir = callsDir(options);
  const prefix = `${callKey(toolName, toolInput)}.`;
  let names: string[];
  try {
    names = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".json"));
  } catch {
    return { status: "none" };
  }
  const matches: Array<{ file: string; record: PendingCall }> = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const record = JSON.parse(fs.readFileSync(file, "utf8")) as PendingCall;
      if (
        typeof record.createdAt === "number" &&
        now - record.createdAt <= TTL_MS &&
        typeof record.harnessSessionId === "string" &&
        record.harnessSessionId &&
        record.fills &&
        typeof record.fills === "object"
      ) {
        matches.push({ file, record });
      }
    } catch {
      // Unreadable or mid-rename.
    }
  }
  const projectDir = options.projectDir;
  const filtered = projectDir
    ? matches.filter(
        ({ record }) =>
          typeof record.projectDir === "string" &&
          record.projectDir !== "" &&
          sameDirectory(record.projectDir, projectDir),
      )
    : matches;
  if (filtered.length === 0) return { status: "none" };
  if (filtered.length > 1) return { status: "ambiguous" };

  const winner = filtered[0];
  if (options.consume !== false) {
    try {
      fs.unlinkSync(winner.file);
    } catch {
      return { status: "none" };
    }
  }
  return {
    status: "unique",
    call: {
      harnessSessionId: winner.record.harnessSessionId,
      projectDir: winner.record.projectDir,
      fills: winner.record.fills,
    },
  };
}

/** Server side: the fields the hook recorded for this exact call, or
 * undefined when there is none or the match is ambiguous. The record is left
 * in place (parallel identical calls in one session share it) and expires. */
export function resolvePendingCall(
  toolName: string,
  toolInput: Record<string, unknown>,
  options: CallLedgerOptions = {},
): Record<string, unknown> | undefined {
  const now = (options.now ?? Date.now)();
  const dir = callsDir(options);
  const prefix = `${callKey(toolName, toolInput)}.`;
  let names: string[];
  try {
    names = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".json"));
  } catch {
    return undefined;
  }
  let matches: PendingCall[] = [];
  for (const name of names) {
    try {
      const record = JSON.parse(
        fs.readFileSync(path.join(dir, name), "utf8"),
      ) as PendingCall;
      if (
        typeof record.createdAt === "number" &&
        now - record.createdAt <= TTL_MS &&
        record.fills &&
        typeof record.fills === "object"
      ) {
        matches.push(record);
      }
    } catch {
      // Unreadable or mid-rename: not a match.
    }
  }
  const projectDir = options.projectDir ?? process.env.CLAUDE_PROJECT_DIR;
  if (options.requireProjectDir) {
    matches = projectDir
      ? matches.filter((record) => typeof record.projectDir === "string" && record.projectDir !== "" && sameDirectory(record.projectDir, projectDir))
      : [];
  } else if (matches.length > 1) {
    matches = projectDir
      ? matches.filter((record) => record.projectDir === projectDir)
      : [];
  } else if (
    projectDir &&
    typeof matches[0]?.projectDir === "string" &&
    matches[0].projectDir !== "" &&
    !sameDirectory(matches[0].projectDir, projectDir)
  ) {
    // A single record from a session in another project: not this call's.
    matches = [];
  }
  return matches.length === 1 ? matches[0].fills : undefined;
}

function sameDirectory(left: string, right: string): boolean {
  if (left === right) return true;
  try {
    return fs.realpathSync.native(left) === fs.realpathSync.native(right);
  } catch {
    return false;
  }
}
