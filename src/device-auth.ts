import crypto from "node:crypto";
import { clearRecognitions } from "./recognition-store.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertEvalBaseUrl, isLoopbackUrl } from "./eval-guard.js";
import { loadHookEnv, mindgraphConfigDir } from "./hook-env.js";

/**
 * Multi-process safe desktop device-grant store and refresh-token coordinator.
 *
 * Claude Code MCP, Codex MCP, session hooks, CLI commands, and the Omarchy
 * shell plugin run as separate OS processes. All of them share one owner-only
 * `device-auth.json` file (mode 0600) and serialize refresh-token rotation
 * through an exclusive lock file (`token.lock`) with double-checked re-read so
 * concurrent callers never double-rotate a refresh token.
 *
 * Every path here comes from `resolveMindgraphHome`, so a refused
 * `MINDGRAPH_HOME` throws `MindgraphHomeRefusedError` before any file is
 * read or written. The per-machine device id lives in `device-identity.ts`.
 */

export const DEVICE_AUTH_FILENAME = "device-auth.json";
export const DEVICE_AUTH_STATE_FILENAME = "device-auth.state.json";
const TOKEN_LOCK_FILENAME = "token.lock";
const REFRESH_SKEW_MS = 60_000;
/** How long one token-endpoint call may take before it is aborted. */
export const REFRESH_TIMEOUT_MS = 15_000;
/**
 * A lock older than this, by the monotonic clock, is stale whatever its
 * holder: the refresh timeout plus 5 s. It stays below the server's 30 s
 * rotation grace, so a takeover that resends the same refresh token still
 * gets the same pair back.
 */
export const LOCK_STALE_AGE_MS = REFRESH_TIMEOUT_MS + 5_000;
/** How long a caller waits for another process's refresh. Longer than the
 * refresh timeout, so a slow but successful refresh is not cut off. */
export const LOCK_WAIT_MS = 25_000;
/** How long a disconnect waits for the revocation endpoint's answer. */
export const REVOKE_TIMEOUT_MS = 8_000;
/**
 * How long a disconnect waits for a token renewal in flight before it removes
 * the sign-in anyway. Shorter than `LOCK_WAIT_MS`, so that the command is done
 * before the shell service connects on the sign-in again (`DISCONNECT_HOLD_MS`).
 */
export const REVOKE_LOCK_WAIT_MS = 10_000;

export interface DeviceAuthRecord {
  v: 1;
  baseUrl: string;
  dashboardUrl: string;
  orgId?: string;
  accountId?: string;
  grantId?: string;
  /**
   * A random id of this sign-in, made on this machine when the sign-in was
   * written and kept when its tokens are renewed. A new sign-in has a new
   * one, also for the same account. It tells two sign-ins apart and goes
   * nowhere else: into no request, log or printed status.
   */
  signInId?: string;
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  /** Unix epoch milliseconds when `accessToken` expires. */
  expiresAt: number;
  scopes: string[];
  tokenEndpoint?: string;
  revocationEndpoint?: string;
  updatedAt: string;
}

export interface DesktopConnectionStatus {
  connected: boolean;
  authMode: "device_grant" | "api_key" | "loopback" | "none";
  baseUrl?: string;
  dashboardUrl?: string;
  orgId?: string;
  accountId?: string;
  grantId?: string;
  expiresAt?: number;
  /** Set when the token endpoint refused this sign-in: only a new one helps. */
  needsSignIn?: { reason: string; at: number };
}

export interface RevokeResult {
  localCleared: boolean;
  remoteRevoked: boolean;
  pendingRemoteRevocation: boolean;
  reason?: string;
}

export type TokenRefreshFn = (
  current: DeviceAuthRecord,
) => Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scopes?: string[];
}>;

/**
 * Why a stored desktop sign-in cannot be used right now.
 * - `needs_sign_in`: MindGraph refused the grant (`invalid_grant`, a revoked
 *   or reused refresh token, an unknown client), the record has no refresh
 *   token, or it was removed. Only a new sign-in helps.
 * - `unreachable`: a network error, a timeout, a 5xx or 429 from the token
 *   endpoint, or another process still holding the refresh lock. The same
 *   record may work in a moment, so nobody is asked to sign in.
 */
export type DesktopCredentialProblem = "needs_sign_in" | "unreachable";

export class DesktopCredentialError extends Error {
  readonly code: DesktopCredentialProblem;
  readonly retriable: boolean;
  constructor(code: DesktopCredentialProblem, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DesktopCredentialError";
    this.code = code;
    this.retriable = code === "unreachable";
  }
}

/** The class of a credential failure, or undefined for any other error. */
export function desktopCredentialProblem(error: unknown): DesktopCredentialProblem | undefined {
  return error instanceof DesktopCredentialError ? error.code : undefined;
}

/** Statuses after which the same refresh may succeed unchanged. */
function transientTokenStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/** The OAuth `error` of a token-endpoint answer, when it is a plain code. */
async function oauthErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as unknown;
    const error = body && typeof body === "object" ? (body as Record<string, unknown>).error : undefined;
    return typeof error === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(error) ? error : undefined;
  } catch {
    return undefined;
  }
}

/** What the person does when the stored browser sign-in no longer works. */
export const SIGN_IN_AGAIN_TEXT =
  "Sign in again: open MindGraph in the app launcher, or run /usr/bin/mindgraph-mcp desktop welcome.";

