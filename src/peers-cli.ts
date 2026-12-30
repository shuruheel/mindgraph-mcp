import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { requireHumanTerminal } from "./agent-shell.js";
import { resolveRuntimeConsent } from "./checkout-recognition.js";
import { loadOrCreateDeviceIdentity } from "./device-identity.js";
import { evalHomeRefusal } from "./eval-guard.js";
import { loadPeersPauseState, savePeersPauseState } from "./peer-broker.js";
import {
  ensurePeerBroker,
  queryPeerBrokerIfRunning,
  resolveLocalTenantNamespace,
  type EnsurePeerBrokerOptions,
} from "./peer-client.js";
import {
  formatPeerMessagesContext,
  formatPeerRosterTable,
  type PeerMessageEnvelope,
  type PeerRecordView,
} from "./peer-format.js";
import { queryShellDaemon, shellSocketPath } from "./shell-daemon.js";

export interface PeersCliIo {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: { isTTY?: boolean };
  stdout: { isTTY?: boolean; columns?: number };
  out: (line: string) => void;
  err: (line: string) => void;
  broker?: EnsurePeerBrokerOptions;
  /** Injectable base reconnect backoff (ms) for `peers watch` (default 250, caps at 2_000). */
  watchReconnectBaseMs?: number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function quickBranch(dir: string): string {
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

function parseFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function ownerLabel(env: NodeJS.ProcessEnv): string {
  let user = "user";
  try {
    user = os.userInfo().username || "user";
  } catch {
    // Container without passwd entry.
  }
  const host = loadOrCreateDeviceIdentity(env)?.display_name || os.hostname() || "local";
  return `${user}@${host}`;
}

export async function runPeersCli(rest: string[], io: PeersCliIo): Promise<number> {
  const homeRefusal = evalHomeRefusal(io.env);
  if (homeRefusal) {
    io.err(homeRefusal);
    return 1;
  }

  const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : "status";
  const flags = sub === rest[0] ? rest.slice(1) : rest;
  const asJson = flags.includes("--json");
  const verbose = flags.includes("--verbose");

  if (!["status", "watch", "pause", "resume"].includes(sub)) {
    io.err(
      "Usage: mindgraph-mcp peers [status [--verbose] [--json] | watch [--session <id>] [--timeout <sec>] [--json] | pause | resume]",
    );
    return 1;
  }

  const tenantNs = resolveLocalTenantNamespace(io.env);

  if (sub === "pause") {
    const nowIso = new Date().toISOString();
    let queuedCount = 0;
    const running = await queryPeerBrokerIfRunning<{
      paused: boolean;
      paused_at: string;
      pause_cutoff_at: string;
      queued_count: number;
    }>(
      { id: "cli-pause", method: "set_peers_paused", params: { paused: true } },
      { env: io.env, socketPath: io.broker?.socketPath, timeoutMs: 1_000 },
    );
    if (running?.ok && running.result) {
      queuedCount = running.result.queued_count;
    } else {
      savePeersPauseState(
        { paused: true, pausedAt: nowIso, pauseCutoffAt: nowIso },
        io.env,
      );
    }
    if (asJson) {
      io.out(JSON.stringify({ paused: true, paused_at: nowIso, pause_cutoff_at: nowIso, queued_count: queuedCount }));
    } else {
      io.out(
        `Peer messaging paused on this machine. Queued messages (${queuedCount}) are held until expiry.`,
      );
      io.out("Resume from your terminal: mindgraph-mcp peers resume");
    }
    return 0;
  }

  if (sub === "resume") {
    const terminal = requireHumanTerminal(io);
    if (!terminal.ok) {
      io.err(terminal.message);
      return 2;
    }
    const prior = loadPeersPauseState(io.env);
    const running = await queryPeerBrokerIfRunning<{
      paused: boolean;
      pause_cutoff_at: string | null;
      queued_count: number;
    }>(
      { id: "cli-resume", method: "set_peers_paused", params: { paused: false } },
      { env: io.env, socketPath: io.broker?.socketPath, timeoutMs: 1_000 },
    );
    if (!running?.ok) {
      savePeersPauseState(
        { paused: false, pausedAt: null, pauseCutoffAt: prior.pauseCutoffAt },
        io.env,
      );
    }
    if (asJson) {
      io.out(JSON.stringify({ paused: false, pause_cutoff_at: prior.pauseCutoffAt }));
    } else {
      io.out("Peer messaging resumed on this machine.");
    }
    return 0;
  }

  if (sub === "status") {
    const pause = loadPeersPauseState(io.env);
    const running = await queryPeerBrokerIfRunning<{
      paused: boolean;
      paused_at: string | null;
      pause_cutoff_at: string | null;
      peers: PeerRecordView[];
      total_peers: number;
      truncated: boolean;
      active_threads: number;
      queued_messages: number;
      failed_deliveries: number;
      expired_messages: number;
      max_hops_used: number;
      threads?: Array<{ thread_id: string; last_activity_at: string; expires_at: string }>;
    }>(
      {
        id: "cli-status",
        method: "get_peers_status",
        params: { tenant_ns: tenantNs, verbose },
      },
      { env: io.env, socketPath: io.broker?.socketPath, timeoutMs: 500 },
    );

    const status = running?.ok && running.result
      ? running.result
      : {
          paused: pause.paused,
          paused_at: pause.pausedAt,
          pause_cutoff_at: pause.pauseCutoffAt,
          peers: [] as PeerRecordView[],
          total_peers: 0,
          truncated: false,
          active_threads: 0,
          queued_messages: 0,
          failed_deliveries: 0,
          expired_messages: 0,
          max_hops_used: 0,
        };

    if (asJson) {
      io.out(JSON.stringify(status, null, 2));
      return 0;
    }

    const table = formatPeerRosterTable({
      peers: status.peers,
      paused: status.paused,
      pausedAt: status.paused_at,
      ownerLabel: ownerLabel(io.env),
      truncated: status.truncated,
      totalCount: status.total_peers,
      verbose,
      columns: io.stdout.columns ?? 80,
    });
    io.out(table);
    if (verbose) {
      io.out("");
      io.out(
        `Threads: ${status.active_threads} · Queued: ${status.queued_messages} · Failed: ${status.failed_deliveries} · Expired: ${status.expired_messages} · Max hops: ${status.max_hops_used}/6`,
      );
      if (status.threads && status.threads.length > 0) {
        for (const th of status.threads) {
          io.out(`  thread ${th.thread_id} (last ${th.last_activity_at}, expires ${th.expires_at})`);
        }
      }
    }
    return 0;
  }

  // sub === "watch"
  const decision = await resolveRuntimeConsent(io.cwd, { env: io.env, refresh: "never", local: true });
  if (decision.state !== "on") {
    io.err("MindGraph is off in this directory. Run mindgraph-mcp on.");
    return 1;
  }
  const pause = loadPeersPauseState(io.env);
  if (pause.paused) {
    io.err("Peer messaging is paused.");
    return 1;
  }

  const sessionId =
    parseFlagValue(flags, "--session") ||
    io.env.ANTIGRAVITY_CONVERSATION_ID ||
    io.env.CODEX_THREAD_ID ||
    "";
  if (!sessionId) {
    io.err("peers watch requires --session <id> (or ANTIGRAVITY_CONVERSATION_ID / CODEX_THREAD_ID).");
    return 1;
  }

  const rawTimeout = Number(parseFlagValue(flags, "--timeout") ?? "600");
  const timeoutSec = Number.isFinite(rawTimeout)
    ? Math.max(1, Math.min(3_600, Math.round(rawTimeout)))
    : 600;
  const threadId = parseFlagValue(flags, "--thread");

  const root = decision.repo?.root ?? decision.root;
  const repo = path.basename(root);
  const branch = quickBranch(root);
  const harness = io.env.ANTIGRAVITY_CONVERSATION_ID
    ? "antigravity"
    : io.env.CODEX_THREAD_ID
      ? "codex"
      : io.env.MINDGRAPH_HARNESS || "generic";
  const deviceLabel = loadOrCreateDeviceIdentity(io.env)?.display_name || os.hostname() || "local";

  if (!asJson) {
    io.err("Listening for peer messages (Ctrl-C to stop)…");
  }

  // D2.3: Reconnect with jittered backoff (250 ms -> 2 s) and re-register on
  // socket close / daemon restart within the remaining --timeout window.
  const deadlineMs = Date.now() + timeoutSec * 1_000;
  let backoffMs = io.watchReconnectBaseMs ?? 250;
  let everConnected = false;

  while (Date.now() < deadlineMs) {
    const currentPause = loadPeersPauseState(io.env);
    if (currentPause.paused) {
      io.err("Peer messaging is paused.");
      return 1;
    }

    const broker = await ensurePeerBroker(io.env, io.broker);
    if (!broker.ok) {
      if (!everConnected && broker.code === "eval_disabled") {
        io.err(broker.message);
        return 1;
      }
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) {
        io.err(broker.message);
        return 1;
      }
      const jitter = Math.round(backoffMs * (0.75 + Math.random() * 0.5));
      await sleepMs(Math.min(jitter, remaining));
      backoffMs = Math.min(2_000, backoffMs * 2);
      continue;
    }

    try {
      await queryShellDaemon(
        broker.sockPath,
        {
          id: "watch-reg",
          method: "register_peer",
          params: {
            tenant_ns: tenantNs,
            harness_session_id: sessionId,
            harness,
            repo,
            branch,
            device_label: deviceLabel,
            checkout_root: root,
            pid: process.ppid > 1 ? process.ppid : process.pid,
            run_state: "idle",
          },
        },
        2_000,
      );
      everConnected = true;
      backoffMs = io.watchReconnectBaseMs ?? 250;

      const remainingMs = Math.max(100, deadlineMs - Date.now());
      const resp = await queryShellDaemon<{
        timed_out: boolean;
        cancelled?: boolean;
        reason?: string;
        delivery_id: string | null;
        messages: PeerMessageEnvelope[];
        remaining_count: number;
      }>(
        broker.sockPath,
        {
          id: "watch-sub",
          method: "subscribe_peer_inbox",
          params: {
            tenant_ns: tenantNs,
            harness_session_id: sessionId,
            timeout_ms: remainingMs,
            ...(threadId ? { thread_id: threadId } : {}),
          },
        },
        remainingMs + 3_000,
      );

      if (!resp.ok) {
        if (resp.error.code === "peers_paused") {
          io.err("Peer messaging is paused.");
          return 1;
        }
        io.err(resp.error.message || "Peer watch failed.");
        return 1;
      }
      if (!resp.result) {
        io.err("Peer watch failed.");
        return 1;
      }

      const { delivery_id, messages, cancelled, reason, timed_out } = resp.result;
      if (messages.length > 0) {
        io.out(asJson ? JSON.stringify(resp.result) : formatPeerMessagesContext(messages));
        await queryShellDaemon(
          broker.sockPath,
          {
            id: "watch-ack",
            method: "ack_peer_message",
            params: {
              tenant_ns: tenantNs,
              harness_session_id: sessionId,
              delivery_id,
              message_ids: messages.map((m) => m.message_id),
            },
          },
          1_000,
        ).catch(() => {});
        return 0;
      }

      if (cancelled) {
        if (reason === "daemon_stopping") {
          const left = deadlineMs - Date.now();
          if (left <= 0) return 0;
          const jitter = Math.round(backoffMs * (0.75 + Math.random() * 0.5));
          await sleepMs(Math.min(jitter, left));
          backoffMs = Math.min(2_000, backoffMs * 2);
          continue;
        }
        io.err(reason === "peers_paused" ? "Peer messaging is paused." : `Peer watch stopped (${reason || "cancelled"}).`);
        return 1;
      }
      if (timed_out) {
        if (asJson) io.out(JSON.stringify(resp.result));
        return 0;
      }
      return 0;
    } catch (err) {
      const left = deadlineMs - Date.now();
      if (left <= 0) {
        if (everConnected) return 0;
        io.err(`Peer watch failed: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
      const jitter = Math.round(backoffMs * (0.75 + Math.random() * 0.5));
      await sleepMs(Math.min(jitter, left));
      backoffMs = Math.min(2_000, backoffMs * 2);
    }
  }

  return 0;
}

/** One-line summary for `mindgraph-mcp status`. Never spawns a daemon. */
export async function peersStatusSummaryLine(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const pause = loadPeersPauseState(env);
  if (pause.paused) return "Peers: paused (resume: mindgraph-mcp peers resume)";
  const sockPath = shellSocketPath(env);
  const tenantNs = resolveLocalTenantNamespace(env);
  const running = await queryPeerBrokerIfRunning<{ total_peers: number; paused: boolean }>(
    { id: "status-peers", method: "get_peers_status", params: { tenant_ns: tenantNs } },
    { env, socketPath: sockPath, timeoutMs: 150 },
  );
  if (!running?.ok || !running.result) return "Peers: 0 live · messaging on";
  if (running.result.paused) return "Peers: paused (resume: mindgraph-mcp peers resume)";
  return `Peers: ${running.result.total_peers} live · messaging on`;
}
