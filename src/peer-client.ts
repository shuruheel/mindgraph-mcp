import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { desktopSignIn, loadDeviceAuth } from "./device-auth.js";
import { evalMode, isLoopbackUrl } from "./eval-guard.js";
import { loadHookEnv, mindgraphConfigDir, stableAgentId } from "./hook-env.js";
import {
  PEER_BROKER_LOCK_FILENAME,
  PEER_BROKER_LOCK_STALE_MS,
  acquirePeerBrokerLock,
  peerBrokerLockPath,
  releasePeerBrokerLock,
} from "./peer-broker.js";
import { computeTenantNamespace } from "./peer-format.js";
import { queryShellDaemon, shellSocketPath, type ShellRpcRequest, type ShellRpcResponse } from "./shell-daemon.js";

export {
  PEER_BROKER_LOCK_FILENAME,
  PEER_BROKER_LOCK_STALE_MS,
  acquirePeerBrokerLock,
  peerBrokerLockPath,
  releasePeerBrokerLock,
};

const DEFAULT_BASE_URL = "https://api.mindgraph.cloud";
const SPAWN_PING_BUDGET_MS = 1_200;
const LOSER_PING_BUDGET_MS = 1_500;
const DEFAULT_HOOK_TIMEOUT_MS = 150;

/**
 * When `MINDGRAPH_EVAL=1`, local peer auto-spawn and `shell.sock` peer traffic
 * are disabled unless `MINDGRAPH_PEERS_EVAL=1` is explicitly set.
 */
export function peersDisabledByEval(env: NodeJS.ProcessEnv = process.env): boolean {
  return evalMode(env) && env.MINDGRAPH_PEERS_EVAL !== "1";
}

/**
 * Only `ENOENT` and `ECONNREFUSED` indicate a missing or dead socket that is
 * safe to replace. `ECONNRESET`, EOF, or timeout must NEVER unlink a live daemon.
 */