/**
 * The stored browser sign-in can no longer be refreshed: the token endpoint
 * refused it (`invalid_grant` or another refusal), or it has no refresh token.
 * Only a new sign-in,
 * which rewrites `device-auth.json`, helps. It is the `needs_sign_in`
 * `DesktopCredentialError` that `getValidDesktopToken` records in
 * `device-auth.state.json`.
 */
export class DesktopSignInRequiredError extends DesktopCredentialError {
  constructor(
    readonly reason: string,
    detail?: string,
  ) {
    super(
      "needs_sign_in",
      `MindGraph's sign-in on this computer is no longer valid (${detail ?? reason}). ${SIGN_IN_AGAIN_TEXT}`,
    );
    this.name = "DesktopSignInRequiredError";
  }
}

interface FileStamp {
  mtimeMs: number;
  size: number;
  ino: number;
}

/** The sign-in a refusal was recorded against, in `device-auth.state.json`. */
interface SignInMarker {
  at: string;
  reason: string;
  /** `device-auth.json` as it was when the token endpoint refused it. */
  file: FileStamp;
}

// A refusal that does not prove the grant gone, or one recorded when
// `device-auth.state.json` cannot be written, holds for this process only, as
// the per-process latch of 0.37.1 did.
const signInLatches = new Map<string, SignInMarker>();

/**
 * Refusals after which the stored grant is gone for good: the token endpoint
 * named it (`invalid_grant`), or the client (`invalid_client`,
 * `unauthorized_client`), or there is no refresh token. Only these are
 * recorded for every process; any other refusal holds for this process only.
 */
const GRANT_GONE_REASONS = new Set(["invalid_grant", "invalid_client", "unauthorized_client", "no_refresh_token"]);

function fileStamp(file: string): FileStamp | undefined {
  try {
    const stat = fs.statSync(file);
    return { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
  } catch {
    return undefined;
  }
}

function sameStamp(a: FileStamp | undefined, b: FileStamp | undefined): boolean {
  return Boolean(a && b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino);
}

/** Owner-only state beside `device-auth.json` that every process reads. */
export function deviceAuthStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphConfigDir(env).dir, DEVICE_AUTH_STATE_FILENAME);
}

function readDeviceAuthState(file: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function validMarker(value: unknown): value is SignInMarker {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  const f = m.file as Record<string, unknown> | undefined;
  return typeof m.reason === "string" && typeof m.at === "string" && !!f && typeof f === "object" &&
    typeof f.mtimeMs === "number" && typeof f.size === "number" && typeof f.ino === "number";
}

/**
 * Record that the token endpoint refused the sign-in in `device-auth.json`
 * as it is now (`stamp`), so no process refreshes it again until a new
 * sign-in or a disconnect changes that file. Written atomically, mode 0600.
 * A refusal that does not prove the grant gone holds for this process only.
 */
function persistSignInRequired(env: NodeJS.ProcessEnv, reason: string, stamp: FileStamp, at: number): void {
  const file = deviceAuthStatePath(env);
  const marker: SignInMarker = { at: new Date(at).toISOString(), reason, file: stamp };
  if (!GRANT_GONE_REASONS.has(reason)) {
    signInLatches.set(deviceAuthPath(env), marker);
    return;
  }
  try {
    const state = readDeviceAuthState(file);
    state.needsSignIn = marker;
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
    signInLatches.delete(deviceAuthPath(env));
  } catch {
    signInLatches.set(deviceAuthPath(env), marker);
  }
}

/**
 * Whether the token endpoint refused the stored sign-in (in any process),
 * and `device-auth.json` has not changed since. A changed (or removed) file
 * means a new sign-in or a disconnect, which clears it. Reads
 * `device-auth.state.json`; makes no network call.
 */
export function desktopSignInRequired(
  env: NodeJS.ProcessEnv = process.env,
): { reason: string; at: number } | undefined {
  const file = deviceAuthPath(env);
  const persisted = readDeviceAuthState(deviceAuthStatePath(env)).needsSignIn;
  const stamp = fileStamp(file);
  for (const marker of [persisted, signInLatches.get(file)]) {
    if (validMarker(marker) && sameStamp(marker.file, stamp)) {
      const at = Date.parse(marker.at);
      return { reason: marker.reason, at: Number.isFinite(at) ? at : 0 };
    }
  }
  signInLatches.delete(file);
  return undefined;
}

/** A base URL compared as a server: scheme, lower-case host and port, path
 * without trailing slashes. */
export function normalizeBaseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return url.replace(/\/+$/, "");
  }
}

export function deviceAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphConfigDir(env).dir, DEVICE_AUTH_FILENAME);
}

/** Human-readable label for this machine (sanitized hostname, max 80 chars). */
export function defaultDeviceLabel(): string {
  const host = (os.hostname() || "desktop")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 80);
  return host || "desktop";
}

/**
 * The refresh lock: `runtime/token.lock` beside `device-auth.json`, so every
 * process that can rotate that file's refresh token takes the same lock.
 * `MINDGRAPH_RUNTIME_DIR` does not move it. With neither `MINDGRAPH_HOME`
 * nor `MINDGRAPH_RUNTIME_DIR` set, and `$HOME` the account's home, this is
 * `~/.mindgraph/runtime/token.lock`, the file earlier versions lock, so old
 * and new processes still exclude each other during an upgrade.
 */
export function tokenLockPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphConfigDir(env).dir, "runtime", TOKEN_LOCK_FILENAME);
}

