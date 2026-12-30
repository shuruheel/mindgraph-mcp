import { assertEvalBaseUrl } from "./eval-guard.js";
import { getValidDesktopToken } from "./device-auth.js";

export type DesktopToken = NonNullable<Awaited<ReturnType<typeof getValidDesktopToken>>>;
import { loadPeersPauseState } from "./peer-broker.js";
import {
  computePeerId,
  type PeerDeliveryMode,
  type PeerRecordView,
} from "./peer-format.js";

export const REMOTE_PEERS_CACHE_TTL_MS = 5_000;
export const DEFAULT_SSE_IDLE_CLOSE_MS = 60_000;
export const DEFAULT_SSE_RECONNECT_BASE_MS = 500;
const MAX_SSE_RECONNECT_MS = 15_000;
const MAX_SEEN_COMMANDS = 1_024;

export type RemotePeerStatus =
  | "ok"
  | "local_only"
  | "offline_no_signin"
  | "unreachable"
  | "device_signin_required"
  | "device_client_required";

export interface RemotePeerRecord {
  peer_id: string;
  device_id: string;
  session_id: string;
  harness: string;
  repo: string;
  branch: string;
  device_label: string;
  delivery_mode: PeerDeliveryMode;
  run_state: "active" | "idle";
  focus?: string;
  last_seen_at: string;
}

export interface RemoteDiscoveryResult {
  peers: RemotePeerRecord[];
  remote_status: RemotePeerStatus;
}

export interface InboundCloudPeerCommand {
  command_id: string;
  org_id: string;
  member_id: string;
  device_id: string;
  session_id: string;
  command_type: string;
  payload: Record<string, unknown>;
  status: string;
  created_at: string;
  expires_at: string;
}

export interface SendRemotePeerParams {
  tenantNs: string;
  targetDeviceId: string;
  targetSessionId: string;
  fromDeviceId: string;
  fromSessionId: string;
  messageId: string;
  threadId: string;
  text: string;
  replyExpected: boolean;
  replyToMessageId?: string;
  autonomousHops: number;
  idempotencyKey: string;
  expiresInSeconds?: number;
}

export interface RemotePeerBridge {
  fetchRemotePeers(tenantNs: string, forceRefresh?: boolean): Promise<RemoteDiscoveryResult>;
  sendRemotePeerMessage(params: SendRemotePeerParams): Promise<{ command_id: string; deduplicated: boolean }>;
  invalidateCache(tenantNs?: string): void;
}

export class RemotePeerError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "RemotePeerError";
    this.code = code;
    this.status = status;
  }
}