export function isUnlinkableSocketError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function defaultCliEntryPath(): string | undefined {
  const candidates = [
    path.join(__dirname, "cli.js"),
    path.resolve(__dirname, "..", "dist", "cli.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export interface EnsurePeerBrokerOptions {
  socketPath?: string;
  spawnTimeoutMs?: number;
  waitTimeoutMs?: number;
  cliPath?: string;
  /** Injectable test hook to spawn a daemon instead of invoking `node dist/cli.js`. */
  spawnBroker?: (sockPath: string, env: NodeJS.ProcessEnv) => void | Promise<void>;
}

export type EnsurePeerBrokerResult =
  | { ok: true; sockPath: string; spawned: boolean }
  | { ok: false; code: "eval_disabled" | "broker_unavailable"; message: string };

async function pingBroker(sockPath: string, timeoutMs = 250): Promise<void> {
  const resp = await queryShellDaemon(sockPath, { id: "peer-ping", method: "ping" }, timeoutMs);
  if (!resp.ok) {
    throw new Error(resp.error?.message || "Broker ping failed.");
  }
}

/**
 * Tool/CLI-only lazy `--ephemeral` broker auto-spawn.
 * Hooks must NEVER call this — they use `queryPeerBrokerIfRunning`.
 */
export async function ensurePeerBroker(
  env: NodeJS.ProcessEnv = process.env,
  opts: EnsurePeerBrokerOptions = {},
): Promise<EnsurePeerBrokerResult> {
  if (peersDisabledByEval(env)) {
    return {
      ok: false,
      code: "eval_disabled",
      message: "Local peer messaging is disabled under MINDGRAPH_EVAL=1 (set MINDGRAPH_PEERS_EVAL=1 to enable).",
    };
  }

  const sockPath = opts.socketPath ?? shellSocketPath(env);
  try {
    await pingBroker(sockPath, 300);
    return { ok: true, sockPath, spawned: false };
  } catch (err) {
    if (!isUnlinkableSocketError(err)) {
      return {
        ok: false,
        code: "broker_unavailable",
        message: `Local peer broker did not answer (${err instanceof Error ? err.message : String(err)}).`,
      };
    }
  }

  const lockPath = peerBrokerLockPath(sockPath);
  const wonLock = acquirePeerBrokerLock(lockPath);

  if (wonLock) {
    try {
      // Re-ping after acquiring lock in case another caller just finished spawning.
      try {
        await pingBroker(sockPath, 250);
        return { ok: true, sockPath, spawned: false };
      } catch (reErr) {
        if (!isUnlinkableSocketError(reErr)) {
          return {
            ok: false,
            code: "broker_unavailable",
            message: `Local peer broker busy (${reErr instanceof Error ? reErr.message : String(reErr)}).`,
          };
        }
        // Only unlink dead sockets on ECONNREFUSED (never on timeout/ECONNRESET).
        if ((reErr as NodeJS.ErrnoException).code === "ECONNREFUSED") {
          try {
            const stat = fs.lstatSync(sockPath);
            if (stat.isSocket()) fs.unlinkSync(sockPath);
          } catch {
            // Gone already.
          }
        }
      }

      if (opts.spawnBroker) {
        await opts.spawnBroker(sockPath, env);
      } else {
        const cli = opts.cliPath ?? defaultCliEntryPath();
        if (!cli) {
          return {
            ok: false,
            code: "broker_unavailable",
            message: "Could not locate mindgraph-mcp CLI binary to start ephemeral peer broker.",
          };
        }
        const childArgs = [cli, "desktop", "shell-daemon", "--ephemeral"];
        if (opts.socketPath) childArgs.push("--socket", opts.socketPath);
        const child = spawn(process.execPath, childArgs, {
          detached: true,
          stdio: "ignore",
          env,
        });
        child.unref();
      }

      const deadline = Date.now() + (opts.spawnTimeoutMs ?? SPAWN_PING_BUDGET_MS);
      while (Date.now() < deadline) {
        try {
          await pingBroker(sockPath, 200);
          return { ok: true, sockPath, spawned: true };
        } catch {
          await sleep(40);
        }
      }
      return {
        ok: false,
        code: "broker_unavailable",
        message: "Timed out waiting for ephemeral local peer broker to start.",
      };
    } finally {
      releasePeerBrokerLock(lockPath);
    }
  }

  // Lock loser: poll ping with 50ms backoff up to 1,500ms.
  const deadline = Date.now() + (opts.waitTimeoutMs ?? LOSER_PING_BUDGET_MS);
  while (Date.now() < deadline) {
    try {
      await pingBroker(sockPath, 200);
      return { ok: true, sockPath, spawned: false };
    } catch {
      await sleep(50);
    }
  }
  return {
    ok: false,
    code: "broker_unavailable",
    message: "Timed out waiting for local peer broker startup lock.",
  };
}

/**
 * Hook-safe broker query: connects ONLY if `shell.sock` already exists,
 * fails open in `<= timeoutMs` (default `150 ms`), and NEVER spawns a daemon.
 */
export async function queryPeerBrokerIfRunning<T = Record<string, unknown>>(
  request: ShellRpcRequest,
  options: {
    env?: NodeJS.ProcessEnv;
    socketPath?: string;
    timeoutMs?: number;
  } = {},
): Promise<ShellRpcResponse<T> | undefined> {
  const env = options.env ?? process.env;
  if (peersDisabledByEval(env)) return undefined;
  const sockPath = options.socketPath ?? shellSocketPath(env);
  if (!fs.existsSync(sockPath)) return undefined;
  try {
    return await queryShellDaemon<T>(sockPath, request, options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS);
  } catch {
    return undefined;
  }
}

/** Synchronously notify a running local broker that a checkout was turned `off`. */
export async function notifyUnregisterCheckout(
  checkoutRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  socketPath?: string,
): Promise<void> {
  await queryPeerBrokerIfRunning(
    {
      id: "peer-off-checkout",
      method: "unregister_checkout",
      params: { checkout_root: checkoutRoot },
    },
    { env, socketPath, timeoutMs: 300 },
  );
}

/** Synchronously notify a running local broker to drop a namespace (or all on disconnect / `off --all`). */
export async function notifyUnregisterNamespace(
  params: { tenantNs?: string; all?: boolean },
  env: NodeJS.ProcessEnv = process.env,
  socketPath?: string,
): Promise<void> {
  await queryPeerBrokerIfRunning(
    {
      id: "peer-off-ns",
      method: "unregister_namespace",
      params: params.all ? { all: true } : { tenant_ns: params.tenantNs },
    },
    { env, socketPath, timeoutMs: 300 },
  );
}

export interface TenantNamespaceInputs {
  baseUrl?: string;
  orgId?: string;
  apiKey?: string;
  desktopAuth?: boolean;
}

/**
 * Compute same-machine `tenant_ns` consistently across MCP server, hooks, and CLI:
 * `SHA-256(normalized_base_url + "\0" + (org_id ?? "") + "\0" + cred_kind + "\0" + principal_id)`.
 */
export function resolveLocalTenantNamespace(
  env: NodeJS.ProcessEnv = process.env,
  explicit: TenantNamespaceInputs = {},
): string {
  let hookBaseUrl: string | undefined;
  let hookApiKey: string | undefined;
  let hookOrgId: string | undefined;
  try {
    const hook = loadHookEnv(mindgraphConfigDir(env).dir);
    hookBaseUrl = hook.baseUrl;
    hookApiKey = hook.apiKey;
    hookOrgId = hook.orgId;
  } catch {
    // Ignore when config dir is unavailable.
  }

  const hasDeviceAuth = Boolean(loadDeviceAuth(env));
  const useDesktopAuth = explicit.desktopAuth === true || env.MINDGRAPH_DESKTOP_AUTH === "1";
  const envOrExplicitApiKey = explicit.apiKey?.trim() || env.MINDGRAPH_API_KEY?.trim() || "";

  // Canonical precedence shared identically by MCP server, hooks, and CLI:
  // 1. Desktop OAuth when desktopAuth is explicitly active (desktop-agent),
  //    OR when no env/explicit API key overrides device-auth.json.
  if (hasDeviceAuth && (useDesktopAuth || !envOrExplicitApiKey)) {
    const { status, key } = desktopSignIn(env, explicit.baseUrl || env.MINDGRAPH_BASE_URL || hookBaseUrl || DEFAULT_BASE_URL);
    if (status.authMode === "device_grant" && key) {
      return computeTenantNamespace({
        baseUrl: status.baseUrl || explicit.baseUrl || env.MINDGRAPH_BASE_URL || hookBaseUrl || DEFAULT_BASE_URL,
        orgId: explicit.orgId ?? status.orgId,
        credKind: "device_grant",
        principalId: key,
      });
    }
  }

  const baseUrl = explicit.baseUrl || env.MINDGRAPH_BASE_URL || hookBaseUrl || DEFAULT_BASE_URL;
  const orgId = explicit.orgId ?? env.MINDGRAPH_ORG_ID ?? hookOrgId;
  const apiKey = envOrExplicitApiKey || hookApiKey || "";

  // 2. Explicit, env, or hooks.json API key.
  if (apiKey) {
    const principalId = crypto.createHash("sha256").update(apiKey).digest("hex");
    return computeTenantNamespace({
      baseUrl,
      orgId,
      credKind: "api_key",
      principalId,
    });
  }

  // 3. Loopback local server.
  if (isLoopbackUrl(baseUrl)) {
    return computeTenantNamespace({
      baseUrl,
      orgId,
      credKind: "loopback",
      principalId: "loopback",
    });
  }

  // 4. Local-only fallback (never collides with authenticated namespaces).
  return computeTenantNamespace({
    baseUrl,
    orgId,
    credKind: "local",
    principalId: stableAgentId(),
  });
}

function readProcCmdline(pid: number): string | undefined {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 1) return undefined;
  try {
    const buf = fs.readFileSync(`/proc/${pid}/cmdline`);
    return buf.toString("utf8").replace(/\0+/g, " ").trim();
  } catch {
    return undefined;
  }
}

function readProcParentPid(pid: number): number | undefined {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 1) return undefined;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return undefined;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    const ppid = Number(fields[1]);
    return Number.isInteger(ppid) && ppid > 1 ? ppid : undefined;
  } catch {
    return undefined;
  }
}

