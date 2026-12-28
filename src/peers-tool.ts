import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { Tool } from "@modelcontextprotocol/server";
import type { OnDecision } from "./consent.js";
import { loadOrCreateDeviceIdentity } from "./device-identity.js";
import {
  MAX_WAIT_SECONDS,
  formatDeliveryReceipt,
  formatPeerMessagesContext,
  formatPeerRosterTable,
  type PeerMessageEnvelope,
  type PeerRecordView,
} from "./peer-format.js";
import {
  ensurePeerBroker,
  resolveLocalTenantNamespace,
  type EnsurePeerBrokerOptions,
} from "./peer-client.js";
import { queryShellDaemon } from "./shell-daemon.js";

export const PEERS_TOOL: Tool = {
  name: "mindgraph_peers",
  description:
    "Discover and message sibling MindGraph coding sessions (Claude Code, Codex, Antigravity) on this machine. Actions: list (find live sibling sessions by repo/branch/harness), send (send a message to a peer_id with optional bounded wait_seconds <= 50), reply (reply on a thread_id), inbox (read/ack unread peer messages), wait (listen for incoming peer messages up to 50 s). Ephemeral transport only; creates no graph nodes.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "send", "reply", "inbox", "wait"],
        description: "Peer messaging action to perform.",
      },
      repo: {
        type: "string",
        description: "Optional repository name filter for action='list'.",
      },
      branch: {
        type: "string",
        description: "Optional branch name filter for action='list'.",
      },
      harness: {
        type: "string",
        description: "Optional harness filter for action='list' (e.g. 'claude-code', 'codex').",
      },
      include_self: {
        type: "boolean",
        description: "Include the caller's own session in action='list' (default false).",
      },
      to: {
        type: "string",
        description: "Target peer_id (from action='list') for action='send'.",
      },
      text: {
        type: "string",
        description: "Message body (max 2,000 chars) for action='send' or 'reply'.",
      },
      thread_id: {
        type: "string",
        description: "Existing thread ID for action='reply', 'send', or filtered 'wait'.",
      },
      reply_expected: {
        type: "boolean",
        description: "Whether a reply is expected (default true for send, false for reply).",
      },
      reply_to_message_id: {
        type: "string",
        description: "Optional message_id already delivered to this session to acknowledge on reply.",
      },
      wait_seconds: {
        type: "number",
        description: "Seconds to wait for a reply on action='send' (0..50, default 0; skipped when target is idle).",
      },
      mark_read: {
        type: "boolean",
        description: "Acknowledge returned messages on action='inbox' (default true).",
      },
      timeout_seconds: {
        type: "number",
        description: "Seconds to listen on action='wait' (1..50, default 30).",
      },
      session_id: {
        type: "string",
        description: "Optional disambiguation hint only among sessions already authorized for this connection.",
      },
    },
    required: ["action"],
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

export type ResolvedPeerCaller =
  | { status: "resolved"; harnessSessionId: string; harness?: string; projectDir?: string; source: "tool_use_id" | "codex_hook" | "agy_hook" | "pid" }
  | { status: "ambiguous"; reason: string }
  | { status: "unresolved" };

export interface PeerToolRuntime {
  env?: NodeJS.ProcessEnv;
  harness: string;
  baseUrl?: string;
  orgId?: string;
  apiKey?: string;
  desktopAuth?: boolean;
  consent?: OnDecision;
  signal?: AbortSignal;
  /** Adapter-authenticated caller identity resolved before the tool runs. */
  caller?: ResolvedPeerCaller;
  /** Owning harness PID of this MCP server process (for 1:1 pid correlation / conflict detection). */
  harnessPid?: number;
  /** True only when `harnessPid` is positively known to be a 1:1 harness process (never app-server). */
  harnessPidAuthoritative?: boolean;
  /** Broker options (injectable socket path / spawner for tests). */
  broker?: EnsurePeerBrokerOptions;
  /** Explicit tenant_ns override (tests). */
  tenantNs?: string;
}

export interface PeerToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function peerError(code: string, message: string, extra?: Record<string, unknown>): PeerToolResult {
  const payload = { error: message, code, ...extra };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

function peerOk(text: string, structuredContent: Record<string, unknown>): PeerToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent,
  };
}