export function isValidDeviceAuthRecord(value: unknown): value is DeviceAuthRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.v === 1 &&
    typeof r.baseUrl === "string" &&
    r.baseUrl.length > 0 &&
    typeof r.dashboardUrl === "string" &&
    r.dashboardUrl.length > 0 &&
    typeof r.clientId === "string" &&
    r.clientId.length > 0 &&
    typeof r.accessToken === "string" &&
    r.accessToken.length > 0 &&
    typeof r.expiresAt === "number" &&
    Number.isFinite(r.expiresAt) &&
    Array.isArray(r.scopes) &&
    r.scopes.every((s) => typeof s === "string")
  );
}

export function loadDeviceAuth(env: NodeJS.ProcessEnv = process.env): DeviceAuthRecord | undefined {
  const file = deviceAuthPath(env);
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return isValidDeviceAuthRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a stored browser sign-in is there but could not be read. Then nobody has signed out. */
export function deviceAuthUnreadable(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    fs.readFileSync(deviceAuthPath(env));
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== undefined && code !== "ENOENT" && code !== "ENOTDIR";
  }
}

export function saveDeviceAuth(
  record: DeviceAuthRecord,
  env: NodeJS.ProcessEnv = process.env,
): string {
  assertEvalBaseUrl(record.baseUrl, env);
  const file = deviceAuthPath(env);
  const dir = path.dirname(file);
  // A sign-in to another server, organization or account: the hooks'
  // recognition entries belonged to the old one.
  const previous = loadDeviceAuth(env);
  if (
    previous &&
    (normalizeBaseUrl(previous.baseUrl) !== normalizeBaseUrl(record.baseUrl) ||
      (previous.orgId ?? "") !== (record.orgId ?? "") ||
      (previous.accountId ?? "") !== (record.accountId ?? ""))
  ) {
    clearRecognitions(env);
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const normalized: DeviceAuthRecord = {
    ...record,
    v: 1,
    updatedAt: record.updatedAt || new Date().toISOString(),
  };
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
  return file;
}

export function clearDeviceAuth(env: NodeJS.ProcessEnv = process.env): boolean {
  const file = deviceAuthPath(env);
  const existed = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  return existed;
}

/** The local id of a new browser sign-in (`DeviceAuthRecord.signInId`). */
export function newSignInId(): string {
  return crypto.randomUUID();
}

function signInIdOf(record: DeviceAuthRecord): string | undefined {
  return typeof record.signInId === "string" && record.signInId ? record.signInId : undefined;
}

/**
 * Give the stored browser sign-in a local id when it has none, as a record
 * written by an earlier version does, and return the stored record. Called
 * holding the token lock, and reads the file itself, so two processes never
 * give one sign-in two ids. A refusal recorded against the file moves with
 * it. A store that cannot be written leaves the record as it is.
 */
function identified(env: NodeJS.ProcessEnv): DeviceAuthRecord | undefined {
  const latest = loadDeviceAuth(env);
  if (!latest || signInIdOf(latest)) return latest;
  const refused = desktopSignInRequired(env);
  const updated: DeviceAuthRecord = { ...latest, signInId: newSignInId() };
  try {
    const stamp = fileStamp(saveDeviceAuth(updated, env));
    if (refused && stamp) persistSignInRequired(env, refused.reason, stamp, refused.at);
  } catch {
    return latest;
  }
  return updated;
}

/** Where the local id is in a sign-in's key (`desktopSignInKey`). */
const SIGN_IN_ID_AT = 4;

/**
 * What tells one sign-in from another. A browser sign-in: the server, the
 * organization, the account and the sign-in's local id (`signInId`), which a
 * renewal keeps and a new sign-in never shares; not its grant, and never its
 * access token. An API key names no account, so it is told apart by a
 * SHA-256 of the key, never by the key itself. For comparing in memory: it
 * belongs in no log, answer or file.
 */
export function desktopSignInKey(signIn: {
  authMode: DesktopConnectionStatus["authMode"];
  baseUrl?: string;
  orgId?: string;
  accountId?: string;
  signInId?: string;
  /** The API key or access token the sign-in sends. */
  credential?: string;
}): string {
  const byCredential = signIn.authMode === "api_key";
  return JSON.stringify([
    signIn.authMode,
    normalizeBaseUrl(signIn.baseUrl ?? ""),
    signIn.orgId ?? "",
    signIn.accountId ?? "",
    signIn.authMode === "device_grant" ? (signIn.signInId ?? "") : "",
    byCredential && signIn.credential ? crypto.createHash("sha256").update(signIn.credential).digest("hex") : "",
  ]);
}

/**
 * Whether the sign-in with the key `now` is the one that had the key `then`:
 * the same key, or a sign-in that had no local id then and has been given
 * one since.
 */
export function sameSignIn(then: string, now: string): boolean {
  if (then === now) return true;
  const parts = JSON.parse(now) as string[];
  parts[SIGN_IN_ID_AT] = "";
  return then === JSON.stringify(parts);
}

/** The stored sign-in's status and its key (`desktopSignInKey`), from one
 * read of the files. There is no key while signed out. */
export function desktopSignIn(
  env: NodeJS.ProcessEnv = process.env,
  cloudApi = "https://api.mindgraph.cloud",
  cloudDashboard = "https://mindgraph.cloud",
): { status: DesktopConnectionStatus; key: string | undefined } {
  const device = loadDeviceAuth(env);
  if (device) {
    const needsSignIn = desktopSignInRequired(env);
    const status: DesktopConnectionStatus = {
      connected: true,
      authMode: "device_grant",
      baseUrl: device.baseUrl,
      dashboardUrl: device.dashboardUrl,
      orgId: device.orgId,
      accountId: device.accountId,
      ...(device.grantId ? { grantId: device.grantId } : {}),
      expiresAt: device.expiresAt,
      ...(needsSignIn ? { needsSignIn } : {}),
    };
    // The local id is in the key and not in the status, which is printed.
    return { status, key: desktopSignInKey({ ...status, signInId: signInIdOf(device) }) };
  }
  const hook = loadHookEnv(mindgraphConfigDir(env).dir);
  if (hook.apiKey) {
    const status: DesktopConnectionStatus = {
      connected: true,
      authMode: "api_key",
      baseUrl: hook.baseUrl || cloudApi,
      dashboardUrl: cloudDashboard,
      orgId: hook.orgId,
    };
    return { status, key: desktopSignInKey({ ...status, credential: hook.apiKey }) };
  }
  if (hook.baseUrl && isLoopbackUrl(hook.baseUrl)) {
    const status: DesktopConnectionStatus = {
      connected: true,
      authMode: "loopback",
      baseUrl: hook.baseUrl,
      dashboardUrl: cloudDashboard,
      orgId: hook.orgId,
    };
    return { status, key: desktopSignInKey(status) };
  }
  return { status: { connected: false, authMode: "none" }, key: undefined };
}

export function desktopConnectionStatus(
  env: NodeJS.ProcessEnv = process.env,
  cloudApi = "https://api.mindgraph.cloud",
  cloudDashboard = "https://mindgraph.cloud",
): DesktopConnectionStatus {
  return desktopSignIn(env, cloudApi, cloudDashboard).status;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The monotonic clock, in nanoseconds. It does not advance while the
 * machine sleeps, and `AbortSignal.timeout` runs on the same clock. */
export type MonotonicClock = () => bigint;
const monotonicNow: MonotonicClock = () => process.hrtime.bigint();
const MS = 1_000_000n;

/**
 * What `runtime/token.lock` records about its holder:
 * - `pid` and `start` (field 22 of `/proc/<pid>/stat`), so a reused pid is
 *   told apart from the holder;
 * - `pidns`, the inode of `/proc/self/ns/pid`: a pid is meaningful only in
 *   the holder's own pid namespace;
 * - `boot`, `/proc/sys/kernel/random/boot_id`: a lock from before a reboot
 *   is stale;
 * - `created_mono_ns`, the monotonic clock when the lock was taken: the
 *   only age that counts. The file's mtime and `created_wall` are never used
 *   to judge staleness; a suspend moves the wall clock, not this one.
 */
export interface TokenLockRecord {
  v: 2;
  owner: string;
  pid: number;
  start?: string;
  pidns?: string;
  boot?: string;
  host: string;
  created_mono_ns: string;
  created_wall: string;
}

/** Where this process is: compared with a lock's holder. */
export interface LockPlace {
  pidns?: string;
  boot?: string;
  host: string;
}

/** Field 22 (`starttime`) of `/proc/<pid>/stat`, or undefined off Linux or
 * when the process is gone. */
export function processStartTime(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) is in parentheses and may contain spaces.
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const start = rest[22 - 3];
    return start && /^\d+$/.test(start) ? start : undefined;
  } catch {
    return undefined;
  }
}

