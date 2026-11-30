import crypto from "node:crypto";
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
const TOKEN_LOCK_FILENAME = "token.lock";
const REFRESH_SKEW_MS = 60_000;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

export interface DeviceAuthRecord {
  v: 1;
  baseUrl: string;
  dashboardUrl: string;
  orgId?: string;
  accountId?: string;
  grantId?: string;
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
  expiresAt?: number;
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
 * `DesktopCredentialError` that `getValidDesktopToken` latches.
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

interface SignInLatch extends FileStamp {
  reason: string;
  at: number;
}

// One needs-sign-in latch per device-auth.json, shared by every caller in this
// process (feed, presence, command poll, the MCP server's refresh wrapper and
// CLI commands). It holds until the file changes, so a refused sign-in costs
// one token-endpoint call per process, not one per request.
const signInLatches = new Map<string, SignInLatch>();

function fileStamp(file: string): FileStamp | undefined {
  try {
    const stat = fs.statSync(file);
    return { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
  } catch {
    return undefined;
  }
}

/**
 * Whether this process has seen the token endpoint refuse the stored sign-in,
 * and `device-auth.json` has not changed since. A changed (or removed) file
 * clears the latch. Makes no network call.
 */
export function desktopSignInRequired(
  env: NodeJS.ProcessEnv = process.env,
): { reason: string; at: number } | undefined {
  const file = deviceAuthPath(env);
  const latch = signInLatches.get(file);
  if (!latch) return undefined;
  const stamp = fileStamp(file);
  if (!stamp || stamp.mtimeMs !== latch.mtimeMs || stamp.size !== latch.size || stamp.ino !== latch.ino) {
    signInLatches.delete(file);
    return undefined;
  }
  return { reason: latch.reason, at: latch.at };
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

function isValidDeviceAuthRecord(value: unknown): value is DeviceAuthRecord {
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

export function saveDeviceAuth(
  record: DeviceAuthRecord,
  env: NodeJS.ProcessEnv = process.env,
): string {
  assertEvalBaseUrl(record.baseUrl, env);
  const file = deviceAuthPath(env);
  const dir = path.dirname(file);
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

export function desktopConnectionStatus(
  env: NodeJS.ProcessEnv = process.env,
  cloudApi = "https://api.mindgraph.cloud",
  cloudDashboard = "https://mindgraph.cloud",
): DesktopConnectionStatus {
  const device = loadDeviceAuth(env);
  if (device) {
    return {
      connected: true,
      authMode: "device_grant",
      baseUrl: device.baseUrl,
      dashboardUrl: device.dashboardUrl,
      orgId: device.orgId,
      accountId: device.accountId,
      expiresAt: device.expiresAt,
    };
  }
  const hook = loadHookEnv(mindgraphConfigDir(env).dir);
  if (hook.apiKey) {
    return {
      connected: true,
      authMode: "api_key",
      baseUrl: hook.baseUrl || cloudApi,
      dashboardUrl: cloudDashboard,
      orgId: hook.orgId,
    };
  }
  if (hook.baseUrl && isLoopbackUrl(hook.baseUrl)) {
    return {
      connected: true,
      authMode: "loopback",
      baseUrl: hook.baseUrl,
      dashboardUrl: cloudDashboard,
      orgId: hook.orgId,
    };
  }
  return { connected: false, authMode: "none" };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTokenLock<T>(
  env: NodeJS.ProcessEnv,
  fn: () => Promise<T>,
  opts: { staleMs?: number; waitMs?: number } = {},
): Promise<T> {
  const lockFile = tokenLockPath(env);
  const staleMs = opts.staleMs ?? LOCK_STALE_MS;
  const waitMs = opts.waitMs ?? LOCK_WAIT_MS;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  const owner = `${process.pid}:${crypto.randomUUID()}`;

  for (;;) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      try {
        fs.writeFileSync(fd, `${owner}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        // Another process is still refreshing: its answer may arrive in a moment.
        throw new DesktopCredentialError("unreachable", "Timed out waiting for MindGraph token refresh lock.");
      }
      await sleep(25);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const content = fs.readFileSync(lockFile, "utf8").trim();
      if (content === owner) fs.rmSync(lockFile, { force: true });
    } catch {
      // Lock file already removed.
    }
  }
}

async function defaultRefreshGrant(
  current: DeviceAuthRecord,
  env: NodeJS.ProcessEnv,
  fetchFn: typeof fetch = fetch,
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
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: current.clientId,
    refresh_token: current.refreshToken,
  });
  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new DesktopCredentialError("unreachable", `Device token refresh could not reach MindGraph (${cause}).`, { cause: error });
  }
  if (!response.ok) {
    if (transientTokenStatus(response.status)) {
      throw new DesktopCredentialError(
        "unreachable",
        `Device token refresh failed (HTTP ${response.status}). MindGraph is unavailable; try again in a moment.`,
      );
    }
    // invalid_grant (revoked, reused, expired or idle family; inactive grant)
    // and every other refusal: the stored grant is gone, and only a new
    // sign-in helps, so getValidDesktopToken latches it.
    const code = await oauthErrorCode(response);
    throw new DesktopSignInRequiredError(code ?? `http_${response.status}`, `HTTP ${response.status}${code ? ` ${code}` : ""}`);
  }
  let data: Record<string, unknown>;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch (error) {
    throw new DesktopCredentialError("unreachable", "Token endpoint returned an invalid answer.", { cause: error });
  }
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
 * - A refresh that fails with the default refresher throws a
 *   `DesktopCredentialError` saying whether only a new sign-in helps
 *   (`needs_sign_in`) or the same record may work in a moment (`unreachable`).
 * - Once the token endpoint refuses the sign-in (`invalid_grant` or another
 *   refusal), throws `DesktopSignInRequiredError` (a `needs_sign_in`
 *   `DesktopCredentialError`) with no network call until `device-auth.json`
 *   changes (see `desktopSignInRequired`).
 */
export async function getValidDesktopToken(
  env: NodeJS.ProcessEnv = process.env,
  opts: {
    now?: () => number;
    skewMs?: number;
    refresh?: TokenRefreshFn;
    fetchFn?: typeof fetch;
    staleLockMs?: number;
    lockWaitMs?: number;
  } = {},
): Promise<{ token: string; authMode: "device_grant" | "api_key"; baseUrl: string; orgId?: string } | undefined> {
  const now = opts.now ?? (() => Date.now());
  const skewMs = opts.skewMs ?? REFRESH_SKEW_MS;
  const current = loadDeviceAuth(env);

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

  if (current.expiresAt - now() > skewMs) {
    return {
      token: current.accessToken,
      authMode: "device_grant",
      baseUrl: current.baseUrl,
      orgId: current.orgId,
    };
  }

  const latched = desktopSignInRequired(env);
  if (latched) throw new DesktopSignInRequiredError(latched.reason);

  const refreshed = await withTokenLock(
    env,
    async () => {
      // Double-check after acquiring lock: another process may have just rotated it.
      const file = deviceAuthPath(env);
      const stamp = fileStamp(file);
      const latest = loadDeviceAuth(env);
      if (!latest) {
        throw new DesktopCredentialError("needs_sign_in", "MindGraph was disconnected while refreshing credentials.");
      }
      if (latest.expiresAt - now() > skewMs) {
        return latest;
      }
      // A caller that waited for the lock may find the sign-in refused meanwhile.
      const refused = desktopSignInRequired(env);
      if (refused) throw new DesktopSignInRequiredError(refused.reason);
      let next: Awaited<ReturnType<TokenRefreshFn>>;
      try {
        next = opts.refresh
          ? await opts.refresh(latest)
          : await defaultRefreshGrant(latest, env, opts.fetchFn);
      } catch (error) {
        if (error instanceof DesktopSignInRequiredError && stamp) {
          signInLatches.set(file, { ...stamp, reason: error.reason, at: now() });
        }
        throw error;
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
    },
    { staleMs: opts.staleLockMs, waitMs: opts.lockWaitMs },
  );

  return {
    token: refreshed.accessToken,
    authMode: "device_grant",
    baseUrl: refreshed.baseUrl,
    orgId: refreshed.orgId,
  };
}

/**
 * Best-effort RFC 7009 remote grant revocation followed by guaranteed local
 * device-auth deletion. Offline failures still clear local state immediately
 * and report `pendingRemoteRevocation: true`.
 */
export async function revokeDeviceAuth(
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch,
): Promise<RevokeResult> {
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
      signal: AbortSignal.timeout(8_000),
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
