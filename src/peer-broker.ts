import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mindgraphRuntimeDir } from "./hook-env.js";
import {
  RemotePeerError,
  remotePeerToView,
  type InboundCloudPeerCommand,
  type RemotePeerBridge,
  type RemotePeerRecord,
  type RemotePeerStatus,
} from "./peer-remote.js";
import {
  ACTIVE_TURN_DECAY_MS,
  DEFAULT_LEASE_MS,
  MAX_AUTONOMOUS_HOPS,
  MAX_DELIVERY_ATTEMPTS,
  MAX_MAILBOX_PER_SESSION,
  MAX_MESSAGE_CHARS,
  MAX_MESSAGE_UTF8_BYTES,
  MAX_PEERS_LISTED,
  MAX_PEERS_RETAINED,
  MAX_THREADS_PER_BROKER,
  MAX_WAIT_SECONDS,
  MESSAGE_TTL_MS,
  SEEN_MESSAGE_ID_LIMIT,
  computePeerId,
  formatPeerMessageBlock,
  isValidPeerTokenId,
  stripAnsiAndControls,
  type PeerDeliveryMode,
  type PeerMessageEnvelope,
  type PeerRecordView,
  type PeerRunState,
} from "./peer-format.js";

const PEERS_STATE_FILENAME = "peers-state.json";
export const PEER_BROKER_LOCK_FILENAME = "peer-broker.lock";
export const PEER_BROKER_LOCK_STALE_MS = 5_000;
export const CHANNEL_WAKEUP_WINDOW_MS = 5_000;
const CHANNEL_RECYCLE_GRACE_MS = 2_000;

export function peerBrokerLockPath(sockPath: string): string {
  return path.join(path.dirname(sockPath), PEER_BROKER_LOCK_FILENAME);
}

/**
 * Acquire `peer-broker.lock` using `O_CREAT | O_EXCL` (mode `0600`), reclaiming
 * locks older than `staleMs` (`5_000 ms`).
 */
export function acquirePeerBrokerLock(
  lockPath: string,
  staleMs = PEER_BROKER_LOCK_STALE_MS,
): boolean {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600,
      );
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return false;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

export function releasePeerBrokerLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Already released.
  }
}

export interface PeersPauseState {
  paused: boolean;
  pausedAt: string | null;
  pauseCutoffAt: string | null;
}

export function peersStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphRuntimeDir(env), PEERS_STATE_FILENAME);
}

export function loadPeersPauseState(env: NodeJS.ProcessEnv = process.env): PeersPauseState {
  const file = peersStatePath(env);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return {
      paused: raw.paused === true,
      pausedAt: typeof raw.pausedAt === "string" ? raw.pausedAt : null,
      pauseCutoffAt: typeof raw.pauseCutoffAt === "string" ? raw.pauseCutoffAt : null,
    };
  } catch {
    return { paused: false, pausedAt: null, pauseCutoffAt: null };
  }
}

export function savePeersPauseState(
  state: PeersPauseState,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = peersStatePath(env);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Best effort on platforms that ignore chmod.
  }
  return file;
}

export class PeerBrokerError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PeerBrokerError";
    this.code = code;
  }
}

interface InternalPeer {
  tenantNs: string;
  harnessSessionId: string;
  peerId: string;
  harness: string;
  repo: string;
  branch: string;
  deviceLabel: string;
  /** Stored internally only for `unregister_checkout`; never projected into responses. */
  checkoutRoot?: string;
  pid?: number;
  runState: PeerRunState;
  lastHookActivityMs: number;
  lastSeenMs: number;
  focus?: string;
  autonomousSends: number;
  stopContinuationsThisTurn: number;
  livePushAttached: boolean;
  /** Short grace window keeping `live_push` steady while a channel subscriber pushes + re-subscribes. */
  livePushGraceUntilMs?: number;
  /** Timestamp of the last `notifications/claude/channel` push lease (5s UserPromptSubmit hop-reset guard). */
  lastChannelPushMs?: number;
  /** Rolling FIFO dedup of recently acknowledged message IDs (cap 128). */
  seenMessageIds: string[];
  seenMessageIdSet: Set<string>;
}

interface InternalMessage {
  messageId: string;
  threadId: string;
  tenantNs: string;
  fromSessionId: string;
  fromPeerId: string;
  fromHarness: string;
  fromDeviceLabel: string;
  fromRepo: string;
  fromBranch: string;
  toSessionId: string;
  toPeerId: string;
  text: string;
  replyExpected: boolean;
  hop: number;
  createdAtMs: number;
  expiresAtMs: number;
  attempts: number;
  leaseId?: string;
  leaseUntilMs?: number;
  acked: boolean;
  expired: boolean;
}

export interface RemoteThreadEndpoint {
  peerId: string;
  deviceId: string;
  sessionId: string;
  harness: string;
  repo: string;
  branch: string;
  deviceLabel: string;
  deliveryMode: PeerDeliveryMode;
}

export interface LocalPeerPresenceExport {
  session_key: string;
  harness: string;
  host_label: string;
  repo_id: string;
  branch: string;
  state: PeerRunState;
  current_step?: string;
  peer_delivery_mode: PeerDeliveryMode;
  observed_at: number;
}

interface InternalThread {
  threadId: string;
  tenantNs: string;
  participants: [string, string]; // harnessSessionIds (or remote:<deviceId>:<sessionId>)
  remoteEndpoint?: RemoteThreadEndpoint;
  lastActivityMs: number;
  expiresAtMs: number;
}

interface InboxSubscriber {
  id: string;
  tenantNs: string;
  sessionId: string;
  threadId?: string;
  mode: "wait" | "channel";
  resolve: (result: SubscribeResult) => void;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

interface ReplyWaiter {
  id: string;
  tenantNs: string;
  threadId: string;
  waitingSessionId: string;
  targetSessionId: string;
  resolve: (reply: { message: InternalMessage } | { cancelled: string } | undefined) => void;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

export interface SubscribeResult {
  timed_out: boolean;
  cancelled?: boolean;
  reason?: string;
  delivery_id: string | null;
  messages: PeerMessageEnvelope[];
  remaining_count: number;
}

export interface PeerBrokerOptions {
  env?: NodeJS.ProcessEnv;
  localDeviceId: string;
  defaultDeviceLabel: string;
  now?: () => number;
  pidAlive?: (pid: number) => boolean;
  remoteBridge?: RemotePeerBridge;
  onLocalPeersChanged?: (tenantNs?: string) => void;
}

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists under another privilege context; ESRCH means gone.
    return code !== "ESRCH";
  }
}

function canonicalPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function pathWithin(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function strParam(value: unknown, maxLen = 256): string {
  if (typeof value !== "string") return "";
  return stripAnsiAndControls(value, { preserveNewlineTab: false }).trim().slice(0, maxLen);
}

function pairKey(tenantNs: string, sessionA: string, sessionB: string): string {
  const [first, second] = sessionA <= sessionB ? [sessionA, sessionB] : [sessionB, sessionA];
  return `${tenantNs}\0${first}\0${second}`;
}

function peerMapKey(tenantNs: string, sessionId: string): string {
  return `${tenantNs}\0${sessionId}`;
}

function remoteParticipantKey(deviceId: string, sessionId: string): string {
  return `remote:${deviceId}:${sessionId}`;
}

export class PeerBroker {
  private readonly env: NodeJS.ProcessEnv;
  private readonly localDeviceId: string;
  private readonly defaultDeviceLabel: string;
  private readonly now: () => number;
  private readonly pidAlive: (pid: number) => boolean;
  private readonly remoteBridge?: RemotePeerBridge;
  private readonly onLocalPeersChanged?: (tenantNs?: string) => void;

  private readonly peers = new Map<string, InternalPeer>();
  private readonly mailboxes = new Map<string, InternalMessage[]>();
  private readonly threads = new Map<string, InternalThread>();
  private readonly pairSends = new Map<string, number>();
  private readonly subscribers = new Set<InboxSubscriber>();
  private readonly replyWaiters = new Set<ReplyWaiter>();

  private pauseState: PeersPauseState;
  private lastActivityMs: number;
  private failedDeliveriesCount = 0;
  private expiredMessagesCount = 0;

  constructor(opts: PeerBrokerOptions) {
    this.env = opts.env ?? process.env;
    this.localDeviceId = opts.localDeviceId;
    this.defaultDeviceLabel = opts.defaultDeviceLabel || "local";
    this.now = opts.now ?? (() => Date.now());
    this.pidAlive = opts.pidAlive ?? defaultPidAlive;
    this.remoteBridge = opts.remoteBridge;
    this.onLocalPeersChanged = opts.onLocalPeersChanged;
    this.pauseState = loadPeersPauseState(this.env);
    this.lastActivityMs = this.now();
  }

  private emitPeersChanged(tenantNs?: string): void {
    this.onLocalPeersChanged?.(tenantNs);
  }

  private touch(): void {
    this.lastActivityMs = this.now();
  }

  private refreshPauseStateFromDisk(): PeersPauseState {
    this.pauseState = loadPeersPauseState(this.env);
    return this.pauseState;
  }

  private toEnvelope(msg: InternalMessage): PeerMessageEnvelope {
    return {
      message_id: msg.messageId,
      thread_id: msg.threadId,
      from_peer_id: msg.fromPeerId,
      from_harness: msg.fromHarness,
      from_device_label: msg.fromDeviceLabel,
      from_repo: msg.fromRepo,
      from_branch: msg.fromBranch,
      text: msg.text,
      reply_expected: msg.replyExpected,
      hop: msg.hop,
      created_at: new Date(msg.createdAtMs).toISOString(),
      expires_at: new Date(msg.expiresAtMs).toISOString(),
    };
  }

  private hasActiveChannelSubscriber(tenantNs: string, sessionId: string): boolean {
    for (const sub of this.subscribers) {
      if (sub.tenantNs === tenantNs && sub.sessionId === sessionId && sub.mode === "channel") {
        return true;
      }
    }
    return false;
  }

  private hasActiveSubscriber(tenantNs: string, sessionId: string): boolean {
    for (const sub of this.subscribers) {
      if (sub.tenantNs === tenantNs && sub.sessionId === sessionId) return true;
    }
    return false;
  }

  private computeDeliveryMode(peer: InternalPeer, t: number): PeerDeliveryMode {
    if (
      peer.livePushAttached ||
      this.hasActiveChannelSubscriber(peer.tenantNs, peer.harnessSessionId) ||
      (peer.livePushGraceUntilMs !== undefined && t < peer.livePushGraceUntilMs)
    ) {
      return "live_push";
    }
    if (this.hasActiveSubscriber(peer.tenantNs, peer.harnessSessionId)) return "listening";
    if (peer.runState === "active" && t - peer.lastHookActivityMs < ACTIVE_TURN_DECAY_MS) {
      return "turn_boundary";
    }
    return "idle_queued";
  }

  private decayAndGc(t: number): void {
    // 1. PID liveness GC + 90s active-turn decay.
    const deadKeys: string[] = [];
    const changedNamespaces = new Set<string>();
    for (const [key, peer] of this.peers) {
      if (peer.pid !== undefined && peer.pid > 1 && !this.pidAlive(peer.pid)) {
        deadKeys.push(key);
        continue;
      }
      if (peer.runState === "active" && t - peer.lastHookActivityMs >= ACTIVE_TURN_DECAY_MS) {
        peer.runState = "idle";
        changedNamespaces.add(peer.tenantNs);
      }
    }
    for (const key of deadKeys) {
      const peer = this.peers.get(key);
      if (peer) {
        changedNamespaces.add(peer.tenantNs);
        this.removePeerInternal(peer, "pid_exited");
      }
    }

    // 2. Expire >15m messages and expired visibility leases (>= max attempts -> failed/expired).
    for (const [key, queue] of this.mailboxes) {
      let changed = false;
      for (const msg of queue) {
        if (msg.acked || msg.expired) continue;
        if (t >= msg.expiresAtMs) {
          msg.expired = true;
          this.expiredMessagesCount += 1;
          changed = true;
          continue;
        }
        if (msg.leaseUntilMs !== undefined && t >= msg.leaseUntilMs) {
          msg.leaseId = undefined;
          msg.leaseUntilMs = undefined;
          if (msg.attempts >= MAX_DELIVERY_ATTEMPTS) {
            msg.expired = true;
            this.failedDeliveriesCount += 1;
            changed = true;
          }
        }
      }
      if (changed) {
        const remaining = queue.filter((m) => !m.acked && !m.expired);
        if (remaining.length === 0) this.mailboxes.delete(key);
        else this.mailboxes.set(key, remaining);
      }
    }

    // 3. Evict expired threads.
    for (const [key, thread] of this.threads) {
      if (t >= thread.expiresAtMs) this.threads.delete(key);
    }

    for (const ns of changedNamespaces) {
      this.emitPeersChanged(ns);
    }
  }

  private removePeerInternal(peer: InternalPeer, reason: string): void {
    const key = peerMapKey(peer.tenantNs, peer.harnessSessionId);
    this.peers.delete(key);
    // Cancel active leases for this peer's messages (leaving unread messages if any or dropping on unregister).
    this.mailboxes.delete(key);
    this.cancelSubscribersFor(
      (sub) => sub.tenantNs === peer.tenantNs && sub.sessionId === peer.harnessSessionId,
      reason,
    );
    this.cancelReplyWaitersFor(
      (w) =>
        w.tenantNs === peer.tenantNs &&
        (w.waitingSessionId === peer.harnessSessionId || w.targetSessionId === peer.harnessSessionId),
      reason,
    );
  }

  private cancelSubscribersFor(
    predicate: (sub: InboxSubscriber) => boolean,
    reason: string,
  ): void {
    const touchedNamespaces = new Set<string>();
    for (const sub of [...this.subscribers]) {
      if (!predicate(sub)) continue;
      this.subscribers.delete(sub);
      clearTimeout(sub.timer);
      sub.cleanupAbort?.();
      if (sub.mode === "channel") {
        const peer = this.peers.get(peerMapKey(sub.tenantNs, sub.sessionId));
        if (peer) peer.livePushGraceUntilMs = undefined;
      }
      touchedNamespaces.add(sub.tenantNs);
      sub.resolve({
        timed_out: false,
        cancelled: true,
        reason,
        delivery_id: null,
        messages: [],
        remaining_count: 0,
      });
    }
    if (reason === "peers_paused") {
      for (const ns of touchedNamespaces) this.emitPeersChanged(ns);
    }
  }

  private cancelReplyWaitersFor(
    predicate: (w: ReplyWaiter) => boolean,
    reason: string,
  ): void {
    for (const waiter of [...this.replyWaiters]) {
      if (!predicate(waiter)) continue;
      this.replyWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      waiter.resolve({ cancelled: reason });
    }
  }

  private unreadCountFor(tenantNs: string, sessionId: string, t: number): number {
    const queue = this.mailboxes.get(peerMapKey(tenantNs, sessionId));
    if (!queue) return 0;
    return queue.filter((m) => !m.acked && !m.expired && t < m.expiresAtMs).length;
  }

  private recordSeen(peer: InternalPeer, messageId: string): void {
    if (peer.seenMessageIdSet.has(messageId)) return;
    peer.seenMessageIds.push(messageId);
    peer.seenMessageIdSet.add(messageId);
    while (peer.seenMessageIds.length > SEEN_MESSAGE_ID_LIMIT) {
      const oldest = peer.seenMessageIds.shift();
      if (oldest) peer.seenMessageIdSet.delete(oldest);
    }
  }

  private projectPeer(
    peer: InternalPeer,
    t: number,
    options: { callerSessionId?: string; verbose?: boolean } = {},
  ): PeerRecordView {
    return {
      peer_id: peer.peerId,
      harness: peer.harness,
      repo: peer.repo,
      branch: peer.branch,
      device_label: peer.deviceLabel,
      delivery_mode: this.computeDeliveryMode(peer, t),
      run_state: peer.runState,
      ...(peer.focus ? { focus: peer.focus } : {}),
      unread_count: this.unreadCountFor(peer.tenantNs, peer.harnessSessionId, t),
      last_seen_at: new Date(peer.lastSeenMs).toISOString(),
      ...(options.callerSessionId !== undefined
        ? { is_self: peer.harnessSessionId === options.callerSessionId }
        : {}),
      ...(options.verbose
        ? { session_id: peer.harnessSessionId, device_id: this.localDeviceId }
        : {}),
    };
  }

  private findPeerById(tenantNs: string, peerId: string): InternalPeer | undefined {
    for (const peer of this.peers.values()) {
      if (peer.tenantNs === tenantNs && peer.peerId === peerId) return peer;
    }
    return undefined;
  }

  private enforceRetainedCap(tenantNs: string): void {
    const inNs = [...this.peers.values()].filter((p) => p.tenantNs === tenantNs);
    if (inNs.length <= MAX_PEERS_RETAINED) return;
    inNs.sort((a, b) => a.lastSeenMs - b.lastSeenMs);
    const excess = inNs.length - MAX_PEERS_RETAINED;
    for (let i = 0; i < excess; i += 1) {
      this.removePeerInternal(inNs[i], "capacity_evicted");
    }
  }

  // ── RPC Methods ─────────────────────────────────────────────────────

  registerPeer(params: Record<string, unknown>): Record<string, unknown> {
    this.touch();
    const t = this.now();
    this.decayAndGc(t);

    const tenantNs = strParam(params.tenant_ns, 128);
    const sessionId = strParam(params.harness_session_id, 256);
    const harness = strParam(params.harness, 64) || "generic";
    if (!tenantNs || !sessionId) {
      throw new PeerBrokerError(
        "invalid_params",
        "register_peer requires tenant_ns and harness_session_id.",
      );
    }

    const key = peerMapKey(tenantNs, sessionId);
    const existing = this.peers.get(key);
    const pid =
      typeof params.pid === "number" && Number.isInteger(params.pid) && params.pid > 1
        ? params.pid
        : existing?.pid;
    const runState: PeerRunState =
      params.run_state === "idle" ? "idle" : "active";
    const repo = strParam(params.repo, 128) || existing?.repo || "unknown";
    const branch =
      typeof params.branch === "string"
        ? strParam(params.branch, 128)
        : (existing?.branch ?? "");
    const deviceLabel =
      strParam(params.device_label, 64) || existing?.deviceLabel || this.defaultDeviceLabel;
    const checkoutRoot =
      typeof params.checkout_root === "string" && params.checkout_root.trim()
        ? canonicalPath(params.checkout_root.trim())
        : existing?.checkoutRoot;
    const focus =
      typeof params.focus === "string"
        ? strParam(params.focus, 160) || undefined
        : existing?.focus;

    if (existing) {
      const prevMode = this.computeDeliveryMode(existing, t);
      const changed =
        existing.harness !== harness ||
        existing.repo !== repo ||
        existing.branch !== branch ||
        existing.deviceLabel !== deviceLabel ||
        existing.runState !== runState ||
        existing.focus !== focus;
      existing.harness = harness;
      existing.repo = repo;
      existing.branch = branch;
      existing.deviceLabel = deviceLabel;
      existing.checkoutRoot = checkoutRoot;
      existing.pid = pid;
      existing.runState = runState;
      existing.lastSeenMs = t;
      if (runState === "active") existing.lastHookActivityMs = t;
      existing.focus = focus;
      const nextMode = this.computeDeliveryMode(existing, t);
      if (changed || nextMode !== prevMode) {
        this.emitPeersChanged(tenantNs);
      }
      return {
        peer_id: existing.peerId,
        device_id: this.localDeviceId,
        delivery_mode: nextMode,
        run_state: existing.runState,
      };
    }

    const existingOtherIds = new Set<string>();
    for (const p of this.peers.values()) {
      if (p.tenantNs === tenantNs) existingOtherIds.add(p.peerId);
    }
    const peerId = computePeerId(this.localDeviceId, sessionId, existingOtherIds);
    const created: InternalPeer = {
      tenantNs,
      harnessSessionId: sessionId,
      peerId,
      harness,
      repo,
      branch,
      deviceLabel,
      checkoutRoot,
      pid,
      runState,
      lastHookActivityMs: t,
      lastSeenMs: t,
      focus,
      autonomousSends: 0,
      stopContinuationsThisTurn: 0,
      livePushAttached: false,
      seenMessageIds: [],
      seenMessageIdSet: new Set(),
    };
    this.peers.set(key, created);
    this.enforceRetainedCap(tenantNs);
    this.emitPeersChanged(tenantNs);
    return {
      peer_id: created.peerId,
      device_id: this.localDeviceId,
      delivery_mode: this.computeDeliveryMode(created, t),
      run_state: created.runState,
    };
  }

  heartbeatPeer(params: Record<string, unknown>): Record<string, unknown> {
    this.touch();
    const t = this.now();
    this.decayAndGc(t);

    const tenantNs = strParam(params.tenant_ns, 128);
    const sessionId = strParam(params.harness_session_id, 256);
    if (!tenantNs || !sessionId) {
      throw new PeerBrokerError(
        "invalid_params",
        "heartbeat_peer requires tenant_ns and harness_session_id.",
      );
    }

    const key = peerMapKey(tenantNs, sessionId);
    let peer = this.peers.get(key);
    let registeredNow = false;
    if (!peer) {
      if (typeof params.harness === "string" || typeof params.repo === "string") {
        this.registerPeer(params);
        peer = this.peers.get(key);
        registeredNow = Boolean(peer);
      }
      if (!peer) {
        return { found: false };
      }
    }

    const prevMode = this.computeDeliveryMode(peer, t);
    const prevState = peer.runState;
    const prevRepo = peer.repo;
    const prevBranch = peer.branch;
    const prevFocus = peer.focus;

    peer.lastSeenMs = t;
    if (params.run_state === "active") {
      peer.runState = "active";
      peer.lastHookActivityMs = t;
    } else if (params.run_state === "idle") {
      peer.runState = "idle";
    }
    if (typeof params.repo === "string" && params.repo.trim()) {
      peer.repo = strParam(params.repo, 128);
    }
    if (typeof params.branch === "string") {
      peer.branch = strParam(params.branch, 128);
    }
    if (typeof params.focus === "string") {
      peer.focus = strParam(params.focus, 160) || undefined;
    }
    if (typeof params.pid === "number" && Number.isInteger(params.pid) && params.pid > 1) {
      peer.pid = params.pid;
    }
    if (typeof params.checkout_root === "string" && params.checkout_root.trim()) {
      peer.checkoutRoot = canonicalPath(params.checkout_root.trim());
    }

    const recentChannelPush =
      peer.lastChannelPushMs !== undefined && t - peer.lastChannelPushMs <= CHANNEL_WAKEUP_WINDOW_MS;
    if (params.reset_human_turn === true && !recentChannelPush) {
      peer.autonomousSends = 0;
      peer.stopContinuationsThisTurn = 0;
      // Reset all pair counters involving this session in this namespace.
      const prefix = `${tenantNs}\0`;
      for (const pk of [...this.pairSends.keys()]) {
        if (!pk.startsWith(prefix)) continue;
        const [, a, b] = pk.split("\0");
        if (a === sessionId || b === sessionId) {
          this.pairSends.delete(pk);
        }
      }
    }

    const nextMode = this.computeDeliveryMode(peer, t);
    if (
      !registeredNow &&
      (nextMode !== prevMode ||
        peer.runState !== prevState ||
        peer.repo !== prevRepo ||
        peer.branch !== prevBranch ||
        peer.focus !== prevFocus)
    ) {
      this.emitPeersChanged(tenantNs);
    }

    return {
      found: true,
      peer_id: peer.peerId,
      delivery_mode: nextMode,
      run_state: peer.runState,
      channel_wakeup: recentChannelPush,
    };
  }

  unregisterPeer(params: Record<string, unknown>): Record<string, unknown> {
    this.touch();
    const tenantNs = strParam(params.tenant_ns, 128);
    const sessionId = strParam(params.harness_session_id, 256);
    const peerId = strParam(params.peer_id, 64);

    let target: InternalPeer | undefined;
    if (tenantNs && sessionId) {
      target = this.peers.get(peerMapKey(tenantNs, sessionId));
    } else if (tenantNs && peerId) {
      target = this.findPeerById(tenantNs, peerId);
    }
    if (!target) return { removed: false };
    this.removePeerInternal(target, "unregistered");
    this.emitPeersChanged(target.tenantNs);
    return { removed: true, peer_id: target.peerId };
  }

  unregisterCheckout(params: Record<string, unknown>): Record<string, unknown> {
    this.touch();
    const rawRoot = typeof params.checkout_root === "string" ? params.checkout_root.trim() : "";
    const tenantNs = strParam(params.tenant_ns, 128) || undefined;
    if (!rawRoot) {
      throw new PeerBrokerError("invalid_params", "unregister_checkout requires checkout_root.");
    }
    const targetRoot = canonicalPath(rawRoot);
    let removedCount = 0;
    const touchedNamespaces = new Set<string>();
    for (const peer of [...this.peers.values()]) {
      if (tenantNs && peer.tenantNs !== tenantNs) continue;
      if (peer.checkoutRoot && pathWithin(targetRoot, peer.checkoutRoot)) {
        touchedNamespaces.add(peer.tenantNs);
        this.removePeerInternal(peer, "checkout_off");
        removedCount += 1;
      }
    }
    for (const ns of touchedNamespaces) {
      this.emitPeersChanged(ns);
    }
    return { removed_count: removedCount };
  }

  unregisterNamespace(params: Record<string, unknown>): Record<string, unknown> {
    this.touch();
    const all = params.all === true;
    const tenantNs = strParam(params.tenant_ns, 128);
    if (!all && !tenantNs) {
      throw new PeerBrokerError("invalid_params", "unregister_namespace requires tenant_ns or all: true.");
    }
    let removedCount = 0;
    const touchedNamespaces = new Set<string>();
    for (const peer of [...this.peers.values()]) {
      if (!all && peer.tenantNs !== tenantNs) continue;
      touchedNamespaces.add(peer.tenantNs);
      this.removePeerInternal(peer, "namespace_unregistered");
      removedCount += 1;
    }
    if (all) {
      this.mailboxes.clear();
      this.threads.clear();
      this.pairSends.clear();
    } else {
      for (const [key, thread] of this.threads) {
        if (thread.tenantNs === tenantNs) this.threads.delete(key);
      }
      const prefix = `${tenantNs}\0`;
      for (const key of [...this.pairSends.keys()]) {
        if (key.startsWith(prefix)) this.pairSends.delete(key);
      }
    }
    if (all) {
      this.emitPeersChanged(undefined);
    } else {
      for (const ns of touchedNamespaces) this.emitPeersChanged(ns);
    }
    return { removed_count: removedCount };
  }

  resolvePeerByPid(params: Record<string, unknown>): Record<string, unknown> {
    this.touch();
    const t = this.now();
    this.decayAndGc(t);
    const tenantNs = strParam(params.tenant_ns, 128);
    const pid = typeof params.pid === "number" && Number.isInteger(params.pid) ? params.pid : 0;
    const checkoutRoot =
      typeof params.checkout_root === "string" && params.checkout_root.trim()
        ? canonicalPath(params.checkout_root.trim())
        : undefined;
    if (!tenantNs || pid <= 1) {
      return { status: "none" };
    }
    const matches = [...this.peers.values()].filter((p) => {
      if (p.tenantNs !== tenantNs || p.pid !== pid) return false;
      if (checkoutRoot && p.checkoutRoot && !pathWithin(checkoutRoot, p.checkoutRoot) && !pathWithin(p.checkoutRoot, checkoutRoot)) {
        return false;
      }
      return true;
    });
    if (matches.length === 1) {
      return {
        status: "unique",
        harness_session_id: matches[0].harnessSessionId,
        peer_id: matches[0].peerId,
        harness: matches[0].harness,
      };
    }
    if (matches.length > 1) {
      return { status: "ambiguous", count: matches.length };
    }
    return { status: "none" };
  }

  /** Project live local peers in `tenantNs` for merged device presence publication (never includes `cwd`). */
  exportPresenceForTenant(tenantNs: string): LocalPeerPresenceExport[] {
    const t = this.now();
    const out: LocalPeerPresenceExport[] = [];
    for (const peer of this.peers.values()) {
      if (peer.tenantNs !== tenantNs) continue;
      if (peer.pid !== undefined && peer.pid > 1 && !this.pidAlive(peer.pid)) continue;
      const effectiveState: PeerRunState =
        peer.runState === "active" && t - peer.lastHookActivityMs < ACTIVE_TURN_DECAY_MS
          ? "active"
          : "idle";
      out.push({
        session_key: peer.harnessSessionId,
        harness: peer.harness,
        host_label: peer.deviceLabel,
        repo_id: peer.repo,
        branch: peer.branch,
        state: effectiveState,
        ...(peer.focus ? { current_step: peer.focus } : {}),
        peer_delivery_mode: this.computeDeliveryMode(peer, t),
        observed_at: Math.floor(peer.lastSeenMs / 1000),
      });
    }
    return out;
  }

  /** Number of live local peers registered in `tenantNs`. */
  livePeerCountForTenant(tenantNs: string): number {
    let count = 0;
    for (const peer of this.peers.values()) {
      if (peer.tenantNs !== tenantNs) continue;
      if (peer.pid !== undefined && peer.pid > 1 && !this.pidAlive(peer.pid)) continue;
      count += 1;
    }
    return count;
  }

  /** Timestamp of the most recent local peer activity in `tenantNs`, if any. */
  mostRecentPeerSeenMs(tenantNs: string): number | undefined {
    let latest: number | undefined;
    for (const peer of this.peers.values()) {
      if (peer.tenantNs !== tenantNs) continue;
      if (latest === undefined || peer.lastSeenMs > latest) latest = peer.lastSeenMs;
    }
    return latest;
  }

  /**
   * Enqueue an inbound cross-device `peer_message` delivered over Cloud SSE.
   * Enforces local mailbox caps, per-session dedup, and local unordered-pair
   * 6-hop limits independently of remote `autonomous_hops`.
   */
  receiveRemotePeerMessage(
    tenantNs: string,
    cmd: InboundCloudPeerCommand,
  ): { accepted: boolean; reason?: string } {
    this.touch();
    const t = this.now();
    this.decayAndGc(t);
    const pause = this.refreshPauseStateFromDisk();

    const target = this.peers.get(peerMapKey(tenantNs, cmd.session_id));
    if (!target) {
      return { accepted: false, reason: "peer_not_found" };
    }

    const p = cmd.payload;
    const fromDeviceId = typeof p.from_device_id === "string" ? p.from_device_id.trim() : "";
    const fromSessionId = typeof p.from_session_id === "string" ? p.from_session_id.trim() : "";
    const text = typeof p.text === "string" ? p.text : "";
    const rawThreadId = typeof p.thread_id === "string" ? p.thread_id.trim() : "";
    const rawMessageId = typeof p.message_id === "string" ? p.message_id.trim() : "";

    if (
      !fromDeviceId ||
      !fromSessionId ||
      !text.trim() ||
      text.length > MAX_MESSAGE_CHARS ||
      Buffer.byteLength(text, "utf8") > MAX_MESSAGE_UTF8_BYTES ||
      !isValidPeerTokenId(rawThreadId) ||
      !isValidPeerTokenId(rawMessageId)
    ) {
      return { accepted: false, reason: "invalid_payload" };
    }

    const targetMailboxKey = peerMapKey(tenantNs, target.harnessSessionId);
    const targetQueue = this.mailboxes.get(targetMailboxKey) ?? [];

    // Deduplicate against seen set and currently queued messages.
    if (
      target.seenMessageIdSet.has(rawMessageId) ||
      targetQueue.some((m) => m.messageId === rawMessageId)
    ) {
      return { accepted: true };
    }

    const unreadCount = targetQueue.filter((m) => !m.acked && !m.expired && t < m.expiresAtMs).length;
    if (unreadCount >= MAX_MAILBOX_PER_SESSION) {
      return { accepted: false, reason: "recipient_mailbox_full" };
    }

    const remoteKey = remoteParticipantKey(fromDeviceId, fromSessionId);
    const threadKey = `${tenantNs}\0${rawThreadId}`;
    const existingThread = this.threads.get(threadKey);
    if (existingThread) {
      const [p0, p1] = existingThread.participants;
      const samePair =
        (p0 === target.harnessSessionId && p1 === remoteKey) ||
        (p0 === remoteKey && p1 === target.harnessSessionId);
      if (!samePair) {
        // Never allow an inbound remote message to hijack an existing thread owned by another pair.
        return { accepted: false, reason: "thread_collision" };
      }
    }

    const pk = pairKey(tenantNs, target.harnessSessionId, remoteKey);
    const currentPairSends = this.pairSends.get(pk) ?? 0;
    if (currentPairSends >= MAX_AUTONOMOUS_HOPS) {
      return { accepted: false, reason: "hop_limit_reached" };
    }
    const nextPairSends = currentPairSends + 1;
    this.pairSends.set(pk, nextPairSends);

    const fromPeerId =
      typeof p.from_peer_id === "string" && isValidPeerTokenId(p.from_peer_id)
        ? p.from_peer_id
        : computePeerId(fromDeviceId, fromSessionId);
    const fromHarness = strParam(p.from_harness, 64) || "generic";
    const fromDeviceLabel = strParam(p.from_device_label, 64) || fromDeviceId;
    const fromRepo = strParam(p.from_repo, 128) || "unknown";
    const fromBranch = typeof p.from_branch === "string" ? strParam(p.from_branch, 128) : "";
    const replyExpected = p.reply_expected !== false;

    const remoteEndpoint: RemoteThreadEndpoint = {
      peerId: fromPeerId,
      deviceId: fromDeviceId,
      sessionId: fromSessionId,
      harness: fromHarness,
      repo: fromRepo,
      branch: fromBranch,
      deviceLabel: fromDeviceLabel,
      deliveryMode: existingThread?.remoteEndpoint?.deliveryMode ?? "turn_boundary",
    };

    const thread: InternalThread = existingThread ?? {
      threadId: rawThreadId,
      tenantNs,
      participants: [target.harnessSessionId, remoteKey],
      remoteEndpoint,
      lastActivityMs: t,
      expiresAtMs: t + MESSAGE_TTL_MS,
    };
    thread.remoteEndpoint = remoteEndpoint;
    thread.lastActivityMs = t;
    thread.expiresAtMs = t + MESSAGE_TTL_MS;
    if (this.threads.size < MAX_THREADS_PER_BROKER || existingThread) {
      this.threads.set(threadKey, thread);
    }

    const parsedCreated = Date.parse(cmd.created_at);
    const createdAtMs = Number.isFinite(parsedCreated) ? parsedCreated : t;
    const parsedExpires = Date.parse(cmd.expires_at);
    const expiresAtMs =
      Number.isFinite(parsedExpires) && parsedExpires > createdAtMs
        ? Math.min(parsedExpires, t + MESSAGE_TTL_MS)
        : t + MESSAGE_TTL_MS;

    const msg: InternalMessage = {
      messageId: rawMessageId,
      threadId: rawThreadId,
      tenantNs,
      fromSessionId: remoteKey,
      fromPeerId,
      fromHarness,
      fromDeviceLabel,
      fromRepo,
      fromBranch,
      toSessionId: target.harnessSessionId,
      toPeerId: target.peerId,
      text,
      replyExpected,
      hop: nextPairSends,
      createdAtMs,
      expiresAtMs,
      attempts: 0,
      acked: false,
      expired: false,
    };
    targetQueue.push(msg);
    this.mailboxes.set(targetMailboxKey, targetQueue);

    if (!pause.paused) {
      this.notifyReplyWaiters(msg);
      if (!msg.acked) {
        this.notifySubscribersFor(tenantNs, target.harnessSessionId, msg);
      }
    }

    return { accepted: true };
  }

  async listPeers(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.touch();
    const t = this.now();
    this.decayAndGc(t);
    const pause = this.refreshPauseStateFromDisk();

    const tenantNs = strParam(params.tenant_ns, 128);
    if (!tenantNs) {
      throw new PeerBrokerError("invalid_params", "list_peers requires tenant_ns.");
    }
    const callerSessionId = strParam(params.caller_session_id, 256) || undefined;
    const includeSelf = params.include_self === true;
    const repoFilter = strParam(params.repo, 128).toLowerCase() || undefined;
    const branchFilter = strParam(params.branch, 128).toLowerCase() || undefined;
    const harnessFilter = strParam(params.harness, 64).toLowerCase() || undefined;
    const verbose = params.verbose === true;

    const matchingLocal = [...this.peers.values()].filter((peer) => {
      if (peer.tenantNs !== tenantNs) return false;
      if (!includeSelf && callerSessionId && peer.harnessSessionId === callerSessionId) return false;
      if (repoFilter && !peer.repo.toLowerCase().includes(repoFilter)) return false;
      if (branchFilter && !peer.branch.toLowerCase().includes(branchFilter)) return false;
      if (harnessFilter && peer.harness.toLowerCase() !== harnessFilter) return false;
      return true;
    });

    const localPeerViews: PeerRecordView[] = matchingLocal.map((p) =>
      this.projectPeer(p, t, { callerSessionId, verbose }),
    );
    const seenIds = new Set(localPeerViews.map((p) => p.peer_id));

    let remoteStatus: RemotePeerStatus = "local_only";
    const remotePeerViews: PeerRecordView[] = [];
    if (this.remoteBridge) {
      const remote = await this.remoteBridge.fetchRemotePeers(tenantNs);
      remoteStatus = remote.remote_status;
      for (const rp of remote.peers) {
        if (seenIds.has(rp.peer_id)) continue;
        if (repoFilter && !rp.repo.toLowerCase().includes(repoFilter)) continue;
        if (branchFilter && !rp.branch.toLowerCase().includes(branchFilter)) continue;
        if (harnessFilter && rp.harness.toLowerCase() !== harnessFilter) continue;
        seenIds.add(rp.peer_id);
        remotePeerViews.push(remotePeerToView(rp, verbose));
      }
    }

    const combined = [...localPeerViews, ...remotePeerViews];
    combined.sort((a, b) => Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at));
    const totalCount = combined.length;
    const truncated = totalCount > MAX_PEERS_LISTED;
    const sliced = combined.slice(0, MAX_PEERS_LISTED);

    return {
      peers: sliced,
      paused: pause.paused,
      paused_at: pause.pausedAt,
      pause_cutoff_at: pause.pauseCutoffAt,
      remote_status: remoteStatus,
      truncated,
      total_count: totalCount,
    };
  }

  async sendPeerMessage(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    this.touch();
    const t = this.now();
    this.decayAndGc(t);
    const pause = this.refreshPauseStateFromDisk();

    if (pause.paused) {
      throw new PeerBrokerError(
        "peers_paused",
        "Peer messaging is paused on this machine. Run mindgraph-mcp peers resume.",
      );
    }

    const tenantNs = strParam(params.tenant_ns, 128);
    const fromSessionId = strParam(params.from_session_id, 256);
    if (!tenantNs || !fromSessionId) {
      throw new PeerBrokerError(
        "invalid_params",
        "send_peer_message requires tenant_ns and from_session_id.",
      );
    }

    if (typeof params.text !== "string" || params.text.trim().length === 0) {
      throw new PeerBrokerError("invalid_params", "Message text must be a non-empty string.");
    }
    const text = params.text;
    const utf8Bytes = Buffer.byteLength(text, "utf8");
    if (text.length > MAX_MESSAGE_CHARS || utf8Bytes > MAX_MESSAGE_UTF8_BYTES) {
      throw new PeerBrokerError(
        "message_too_long",
        `Message exceeds ${MAX_MESSAGE_CHARS.toLocaleString("en-US")} characters (${text.length}). Send a concise summary or code ref instead.`,
      );
    }

    const requestedThreadId =
      typeof params.thread_id === "string" && params.thread_id !== ""
        ? params.thread_id
        : undefined;
    if (requestedThreadId !== undefined && !isValidPeerTokenId(requestedThreadId)) {
      throw new PeerBrokerError(
        "invalid_id",
        `thread_id must match ${/^[a-z0-9][a-z0-9_-]{0,63}$/.source}.`,
      );
    }

    const replyToMessageId =
      typeof params.reply_to_message_id === "string" && params.reply_to_message_id !== ""
        ? params.reply_to_message_id
        : undefined;
    if (replyToMessageId !== undefined && !isValidPeerTokenId(replyToMessageId)) {
      throw new PeerBrokerError(
        "invalid_id",
        `reply_to_message_id must match ${/^[a-z0-9][a-z0-9_-]{0,63}$/.source}.`,
      );
    }

    const sender = this.peers.get(peerMapKey(tenantNs, fromSessionId));
    if (!sender) {
      throw new PeerBrokerError(
        "sender_not_registered",
        "Caller session is not registered with the peer broker.",
      );
    }
    sender.lastSeenMs = t;

    const toPeerId = typeof params.to_peer_id === "string" ? params.to_peer_id.trim() : "";
    let target: InternalPeer | undefined;
    let remoteTarget: RemoteThreadEndpoint | undefined;
    let threadId = requestedThreadId;

    const remoteRecordToEndpoint = (rp: RemotePeerRecord): RemoteThreadEndpoint => ({
      peerId: rp.peer_id,
      deviceId: rp.device_id,
      sessionId: rp.session_id,
      harness: rp.harness,
      repo: rp.repo,
      branch: rp.branch,
      deviceLabel: rp.device_label,
      deliveryMode: rp.delivery_mode,
    });

    if (toPeerId) {
      target = this.findPeerById(tenantNs, toPeerId);
      if (!target && this.remoteBridge) {
        const discovery = await this.remoteBridge.fetchRemotePeers(tenantNs);
        const remoteMatch = discovery.peers.find((r) => r.peer_id === toPeerId);
        if (remoteMatch) {
          remoteTarget = remoteRecordToEndpoint(remoteMatch);
        }
      }
      if (!target && !remoteTarget) {
        throw new PeerBrokerError(
          "peer_not_found",
          `Session ${toPeerId} is no longer active. Call mindgraph_peers with action="list" to see current sessions.`,
        );
      }
    } else if (threadId) {
      const existingThread = this.threads.get(`${tenantNs}\0${threadId}`);
      if (!existingThread) {
        throw new PeerBrokerError(
          "thread_not_found",
          `Thread ${threadId} is no longer active or does not exist.`,
        );
      }
      const otherSessionId =
        existingThread.participants[0] === fromSessionId
          ? existingThread.participants[1]
          : existingThread.participants[1] === fromSessionId
            ? existingThread.participants[0]
            : undefined;
      if (!otherSessionId) {
        throw new PeerBrokerError(
          "thread_not_found",
          `Caller is not a participant in thread ${threadId}.`,
        );
      }
      if (existingThread.remoteEndpoint) {
        remoteTarget = existingThread.remoteEndpoint;
        // Refresh delivery_mode from cached remote snapshot if available (zero extra network calls).
        if (this.remoteBridge) {
          const cached = await this.remoteBridge.fetchRemotePeers(tenantNs);
          const fresh = cached.peers.find(
            (r) =>
              r.device_id === remoteTarget!.deviceId && r.session_id === remoteTarget!.sessionId,
          );
          if (fresh) remoteTarget = remoteRecordToEndpoint(fresh);
        }
      } else {
        target = this.peers.get(peerMapKey(tenantNs, otherSessionId));
        if (!target) {
          throw new PeerBrokerError(
            "peer_not_found",
            `The counterparty on thread ${threadId} is no longer active. Call mindgraph_peers with action="list" to see current sessions.`,
          );
        }
      }
    } else {
      throw new PeerBrokerError(
        "invalid_params",
        "send_peer_message requires to_peer_id (or thread_id for replies).",
      );
    }

    if (remoteTarget) {
      return this.sendRemotePeerMessageInternal({
        tenantNs,
        sender,
        remoteTarget,
        requestedThreadId: threadId,
        text,
        replyExpected: params.reply_expected !== false,
        replyToMessageId,
        rawWait:
          typeof params.wait_seconds === "number" && Number.isFinite(params.wait_seconds)
            ? Math.max(0, Math.min(MAX_WAIT_SECONDS, params.wait_seconds))
            : 0,
        t,
        signal,
      });
    }

    if (!target) {
      throw new PeerBrokerError("peer_not_found", "Target peer not found.");
    }

    if (target.harnessSessionId === sender.harnessSessionId) {
      throw new PeerBrokerError("cannot_message_self", "Cannot send a peer message to your own session.");
    }

    // Check thread capacity if creating a new thread.
    if (!threadId) {
      threadId = `th-${crypto.randomBytes(4).toString("hex")}`;
    }
    const threadKey = `${tenantNs}\0${threadId}`;
    const existingThread = this.threads.get(threadKey);
    if (existingThread) {
      const [p0, p1] = existingThread.participants;
      const samePair =
        (p0 === sender.harnessSessionId && p1 === target.harnessSessionId) ||
        (p0 === target.harnessSessionId && p1 === sender.harnessSessionId);
      if (!samePair) {
        throw new PeerBrokerError(
          "thread_not_found",
          `Thread ${threadId} belongs to a different peer pair.`,
        );
      }
    }
    if (!existingThread && this.threads.size >= MAX_THREADS_PER_BROKER) {
      throw new PeerBrokerError(
        "thread_capacity_reached",
        `Broker reached maximum active threads (${MAX_THREADS_PER_BROKER}). Wait for older threads to expire.`,
      );
    }

    // Check atomic autonomous hop caps (session + unordered pair across all thread_ids).
    const pk = pairKey(tenantNs, sender.harnessSessionId, target.harnessSessionId);
    const currentPairSends = this.pairSends.get(pk) ?? 0;
    if (sender.autonomousSends >= MAX_AUTONOMOUS_HOPS || currentPairSends >= MAX_AUTONOMOUS_HOPS) {
      throw new PeerBrokerError(
        "hop_limit_reached",
        `Autonomous reply limit reached (${MAX_AUTONOMOUS_HOPS} without human input). Confirm with the user before sending more.`,
      );
    }

    // Check recipient mailbox cap before mutating hop counters.
    const targetMailboxKey = peerMapKey(tenantNs, target.harnessSessionId);
    const targetQueue = this.mailboxes.get(targetMailboxKey) ?? [];
    const unreadCount = targetQueue.filter((m) => !m.acked && !m.expired && t < m.expiresAtMs).length;
    if (unreadCount >= MAX_MAILBOX_PER_SESSION) {
      throw new PeerBrokerError(
        "recipient_mailbox_full",
        `Recipient ${target.peerId} mailbox is full (${MAX_MAILBOX_PER_SESSION} unread messages).`,
      );
    }

    // Acknowledge ONLY reply_to_message_id if supplied AND already delivered/leased to sender.
    if (replyToMessageId) {
      const senderQueue = this.mailboxes.get(peerMapKey(tenantNs, sender.harnessSessionId));
      if (senderQueue) {
        const match = senderQueue.find(
          (m) =>
            m.messageId === replyToMessageId &&
            !m.acked &&
            !m.expired &&
            m.attempts > 0,
        );
        if (match) {
          match.acked = true;
          match.leaseId = undefined;
          match.leaseUntilMs = undefined;
          this.recordSeen(sender, match.messageId);
        }
      }
    }

    // Commit hop increments atomically.
    const nextPairSends = currentPairSends + 1;
    sender.autonomousSends += 1;
    this.pairSends.set(pk, nextPairSends);

    // Upsert thread.
    const thread: InternalThread = existingThread ?? {
      threadId,
      tenantNs,
      participants: [sender.harnessSessionId, target.harnessSessionId],
      lastActivityMs: t,
      expiresAtMs: t + MESSAGE_TTL_MS,
    };
    thread.lastActivityMs = t;
    thread.expiresAtMs = t + MESSAGE_TTL_MS;
    this.threads.set(threadKey, thread);

    const replyExpected = params.reply_expected !== false;
    const messageId = `msg-${crypto.randomBytes(6).toString("hex")}`;
    const msg: InternalMessage = {
      messageId,
      threadId,
      tenantNs,
      fromSessionId: sender.harnessSessionId,
      fromPeerId: sender.peerId,
      fromHarness: sender.harness,
      fromDeviceLabel: sender.deviceLabel,
      fromRepo: sender.repo,
      fromBranch: sender.branch,
      toSessionId: target.harnessSessionId,
      toPeerId: target.peerId,
      text,
      replyExpected,
      hop: nextPairSends,
      createdAtMs: t,
      expiresAtMs: t + MESSAGE_TTL_MS,
      attempts: 0,
      acked: false,
      expired: false,
    };
    targetQueue.push(msg);
    this.mailboxes.set(targetMailboxKey, targetQueue);

    const targetDeliveryMode = this.computeDeliveryMode(target, t);

    // Wake any replyWaiter on this thread waiting for a message from `sender` to `target`.
    this.notifyReplyWaiters(msg);
    // Wake any active inbox subscriber on `target`.
    const wokeSubscriber = this.notifySubscribersFor(target.tenantNs, target.harnessSessionId, msg);

    const targetSummary = {
      peer_id: target.peerId,
      harness: target.harness,
      repo: target.repo,
      branch: target.branch,
      device_label: target.deviceLabel,
      delivery_mode: targetDeliveryMode,
    };

    const rawWait = typeof params.wait_seconds === "number" && Number.isFinite(params.wait_seconds)
      ? Math.max(0, Math.min(MAX_WAIT_SECONDS, params.wait_seconds))
      : 0;

    // I4: Idle fast-fail — skip wait_seconds when target is idle_queued.
    if (targetDeliveryMode === "idle_queued") {
      return {
        message_id: messageId,
        thread_id: threadId,
        to_peer_id: target.peerId,
        target: targetSummary,
        status: "queued_idle",
        hop: nextPairSends,
      };
    }

    const immediateStatus =
      wokeSubscriber || targetDeliveryMode === "live_push" || targetDeliveryMode === "listening"
        ? "pushed"
        : "queued_turn_boundary";

    if (rawWait <= 0) {
      return {
        message_id: messageId,
        thread_id: threadId,
        to_peer_id: target.peerId,
        target: targetSummary,
        status: immediateStatus,
        hop: nextPairSends,
      };
    }

    // Wait up to rawWait seconds for a reply on threadId from target.
    const waited = await this.waitForReply(
      tenantNs,
      threadId,
      sender.harnessSessionId,
      target.harnessSessionId,
      Math.round(rawWait * 1_000),
      signal,
    );
    if (waited && "message" in waited) {
      return {
        message_id: messageId,
        thread_id: threadId,
        to_peer_id: target.peerId,
        target: targetSummary,
        status: "replied",
        hop: nextPairSends,
        reply: this.toEnvelope(waited.message),
      };
    }

    return {
      message_id: messageId,
      thread_id: threadId,
      to_peer_id: target.peerId,
      target: targetSummary,
      status: immediateStatus,
      hop: nextPairSends,
      ...(waited && "cancelled" in waited ? { cancelled_reason: waited.cancelled } : {}),
    };
  }

  private async sendRemotePeerMessageInternal(args: {
    tenantNs: string;
    sender: InternalPeer;
    remoteTarget: RemoteThreadEndpoint;
    requestedThreadId?: string;
    text: string;
    replyExpected: boolean;
    replyToMessageId?: string;
    rawWait: number;
    t: number;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    const {
      tenantNs,
      sender,
      remoteTarget,
      text,
      replyExpected,
      replyToMessageId,
      rawWait,
      t,
      signal,
    } = args;

    if (!this.remoteBridge) {
      throw new PeerBrokerError(
        "device_signin_required",
        "Cross-device peer messaging requires a desktop or CLI sign-in.",
      );
    }

    const remoteParticipantId = remoteParticipantKey(remoteTarget.deviceId, remoteTarget.sessionId);
    const threadId = args.requestedThreadId ?? `th-${crypto.randomBytes(4).toString("hex")}`;
    const threadKey = `${tenantNs}\0${threadId}`;
    const existingThread = this.threads.get(threadKey);
    if (existingThread) {
      const [p0, p1] = existingThread.participants;
      const samePair =
        (p0 === sender.harnessSessionId && p1 === remoteParticipantId) ||
        (p0 === remoteParticipantId && p1 === sender.harnessSessionId);
      if (!samePair) {
        throw new PeerBrokerError(
          "thread_not_found",
          `Thread ${threadId} belongs to a different peer pair.`,
        );
      }
    }
    if (!existingThread && this.threads.size >= MAX_THREADS_PER_BROKER) {
      throw new PeerBrokerError(
        "thread_capacity_reached",
        `Broker reached maximum active threads (${MAX_THREADS_PER_BROKER}). Wait for older threads to expire.`,
      );
    }

    // Check atomic local autonomous hop caps independently.
    const pk = pairKey(tenantNs, sender.harnessSessionId, remoteParticipantId);
    const currentPairSends = this.pairSends.get(pk) ?? 0;
    if (sender.autonomousSends >= MAX_AUTONOMOUS_HOPS || currentPairSends >= MAX_AUTONOMOUS_HOPS) {
      throw new PeerBrokerError(
        "hop_limit_reached",
        `Autonomous reply limit reached (${MAX_AUTONOMOUS_HOPS} without human input). Confirm with the user before sending more.`,
      );
    }

    const messageId = `msg-${crypto.randomBytes(6).toString("hex")}`;
    const nextPairSends = currentPairSends + 1;
    // Reserve hop increment before async Cloud call; roll back if Cloud rejects.
    sender.autonomousSends += 1;
    this.pairSends.set(pk, nextPairSends);

    try {
      await this.remoteBridge.sendRemotePeerMessage({
        tenantNs,
        targetDeviceId: remoteTarget.deviceId,
        targetSessionId: remoteTarget.sessionId,
        fromDeviceId: this.localDeviceId,
        fromSessionId: sender.harnessSessionId,
        messageId,
        threadId,
        text,
        replyExpected,
        replyToMessageId,
        autonomousHops: nextPairSends,
        idempotencyKey: `peer-${messageId}`,
        expiresInSeconds: Math.floor(MESSAGE_TTL_MS / 1_000),
      });
    } catch (err) {
      sender.autonomousSends = Math.max(0, sender.autonomousSends - 1);
      if (currentPairSends === 0) this.pairSends.delete(pk);
      else this.pairSends.set(pk, currentPairSends);
      if (err instanceof RemotePeerError) {
        throw new PeerBrokerError(err.code, err.message);
      }
      throw new PeerBrokerError(
        "cloud_unreachable",
        err instanceof Error ? err.message : "Failed to send cross-device peer message.",
      );
    }

    // Acknowledge reply_to_message_id only after Cloud accepted the reply.
    if (replyToMessageId) {
      const senderQueue = this.mailboxes.get(peerMapKey(tenantNs, sender.harnessSessionId));
      if (senderQueue) {
        const match = senderQueue.find(
          (m) =>
            m.messageId === replyToMessageId &&
            !m.acked &&
            !m.expired &&
            m.attempts > 0,
        );
        if (match) {
          match.acked = true;
          match.leaseId = undefined;
          match.leaseUntilMs = undefined;
          this.recordSeen(sender, match.messageId);
        }
      }
    }

    const thread: InternalThread = existingThread ?? {
      threadId,
      tenantNs,
      participants: [sender.harnessSessionId, remoteParticipantId],
      remoteEndpoint: remoteTarget,
      lastActivityMs: t,
      expiresAtMs: t + MESSAGE_TTL_MS,
    };
    thread.remoteEndpoint = remoteTarget;
    thread.lastActivityMs = t;
    thread.expiresAtMs = t + MESSAGE_TTL_MS;
    this.threads.set(threadKey, thread);

    const targetSummary = {
      peer_id: remoteTarget.peerId,
      harness: remoteTarget.harness,
      repo: remoteTarget.repo,
      branch: remoteTarget.branch,
      device_label: remoteTarget.deviceLabel,
      delivery_mode: remoteTarget.deliveryMode,
    };

    // I4: Idle fast-fail — skip wait_seconds when cached remote peer is idle_queued.
    if (remoteTarget.deliveryMode === "idle_queued") {
      return {
        message_id: messageId,
        thread_id: threadId,
        to_peer_id: remoteTarget.peerId,
        target: targetSummary,
        status: "queued_idle",
        hop: nextPairSends,
      };
    }

    const immediateStatus =
      remoteTarget.deliveryMode === "live_push" || remoteTarget.deliveryMode === "listening"
        ? "pushed"
        : "queued_turn_boundary";

    if (rawWait <= 0) {
      return {
        message_id: messageId,
        thread_id: threadId,
        to_peer_id: remoteTarget.peerId,
        target: targetSummary,
        status: immediateStatus,
        hop: nextPairSends,
      };
    }

    // Wait up to rawWait seconds for a remote reply arriving over Cloud SSE.
    const waited = await this.waitForReply(
      tenantNs,
      threadId,
      sender.harnessSessionId,
      remoteParticipantId,
      Math.round(rawWait * 1_000),
      signal,
    );
    if (waited && "message" in waited) {
      return {
        message_id: messageId,
        thread_id: threadId,
        to_peer_id: remoteTarget.peerId,
        target: targetSummary,
        status: "replied",
        hop: nextPairSends,
        reply: this.toEnvelope(waited.message),
      };
    }

    return {
      message_id: messageId,
      thread_id: threadId,
      to_peer_id: remoteTarget.peerId,
      target: targetSummary,
      status: immediateStatus,
      hop: nextPairSends,
      ...(waited && "cancelled" in waited ? { cancelled_reason: waited.cancelled } : {}),
    };
  }

  private waitForReply(
    tenantNs: string,
    threadId: string,
    waitingSessionId: string,
    targetSessionId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ message: InternalMessage } | { cancelled: string } | undefined> {
    if (signal?.aborted) return Promise.resolve({ cancelled: "aborted" });
    return new Promise((resolve) => {
      const waiter: ReplyWaiter = {
        id: crypto.randomUUID(),
        tenantNs,
        threadId,
        waitingSessionId,
        targetSessionId,
        resolve,
        timer: setTimeout(() => {
          this.replyWaiters.delete(waiter);
          waiter.cleanupAbort?.();
          resolve(undefined);
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      if (signal) {
        const onAbort = () => {
          this.replyWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          resolve({ cancelled: "aborted" });
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }
      this.replyWaiters.add(waiter);
    });
  }

  private notifyReplyWaiters(msg: InternalMessage): void {
    for (const waiter of [...this.replyWaiters]) {
      if (
        waiter.tenantNs === msg.tenantNs &&
        waiter.threadId === msg.threadId &&
        waiter.waitingSessionId === msg.toSessionId &&
        waiter.targetSessionId === msg.fromSessionId
      ) {
        this.replyWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.cleanupAbort?.();
        // Synchronously mark the reply delivered/acked so a concurrent inbox subscriber does not double-deliver it.
        msg.attempts += 1;
        msg.acked = true;
        msg.leaseId = undefined;
        msg.leaseUntilMs = undefined;
        const recipient = this.peers.get(peerMapKey(msg.tenantNs, msg.toSessionId));
        if (recipient) this.recordSeen(recipient, msg.messageId);
        waiter.resolve({ message: msg });
        return;
      }
    }
  }

  private notifySubscribersFor(
    tenantNs: string,
    sessionId: string,
    msg: InternalMessage,
  ): boolean {
    let woke = false;
    for (const sub of [...this.subscribers]) {
      if (sub.tenantNs !== tenantNs || sub.sessionId !== sessionId) continue;
      if (sub.threadId && sub.threadId !== msg.threadId) continue;
      this.subscribers.delete(sub);
      clearTimeout(sub.timer);
      sub.cleanupAbort?.();
      if (sub.mode === "channel") {
        const peer = this.peers.get(peerMapKey(tenantNs, sessionId));
        if (peer) {
          const nowMs = this.now();
          peer.livePushGraceUntilMs = nowMs + CHANNEL_RECYCLE_GRACE_MS;
          peer.lastChannelPushMs = nowMs;
        }
      } else {
        this.emitPeersChanged(tenantNs);
      }
      const leased = this.leasePeerInbox({
        tenant_ns: tenantNs,
        harness_session_id: sessionId,
        ...(sub.threadId ? { thread_id: sub.threadId } : {}),
      });
      sub.resolve({
        timed_out: false,
        delivery_id: (leased.delivery_id as string | null) ?? null,
        messages: (leased.messages as PeerMessageEnvelope[]) ?? [],
        remaining_count: Number(leased.remaining_count ?? 0),
      });
      woke = true;
      break;
    }
    return woke;
  }

  leasePeerInbox(params: Record<string, unknown>): Record<string, unknown> {
    this.touch();
    const t = this.now();
    this.decayAndGc(t);
    const pause = this.refreshPauseStateFromDisk();

    const tenantNs = strParam(params.tenant_ns, 128);
    const sessionId = strParam(params.harness_session_id, 256);
    if (!tenantNs || !sessionId) {
      throw new PeerBrokerError(
        "invalid_params",
        "lease_peer_inbox requires tenant_ns and harness_session_id.",
      );
    }

    if (pause.paused) {
      return {
        delivery_id: null,
        messages: [],
        remaining_count: 0,
        paused: true,
      };
    }

    const peer = this.peers.get(peerMapKey(tenantNs, sessionId));
    if (peer) peer.lastSeenMs = t;

    const forStopHook = params.for_stop_hook === true;
    if (forStopHook && peer && peer.stopContinuationsThisTurn >= 1) {
      return {
        delivery_id: null,
        messages: [],
        remaining_count: 0,
        paused: false,
      };
    }

    const leaseMs =
      typeof params.lease_ms === "number" && Number.isFinite(params.lease_ms) && params.lease_ms > 0
        ? Math.min(60_000, Math.max(500, Math.round(params.lease_ms)))
        : DEFAULT_LEASE_MS;
    const maxMessages =
      typeof params.max_messages === "number" && Number.isFinite(params.max_messages) && params.max_messages > 0
        ? Math.min(MAX_MAILBOX_PER_SESSION, Math.floor(params.max_messages))
        : 20;
    const maxChars =
      typeof params.max_chars === "number" && Number.isFinite(params.max_chars) && params.max_chars > 0
        ? Math.floor(params.max_chars)
        : undefined;
    const replyExpectedOnly = params.reply_expected_only === true;
    const peekOnly = params.mark_read === false;
    const threadFilter =
      typeof params.thread_id === "string" && params.thread_id.trim()
        ? params.thread_id.trim()
        : undefined;

    const queue = this.mailboxes.get(peerMapKey(tenantNs, sessionId)) ?? [];
    const eligible: InternalMessage[] = [];
    for (const msg of queue) {
      if (msg.acked || msg.expired || t >= msg.expiresAtMs) continue;
      // Suppress redelivery of already-seen message_ids for this session.
      if (peer?.seenMessageIdSet.has(msg.messageId)) {
        msg.acked = true;
        continue;
      }
      // Skip messages currently held by another active visibility lease.
      if (!peekOnly && msg.leaseUntilMs !== undefined && t < msg.leaseUntilMs) continue;
      if (threadFilter && msg.threadId !== threadFilter) continue;
      if (replyExpectedOnly) {
        if (!msg.replyExpected) continue;
        // Never hold Stop on hop-capped exchanges.
        if (peer) {
          const pk = pairKey(tenantNs, peer.harnessSessionId, msg.fromSessionId);
          const pairCount = this.pairSends.get(pk) ?? 0;
          if (peer.autonomousSends >= MAX_AUTONOMOUS_HOPS || pairCount >= MAX_AUTONOMOUS_HOPS) {
            continue;
          }
        }
      }
      eligible.push(msg);
    }

    const selected: InternalMessage[] = [];
    const envelopes: PeerMessageEnvelope[] = [];
    let usedChars = 0;

    for (const msg of eligible) {
      if (selected.length >= maxMessages) break;
      const env = this.toEnvelope(msg);
      if (maxChars !== undefined) {
        const renderedLen = formatPeerMessageBlock(env).length;
        const sep = selected.length > 0 ? 2 : 0;
        if (usedChars + sep + renderedLen > maxChars) {
          // Never truncate a message; leave overflow unread & unacked.
          break;
        }
        usedChars += sep + renderedLen;
      }
      selected.push(msg);
      envelopes.push(env);
    }

    if (selected.length === 0) {
      const remaining = queue.filter((m) => !m.acked && !m.expired && t < m.expiresAtMs).length;
      return {
        delivery_id: null,
        messages: [],
        remaining_count: remaining,
        paused: false,
      };
    }

    let deliveryId: string | null = null;
    if (!peekOnly) {
      deliveryId = `dlv-${crypto.randomBytes(6).toString("hex")}`;
      for (const msg of selected) {
        msg.attempts += 1;
        msg.leaseId = deliveryId;
        msg.leaseUntilMs = t + leaseMs;
      }
      if (forStopHook && peer) {
        peer.stopContinuationsThisTurn += 1;
      }
    }

    const selectedSet = new Set(selected.map((m) => m.messageId));
    const remainingCount = queue.filter(
      (m) => !m.acked && !m.expired && t < m.expiresAtMs && !selectedSet.has(m.messageId),
    ).length;

    return {
      delivery_id: deliveryId,
      messages: envelopes,
      remaining_count: remainingCount,
      paused: false,
    };
  }

  ackPeerMessage(params: Record<string, unknown>): Record<string, unknown> {
    this.touch();
    const t = this.now();
    this.decayAndGc(t);

    const tenantNs = strParam(params.tenant_ns, 128);
    const sessionId = strParam(params.harness_session_id, 256);
    const deliveryId = typeof params.delivery_id === "string" ? params.delivery_id : undefined;
    const rawIds = Array.isArray(params.message_ids) ? params.message_ids : [];
    if (!tenantNs || !sessionId) {
      throw new PeerBrokerError(
        "invalid_params",
        "ack_peer_message requires tenant_ns and harness_session_id.",
      );
    }

    const wanted = new Set(rawIds.filter((id): id is string => typeof id === "string" && id.length > 0));
    const key = peerMapKey(tenantNs, sessionId);
    const queue = this.mailboxes.get(key);
    const peer = this.peers.get(key);
    const ackedIds: string[] = [];

    if (queue && wanted.size > 0) {
      for (const msg of queue) {
        if (!wanted.has(msg.messageId)) continue;
        if (deliveryId && msg.leaseId && msg.leaseId !== deliveryId) continue;
        msg.acked = true;
        msg.leaseId = undefined;
        msg.leaseUntilMs = undefined;
        ackedIds.push(msg.messageId);
        if (peer) this.recordSeen(peer, msg.messageId);
      }
      const remaining = queue.filter((m) => !m.acked && !m.expired);
      if (remaining.length === 0) this.mailboxes.delete(key);
      else this.mailboxes.set(key, remaining);
    }

    return {
      acked_count: ackedIds.length,
      acked_ids: ackedIds,
    };
  }

  async subscribePeerInbox(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<SubscribeResult> {
    this.touch();
    const t = this.now();
    this.decayAndGc(t);
    const pause = this.refreshPauseStateFromDisk();

    if (pause.paused) {
      throw new PeerBrokerError(
        "peers_paused",
        "Peer messaging is paused on this machine. Run mindgraph-mcp peers resume.",
      );
    }

    const tenantNs = strParam(params.tenant_ns, 128);
    const sessionId = strParam(params.harness_session_id, 256);
    if (!tenantNs || !sessionId) {
      throw new PeerBrokerError(
        "invalid_params",
        "subscribe_peer_inbox requires tenant_ns and harness_session_id.",
      );
    }

    const threadId =
      typeof params.thread_id === "string" && params.thread_id.trim()
        ? params.thread_id.trim()
        : undefined;
    if (threadId !== undefined && !isValidPeerTokenId(threadId)) {
      throw new PeerBrokerError("invalid_id", "Invalid thread_id.");
    }

    const mode: "wait" | "channel" = params.mode === "channel" ? "channel" : "wait";

    // Check if an eligible unread message is already waiting.
    const immediate = this.leasePeerInbox({
      tenant_ns: tenantNs,
      harness_session_id: sessionId,
      ...(threadId ? { thread_id: threadId } : {}),
    });
    const immediateMessages = immediate.messages as PeerMessageEnvelope[];
    if (immediateMessages.length > 0) {
      if (mode === "channel") {
        const peer = this.peers.get(peerMapKey(tenantNs, sessionId));
        if (peer) {
          const prevMode = this.computeDeliveryMode(peer, t);
          peer.livePushGraceUntilMs = t + CHANNEL_RECYCLE_GRACE_MS;
          peer.lastChannelPushMs = t;
          if (prevMode !== "live_push") this.emitPeersChanged(tenantNs);
        }
      }
      return {
        timed_out: false,
        delivery_id: (immediate.delivery_id as string | null) ?? null,
        messages: immediateMessages,
        remaining_count: Number(immediate.remaining_count ?? 0),
      };
    }

    const rawTimeoutMs =
      typeof params.timeout_ms === "number" && Number.isFinite(params.timeout_ms)
        ? Math.round(params.timeout_ms)
        : 30_000;
    const timeoutMs = Math.max(100, Math.min(3_600_000, rawTimeoutMs));

    if (signal?.aborted) {
      return {
        timed_out: false,
        cancelled: true,
        reason: "aborted",
        delivery_id: null,
        messages: [],
        remaining_count: 0,
      };
    }

    return new Promise<SubscribeResult>((resolve) => {
      const sub: InboxSubscriber = {
        id: crypto.randomUUID(),
        tenantNs,
        sessionId,
        threadId,
        mode,
        resolve,
        timer: setTimeout(() => {
          this.subscribers.delete(sub);
          sub.cleanupAbort?.();
          if (mode === "channel") {
            const peer = this.peers.get(peerMapKey(tenantNs, sessionId));
            if (peer) peer.livePushGraceUntilMs = this.now() + CHANNEL_RECYCLE_GRACE_MS;
          } else {
            this.emitPeersChanged(tenantNs);
          }
          resolve({
            timed_out: true,
            delivery_id: null,
            messages: [],
            remaining_count: 0,
          });
        }, timeoutMs),
      };
      sub.timer.unref?.();
      if (signal) {
        const onAbort = () => {
          this.subscribers.delete(sub);
          clearTimeout(sub.timer);
          if (mode === "channel") {
            const peer = this.peers.get(peerMapKey(tenantNs, sessionId));
            if (peer) peer.livePushGraceUntilMs = undefined;
          }
          this.emitPeersChanged(tenantNs);
          resolve({
            timed_out: false,
            cancelled: true,
            reason: "aborted",
            delivery_id: null,
            messages: [],
            remaining_count: 0,
          });
        };
        signal.addEventListener("abort", onAbort, { once: true });
        sub.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }
      this.subscribers.add(sub);
      this.emitPeersChanged(tenantNs);
    });
  }

  setPeersPaused(params: Record<string, unknown>): Record<string, unknown> {
    this.touch();
    const t = this.now();
    this.decayAndGc(t);
    const paused = params.paused === true;
    const nowIso = new Date(t).toISOString();

    if (paused) {
      this.pauseState = {
        paused: true,
        pausedAt: nowIso,
        pauseCutoffAt: nowIso,
      };
      savePeersPauseState(this.pauseState, this.env);
      // Close all active listeners & blocked sends, while HOLDING queued messages to TTL.
      this.cancelSubscribersFor(() => true, "peers_paused");
      this.cancelReplyWaitersFor(() => true, "peers_paused");
    } else {
      const prior = this.refreshPauseStateFromDisk();
      this.pauseState = {
        paused: false,
        pausedAt: null,
        pauseCutoffAt: prior.pauseCutoffAt,
      };
      savePeersPauseState(this.pauseState, this.env);
      // Human-terminal resume resets autonomous hop limits across sessions.
      for (const peer of this.peers.values()) {
        peer.autonomousSends = 0;
        peer.stopContinuationsThisTurn = 0;
      }
      this.pairSends.clear();
    }

    return {
      paused: this.pauseState.paused,
      paused_at: this.pauseState.pausedAt,
      pause_cutoff_at: this.pauseState.pauseCutoffAt,
      queued_count: this.totalQueuedMessages(t),
    };
  }

  getPeersStatus(params: Record<string, unknown> = {}): Record<string, unknown> {
    this.touch();
    const t = this.now();
    this.decayAndGc(t);
    const pause = this.refreshPauseStateFromDisk();
    const tenantNs = strParam(params.tenant_ns, 128) || undefined;
    const verbose = params.verbose === true;

    const matchingPeers = [...this.peers.values()]
      .filter((p) => !tenantNs || p.tenantNs === tenantNs)
      .sort((a, b) => b.lastSeenMs - a.lastSeenMs);

    const matchingThreads = [...this.threads.values()]
      .filter((th) => !tenantNs || th.tenantNs === tenantNs)
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs);

    let queuedCount = 0;
    for (const [key, queue] of this.mailboxes) {
      if (tenantNs && !key.startsWith(`${tenantNs}\0`)) continue;
      queuedCount += queue.filter((m) => !m.acked && !m.expired && t < m.expiresAtMs).length;
    }

    let maxHopsUsed = 0;
    for (const [pk, count] of this.pairSends) {
      if (tenantNs && !pk.startsWith(`${tenantNs}\0`)) continue;
      if (count > maxHopsUsed) maxHopsUsed = count;
    }

    return {
      paused: pause.paused,
      paused_at: pause.pausedAt,
      pause_cutoff_at: pause.pauseCutoffAt,
      peers: matchingPeers.slice(0, MAX_PEERS_LISTED).map((p) => this.projectPeer(p, t, { verbose })),
      total_peers: matchingPeers.length,
      truncated: matchingPeers.length > MAX_PEERS_LISTED,
      active_threads: matchingThreads.length,
      queued_messages: queuedCount,
      failed_deliveries: this.failedDeliveriesCount,
      expired_messages: this.expiredMessagesCount,
      max_hops_used: maxHopsUsed,
      ...(verbose
        ? {
            threads: matchingThreads.slice(0, 32).map((th) => ({
              thread_id: th.threadId,
              last_activity_at: new Date(th.lastActivityMs).toISOString(),
              expires_at: new Date(th.expiresAtMs).toISOString(),
            })),
          }
        : {}),
    };
  }

  private totalQueuedMessages(t: number): number {
    let count = 0;
    for (const queue of this.mailboxes.values()) {
      count += queue.filter((m) => !m.acked && !m.expired && t < m.expiresAtMs).length;
    }
    return count;
  }

  /** True when the ephemeral daemon has 0 live peers, 0 open subscriptions, 0 reply waiters, and 0 unexpired unread messages, and has been idle for `idleMs`. */
  isIdleFor(idleMs: number): boolean {
    const t = this.now();
    this.decayAndGc(t);
    if (this.peers.size > 0) return false;
    if (this.subscribers.size > 0 || this.replyWaiters.size > 0) return false;
    if (this.totalQueuedMessages(t) > 0) return false;
    return t - this.lastActivityMs >= idleMs;
  }

  /** Clean up all active timers on daemon shutdown. */
  shutdown(): void {
    this.cancelSubscribersFor(() => true, "daemon_stopping");
    this.cancelReplyWaitersFor(() => true, "daemon_stopping");
  }
}