let place: LockPlace | undefined;
/** This process's pid namespace, boot and host. */
export function currentLockPlace(): LockPlace {
  if (place) return place;
  let pidns: string | undefined;
  let boot: string | undefined;
  try {
    pidns = String(fs.statSync("/proc/self/ns/pid").ino);
  } catch {
    pidns = undefined;
  }
  try {
    boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined;
  } catch {
    boot = undefined;
  }
  place = { ...(pidns ? { pidns } : {}), ...(boot ? { boot } : {}), host: os.hostname() };
  return place;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function parseLockRecord(content: string): TokenLockRecord | undefined {
  try {
    const value = JSON.parse(content) as Record<string, unknown>;
    if (
      value && typeof value === "object" && value.v === 2 && typeof value.owner === "string" &&
      Number.isSafeInteger(value.pid) && (value.pid as number) > 0 && typeof value.host === "string" &&
      typeof value.created_mono_ns === "string" && /^\d+$/.test(value.created_mono_ns)
    ) {
      return value as unknown as TokenLockRecord;
    }
  } catch {
    // Not a record this version wrote.
  }
  return undefined;
}

/**
 * Why a lock is stale, or undefined while its holder may still be refreshing.
 * A lock is stale only if
 * - it is from this host and another boot; or
 * - it is from this host and pid namespace (both namespaces known) and its
 *   pid is gone (ESRCH) or now belongs to a process with another start time;
 *   or
 * - its monotonic age exceeds `staleAgeMs` (the refresh timeout plus 5 s).
 * A lock from another pid namespace (an agent-sandboxed CLI), or with no
 * namespace known, is judged only by its age. A lock an earlier version wrote
 * (`<pid>:<uuid>`) is stale when its pid is gone, as that version judged it,
 * or once this caller has seen it unchanged for `staleAgeMs`.
 */
export function staleTokenLockReason(
  content: string,
  ctx: { now: bigint; firstSeen: bigint; staleAgeMs?: number; here?: LockPlace },
): "other_boot" | "holder_gone" | "pid_reused" | "too_old" | undefined {
  const staleNs = BigInt(ctx.staleAgeMs ?? LOCK_STALE_AGE_MS) * MS;
  const record = parseLockRecord(content);
  if (!record) {
    const legacyPid = /^(\d+):/.exec(content.trim())?.[1];
    if (legacyPid && !pidAlive(Number(legacyPid))) return "holder_gone";
    return ctx.now - ctx.firstSeen > staleNs ? "too_old" : undefined;
  }
  const here = ctx.here ?? currentLockPlace();
  const sameHost = record.host === here.host;
  if (sameHost && record.boot && here.boot && record.boot !== here.boot) return "other_boot";
  if (sameHost && record.pidns && here.pidns && record.pidns === here.pidns) {
    if (!pidAlive(record.pid)) return "holder_gone";
    const start = processStartTime(record.pid);
    if (record.start && start && start !== record.start) return "pid_reused";
  }
  return ctx.now - BigInt(record.created_mono_ns) > staleNs ? "too_old" : undefined;
}

function lockRecord(owner: string, now: bigint): TokenLockRecord {
  const here = currentLockPlace();
  const start = processStartTime(process.pid);
  return {
    v: 2,
    owner,
    pid: process.pid,
    ...(start ? { start } : {}),
    ...(here.pidns ? { pidns: here.pidns } : {}),
    ...(here.boot ? { boot: here.boot } : {}),
    host: here.host,
    created_mono_ns: now.toString(),
    created_wall: new Date().toISOString(),
  };
}

/** Create the lock with its record in one step: a hard link from a written
 * temporary file, so no other process ever sees it empty. False when the
 * lock exists. */
function createLock(lockFile: string, content: string): boolean {
  const temp = `${lockFile}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(temp, lockFile);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "ENOSYS") throw error;
  } finally {
    fs.rmSync(temp, { force: true });
  }
  // A filesystem without hard links: exclusive create, then write.
  try {
    const lockFd = fs.openSync(lockFile, "wx", 0o600);
    try {
      fs.writeFileSync(lockFd, content, "utf8");
    } finally {
      fs.closeSync(lockFd);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/**
 * Take over a stale lock atomically: rename it aside, and only if what was
 * moved is the lock judged stale, leave it there. A waiter that lost the race
 * to another taker moved that taker's fresh lock instead, and puts it back.
 */
function takeOverLock(lockFile: string, judged: string): void {
  const aside = `${lockFile}.stale.${crypto.randomUUID()}`;
  try {
    fs.renameSync(lockFile, aside);
  } catch {
    return;
  }
  try {
    let moved: string | undefined;
    try {
      moved = fs.readFileSync(aside, "utf8");
    } catch {
      moved = undefined;
    }
    if (moved !== judged) {
      try {
        fs.linkSync(aside, lockFile);
      } catch {
        // Someone else holds the lock now; the moved one is released.
      }
    }
  } finally {
    fs.rmSync(aside, { force: true });
  }
}

export interface TokenLockOptions {
  /** How long to wait for another holder (default `LOCK_WAIT_MS`). */
  waitMs?: number;
  /** Monotonic age after which any lock is stale (default `LOCK_STALE_AGE_MS`). */
  staleAgeMs?: number;
  /** For tests: the monotonic clock. */
  monotonic?: MonotonicClock;
}

async function withTokenLock<T>(
  env: NodeJS.ProcessEnv,
  fn: () => Promise<T>,
  opts: TokenLockOptions = {},
): Promise<T> {
  const lockFile = tokenLockPath(env);
  const waitMs = opts.waitMs ?? LOCK_WAIT_MS;
  const mono = opts.monotonic ?? monotonicNow;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const deadline = mono() + BigInt(waitMs) * MS;
  const owner = `${process.pid}:${crypto.randomUUID()}`;
  let seen: { content: string; at: bigint } | undefined;

  for (;;) {
    let content: string | undefined;
    try {
      content = fs.readFileSync(lockFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (content === undefined) {
      if (createLock(lockFile, `${JSON.stringify(lockRecord(owner, mono()))}\n`)) break;
      continue;
    }
    const now = mono();
    if (!seen || seen.content !== content) seen = { content, at: now };
    if (staleTokenLockReason(content, { now, firstSeen: seen.at, staleAgeMs: opts.staleAgeMs })) {
      takeOverLock(lockFile, content);
      continue;
    }
    if (now >= deadline) {
      // Another process is still refreshing: its answer may arrive in a moment.
      throw new DesktopCredentialError("unreachable", "Timed out waiting for MindGraph token refresh lock.");
    }
    await sleep(25);
  }

  try {
    return await fn();
  } finally {
    try {
      const held = parseLockRecord(fs.readFileSync(lockFile, "utf8"));
      if (held?.owner === owner) fs.rmSync(lockFile, { force: true });
    } catch {
      // Lock file already removed.
    }
  }
}

// ── Exit during a refresh ─────────────────────────────────────────────

const DEFERRED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
type DeferredSignal = (typeof DEFERRED_SIGNALS)[number];
let refreshesInFlight = 0;
let pendingSignal: DeferredSignal | undefined;
let savedListeners: Map<DeferredSignal, NodeJS.SignalsListener[]> | undefined;
let exitCap: NodeJS.Timeout | undefined;

function deferSignal(signal: NodeJS.Signals): void {
  pendingSignal ??= signal as DeferredSignal;
  // A refresh that never settles still lets the process go, after the
  // longest a refresh and its one retry may take.
  exitCap ??= setTimeout(() => releaseSignals(true), LOCK_STALE_AGE_MS);
}

/**
 * While a refresh is in flight, SIGTERM, SIGINT and SIGHUP wait for it: the
 * token endpoint may already have rotated the refresh token, and exiting
 * before the new pair is saved would leave a spent token on disk. The
 * process's own handlers are set aside meanwhile and run afterwards.
 */
function holdSignals(): void {
  refreshesInFlight += 1;
  if (refreshesInFlight > 1) return;
  savedListeners = new Map();
  for (const signal of DEFERRED_SIGNALS) {
    // rawListeners keeps a `once` listener's wrapper, so it stays `once`.
    savedListeners.set(signal, process.rawListeners(signal) as NodeJS.SignalsListener[]);
    process.removeAllListeners(signal);
    process.on(signal, deferSignal);
  }
}

function releaseSignals(force = false): void {
  if (!force) {
    refreshesInFlight = Math.max(0, refreshesInFlight - 1);
    if (refreshesInFlight > 0) return;
  }
  refreshesInFlight = 0;
  if (exitCap) clearTimeout(exitCap);
  exitCap = undefined;
  const listeners = savedListeners;
  savedListeners = undefined;
  if (!listeners) return;
  for (const signal of DEFERRED_SIGNALS) {
    process.removeListener(signal, deferSignal);
    for (const listener of listeners.get(signal) ?? []) process.on(signal, listener);
  }
  const signal = pendingSignal;
  pendingSignal = undefined;
  if (!signal) return;
  if (process.listenerCount(signal) > 0) process.emit(signal, signal);
  else process.kill(process.pid, signal);
}

/** Network errors after which the request did not reach the server. */
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
/** Network errors after which the request may have reached the server. */
const MAYBE_SENT_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CLOSED", "ETIMEDOUT"]);

/**
 * Whether a failed token request may have reached the server: it timed out
 * or was aborted, or the connection broke after it was open. The server may
 * then have rotated the refresh token already.
 */
function mayHaveBeenSent(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const { name, code } = current as { name?: unknown; code?: unknown };
    if (name === "TimeoutError" || name === "AbortError") return true;
    if (typeof code === "string") {
      if (NOT_SENT_CODES.has(code)) return false;
      if (MAYBE_SENT_CODES.has(code)) return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** One refresh-token exchange for `current`, with one retry when the answer
 * may have been lost. Callers serialise it themselves: two exchanges of one
 * refresh token at once revoke the sign-in. */
export async function defaultRefreshGrant(
  current: DeviceAuthRecord,
  env: NodeJS.ProcessEnv,
  fetchFn: typeof fetch = fetch,
  opts: { timeoutMs?: number; monotonic?: MonotonicClock } = {},
): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scopes?: string[];
}> {
  if (!current.refreshToken) {
    throw new DesktopSignInRequiredError("no_refresh_token", "the session expired and has no refresh token");
  }
  const endpoint = current.tokenEndpoint || `${current.baseUrl.replace(/\/+$/, "")}/oauth/token`;
  assertEvalBaseUrl(endpoint, env);
  const refreshToken = current.refreshToken;
  const timeoutMs = opts.timeoutMs ?? REFRESH_TIMEOUT_MS;
  const mono = opts.monotonic ?? monotonicNow;
  const send = (ms: number) =>
    fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: current.clientId,
        refresh_token: refreshToken,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(ms),
    });
  const unreachable = (error: unknown) => {
    const cause = error instanceof Error ? error.message : String(error);
    return new DesktopCredentialError("unreachable", `Device token refresh could not reach MindGraph (${cause}).`, { cause: error });
  };
  // One try: the request and, on success, reading its answer. The timeout
  // covers both, and the server has rotated the token once it answers, so
  // losing the body is losing the answer.
  const attempt = async (ms: number): Promise<{ response: Response; data?: Record<string, unknown> }> => {
    const response = await send(ms);
    if (!response.ok) return { response };
    try {
      return { response, data: (await response.json()) as Record<string, unknown> };
    } catch (error) {
      if (mayHaveBeenSent(error)) throw error;
      throw new DesktopCredentialError("unreachable", "Token endpoint returned an invalid answer.", { cause: error });
    }
  };
  const started = mono();
  let answer: Awaited<ReturnType<typeof attempt>>;
  try {
    answer = await attempt(timeoutMs);
  } catch (error) {
    if (error instanceof DesktopCredentialError) throw error;
    if (!mayHaveBeenSent(error)) throw unreachable(error);
    // The server may have rotated the token and its answer was lost. Send the
    // same refresh token once more, at once: inside the server's rotation
    // grace it answers with the same pair. Both tries stay within the lock's
    // stale age, so no waiter takes the lock over meanwhile.
    const elapsedMs = Number((mono() - started) / MS);
    const retryMs = Math.min(timeoutMs, Math.max(1_000, LOCK_STALE_AGE_MS - elapsedMs - 1_000));
    try {
      answer = await attempt(retryMs);
    } catch (retryError) {
      if (retryError instanceof DesktopCredentialError) throw retryError;
      throw unreachable(retryError);
    }
  }
  const { response } = answer;
  if (!response.ok) {
    if (transientTokenStatus(response.status)) {
      throw new DesktopCredentialError(
        "unreachable",
        `Device token refresh failed (HTTP ${response.status}). MindGraph is unavailable; try again in a moment.`,
      );
    }
    const code = await oauthErrorCode(response);
    if (!code) {
      // No OAuth answer (a proxy's error page, a misrouted endpoint): nothing
      // says the grant is gone, so the same refresh may work later.
      throw new DesktopCredentialError(
        "unreachable",
        `Device token refresh failed (HTTP ${response.status}) without an OAuth answer; try again in a moment.`,
      );
    }
    // invalid_grant (revoked, reused, expired or idle family; inactive grant)
    // and the other refusals: only a new sign-in helps. getValidDesktopToken
    // records the ones that prove the grant gone for every process.
    throw new DesktopSignInRequiredError(code, `HTTP ${response.status} ${code}`);
  }
  const data = answer.data;
  if (!data || typeof data.access_token !== "string" || !data.access_token) {
    throw new DesktopCredentialError("unreachable", "Token endpoint did not return an access_token.");
  }
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) ? data.expires_in : 3600;
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : current.refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    scopes: typeof data.scope === "string" ? data.scope.split(/\s+/).filter(Boolean) : current.scopes,
  };
}

/**
 * Returns a valid bearer token for desktop-managed calls.
 *
 * - Uses `device-auth.json` when present, refreshing under an exclusive file
 *   lock with double-checked re-read so concurrent processes never race.
 * - Falls back seamlessly to legacy `hooks.json` `apiKey` during migration.
 * - Undefined when there is no credential at all (signed out).
 * - `refresh: "never"` (hooks and short commands): the stored token while it
 *   has not expired, otherwise undefined, with no network call and no lock.
 *   The shell service refreshes ahead of expiry, so this is rarely undefined.
 * - A refresh that fails with the default refresher throws a
 *   `DesktopCredentialError` saying whether only a new sign-in helps
 *   (`needs_sign_in`) or the same record may work in a moment (`unreachable`).
 * - Once the token endpoint refuses the sign-in (`invalid_grant` or another
 *   refusal), and the file re-read under the lock shows no other process
 *   rotated it, the refusal is recorded in `device-auth.state.json`. Every
 *   process then throws `DesktopSignInRequiredError` (a `needs_sign_in`
 *   `DesktopCredentialError`) with no network call until `device-auth.json`
 *   changes (see `desktopSignInRequired`).
 * - SIGTERM, SIGINT and SIGHUP during a refresh wait until it has settled and
 *   the rotated pair is saved.
 * - The account, grant and local sign-in id are those of the record the
 *   token was read from, which may not be the one an earlier read of the
 *   file saw. A browser record with no local id is given one first, under
 *   the lock (not with `refresh: "never"`, nor in a store that cannot be
 *   written). The id is for telling sign-ins apart: never send, log or
 *   print it.
 * - A refresh saves its new pair only while the stored record is still the
 *   sign-in it refreshed: after a disconnect or another sign-in the pair is
 *   dropped, so a removed sign-in is not written back.
 */
export async function getValidDesktopToken(
  env: NodeJS.ProcessEnv = process.env,
  opts: {
    now?: () => number;
    skewMs?: number;
    /** `"never"` makes no refresh; a function replaces the token-endpoint call. */
    refresh?: TokenRefreshFn | "auto" | "never";
    fetchFn?: typeof fetch;
    /** Monotonic age after which a lock is stale (default `LOCK_STALE_AGE_MS`). */
    staleLockMs?: number;
    lockWaitMs?: number;
    /** For tests: the token-endpoint timeout and the monotonic clock. */
    refreshTimeoutMs?: number;
    monotonic?: MonotonicClock;
  } = {},
): Promise<
  | {
      token: string;
      authMode: "device_grant" | "api_key";
      baseUrl: string;
      orgId?: string;
      accountId?: string;
      grantId?: string;
      signInId?: string;
    }
  | undefined
> {
  const now = opts.now ?? (() => Date.now());
  const skewMs = opts.skewMs ?? REFRESH_SKEW_MS;
  const lock: TokenLockOptions = { staleAgeMs: opts.staleLockMs, waitMs: opts.lockWaitMs, monotonic: opts.monotonic };
  let current = loadDeviceAuth(env);
  if (current && !signInIdOf(current) && opts.refresh !== "never") {
    try {
      current = await withTokenLock(env, async () => identified(env), lock);
    } catch (error) {
      if (error instanceof DesktopCredentialError) throw error;
      // The lock cannot be made in a store that cannot be written: the token
      // still works, for a call that need not tell sign-ins apart.
    }
  }

  if (!current) {
    const hook = loadHookEnv(mindgraphConfigDir(env).dir);
    if (!hook.apiKey) return undefined;
    return {
      token: hook.apiKey,
      authMode: "api_key",
      baseUrl: hook.baseUrl || "https://api.mindgraph.cloud",
      orgId: hook.orgId,
    };
  }

  const usable = (record: DeviceAuthRecord) => ({
    token: record.accessToken,
    authMode: "device_grant" as const,
    baseUrl: record.baseUrl,
    orgId: record.orgId,
    accountId: record.accountId,
    grantId: record.grantId,
    signInId: signInIdOf(record),
  });

  if (current.expiresAt - now() > skewMs) return usable(current);
  if (opts.refresh === "never") return current.expiresAt > now() ? usable(current) : undefined;

  const latched = desktopSignInRequired(env);
  if (latched) throw new DesktopSignInRequiredError(latched.reason);

  const refresher = typeof opts.refresh === "function" ? opts.refresh : undefined;
  let holding = false;
  let refreshed: DeviceAuthRecord;
  try {
    refreshed = await withTokenLock(
      env,
      async () => {
        const file = deviceAuthPath(env);
        for (let attempt = 0; ; attempt += 1) {
          // Another sign-in may have been stored meanwhile, by a version that gives it no local id.
          identified(env);
          // Double-check after acquiring lock: another process may have just rotated it.
          const stamp = fileStamp(file);
          const latest = loadDeviceAuth(env);
          if (!latest) {
            throw new DesktopCredentialError("needs_sign_in", "MindGraph was disconnected while refreshing credentials.");
          }
          if (latest.expiresAt - now() > skewMs) return latest;
          // A caller that waited for the lock may find the sign-in refused meanwhile.
          const refused = desktopSignInRequired(env);
          if (refused) throw new DesktopSignInRequiredError(refused.reason);
          if (!holding) {
            holdSignals();
            holding = true;
          }
          let next: Awaited<ReturnType<TokenRefreshFn>>;
          try {
            next = refresher
              ? await refresher(latest)
              : await defaultRefreshGrant(latest, env, opts.fetchFn, {
                  timeoutMs: opts.refreshTimeoutMs,
                  monotonic: opts.monotonic,
                });
          } catch (error) {
            if (error instanceof DesktopSignInRequiredError) {
              // Re-read under the lock: a process that took the lock over, or
              // an older version, may have rotated the file meanwhile, and
              // its pair is then the one to use.
              if (attempt === 0 && !sameStamp(stamp, fileStamp(file)) && loadDeviceAuth(env)) continue;
              if (stamp) persistSignInRequired(env, error.reason, stamp, now());
            }
            throw error;
          }
          // A disconnect or another sign-in may have replaced the record while
          // the token endpoint answered. The new pair belongs to a sign-in
          // that is no longer the stored one: it is dropped, not saved.
          const stored = loadDeviceAuth(env);
          if (!stored) {
            throw new DesktopCredentialError("needs_sign_in", "MindGraph was disconnected while refreshing credentials.");
          }
          if (signInIdOf(stored) !== signInIdOf(latest)) {
            if (attempt === 0) continue;
            throw new DesktopCredentialError("unreachable", "MindGraph's sign-in changed while refreshing credentials.");
          }
          const updated: DeviceAuthRecord = {
            ...latest,
            accessToken: next.accessToken,
            refreshToken: next.refreshToken ?? latest.refreshToken,
            expiresAt: next.expiresAt,
            scopes: next.scopes ?? latest.scopes,
            updatedAt: new Date(now()).toISOString(),
          };
          saveDeviceAuth(updated, env);
          return updated;
        }
      },
      lock,
    );
  } finally {
    // After the rotated pair is saved and the lock released: an exit signal
    // that arrived meanwhile takes effect now.
    if (holding) releaseSignals();
  }

  return usable(refreshed);
}

/**
 * Run `work`, which replaces or removes the stored sign-in, holding the token
 * lock: a renewal, or a first local id being given, that read the sign-in
 * before is then done, and cannot write it back afterwards. When the lock
 * cannot be had `work` runs all the same: a renewal that holds it finds the
 * sign-in changed when it re-reads, and drops its pair.
 */
export async function changeStoredSignIn<T>(
  env: NodeJS.ProcessEnv,
  work: () => T | Promise<T>,
  lock: TokenLockOptions = {},
): Promise<T> {
  // Resolved here, so that a refused home stops the call and is not taken
  // for a lock that cannot be had.
  tokenLockPath(env);
  let locked = false;
  try {
    return await withTokenLock(
      env,
      async () => {
        locked = true;
        return work();
      },
      lock,
    );
  } catch (error) {
    if (locked) throw error;
    return work();
  }
}

/**
 * Best-effort RFC 7009 remote grant revocation followed by guaranteed local
 * device-auth deletion. Offline failures still clear local state immediately
 * and report `pendingRemoteRevocation: true`.
 *
 * It holds the token lock from reading the record to removing it, so a
 * renewal in flight saves its pair first and that pair's token is the one
 * revoked. It waits `REVOKE_LOCK_WAIT_MS` for the lock, and when the lock
 * cannot be had the sign-in is removed all the same (`changeStoredSignIn`).
 */
export async function revokeDeviceAuth(
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch,
  lock: TokenLockOptions = {},
): Promise<RevokeResult> {
  return changeStoredSignIn(env, () => revokeStored(env, fetchFn), {
    ...lock,
    waitMs: lock.waitMs ?? REVOKE_LOCK_WAIT_MS,
  });
}

async function revokeStored(env: NodeJS.ProcessEnv, fetchFn: typeof fetch): Promise<RevokeResult> {
  const current = loadDeviceAuth(env);
  if (!current) {
    return { localCleared: false, remoteRevoked: false, pendingRemoteRevocation: false };
  }
  const tokenToRevoke = current.refreshToken || current.accessToken;
  const endpoint = current.revocationEndpoint || `${current.baseUrl.replace(/\/+$/, "")}/oauth/revoke`;
  let remoteRevoked = false;
  let reason: string | undefined;

  try {
    assertEvalBaseUrl(endpoint, env);
    const body = new URLSearchParams({
      token: tokenToRevoke,
      client_id: current.clientId,
      token_type_hint: current.refreshToken ? "refresh_token" : "access_token",
    });
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    if (res.ok) {
      remoteRevoked = true;
    } else {
      reason = `Remote revocation returned HTTP ${res.status}.`;
    }
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  } finally {
    clearDeviceAuth(env);
  }

  return {
    localCleared: true,
    remoteRevoked,
    pendingRemoteRevocation: !remoteRevoked,
    ...(reason ? { reason } : {}),
  };
}