function isSharedMultiSessionHostCmdline(cmdline: string): boolean {
  const lower = cmdline.toLowerCase();
  return (
    lower.includes("app-server") ||
    lower.includes("language_server") ||
    lower.includes("language-server")
  );
}

/**
 * Determine whether `process.ppid` (or `CLAUDE_PID`) is an authoritative 1:1
 * harness PID for this MCP server process.
 * - Claude Code: `CLAUDE_PID` or `process.ppid` (unless shared 1:N host).
 * - Codex: authoritative ONLY when parent is positively identified as `codex` CLI (never `app-server`).
 */
export function resolveServerHarnessPid(
  harness: string,
  env: NodeJS.ProcessEnv = process.env,
): { pid?: number; authoritative: boolean } {
  if (harness === "claude-code") {
    const envPid = Number(env.CLAUDE_PID);
    if (Number.isInteger(envPid) && envPid > 1) {
      return { pid: envPid, authoritative: true };
    }
    const ppid = process.ppid;
    if (Number.isInteger(ppid) && ppid > 1) {
      const cmdline = readProcCmdline(ppid) ?? "";
      if (cmdline && isSharedMultiSessionHostCmdline(cmdline)) {
        return { pid: ppid, authoritative: false };
      }
      return { pid: ppid, authoritative: true };
    }
    return { authoritative: false };
  }

  if (harness === "codex" || harness === "antigravity") {
    const ppid = process.ppid;
    if (Number.isInteger(ppid) && ppid > 1) {
      const cmdline = readProcCmdline(ppid) ?? "";
      if (cmdline) {
        const lower = cmdline.toLowerCase();
        if (isSharedMultiSessionHostCmdline(lower)) {
          return { pid: ppid, authoritative: false };
        }
        // Positively identified as 1:1 CLI process (never app-server or IDE language_server).
        const re = harness === "codex" ? /\bcodex\b/ : /\bagy\b/;
        if (re.test(lower)) {
          return { pid: ppid, authoritative: true };
        }
      }
      return { pid: ppid, authoritative: false };
    }
    return { authoritative: false };
  }

  return { authoritative: false };
}

/**
 * Resolve the owning harness PID from inside a command hook process.
 * Walks up past wrapper shells (`/bin/sh -c`) to find the `claude` / `codex` ancestor.
 */
export function resolveHookHarnessPid(
  harness: string,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  if (harness === "claude-code") {
    const envPid = Number(env.CLAUDE_PID);
    if (Number.isInteger(envPid) && envPid > 1) return envPid;
  }
  const needle =
    harness === "codex"
      ? /\bcodex\b/i
      : harness === "antigravity"
        ? /\bagy\b/i
        : /\bclaude\b/i;
  let cur = process.ppid;
  for (let depth = 0; depth < 6 && cur && cur > 1; depth += 1) {
    const cmdline = readProcCmdline(cur);
    if (cmdline && needle.test(cmdline) && !isSharedMultiSessionHostCmdline(cmdline)) {
      return cur;
    }
    const next = readProcParentPid(cur);
    if (!next || next === cur) break;
    cur = next;
  }
  return process.ppid > 1 ? process.ppid : undefined;
}