export function parsePeerDeliveryMode(raw: unknown): PeerDeliveryMode | undefined {
  if (typeof raw !== "string") return undefined;
  switch (raw.trim().toLowerCase()) {
    case "live_push":
      return "live_push";
    case "listening":
      return "listening";
    case "turn_boundary":
      return "turn_boundary";
    case "idle_queued":
      return "idle_queued";
    default:
      return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function remotePeerToView(
  remote: RemotePeerRecord,
  verbose = false,
): PeerRecordView & { remote: true; transport: "cloud_relay" } {
  return {
    peer_id: remote.peer_id,
    harness: remote.harness,
    repo: remote.repo,
    branch: remote.branch,
    device_label: remote.device_label,
    delivery_mode: remote.delivery_mode,
    run_state: remote.run_state,
    ...(remote.focus ? { focus: remote.focus } : {}),
    unread_count: 0,
    last_seen_at: remote.last_seen_at,
    is_self: false,
    remote: true,
    transport: "cloud_relay",
    ...(verbose ? { session_id: remote.session_id, device_id: remote.device_id } : {}),
  };
}

export interface PeerRemoteClientOptions {
  env: NodeJS.ProcessEnv;
  localDeviceId: string;
  /** Returns the active desktop OAuth token when `tenantNs` matches the active device_grant sign-in, else undefined. */
  getAuthForTenant: (
    tenantNs: string,
    /** `background`: nobody waits for the answer, so a renewal that failed recently is not repeated yet. */
    options?: { background?: boolean },
  ) => Promise<DesktopToken | undefined>;
  /**
   * Whether `tenantNs` is still the stored desktop sign-in, read without the network. While it is,
   * the stream waits and tries again when `getAuthForTenant` has no token.
   */
  isSignedIn: (tenantNs: string) => boolean;
  /** Invoked when a live SSE `peer_message` arrives and passes cutoff/dedup checks. */
  onInboundCommand: (tenantNs: string, cmd: InboundCloudPeerCommand) => { accepted: boolean; reason?: string };
  fetchFn?: typeof fetch;
  now?: () => number;
  cacheTtlMs?: number;
  sseIdleCloseMs?: number;
  sseReconnectBaseMs?: number;
  log?: (line: string) => void;
}

export interface PeerRemoteClient extends RemotePeerBridge {
  /** Notify the SSE manager whether `>= 1` local peer session is live for `tenantNs`. */
  setLocalPeersActive(hasActive: boolean, tenantNs: string | undefined): void;
  /** True when the SSE stream loop is currently open/active. */
  isStreamActive(): boolean;
  /** Close any active SSE stream and clear caches without permanently stopping (for disconnect/account switch). */
  reset(): void;
  /** Permanently close SSE and clear caches on daemon shutdown. */
  stop(): void;
}

function defaultGetToken(env: NodeJS.ProcessEnv): Promise<DesktopToken | undefined> {
  return getValidDesktopToken(env).then((tok) => (tok?.authMode === "device_grant" ? tok : undefined));
}

export { defaultGetToken };

export function createPeerRemoteClient(opts: PeerRemoteClientOptions): PeerRemoteClient {
  const env = opts.env;
  const localDeviceId = opts.localDeviceId;
  const fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const now = opts.now ?? (() => Date.now());
  const cacheTtlMs = opts.cacheTtlMs ?? REMOTE_PEERS_CACHE_TTL_MS;
  const sseIdleCloseMs = opts.sseIdleCloseMs ?? DEFAULT_SSE_IDLE_CLOSE_MS;
  const sseReconnectBaseMs = opts.sseReconnectBaseMs ?? DEFAULT_SSE_RECONNECT_BASE_MS;

  const cache = new Map<string, { at: number; result: RemoteDiscoveryResult }>();

  // Rolling dedup sets for inbound SSE commands (`command_id` and `message_id`).
  const seenKeys = new Set<string>();
  const seenOrder: string[] = [];

  const markSeenKey = (key: string): boolean => {
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    seenOrder.push(key);
    while (seenOrder.length > MAX_SEEN_COMMANDS) {
      const oldest = seenOrder.shift();
      if (oldest) seenKeys.delete(oldest);
    }
    return true;
  };

  function authHeaders(token: DesktopToken, accept: string, contentType?: string): Record<string, string> {
    const h: Record<string, string> = {
      Authorization: `Bearer ${token.token}`,
      Accept: accept,
      ...(contentType ? { "Content-Type": contentType } : {}),
    };
    if (token.orgId) h["X-MindGraph-Org"] = token.orgId;
    return h;
  }

  async function parseJsonSafe(resp: Response): Promise<Record<string, unknown>> {
    const text = await resp.text().catch(() => "");
    if (!text) return {};
    try {
      const parsed = JSON.parse(text) as unknown;
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  async function fetchRemotePeers(
    tenantNs: string,
    forceRefresh = false,
  ): Promise<RemoteDiscoveryResult> {
    const t = now();
    if (!forceRefresh) {
      const hit = cache.get(tenantNs);
      if (hit && t - hit.at < cacheTtlMs) {
        return hit.result;
      }
    }

    let token: DesktopToken | undefined;
    try {
      token = await opts.getAuthForTenant(tenantNs);
    } catch {
      const res: RemoteDiscoveryResult = { peers: [], remote_status: "unreachable" };
      cache.set(tenantNs, { at: t, result: res });
      return res;
    }
    if (!token) {
      const res: RemoteDiscoveryResult = { peers: [], remote_status: "offline_no_signin" };
      cache.set(tenantNs, { at: t, result: res });
      return res;
    }

    try {
      const base = assertEvalBaseUrl(token.baseUrl, env).replace(/\/+$/, "");
      const resp = await fetchFn(
        new URL(`${base}/v1/work-dashboard/execution-sessions`),
        {
          method: "GET",
          headers: authHeaders(token, "application/json"),
          redirect: "error",
          signal: AbortSignal.timeout(5_000),
        },
      );
      const data = await parseJsonSafe(resp);
      if (resp.status === 401 || resp.status === 403) {
        const code = typeof data.code === "string" ? data.code : "";
        const remoteStatus: RemotePeerStatus =
          code === "device_client_required"
            ? "device_client_required"
            : code === "device_signin_required"
              ? "device_signin_required"
              : "unreachable";
        const res: RemoteDiscoveryResult = { peers: [], remote_status: remoteStatus };
        cache.set(tenantNs, { at: t, result: res });
        return res;
      }
      if (!resp.ok) {
        const res: RemoteDiscoveryResult = { peers: [], remote_status: "unreachable" };
        cache.set(tenantNs, { at: t, result: res });
        return res;
      }

      const rawSessions = Array.isArray(data.sessions) ? data.sessions : [];
      const peers: RemotePeerRecord[] = [];
      for (const item of rawSessions) {
        if (!isRecord(item)) continue;
        const devId = typeof item.device_id === "string" ? item.device_id.trim() : "";
        const sessId = typeof item.session_id === "string" ? item.session_id.trim() : "";
        if (!devId || !sessId || (localDeviceId && devId === localDeviceId)) continue;

        const lifecycle =
          typeof item.effective_lifecycle === "string"
            ? item.effective_lifecycle.trim().toLowerCase()
            : "";
        if (lifecycle !== "active" && lifecycle !== "idle") continue;

        const mode =
          parsePeerDeliveryMode(item.peer_delivery_mode) ??
          (isRecord(item.capabilities)
            ? parsePeerDeliveryMode(item.capabilities.peer_delivery_mode)
            : undefined);
        if (!mode) continue;

        const reportedState =
          typeof item.reported_state === "string" ? item.reported_state.toLowerCase() : "";
        const runState: "active" | "idle" =
          reportedState === "active" || lifecycle === "active" ? "active" : "idle";
        const hostLabel =
          typeof item.host_label === "string" && item.host_label.trim()
            ? item.host_label.trim()
            : devId;
        const focus =
          (typeof item.current_step === "string" && item.current_step.trim()) ||
          (typeof item.summary === "string" && item.summary.trim()) ||
          undefined;
        const lastSeen =
          (typeof item.last_activity_at === "string" && item.last_activity_at) ||
          (typeof item.last_heartbeat_at === "string" && item.last_heartbeat_at) ||
          new Date(t).toISOString();

        peers.push({
          peer_id: computePeerId(devId, sessId),
          device_id: devId,
          session_id: sessId,
          harness: typeof item.harness === "string" && item.harness ? item.harness : "generic",
          repo: typeof item.repo_id === "string" && item.repo_id ? item.repo_id : "unknown",
          branch: typeof item.branch === "string" ? item.branch : "",
          device_label: hostLabel,
          delivery_mode: mode,
          run_state: runState,
          ...(focus ? { focus } : {}),
          last_seen_at: lastSeen,
        });
      }

      const res: RemoteDiscoveryResult = { peers, remote_status: "ok" };
      cache.set(tenantNs, { at: t, result: res });
      return res;
    } catch {
      const res: RemoteDiscoveryResult = { peers: [], remote_status: "unreachable" };
      cache.set(tenantNs, { at: t, result: res });
      return res;
    }
  }

  async function sendRemotePeerMessage(
    params: SendRemotePeerParams,
  ): Promise<{ command_id: string; deduplicated: boolean }> {
    let token: DesktopToken | undefined;
    try {
      token = await opts.getAuthForTenant(params.tenantNs);
    } catch {
      throw new RemotePeerError(
        "cloud_unreachable",
        `Cloud unreachable; cannot message remote device ${params.targetDeviceId}.`,
      );
    }
    if (!token) {
      throw new RemotePeerError(
        "device_signin_required",
        "Cross-device peer messaging requires a desktop or CLI sign-in.",
        403,
      );
    }

    const ttl = Math.max(1, Math.min(900, Math.floor(params.expiresInSeconds ?? 900)));
    const base = assertEvalBaseUrl(token.baseUrl, env).replace(/\/+$/, "");
    const url = new URL(
      `${base}/v1/work-dashboard/execution-sessions/${encodeURIComponent(params.targetSessionId)}/commands?target_device_id=${encodeURIComponent(params.targetDeviceId)}`,
    );

    const payload: Record<string, unknown> = {
      from_device_id: params.fromDeviceId,
      from_session_id: params.fromSessionId,
      message_id: params.messageId,
      thread_id: params.threadId,
      text: params.text,
      reply_expected: params.replyExpected,
      autonomous_hops: params.autonomousHops,
      ...(params.replyToMessageId ? { reply_to_message_id: params.replyToMessageId } : {}),
    };

    let resp: Response;
    try {
      resp = await fetchFn(url, {
        method: "POST",
        headers: authHeaders(token, "application/json", "application/json"),
        body: JSON.stringify({
          command_type: "peer_message",
          target_device_id: params.targetDeviceId,
          idempotency_key: params.idempotencyKey,
          expires_in_seconds: ttl,
          payload,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new RemotePeerError(
        "cloud_unreachable",
        `Cloud unreachable; cannot message remote device ${params.targetDeviceId}.`,
      );
    }

    const data = await parseJsonSafe(resp);
    if (!resp.ok) {
      const code = typeof data.code === "string" && data.code ? data.code : `http_${resp.status}`;
      const msg =
        typeof data.error === "string" && data.error
          ? data.error
          : `Cloud peer message failed (HTTP ${resp.status}).`;
      if (resp.status === 404) {
        throw new RemotePeerError("peer_not_found", msg, 404);
      }
      throw new RemotePeerError(code, msg, resp.status);
    }

    const cmd = isRecord(data.command) ? data.command : undefined;
    const commandId =
      typeof cmd?.command_id === "string"
        ? cmd.command_id
        : typeof data.command_id === "string"
          ? data.command_id
          : params.messageId;
    return {
      command_id: commandId,
      deduplicated: data.deduplicated === true,
    };
  }

  async function ackRemoteCommand(
    token: DesktopToken,
    commandId: string,
    status: "acknowledged" | "rejected" | "failed",
    receipt?: Record<string, unknown>,
  ): Promise<void> {
    if (!localDeviceId) return;
    try {
      const base = assertEvalBaseUrl(token.baseUrl, env).replace(/\/+$/, "");
      const url = new URL(
        `${base}/v1/work-dashboard/devices/${encodeURIComponent(localDeviceId)}/commands/${encodeURIComponent(commandId)}/ack`,
      );
      const resp = await fetchFn(url, {
        method: "POST",
        headers: authHeaders(token, "application/json", "application/json"),
        body: JSON.stringify({
          status,
          ...(receipt ? { receipt } : {}),
        }),
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      // Accepts minimal `{ command_id, status, updated_at }` receipt without expecting `payload`.
      await resp.text().catch(() => "");
    } catch {
      // Best-effort ack; Cloud replay dedup handles retry.
    }
  }

  // ── Active-session-gated SSE stream ─────────────────────────────────

  let streamTenantNs: string | undefined;
  let streamAbort: AbortController | undefined;
  let streamLoopRunning = false;
  let idleCloseTimer: NodeJS.Timeout | undefined;
  let stopped = false;

  function clearIdleCloseTimer(): void {
    if (idleCloseTimer) {
      clearTimeout(idleCloseTimer);
      idleCloseTimer = undefined;
    }
  }

  function closeStreamNow(): void {
    clearIdleCloseTimer();
    streamTenantNs = undefined;
    if (streamAbort) {
      streamAbort.abort();
      streamAbort = undefined;
    }
    streamLoopRunning = false;
  }

  function dispatchSseEvent(
    tenantNs: string,
    token: DesktopToken,
    eventName: string,
    dataText: string,
  ): "ok" | "resync" {
    if (eventName === "resync") return "resync";
    if (eventName !== "peer_message" && eventName !== "command" && eventName !== "") return "ok";
    if (!dataText.trim()) return "ok";

    let parsed: unknown;
    try {
      parsed = JSON.parse(dataText);
    } catch {
      return "ok";
    }
    if (!isRecord(parsed)) return "ok";
    const commandId = typeof parsed.command_id === "string" ? parsed.command_id : "";
    const sessionId = typeof parsed.session_id === "string" ? parsed.session_id : "";
    const payload = isRecord(parsed.payload) ? parsed.payload : undefined;
    if (!commandId || !sessionId || !payload) return "ok";

    const cmd: InboundCloudPeerCommand = {
      command_id: commandId,
      org_id: typeof parsed.org_id === "string" ? parsed.org_id : "",
      member_id: typeof parsed.member_id === "string" ? parsed.member_id : "",
      device_id: typeof parsed.device_id === "string" ? parsed.device_id : localDeviceId,
      session_id: sessionId,
      command_type: typeof parsed.command_type === "string" ? parsed.command_type : "peer_message",
      payload,
      status: typeof parsed.status === "string" ? parsed.status : "pending",
      created_at: typeof parsed.created_at === "string" ? parsed.created_at : new Date(now()).toISOString(),
      expires_at: typeof parsed.expires_at === "string" ? parsed.expires_at : "",
    };

    // D5.3: Drop any remote Cloud command with `created_at < pauseCutoffAt`.
    const pause = loadPeersPauseState(env);
    if (pause.pauseCutoffAt) {
      const cmdTs = Date.parse(cmd.created_at);
      const cutoffTs = Date.parse(pause.pauseCutoffAt);
      if (Number.isFinite(cmdTs) && Number.isFinite(cutoffTs) && cmdTs < cutoffTs) {
        void ackRemoteCommand(token, cmd.command_id, "rejected", { reason: "before_pause_cutoff" });
        return "ok";
      }
    }

    // Deduplicate by both `command_id` and `payload.message_id`.
    const msgId = typeof payload.message_id === "string" ? payload.message_id : "";
    const freshCmd = markSeenKey(`cmd:${cmd.command_id}`);
    const freshMsg = msgId ? markSeenKey(`msg:${msgId}`) : true;
    if (!freshCmd || !freshMsg) {
      void ackRemoteCommand(token, cmd.command_id, "acknowledged");
      return "ok";
    }

    const handled = opts.onInboundCommand(tenantNs, cmd);
    if (handled.accepted) {
      void ackRemoteCommand(token, cmd.command_id, "acknowledged");
    } else if (
      handled.reason === "peer_not_found" ||
      handled.reason === "hop_limit_reached" ||
      handled.reason === "recipient_mailbox_full" ||
      handled.reason === "invalid_payload" ||
      handled.reason === "thread_collision"
    ) {
      const reason = handled.reason === "peer_not_found" ? "session_not_found" : handled.reason;
      void ackRemoteCommand(token, cmd.command_id, "rejected", { reason });
    }
    return "ok";
  }

  async function consumeSseBody(
    tenantNs: string,
    token: DesktopToken,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let dataLines: string[] = [];

    const flushFrame = (): "ok" | "resync" => {
      if (dataLines.length === 0 && !eventName) return "ok";
      const dataText = dataLines.join("\n");
      const ev = eventName || "peer_message";
      eventName = "";
      dataLines = [];
      return dispatchSseEvent(tenantNs, token, ev, dataText);
    };

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          if (line === "") {
            if (flushFrame() === "resync") {
              await reader.cancel().catch(() => {});
              return;
            }
          } else if (line.startsWith(":")) {
            // SSE keepalive comment — ignore.
          } else if (line.startsWith("event:")) {
            eventName = line.slice("event:".length).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice("data:".length).replace(/^ /, ""));
          }
          nl = buffer.indexOf("\n");
        }
      }
      flushFrame();
    } finally {
      reader.releaseLock();
    }
  }

  /** A sign-in that cannot be read just now counts as there: only one known to be gone ends the stream. */
  function signedIn(tenantNs: string): boolean {
    try {
      return opts.isSignedIn(tenantNs);
    } catch {
      return true;
    }
  }

  async function runSseLoop(tenantNs: string, abort: AbortController): Promise<void> {
    let backoffMs = sseReconnectBaseMs;
    try {
      while (!stopped && !abort.signal.aborted && streamTenantNs === tenantNs) {
        if (!localDeviceId) return;
        const token = await opts.getAuthForTenant(tenantNs, { background: true }).catch(() => undefined);
        if (abort.signal.aborted || streamTenantNs !== tenantNs) return;
        // Signed out: the next sign-in's sessions start a stream of their own. A sign-in whose
        // token could not be renewed (no network, or calls held back) is tried again below.
        if (!token && !signedIn(tenantNs)) return;

        try {
          if (!token) throw new Error("no token for the stream");
          const base = assertEvalBaseUrl(token.baseUrl, env).replace(/\/+$/, "");
          const url = new URL(
            `${base}/v1/work-dashboard/devices/${encodeURIComponent(localDeviceId)}/commands/stream`,
          );
          const resp = await fetchFn(url, {
            method: "GET",
            headers: authHeaders(token, "text/event-stream"),
            redirect: "error",
            signal: abort.signal,
          });
          if (resp.status === 401 || resp.status === 403 || resp.status === 404) {
            // Auth denied (e.g. device_signin_required / device_client_required) or unsupported route: stop cleanly.
            return;
          }
          if (!resp.ok || !resp.body) {
            throw new Error(`SSE HTTP ${resp.status}`);
          }
          backoffMs = sseReconnectBaseMs;
          await consumeSseBody(tenantNs, token, resp.body, abort.signal);
        } catch {
          if (abort.signal.aborted || stopped || streamTenantNs !== tenantNs) return;
        }

        const jitter = Math.min(MAX_SSE_RECONNECT_MS, Math.round(backoffMs * (0.75 + Math.random() * 0.5)));
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            abort.signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, jitter);
          timer.unref?.();
          abort.signal.addEventListener("abort", done, { once: true });
        });
        backoffMs = Math.min(MAX_SSE_RECONNECT_MS, backoffMs * 2);
      }
    } finally {
      if (streamAbort === abort) {
        streamAbort = undefined;
        streamLoopRunning = false;
      }
    }
  }

  function setLocalPeersActive(hasActive: boolean, tenantNs: string | undefined): void {
    if (stopped) return;
    if (hasActive && tenantNs && localDeviceId) {
      clearIdleCloseTimer();
      if (streamLoopRunning && streamTenantNs === tenantNs) return;
      if (streamAbort) streamAbort.abort();
      streamTenantNs = tenantNs;
      const abort = new AbortController();
      streamAbort = abort;
      streamLoopRunning = true;
      void runSseLoop(tenantNs, abort);
      return;
    }

    // No active local peers: close SSE stream after `sseIdleCloseMs` (60 s default).
    if (streamLoopRunning && !idleCloseTimer) {
      idleCloseTimer = setTimeout(() => {
        idleCloseTimer = undefined;
        closeStreamNow();
      }, sseIdleCloseMs);
      idleCloseTimer.unref?.();
    }
  }

  return {
    fetchRemotePeers,
    sendRemotePeerMessage,
    invalidateCache(tenantNs?: string) {
      if (tenantNs) cache.delete(tenantNs);
      else cache.clear();
    },
    setLocalPeersActive,
    isStreamActive: () => streamLoopRunning,
    reset() {
      cache.clear();
      seenKeys.clear();
      seenOrder.length = 0;
      closeStreamNow();
    },
    stop() {
      stopped = true;
      cache.clear();
      seenKeys.clear();
      seenOrder.length = 0;
      closeStreamNow();
    },
  };
}