function combineWaitSignal(signal: AbortSignal | undefined, timeoutMs: number): number | AbortSignal {
  if (!signal) return timeoutMs;
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

function quickGitBranch(dir: string): string {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function checkoutMetadata(args: Record<string, unknown>, runtime: PeerToolRuntime): {
  checkoutRoot?: string;
  repo: string;
  branch: string;
  deviceLabel: string;
} {
  const ctx =
    args.invocation_context && typeof args.invocation_context === "object" && !Array.isArray(args.invocation_context)
      ? (args.invocation_context as Record<string, unknown>)
      : undefined;
  const root =
    runtime.consent?.repo?.root ??
    runtime.consent?.root ??
    (typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : undefined);
  const repo = root ? path.basename(root) : "unknown";
  const branch =
    typeof ctx?.branch === "string" && ctx.branch
      ? ctx.branch
      : root
        ? quickGitBranch(root)
        : "";
  let deviceLabel = os.hostname() || "local";
  try {
    const dev = loadOrCreateDeviceIdentity(runtime.env);
    if (dev?.display_name) deviceLabel = dev.display_name;
  } catch {
    // Fallback to hostname.
  }
  return { checkoutRoot: root, repo, branch, deviceLabel };
}

async function resolveAuthoritativeSessionId(
  sockPath: string,
  tenantNs: string,
  checkoutRoot: string | undefined,
  runtime: PeerToolRuntime,
): Promise<{ ok: true; sessionId: string } | { ok: false; code: string; message: string }> {
  const caller = runtime.caller ?? { status: "unresolved" };
  if (caller.status === "ambiguous") {
    return { ok: false, code: "ambiguous_session", message: caller.reason };
  }

  // Query 1:1 harness_pid when available (used both for fallback AND for Claude disagreement checks).
  let pidMatch: { status: "unique"; sessionId: string } | { status: "ambiguous" } | { status: "none" } = {
    status: "none",
  };
  if (runtime.harnessPidAuthoritative && runtime.harnessPid && runtime.harnessPid > 1) {
    try {
      const resp = await queryShellDaemon<{
        status: "unique" | "ambiguous" | "none";
        harness_session_id?: string;
      }>(
        sockPath,
        {
          id: "peer-pid",
          method: "resolve_peer_by_pid",
          params: {
            tenant_ns: tenantNs,
            pid: runtime.harnessPid,
            ...(checkoutRoot ? { checkout_root: checkoutRoot } : {}),
          },
        },
        1_000,
      );
      if (resp.ok && resp.result) {
        if (resp.result.status === "unique" && resp.result.harness_session_id) {
          pidMatch = { status: "unique", sessionId: resp.result.harness_session_id };
        } else if (resp.result.status === "ambiguous") {
          pidMatch = { status: "ambiguous" };
        }
      }
    } catch {
      // Ignore lookup failure; rely on adapter correlation.
    }
  }

  if (caller.status === "resolved") {
    // D3.1 / D3.3: If both hook correlation AND 1:1 harness_pid exist and disagree, fail closed.
    if (
      (caller.source === "tool_use_id" || caller.source === "agy_hook") &&
      pidMatch.status === "unique" &&
      pidMatch.sessionId !== caller.harnessSessionId
    ) {
      return {
        ok: false,
        code: "ambiguous_session",
        message:
          "Caller session from hook correlation disagrees with the 1:1 harness_pid session; refusing ambiguous call.",
      };
    }
    return { ok: true, sessionId: caller.harnessSessionId };
  }

  // Fallback to 1:1 harness_pid only when authoritative and unique.
  if (pidMatch.status === "unique") {
    return { ok: true, sessionId: pidMatch.sessionId };
  }

  return {
    ok: false,
    code: "ambiguous_session",
    message:
      "Cannot determine authoritative caller session identity on this host (no verified hook correlation or unique 1:1 harness PID). Run action='list' to inspect peers, or ensure MindGraph hooks are installed.",
  };
}

export async function handlePeersTool(
  args: Record<string, unknown>,
  runtime: PeerToolRuntime,
): Promise<PeerToolResult> {
  const action = typeof args.action === "string" ? args.action : "";
  if (!["list", "send", "reply", "inbox", "wait"].includes(action)) {
    return peerError(
      "invalid_action",
      `Unknown mindgraph_peers action '${action}'. Expected one of: list, send, reply, inbox, wait.`,
    );
  }

  const env = runtime.env ?? process.env;
  const broker = await ensurePeerBroker(env, runtime.broker);
  if (!broker.ok) {
    return peerError(broker.code, broker.message);
  }
  const sockPath = broker.sockPath;

  const tenantNs =
    runtime.tenantNs ??
    resolveLocalTenantNamespace(env, {
      baseUrl: runtime.baseUrl,
      orgId: runtime.orgId,
      apiKey: runtime.apiKey,
      desktopAuth: runtime.desktopAuth,
    });
  const meta = checkoutMetadata(args, runtime);

  // `list` works even on a 1:N host without authoritative caller session identity.
  const identity = await resolveAuthoritativeSessionId(
    sockPath,
    tenantNs,
    meta.checkoutRoot,
    runtime,
  );
  if (!identity.ok && action !== "list") {
    return peerError(identity.code, identity.message);
  }

  const callerSessionId = identity.ok ? identity.sessionId : undefined;

  // Ensure caller is registered on this broker whenever callerSessionId is known
  // (critical when the --ephemeral broker was lazily spawned mid-session!).
  if (callerSessionId) {
    try {
      await queryShellDaemon(
        sockPath,
        {
          id: "peer-reg",
          method: "register_peer",
          params: {
            tenant_ns: tenantNs,
            harness_session_id: callerSessionId,
            harness: runtime.harness,
            repo: meta.repo,
            branch: meta.branch,
            device_label: meta.deviceLabel,
            ...(meta.checkoutRoot ? { checkout_root: meta.checkoutRoot } : {}),
            ...(runtime.harnessPid && runtime.harnessPid > 1 ? { pid: runtime.harnessPid } : {}),
            run_state: "active",
          },
        },
        1_500,
      );
    } catch (err) {
      return peerError(
        "broker_unavailable",
        `Failed to register session with local peer broker: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  try {
    switch (action) {
      case "list": {
        const resp = await queryShellDaemon<{
          peers: PeerRecordView[];
          paused: boolean;
          paused_at: string | null;
          remote_status: string;
          truncated: boolean;
          total_count: number;
        }>(
          sockPath,
          {
            id: "peer-list",
            method: "list_peers",
            params: {
              tenant_ns: tenantNs,
              ...(callerSessionId ? { caller_session_id: callerSessionId } : {}),
              ...(typeof args.repo === "string" ? { repo: args.repo } : {}),
              ...(typeof args.branch === "string" ? { branch: args.branch } : {}),
              ...(typeof args.harness === "string" ? { harness: args.harness } : {}),
              include_self: args.include_self === true,
            },
          },
          2_000,
        );
        if (!resp.ok) {
          return peerError(resp.error.code ?? "broker_error", resp.error.message ?? "list_peers failed.");
        }
        if (!resp.result) {
          return peerError("broker_error", "list_peers returned no result.");
        }
        const table = formatPeerRosterTable({
          peers: resp.result.peers,
          paused: resp.result.paused,
          pausedAt: resp.result.paused_at,
          remoteOffline: resp.result.remote_status === "unreachable",
          truncated: resp.result.truncated,
          totalCount: resp.result.total_count,
        });
        return peerOk(table, resp.result as unknown as Record<string, unknown>);
      }

      case "send":
      case "reply": {
        const isReply = action === "reply";
        const to = typeof args.to === "string" ? args.to.trim() : "";
        const threadId = typeof args.thread_id === "string" ? args.thread_id.trim() : "";
        const text = typeof args.text === "string" ? args.text : "";
        if (!isReply && !to) {
          return peerError("invalid_params", "action='send' requires 'to' (target peer_id).");
        }
        if (isReply && !threadId) {
          return peerError("invalid_params", "action='reply' requires 'thread_id'.");
        }
        const replyExpected =
          typeof args.reply_expected === "boolean"
            ? args.reply_expected
            : !isReply;
        const rawWait =
          !isReply && typeof args.wait_seconds === "number" && Number.isFinite(args.wait_seconds)
            ? Math.max(0, Math.min(MAX_WAIT_SECONDS, args.wait_seconds))
            : 0;
        const rpcTimeoutMs = rawWait > 0 ? Math.round(rawWait * 1_000) + 3_000 : 3_000;
        const resp = await queryShellDaemon<{
          message_id: string;
          thread_id: string;
          to_peer_id: string;
          target: { peer_id: string; harness: string; repo: string; branch: string };
          status: "replied" | "pushed" | "queued_turn_boundary" | "queued_idle";
          hop: number;
          reply?: PeerMessageEnvelope;
        }>(
          sockPath,
          {
            id: `peer-${action}`,
            method: "send_peer_message",
            params: {
              tenant_ns: tenantNs,
              from_session_id: callerSessionId!,
              ...(to ? { to_peer_id: to } : {}),
              ...(threadId ? { thread_id: threadId } : {}),
              text,
              reply_expected: replyExpected,
              ...(typeof args.reply_to_message_id === "string"
                ? { reply_to_message_id: args.reply_to_message_id }
                : {}),
              wait_seconds: rawWait,
            },
          },
          combineWaitSignal(runtime.signal, rpcTimeoutMs),
        );
        if (!resp.ok) {
          return peerError(resp.error.code ?? "broker_error", resp.error.message ?? `${action} failed.`);
        }
        if (!resp.result) {
          return peerError("broker_error", `${action} returned no result.`);
        }
        const r = resp.result;
        const receiptText = formatDeliveryReceipt({
          messageId: r.message_id,
          threadId: r.thread_id,
          target: r.target,
          status: r.status,
          replyText: r.reply ? formatPeerMessagesContext([r.reply]) : undefined,
        });
        return peerOk(receiptText, r as unknown as Record<string, unknown>);
      }

      case "inbox": {
        const markRead = args.mark_read !== false;
        const resp = await queryShellDaemon<{
          delivery_id: string | null;
          messages: PeerMessageEnvelope[];
          remaining_count: number;
          paused: boolean;
        }>(
          sockPath,
          {
            id: "peer-inbox",
            method: "lease_peer_inbox",
            params: {
              tenant_ns: tenantNs,
              harness_session_id: callerSessionId!,
              max_messages: 20,
              mark_read: markRead,
            },
          },
          2_000,
        );
        if (!resp.ok) {
          return peerError(resp.error.code ?? "broker_error", resp.error.message ?? "inbox failed.");
        }
        if (!resp.result) {
          return peerError("broker_error", "inbox returned no result.");
        }
        const { delivery_id, messages, remaining_count, paused } = resp.result;
        if (paused) {
          return peerOk(
            "Peer messaging is paused on this machine. Run mindgraph-mcp peers resume.",
            resp.result as unknown as Record<string, unknown>,
          );
        }
        if (markRead && messages.length > 0) {
          await queryShellDaemon(
            sockPath,
            {
              id: "peer-inbox-ack",
              method: "ack_peer_message",
              params: {
                tenant_ns: tenantNs,
                harness_session_id: callerSessionId!,
                delivery_id,
                message_ids: messages.map((m) => m.message_id),
              },
            },
            1_000,
          ).catch(() => {});
        }
        const body =
          messages.length === 0
            ? "No unread peer messages."
            : `${formatPeerMessagesContext(messages)}${
                remaining_count > 0 ? `\n\n(${remaining_count} more unread message${remaining_count === 1 ? "" : "s"} remaining.)` : ""
              }`;
        return peerOk(body, resp.result as unknown as Record<string, unknown>);
      }

      case "wait": {
        const rawTimeout =
          typeof args.timeout_seconds === "number" && Number.isFinite(args.timeout_seconds)
            ? Math.max(1, Math.min(MAX_WAIT_SECONDS, Math.round(args.timeout_seconds)))
            : 30;
        const timeoutMs = rawTimeout * 1_000;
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
            id: "peer-wait",
            method: "subscribe_peer_inbox",
            params: {
              tenant_ns: tenantNs,
              harness_session_id: callerSessionId!,
              timeout_ms: timeoutMs,
              ...(typeof args.thread_id === "string" && args.thread_id.trim()
                ? { thread_id: args.thread_id.trim() }
                : {}),
            },
          },
          combineWaitSignal(runtime.signal, timeoutMs + 3_000),
        );
        if (!resp.ok) {
          return peerError(resp.error.code ?? "broker_error", resp.error.message ?? "wait failed.");
        }
        if (!resp.result) {
          return peerError("broker_error", "wait returned no result.");
        }
        const { delivery_id, messages, timed_out, cancelled, reason, remaining_count } = resp.result;
        if (messages.length > 0) {
          await queryShellDaemon(
            sockPath,
            {
              id: "peer-wait-ack",
              method: "ack_peer_message",
              params: {
                tenant_ns: tenantNs,
                harness_session_id: callerSessionId!,
                delivery_id,
                message_ids: messages.map((m) => m.message_id),
              },
            },
            1_000,
          ).catch(() => {});
          return peerOk(
            formatPeerMessagesContext(messages),
            resp.result as unknown as Record<string, unknown>,
          );
        }
        if (cancelled) {
          return peerOk(
            `Peer wait stopped (${reason || "cancelled"}).`,
            resp.result as unknown as Record<string, unknown>,
          );
        }
        return peerOk(
          timed_out
            ? `No peer messages arrived within ${rawTimeout}s.`
            : `Wait completed (${remaining_count} remaining).`,
          resp.result as unknown as Record<string, unknown>,
        );
      }

      default:
        return peerError("invalid_action", `Unsupported action '${action}'.`);
    }
  } catch (err) {
    return peerError(
      "broker_unavailable",
      `Local peer broker request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
