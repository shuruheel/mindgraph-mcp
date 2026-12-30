import type { Readable, Writable } from "node:stream";
import type { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { ConsentDecision } from "./consent.js";
import {
  ensurePeerBroker,
  notifyUnregisterCheckout,
  peersDisabledByEval,
  resolveLocalTenantNamespace,
  type EnsurePeerBrokerOptions,
} from "./peer-client.js";
import {
  formatPeerMessageBlock,
  type PeerMessageEnvelope,
} from "./peer-format.js";
import { queryShellDaemon } from "./shell-daemon.js";

const DEFAULT_RECONNECT_BASE_MS = 500;
const MAX_RECONNECT_MS = 10_000;
const CHANNEL_SUBSCRIBE_TIMEOUT_MS = 25_000;

/**
 * Opt-in gate for Claude Code live channel push (Batch 1b).
 * Default OFF so stock `2026-07-28` MCP negotiation stays untouched unless
 * explicitly enabled with `MINDGRAPH_CLAUDE_CHANNEL=1` in local coding mode.
 */
export function claudeChannelEnabled(opts: {
  profile: string;
  hosted?: boolean;
  harness: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (opts.hosted) return false;
  if (opts.profile !== "coding") return false;
  if (opts.harness !== "claude-code") return false;
  const env = opts.env ?? process.env;
  return env.MINDGRAPH_CLAUDE_CHANNEL === "1";
}

/**
 * Matches ONLY Claude Code's `2026-07-28` `server/discover` probe frame.
 * Every other client (Codex, Antigravity, Inspector, etc.) passes straight through.
 */
export function isClaudeCodeServerDiscover(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const msg = message as Record<string, unknown>;
  if (msg.method !== "server/discover") return false;
  if (typeof msg.id !== "string" && typeof msg.id !== "number") return false;
  const params = msg.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return false;
  const meta = (params as Record<string, unknown>)._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const clientInfo = (meta as Record<string, unknown>)["io.modelcontextprotocol/clientInfo"];
  if (!clientInfo || typeof clientInfo !== "object" || Array.isArray(clientInfo)) return false;
  return (clientInfo as Record<string, unknown>).name === "claude-code";
}

/**
 * Thin `StdioServerTransport` subclass passed to `serveStdio` when
 * `MINDGRAPH_CLAUDE_CHANNEL=1` is enabled.
 *
 * Intercepts ONLY `method === "server/discover"` from `clientInfo.name === "claude-code"`
 * and returns JSON-RPC `-32601 Method not found` so Claude Code falls back to
 * `2025-11-25` (`initialize` + `notifications/initialized`) where interactive
 * `notifications/claude/channel` delivery is active and `server.oninitialized` fires.
 * Non-Claude clients pass straight through to modern `2026-07-28` negotiation.
 */
export class ClaudeLegacyShimTransport extends StdioServerTransport {
  constructor(
    stdin?: Readable,
    stdout?: Writable,
    options?: { maxBufferSize?: number },
  ) {
    super(stdin, stdout, options);
    let delegate: StdioServerTransport["onmessage"];
    Object.defineProperty(this, "onmessage", {
      configurable: true,
      enumerable: true,
      get: () => delegate,
      set: (fn: StdioServerTransport["onmessage"]) => {
        if (!fn) {
          delegate = undefined;
          return;
        }
        delegate = (message) => {
          if (isClaudeCodeServerDiscover(message)) {
            const id = (message as { id: string | number }).id;
            void this.send({
              jsonrpc: "2.0",
              id,
              error: {
                code: -32601,
                message: "Method not found",
              },
            }).catch(() => {});
            return;
          }
          fn(message);
        };
      },
    });
  }
}

export interface ClaudeChannelConfig {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  harnessPid?: number;
  harnessPidAuthoritative?: boolean;
  /** Optional explicit harness session ID (tests or env override). */
  harnessSessionId?: string;
  baseUrl?: string;
  orgId?: string;
  apiKey?: string;
  desktopAuth?: boolean;
  tenantNs?: string;
  broker?: EnsurePeerBrokerOptions;
  /** Fresh consent check executed before subscribing and before pushing each message. */
  checkConsent: () => Promise<ConsentDecision>;
  /** Initial reconnect backoff base in ms (default 500; tests). */
  reconnectBaseMs?: number;
  /** Long-poll timeout per subscribe_peer_inbox RPC in ms (default 25_000; tests). */
  subscribeTimeoutMs?: number;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function combineSignal(signal: AbortSignal, timeoutMs: number): AbortSignal {
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  const onAbort = () => {
    clearTimeout(timer);
    ac.abort();
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return ac.signal;
}

/**
 * Attach Claude Code live channel subscription strictly inside `server.oninitialized`
 * (never during `buildServer()`), gated on `server.getClientVersion()?.name === "claude-code"`
 * without requiring client `experimental["claude/channel"]` echo.
 * Cleans up deterministically on `server.onclose`.
 */
export function attachClaudeChannelLifecycle(
  server: Server,
  config: ClaudeChannelConfig,
): void {
  let loopAbort: AbortController | undefined;
  let started = false;

  const prevOnInitialized = server.oninitialized;
  server.oninitialized = () => {
    prevOnInitialized?.();
    if (started) return;
    // Gate strictly on clientInfo.name === "claude-code" (Claude Code does NOT
    // echo `experimental["claude/channel"]` in initialize.params.capabilities).
    if (server.getClientVersion()?.name !== "claude-code") return;
    started = true;
    loopAbort = new AbortController();
    void runClaudeChannelLoop(server, config, loopAbort.signal).catch(() => {});
  };

  const prevOnClose = server.onclose;
  server.onclose = () => {
    loopAbort?.abort();
    loopAbort = undefined;
    prevOnClose?.();
  };
}

async function resolveChannelSessionId(
  sockPath: string,
  tenantNs: string,
  checkoutRoot: string | undefined,
  config: ClaudeChannelConfig,
  signal: AbortSignal,
): Promise<string | undefined> {
  const explicit =
    config.harnessSessionId || (config.env ?? process.env).CLAUDE_CODE_SESSION_ID || undefined;
  if (explicit) return explicit;
  if (!config.harnessPidAuthoritative || !config.harnessPid || config.harnessPid <= 1) {
    return undefined;
  }
  const resp = await queryShellDaemon<{
    status: "unique" | "ambiguous" | "none";
    harness_session_id?: string;
  }>(
    sockPath,
    {
      id: "channel-resolve-pid",
      method: "resolve_peer_by_pid",
      params: {
        tenant_ns: tenantNs,
        pid: config.harnessPid,
        ...(checkoutRoot ? { checkout_root: checkoutRoot } : {}),
      },
    },
    combineSignal(signal, 1_500),
  );
  if (resp.ok && resp.result?.status === "unique" && resp.result.harness_session_id) {
    return resp.result.harness_session_id;
  }
  return undefined;
}

async function runClaudeChannelLoop(
  server: Server,
  config: ClaudeChannelConfig,
  signal: AbortSignal,
): Promise<void> {
  const env = config.env ?? process.env;
  if (peersDisabledByEval(env)) return;

  const reconnectBaseMs = config.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const subscribeTimeoutMs = config.subscribeTimeoutMs ?? CHANNEL_SUBSCRIBE_TIMEOUT_MS;
  const tenantNs =
    config.tenantNs ??
    resolveLocalTenantNamespace(env, {
      baseUrl: config.baseUrl,
      orgId: config.orgId,
      apiKey: config.apiKey,
      desktopAuth: config.desktopAuth,
    });

  let backoffMs = reconnectBaseMs;
  let lastKnownRoot: string | undefined;

  while (!signal.aborted) {
    const decision = await config.checkConsent().catch(() => undefined);
    if (signal.aborted) return;
    if (!decision || decision.state !== "on") {
      if (lastKnownRoot) {
        await notifyUnregisterCheckout(lastKnownRoot, env, config.broker?.socketPath).catch(() => {});
      }
      return;
    }
    const checkoutRoot = decision.repo?.root ?? decision.root;
    lastKnownRoot = checkoutRoot;

    const broker = await ensurePeerBroker(env, config.broker);
    if (signal.aborted) return;
    if (!broker.ok) {
      const jitter = Math.round(backoffMs * (0.75 + Math.random() * 0.5));
      await sleepAbortable(jitter, signal);
      backoffMs = Math.min(MAX_RECONNECT_MS, backoffMs * 2);
      continue;
    }
    const sockPath = broker.sockPath;

    let sessionId: string | undefined;
    try {
      sessionId = await resolveChannelSessionId(sockPath, tenantNs, checkoutRoot, config, signal);
    } catch {
      sessionId = undefined;
    }
    if (signal.aborted) return;
    if (!sessionId) {
      const waitMs = Math.min(2_000, backoffMs);
      const jitter = Math.round(waitMs * (0.75 + Math.random() * 0.5));
      await sleepAbortable(jitter, signal);
      backoffMs = Math.min(2_000, backoffMs * 2);
      continue;
    }

    try {
      const resp = await queryShellDaemon<{
        timed_out: boolean;
        cancelled?: boolean;
        reason?: string;
        delivery_id: string | null;
        messages: PeerMessageEnvelope[];
        remaining_count: number;
      }>(
        sockPath,
        {
          id: "channel-sub",
          method: "subscribe_peer_inbox",
          params: {
            tenant_ns: tenantNs,
            harness_session_id: sessionId,
            mode: "channel",
            timeout_ms: subscribeTimeoutMs,
          },
        },
        combineSignal(signal, subscribeTimeoutMs + 3_000),
      );
      if (signal.aborted) return;

      if (!resp.ok) {
        if (resp.error.code === "peers_paused") {
          const jitter = Math.round(backoffMs * (0.75 + Math.random() * 0.5));
          await sleepAbortable(jitter, signal);
          backoffMs = Math.min(MAX_RECONNECT_MS, backoffMs * 2);
          continue;
        }
        throw new Error(resp.error.message);
      }

      backoffMs = reconnectBaseMs;
      const result = resp.result;
      if (!result) continue;

      if (result.cancelled) {
        if (
          result.reason === "checkout_off" ||
          result.reason === "unregistered" ||
          result.reason === "namespace_unregistered"
        ) {
          const fresh = await config.checkConsent().catch(() => undefined);
          if (!fresh || fresh.state !== "on") return;
        }
        const jitter = Math.round(backoffMs * (0.75 + Math.random() * 0.5));
        await sleepAbortable(jitter, signal);
        continue;
      }

      for (const msg of result.messages) {
        if (signal.aborted) return;
        // Re-verify fresh consent immediately before pushing each leased message.
        const fresh = await config.checkConsent().catch(() => undefined);
        if (signal.aborted) return;
        if (!fresh || fresh.state !== "on") {
          await notifyUnregisterCheckout(checkoutRoot, env, sockPath).catch(() => {});
          return;
        }

        const content = formatPeerMessageBlock(msg);
        await server.notification({
          method: "notifications/claude/channel",
          params: {
            content,
            meta: {
              source: "mindgraph-peer",
              message_id: msg.message_id,
              thread_id: msg.thread_id,
              from: msg.from_peer_id,
            },
          },
        } as unknown as Parameters<Server["notification"]>[0]);

        await queryShellDaemon(
          sockPath,
          {
            id: "channel-ack",
            method: "ack_peer_message",
            params: {
              tenant_ns: tenantNs,
              harness_session_id: sessionId,
              delivery_id: result.delivery_id,
              message_ids: [msg.message_id],
            },
          },
          1_500,
        ).catch(() => {});
      }
    } catch {
      if (signal.aborted) return;
      const jitter = Math.round(backoffMs * (0.75 + Math.random() * 0.5));
      await sleepAbortable(jitter, signal);
      backoffMs = Math.min(MAX_RECONNECT_MS, backoffMs * 2);
    }
  }
}
