/**
 * Personal skill sync: the sign-in it uses and its one server endpoint.
 *
 * Sync keeps its own sign-in in `skill-sync-auth.json`. It is never written
 * to `device-auth.json`: that file's presence changes how hooks and the MCP
 * server authenticate, and turning skill sync on must change neither. A
 * device that already has a desktop sign-in uses that one, read-only.
 *
 * The token is refreshed only by the process that holds the pass lock, so
 * two exchanges of one refresh token never run at once.
 */

import crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  defaultRefreshGrant,
  getValidDesktopToken,
  isValidDeviceAuthRecord,
  loadDeviceAuth,
  normalizeBaseUrl,
  type DeviceAuthRecord,
} from "./device-auth.js";
import { assertEvalBaseUrl } from "./eval-guard.js";
import { mindgraphConfigDir } from "./hook-env.js";

export const SYNC_AUTH_FILENAME = "skill-sync-auth.json";
/** The first-party sign-in client of the command line on any system. */
export const CLI_CLIENT_ID = "mindgraph-cli";

const REFRESH_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

export function syncAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphConfigDir(env).dir, SYNC_AUTH_FILENAME);
}

export function loadSyncAuth(env: NodeJS.ProcessEnv = process.env): DeviceAuthRecord | undefined {
  const file = syncAuthPath(env);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return isValidDeviceAuthRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Write a file through a temporary file and a rename, owner-only. */
export function writeFileAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, text, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

export function saveSyncAuth(record: DeviceAuthRecord, env: NodeJS.ProcessEnv = process.env): void {
  assertEvalBaseUrl(record.baseUrl, env);
  const file = syncAuthPath(env);
  writeFileAtomic(file, `${JSON.stringify({ ...record, v: 1 }, null, 2)}\n`);
}

export function clearSyncAuth(env: NodeJS.ProcessEnv = process.env): void {
  const file = syncAuthPath(env);
  fs.rmSync(file, { force: true });
}

/** Whose items this device syncs, and to which server. */
export interface SyncAccount {
  baseUrl: string;
  orgId: string;
  accountId: string;
}

export interface SyncCredentials {
  token: string;
  account: SyncAccount;
  /** The sign-in's id on the server; the dashboard names the device by it. */
  grantId?: string;
  dashboardUrl?: string;
  source: "sync" | "desktop";
}

export class SyncSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncSignInError";
  }
}

function credentialsOf(record: DeviceAuthRecord, source: SyncCredentials["source"]): SyncCredentials | undefined {
  if (!record.orgId || !record.accountId) return undefined;
  return {
    token: record.accessToken,
    account: { baseUrl: normalizeBaseUrl(record.baseUrl), orgId: record.orgId, accountId: record.accountId },
    grantId: record.grantId,
    dashboardUrl: record.dashboardUrl,
    source,
  };
}

/**
 * The sign-in sync uses, with a token that is still good, or undefined when
 * the device has none. Throws `SyncSignInError` when the sign-in exists but
 * the server no longer accepts it, and the underlying error when the server
 * cannot be reached. `refresh: false` never calls the server.
 */
export async function resolveSyncCredentials(
  env: NodeJS.ProcessEnv = process.env,
  opts: { refresh?: boolean; now?: () => number; fetchFn?: typeof fetch } = {},
): Promise<SyncCredentials | undefined> {
  const now = opts.now ?? (() => Date.now());
  const own = loadSyncAuth(env);
  if (own) {
    if (own.expiresAt - now() > REFRESH_SKEW_MS || opts.refresh === false) return credentialsOf(own, "sync");
    let next: Awaited<ReturnType<typeof defaultRefreshGrant>>;
    try {
      next = await defaultRefreshGrant(own, env, opts.fetchFn);
    } catch (error) {
      if (error instanceof Error && error.name === "DesktopSignInRequiredError") {
        throw new SyncSignInError("MindGraph no longer accepts this device's sign-in for skills.");
      }
      throw error;
    }
    const updated: DeviceAuthRecord = {
      ...own,
      accessToken: next.accessToken,
      refreshToken: next.refreshToken ?? own.refreshToken,
      expiresAt: next.expiresAt,
      scopes: next.scopes ?? own.scopes,
      updatedAt: new Date(now()).toISOString(),
    };
    saveSyncAuth(updated, env);
    return credentialsOf(updated, "sync");
  }
  // A desktop sign-in is a first-party device sign-in too: use it as it is.
  const desktop = loadDeviceAuth(env);
  if (!desktop) return undefined;
  if (opts.refresh === false) return credentialsOf(desktop, "desktop");
  const valid = await getValidDesktopToken(env, { fetchFn: opts.fetchFn, now: opts.now });
  if (!valid || valid.authMode !== "device_grant") return undefined;
  const latest = loadDeviceAuth(env) ?? desktop;
  const found = credentialsOf(latest, "desktop");
  return found ? { ...found, token: valid.token } : undefined;
}

// ── The endpoint ──────────────────────────────────────────────────────

export interface ApiAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** `POST /personal/items`. Injected so the pass is testable offline. */
export interface PersonalApi {
  call(body: Record<string, unknown>): Promise<ApiAnswer>;
}

/** The server could not be reached, or answered that it is unavailable or
 * that the device is sending too fast. The pass stops and retries later. */
export class SyncUnavailableError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "SyncUnavailableError";
  }
}

export function httpPersonalApi(
  baseUrl: string,
  token: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch,
): PersonalApi {
  const endpoint = `${assertEvalBaseUrl(baseUrl, env).replace(/\/+$/, "")}/personal/items`;
  return {
    async call(body) {
      let response: Response;
      try {
        response = await fetchFn(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        const cause = error instanceof Error ? error.message : String(error);
        throw new SyncUnavailableError(`MindGraph could not be reached (${cause}).`);
      }
      let parsed: Record<string, unknown> = {};
      try {
        const raw = (await response.json()) as unknown;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      if (response.status === 429 || response.status >= 500) {
        const header = Number(response.headers.get("retry-after"));
        const fromBody = typeof parsed.retry_after_seconds === "number" ? parsed.retry_after_seconds : undefined;
        throw new SyncUnavailableError(
          `MindGraph answered HTTP ${response.status}.`,
          Number.isFinite(header) && header > 0 ? header : fromBody,
        );
      }
      return { status: response.status, body: parsed };
    },
  };
}

/** The `code` of a refusal, or the status when the answer has none. */
export function refusalCode(answer: ApiAnswer): string {
  return typeof answer.body.code === "string" ? answer.body.code : `http_${answer.status}`;
}
