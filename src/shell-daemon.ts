import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  DesktopCredentialError,
  DesktopSignInRequiredError,
  SIGN_IN_AGAIN_TEXT,
  desktopConnectionStatus,
  desktopSignIn,
  desktopSignInKey,
  deviceAuthUnreadable,
  desktopSignInRequired,
  getValidDesktopToken,
  loadDeviceAuth,
  sameSignIn,
  type DesktopConnectionStatus,
} from "./device-auth.js";
import { assertEvalBaseUrl, evalMode } from "./eval-guard.js";
import { loadOrCreateDeviceIdentity } from "./device-identity.js";
import { mindgraphRuntimeDir, stableAgentId } from "./hook-env.js";
import {
  PeerBroker,
  PeerBrokerError,
  acquirePeerBrokerLock,
  peerBrokerLockPath,
  releasePeerBrokerLock,
} from "./peer-broker.js";
import { computeTenantNamespace, type PeerDeliveryMode } from "./peer-format.js";
import {
  createPeerRemoteClient,
  parsePeerDeliveryMode,
  type PeerRemoteClient,
} from "./peer-remote.js";
import { clearRuntimeConsentCache, forgetRecognitionsAt, resolveRuntimeConsent } from "./checkout-recognition.js";
import { loadRecognitionEntries } from "./recognition-store.js";
import {
  SHELL_CADENCES,
  WIDGET_KINDS,
  blockerEpisodeKey,
  clearShellRuntimeState,
  dismissBlockerAlert,
  evaluateBlockerInterruptions,
  loadShellCadence,
  loadShellRuntimeState,
  loadWidgetPreferences,
  saveShellRuntimeState,
  saveWidgetPreferences,
  type BarState,
  type BlockerAlert,
  type BlockerSummary,
  type ShellCadence,
  type ShellRuntimeState,
  type WidgetKind,
  type WidgetPreferences,
} from "./shell-widgets.js";

/**
 * Omarchy Shell Plugin — User-level Unix domain socket daemon.
 *
 * Holds a single device-authorized summary feed per desktop user and serves
 * all six shell widgets over an owner-only Unix domain socket (mode 0600).
 * Never binds any TCP port (including 18790).
 */

const SOCKET_FILENAME = "shell.sock";
const MAX_RPC_LINE_BYTES = 1024 * 1024;

export interface ObjectiveSummary {
  objective_id: string;
  title: string;
  latest_measure?: string;
  measured_at?: string;
  detail_url: string;
}

// The widget types below use the field names of Cloud's
// `GET /v1/work-dashboard/widgets` snapshot. Links (`href`, `thread_url`,
// `destination_url`) are dashboard-relative.

export interface DecisionSummary {
  decision_id: string;
  story_uid: string;
  title: string;
  requested_by: string;
  href: string;
}

export interface UpdateSummary {
  event_id: string;
  story_uid: string;
  title: string;
  summary: string;
  href?: string | null;
}

export interface TaskSummary {
  task_uid: string;
  title: string;
  objective_id?: string | null;
  lane_id?: string | null;
  status?: string;
  repo_id?: string | null;
  branch_or_pr?: string | null;
  claimed_by_session_id?: string | null;
  claimed_by_executor?: "cloud_agent" | "device_session" | null;
  worker_or_checkout?: string;
  next_step?: string;
  destination_url?: string;
  local_handoff?: boolean;
}

export interface LaneSummary {
  lane_id: string;
  objective_id?: string | null;
  objective_uids?: string[];
  name: string;
  state: "active" | "suspended";
  href?: string;
}

export interface LocalDeviceIdentity {
  device_id: string;
  display_name: string;
  platform: string;
}

export interface ShellSummarySnapshot {
  cursor?: string;
  syncedAt: string;
  memberId: string;
  objectives: ObjectiveSummary[];
  blockers: BlockerSummary[];
  decisions: DecisionSummary[];
  updates: UpdateSummary[];
  tasks: TaskSummary[];
  lanes: LaneSummary[];
}

/** Returns the work feed's widget snapshot body; `parseWidgetSnapshot` checks it. */
export type ShellFeedFetcher = () => Promise<unknown>;
/** What the route that accepted a presence push said about who can read it. */
export interface ShellPresenceAck {
  /** The answer's `presence_visibility`; null when it named none. */
  presenceVisibility: string | null;
  /** How long the answer says Cloud keeps the sessions without a renewal, when it says. */
  leaseMs?: number;
}
/** `askedOn` is the key (`desktopSignInKey`) of the sign-in Cloud was asked
 * on about presence: the push goes out on that sign-in, or is not sent. */
export type ShellPresencePusher = (
  sessions: SessionPresenceRecord[],
  askedOn?: string,
) => Promise<ShellPresenceAck | void>;
/** What Cloud answered when asked who can read session presence. */
export type PresenceVisibilityAnswer = "member" | "absent" | "other_value" | "unsupported";
export type BlockerNotifier = (alert: BlockerAlert) => void | Promise<void>;
export type QuietModeCheck = () => boolean | Promise<boolean>;

export interface ShellSummaryWidgets {
  objectives: ObjectiveSummary[];
  blockers: BlockerSummary[];
  decisions: DecisionSummary[];
  updates: UpdateSummary[];
  tasks: TaskSummary[];
  lanes: LaneSummary[];
}

export interface ActiveProjectSummary {
  name: string;
  repo_id?: string;
  space_uid?: string;
  harness?: string;
  reportedAt: string;
}

/**
 * `connected` and `signed_out` as before; with a stored sign-in the daemon
 * can also report `needs_sign_in` (the token endpoint refused it),
 * `limit_reached` (a monthly-quota answer paused background calls) or
 * `offline` (the last sync failed for a network reason, or syncs have failed
 * or not happened for three cadences).
 */
export type ShellConnectionState = BarState;

export type ShellSyncErrorKind =
  | "network"
  | "needs_sign_in"
  | "limit_reached"
  | "denied"
  | "server"
  | "http"
  | "other";

export interface ShellSyncStatus {
  /** When the daemon last asked for the work feed. */
  lastAttemptAt: string | null;
  /** Why that attempt failed; null after a success. */
  lastError: { kind: ShellSyncErrorKind; message: string; at: string } | null;
  /** The work-feed interval in force now, backoff included. */
  intervalMs: number;
  cadence: ShellCadence;
  /** Background calls are paused until then after a monthly-quota answer. */
  pausedUntil: string | null;
}

export type ShellPresenceHoldReason =
  | "checking"
  | "not_private"
  | "not_answered"
  | "contradicted"
  | "answer_unreadable"
  | "needs_sign_in"
  | "limit_reached"
  | "refused"
  | "retrying";

export interface ShellPresenceStatus {
  state: "published" | "held";
  /** Why presence is held; null while it is published. */
  reason: ShellPresenceHoldReason | null;
  /** When Cloud last said presence is visible to its member (ISO), else null. */
  confirmedAt: string | null;
  /** With `not_answered`: the HTTP status Cloud answered the question with. */
  httpStatus?: number;
}

export interface ShellSummaryResponse {
  connected: boolean;
  state: ShellConnectionState;
  authMode: DesktopConnectionStatus["authMode"];
  syncedAt: string | null;
  cursor: string | null;
  memberId: string | null;
  enabledWidgets: WidgetKind[];
  notifyBlockers: boolean;
  dismissedEpisodes: string[];
  /** The enabled widgets' items. */
  widgets: ShellSummaryWidgets;
  /** Items in the whole snapshot, whichever widgets are enabled (open blockers of this org). */
  counts: Record<WidgetKind, number>;
  /** `unsupported` when the connected server has no work feed (a self-hosted server). */
  feed: ShellFeedSupport;
  /** Present while connected. */
  sync?: ShellSyncStatus;
  /** Whether session presence goes to Cloud. Present while connected. */
  presence?: ShellPresenceStatus;
  /** Most recently reported active repository from a running coding-agent shim. */
  activeProject?: ActiveProjectSummary | null;
}

export type ShellFeedSupport = "unknown" | "available" | "unsupported";

export interface ShellPingResponse {
  connected: boolean;
  authMode: DesktopConnectionStatus["authMode"];
  syncedAt: string | null;
  cursor: string | null;
}

export interface ShellSyncResult {
  synced: boolean;
  connected: boolean;
  cursor: string | null;
  syncedAt: string | null;
  alertsDelivered: number;
  openBlockers: number;
  feed?: ShellFeedSupport;
  /** Why nothing was fetched: the sign-in needs renewing, or the monthly quota paused sync. */
  state?: ShellConnectionState;
}

export interface ShellDaemonState {
  running: boolean;
  socketPath: string;
  connected: boolean;
  authMode: DesktopConnectionStatus["authMode"];
  cursor?: string;
  syncedAt?: string;
  snapshot?: ShellSummarySnapshot;
  runtime: ShellRuntimeState;
  pollingActive: boolean;
}

export interface SessionPresenceBinding {
  objective_uid: string;
  lane_id: string;
  task_uid: string;
  binding_mode:
    | "cockpit_assigned"
    | "auto_hook"
    | "explicit_user"
    | "suggested"
    | "unassigned";
  binding_kind:
    | "ticket_claim"
    | "ticket_observing"
    | "theme_lane"
    | "local_task"
    | "board_story_readonly"
    | "objective_only"
    | "unassigned";
}

export interface SessionPresenceRecord {
  session_key: string;
  mindgraph_session_uid: string;
  binding: SessionPresenceBinding;
  harness: string;
  host_label: string;
  repo_id: string;
  branch: string;
  pr_url?: string;
  state: string;
  alignment: "on_track" | "drifted" | "blocked" | "ready_to_close" | "unassigned";
  drift_state?: "aligned" | "drifting" | "topic_shifted" | "unknown";
  drift_note: string;
  needs_attention: string;
  blocker: string;
  goal_inferred: string;
  current_step?: string;
  last_done: string;
  next_step: string;
  summary: string;
  details: string[];
  ctx_used: number | null;
  wk_left: number | null;
  digest: string;
  observed_at: number;
  peer_delivery_mode?: PeerDeliveryMode;
  capabilities?: { peer_delivery_mode?: PeerDeliveryMode };
}

export interface ShellPresenceResponse {
  connected: boolean;
  deviceId?: string;
  updatedAt: string | null;
  sessions: SessionPresenceRecord[];
}

export interface ShellPublishPresenceResult {
  accepted: number;
  deviceId?: string;
  updatedAt: string;
  cloudSynced: boolean;
  cloudError?: string;
}

export interface ShellWorkTargetsResponse {
  connected: boolean;
  deviceId?: string;
  syncedAt: string | null;
  objectives: ObjectiveSummary[];
  lanes: LaneSummary[];
  tasks: TaskSummary[];
  decisions: DecisionSummary[];
}

export interface ExecutionCommandRecord {
  command_id: string;
  org_id: string;
  member_id: string;
  device_id: string;
  session_id: string;
  command_type: "bind_target" | "steer" | "pause" | "resume" | "handoff_ticket" | string;
  payload: Record<string, unknown>;
  status: "pending" | "delivered" | "acknowledged" | "rejected" | "expired" | "failed" | string;
  idempotency_key: string;
  created_by: string;
  expires_at: string;
  receipt?: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

export interface ShellBindSessionParams {
  session_id: string;
  objective_uid?: string | null;
  lane_id?: string | null;
  ticket_uid?: string | null;
  binding_kind?: string;
  binding_source?: string;
  expected_binding_version: number;
  handoff?: boolean;
}

export interface ShellEnqueueCommandParams {
  session_id: string;
  command_type: "bind_target" | "steer" | "pause" | "resume" | "handoff_ticket";
  payload?: Record<string, unknown>;
  idempotency_key: string;
  expires_in_seconds?: number;
}

export interface ShellAckCommandParams {
  command_id: string;
  status: "delivered" | "acknowledged" | "rejected" | "failed";
  receipt?: Record<string, unknown>;
}

export interface ShellPromoteTicketParams {
  session_id: string;
  project_uid: string;
  title?: string;
  lane_id?: string;
}

export type ShellRpcMethod =
  | "ping"
  | "get_summary"
  | "report_active_project"
  | "get_preferences"
  | "set_preferences"
  | "dismiss_blocker"
  | "list_work_targets"
  | "publish_session_presence"
  | "get_session_presence"
  | "bind_session_target"
  | "enqueue_session_command"
  | "poll_device_commands"
  | "ack_device_command"
  | "promote_session_to_ticket"
  | "sync"
  | "disconnect";

export interface ShellRpcRequest {
  id: string | number;
  method: ShellRpcMethod | string;
  params?: Record<string, unknown>;
}

export interface ShellRpcSuccess<T = unknown> {
  id: string | number | null;
  ok: true;
  result: T;
}

export interface ShellRpcError {
  id: string | number | null;
  ok: false;
  error: {
    code: string;
    message: string;
  };
}

export type ShellRpcResponse<T = unknown> = ShellRpcSuccess<T> | ShellRpcError;

export interface ShellDaemonOptions {
  env?: NodeJS.ProcessEnv;
  socketPath?: string;
  fetchFeed?: ShellFeedFetcher;
  pushPresence?: ShellPresencePusher;
  bindSessionTarget?: (params: ShellBindSessionParams) => Promise<Record<string, unknown>>;
  enqueueSessionCommand?: (params: ShellEnqueueCommandParams) => Promise<Record<string, unknown>>;
  /** `available: false` when this Cloud offers no command queue to this credential. */
  pollDeviceCommands?: (includeRecent?: boolean) => Promise<{
    device_id: string;
    commands: ExecutionCommandRecord[];
    expired_count?: number;
    available?: boolean;
  }>;
  ackDeviceCommand?: (params: ShellAckCommandParams) => Promise<ExecutionCommandRecord>;
  promoteSessionTicket?: (params: ShellPromoteTicketParams) => Promise<Record<string, unknown>>;
  notify?: BlockerNotifier;
  quietMode?: QuietModeCheck;
  /** Ask `syncIfDue` on this interval; 0 (the default) leaves it to the caller. */
  pollIntervalMs?: number;
  getConnectionStatus?: () => DesktopConnectionStatus;
  /** The stored sign-in and its key (tests); `desktopSignIn` by default. */
  readSignIn?: () => { status: DesktopConnectionStatus; key: string | undefined };
  /** Clock for the cadence, backoff and pauses (tests). */
  now?: () => number;
  /** Clock that only moves forward, in milliseconds, for how long ago
   * presence was sent (tests). */
  monotonic?: () => number;
  /** Where sync problems are reported, one line per distinct problem (default: stderr, the journal). */
  log?: (line: string) => void;
  /** Renews the browser sign-in when it is due (tests); see `refreshTokenIfDue`. */
  refreshTokenAhead?: () => Promise<boolean>;
  /** Whether MindGraph Cloud keeps session presence visible to its member
   * only (tests). When given it is the whole answer: Cloud is not asked and
   * the answers to presence pushes are not checked. */
  presencePrivate?: () => boolean;
  /** Asks Cloud, on the sign-in with the key `askedOn`, who can read session
   * presence (tests); see `defaultReadPresenceVisibility`. */
  readPresenceVisibility?: (askedOn?: string) => Promise<PresenceVisibilityAnswer>;
  /** A signal that ends a read of who can read presence sooner than its ten
   * seconds (tests). The read ends on whichever comes first. */
  presenceReadSignal?: () => AbortSignal;
  /** Re-checks one recognised repository for the hooks (tests); see
   * `refreshRecognitionsIfDue`. */
  refreshRecognition?: (root: string) => Promise<void>;
  /** Ephemeral local peer broker mode: skips widget polling unless `get_summary`
   * is called, and exits cleanly with inode-fenced socket unlink after idle. */
  ephemeral?: boolean;
  /** Idle duration (ms) before an `--ephemeral` daemon exits (default 60_000). */
  ephemeralIdleMs?: number;
  /** Invoked when an `--ephemeral` daemon finishes its idle exit. */
  onEphemeralExit?: () => void;
  /** Injectable PID liveness probe for peer GC (tests). */
  pidAlive?: (pid: number) => boolean;
  /** Injectable fetch implementation for cross-device peer relay HTTP/SSE (tests). */
  fetchFn?: typeof fetch;
  /** Injectable desktop OAuth resolver for cross-device peer relay (tests). */
  getRemoteAuth?: (tenantNs: string) => Promise<DesktopToken | undefined>;
  /** Remote peer discovery cache TTL in ms (default 5_000; tests). */
  remoteCacheTtlMs?: number;
  /** Idle SSE close delay in ms after last local peer exits (default 60_000; tests). */
  sseIdleCloseMs?: number;
  /** Initial SSE reconnect backoff base in ms (default 500; tests). */
  sseReconnectBaseMs?: number;
}

export interface ShellDaemon {
  readonly socketPath: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Fetch the work feed now, unless the sign-in needs renewing or the quota paused sync. */
  syncNow(): Promise<ShellSyncResult>;
  /** Fetch the work feed only when the daemon's cadence says it is due. */
  syncIfDue(): Promise<ShellSyncResult | undefined>;
  /**
   * Renew the browser sign-in once it expires within `TOKEN_REFRESH_AHEAD_MS`.
   * Hooks never refresh, so they rely on this. The caller asks on a short
   * tick: the check compares the wall clock with the token's expiry, so it
   * also catches up within one tick after a resume from suspend. True when a
   * refresh ran and succeeded.
   */
  refreshTokenIfDue(): Promise<boolean>;
  /**
   * Re-check, at most every `RECOGNITION_REFRESH_MS`, the hooks' recognition
   * entries of repositories with an active session, so an entry the server
   * no longer confirms goes. Returns how many were checked.
   */
  refreshRecognitionsIfDue(): Promise<number>;
  /**
   * Renew, once it is due, the session presence Cloud took on the current
   * sign-in, so that a session whose publisher reports rarely does not
   * outlast Cloud's lease. The caller asks on a short tick. A renewal goes
   * out only on a sign-in whose Cloud said that presence is visible to its
   * member only, and Cloud is never asked from here. Also sends again a
   * withdrawal Cloud failed to take. True when a renewal was sent and taken.
   */
  renewPresenceIfDue(): Promise<boolean>;
  clearOnDisconnect(): void;
  getState(): ShellDaemonState;
}

/**
 * Resolves the user-private Unix domain socket path.
 * Uses `$XDG_RUNTIME_DIR/mindgraph/shell.sock` outside eval mode when
 * `XDG_RUNTIME_DIR` is set, otherwise falls back to `mindgraphRuntimeDir(env)/shell.sock`.
 */
export function shellSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_RUNTIME_DIR;
  if (!evalMode(env) && xdg && path.isAbsolute(xdg)) {
    return path.join(xdg, "mindgraph", SOCKET_FILENAME);
  }
  return path.join(mindgraphRuntimeDir(env), SOCKET_FILENAME);
}

/**
 * Default desktop notification sender using argv-safe `execFileSync` with
 * explicit `--` argument termination (never invokes a shell).
 */
export function defaultNotifyBlocker(alert: BlockerAlert): void {
  const clean = (s: string) => s.replace(/\0/g, "");
  const title = clean(`MindGraph blocker: ${alert.blocker.story_uid}`);
  const body = clean(`${alert.blocker.question}\n${alert.blocker.thread_url}`);
  execFileSync(
    "notify-send",
    ["--app-name=MindGraph", "--urgency=normal", "--", title, body],
    {
      stdio: "ignore",
      timeout: 5_000,
    },
  );
}

function emptyWidgets(): ShellSummaryWidgets {
  return {
    objectives: [],
    blockers: [],
    decisions: [],
    updates: [],
    tasks: [],
    lanes: [],
  };
}

function emptyCounts(): Record<WidgetKind, number> {
  return {
    objectives: 0,
    blockers: 0,
    decisions: 0,
    updates: 0,
    tasks: 0,
    lanes: 0,
  };
}

const SNAPSHOT_KINDS = ["objectives", "blockers", "decisions", "updates", "tasks", "lanes"] as const;

/**
 * Check a `GET /v1/work-dashboard/widgets` body and copy it into a snapshot.
 * A missing widget array becomes `[]` and a non-object row is dropped. A body
 * that is not an object, or has none of the widget arrays (such as the event
 * feed's `{cursor, reset, events}`), is refused.
 */
export function parseWidgetSnapshot(body: unknown, now: Date = new Date()): ShellSummarySnapshot {
  if (!isRecord(body) || !SNAPSHOT_KINDS.some((kind) => Array.isArray(body[kind]))) {
    throw new Error("The work feed did not answer with a widget snapshot.");
  }
  const rows = <T>(value: unknown): T[] =>
    Array.isArray(value) ? value.filter(isRecord).map((row) => ({ ...row }) as T) : [];
  return {
    ...(typeof body.cursor === "string" && body.cursor ? { cursor: body.cursor } : {}),
    syncedAt: typeof body.syncedAt === "string" && body.syncedAt ? body.syncedAt : now.toISOString(),
    memberId: typeof body.memberId === "string" ? body.memberId : "",
    objectives: rows(body.objectives),
    blockers: rows(body.blockers),
    decisions: rows(body.decisions),
    updates: rows(body.updates),
    tasks: rows(body.tasks),
    lanes: rows(body.lanes),
  };
}

function cloneSnapshot(snapshot: ShellSummarySnapshot): ShellSummarySnapshot {
  const record = isRecord(snapshot) ? (snapshot as unknown as Record<string, unknown>) : {};
  return {
    cursor: typeof record.cursor === "string" ? record.cursor : undefined,
    syncedAt: typeof record.syncedAt === "string" ? record.syncedAt : new Date().toISOString(),
    memberId: typeof record.memberId === "string" ? record.memberId : "",
    objectives: Array.isArray(record.objectives)
      ? (record.objectives as ObjectiveSummary[]).map((item) => ({ ...item }))
      : [],
    blockers: Array.isArray(record.blockers)
      ? (record.blockers as BlockerSummary[]).map((item) => ({ ...item }))
      : [],
    decisions: Array.isArray(record.decisions)
      ? (record.decisions as DecisionSummary[]).map((item) => ({ ...item }))
      : [],
    updates: Array.isArray(record.updates)
      ? (record.updates as UpdateSummary[]).map((item) => ({ ...item }))
      : [],
    tasks: Array.isArray(record.tasks)
      ? (record.tasks as TaskSummary[]).map((item) => ({ ...item }))
      : [],
    lanes: Array.isArray(record.lanes)
      ? (record.lanes as LaneSummary[]).map((item) => ({ ...item }))
      : [],
  };
}

function cloneRuntime(runtime: ShellRuntimeState): ShellRuntimeState {
  return {
    v: 1,
    cursor: runtime.cursor,
    notifiedEpisodes: [...runtime.notifiedEpisodes],
    dismissedEpisodes: [...runtime.dismissedEpisodes],
    updatedAt: runtime.updatedAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The connected server has no work feed. The standalone `mindgraph-server`
 * serves memory but not the work dashboard, which only MindGraph Cloud runs.
 */
export class ShellFeedUnsupportedError extends Error {
  constructor(status: number) {
    super(`This MindGraph server has no work feed (HTTP ${status}).`);
    this.name = "ShellFeedUnsupportedError";
  }
}

/** How long the daemon waits before asking a feed-less server again. */
export const FEED_UNSUPPORTED_RECHECK_MS = 60 * 60_000;

/** The daemon asks Cloud for device commands at most this often, even when the route works. */
export const SHELL_MIN_POLL_MS = 60_000;
/** Ceiling of the doubling backoff after a refusal or a server error. */
export const SHELL_MAX_BACKOFF_MS = 30 * 60_000;
/** Background calls pause this long after a monthly-quota answer. */
export const QUOTA_PAUSE_MS = 60 * 60_000;
/** A device route Cloud refused is tried again after this long. */
export const DEVICE_ROUTE_RECHECK_MS = 60 * 60_000;
/** What Cloud's presence answers say when only the member, and the
 * organization's owners and admins, can read the member's presence. */
export const PRESENCE_VISIBILITY_MEMBER = "member";
/** A Cloud that did not say so is asked again after this long. */
export const PRESENCE_VISIBILITY_RECHECK_MS = DEVICE_ROUTE_RECHECK_MS;
/** Cloud's presence lease is 180 s; renew well inside it whatever the cadence. */
export const PRESENCE_LEASE_RENEW_MS = 120_000;
/** Never renew more often than this, however short a lease an answer names. */
export const PRESENCE_RENEW_MIN_MS = 30_000;
/** How many times in all the daemon sends the empty list that replaces what
 * Cloud holds, when Cloud fails to take it. */
export const PRESENCE_WITHDRAW_ATTEMPTS = 3;
/** After this many push answers in a row that could not be read, presence is
 * withdrawn and the sign-in held for `PRESENCE_VISIBILITY_RECHECK_MS`. */
export const PRESENCE_UNREADABLE_LIMIT = 3;
/** The bar panel polls every 15 s while open; it counts as open this long after its last poll. */
export const PANEL_OPEN_TTL_MS = 45_000;
/** A published coding session counts as active this long (Cloud keeps presence rows 600 s). */
export const PRESENCE_ACTIVE_WINDOW_MS = 10 * 60_000;

/** Cloud's body for an OAuth token on a `/v1` route outside its allowlist (no `code` yet). */
export const MANAGEMENT_DENIED_MESSAGE = "OAuth access tokens cannot call management routes";
export const SESSION_CONTROLS_UNAVAILABLE_TEXT = "This MindGraph Cloud does not offer session controls yet.";
const QUOTA_TEXT =
  "This organization has used its MindGraph Cloud API calls for the month; background sync pauses for an hour.";

/** The doubling backoff: 60 s after the first failure, then 2, 4, 8 … minutes, at most 30. */
export function shellBackoffMs(failures: number): number {
  return Math.min(SHELL_MIN_POLL_MS * 2 ** Math.max(0, failures - 1), SHELL_MAX_BACKOFF_MS);
}

/**
 * Cloud refuses this `/v1` route to OAuth (browser sign-in) tokens. Matches
 * the code a later Cloud adds and today's exact message.
 */
export function isManagementDenied(status: number, body: unknown): boolean {
  if (status !== 403 || !isRecord(body)) return false;
  return body.code === "management_route_denied" || body.error === MANAGEMENT_DENIED_MESSAGE;
}

/** Cloud's monthly-quota answer: a 429 whose body names the plan's `limit`. */
export function isQuotaExceeded(status: number, body: unknown): boolean {
  return status === 429 && isRecord(body) && body.limit !== undefined && body.limit !== null;
}

/** A read-only viewer may not publish presence or steer sessions. */
function isViewerDenied(status: number, body: unknown): boolean {
  return status === 403 && isRecord(body) && body.code === "access_denied";
}

/**
 * Whether a presence answer says presence is visible to its member. A read
 * must also say its own scope is the member's; a push answer names no scope.
 * Anything else, a missing field included, is not a yes.
 */
export function statesMemberPresence(body: unknown, opts: { requireScope: boolean }): boolean {
  return (
    isRecord(body) &&
    body.presence_visibility === PRESENCE_VISIBILITY_MEMBER &&
    (!opts.requireScope || body.scope === "member")
  );
}

/** A non-2xx answer from Cloud, with its JSON body. */
export class ShellHttpError extends Error {
  readonly code?: string;

  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
    what: string,
  ) {
    const code = typeof body.code === "string" && body.code ? body.code : undefined;
    const detail = typeof body.error === "string" && body.error ? `: ${body.error}` : "";
    super(`${what} (HTTP ${status}${code ? ` ${code}` : ""})${detail}.`.replace(/\.\.$/, "."));
    this.name = "ShellHttpError";
    this.code = code;
  }
}

/**
 * Cloud answered a presence push with a success whose body is no JSON
 * object: it broke off, is empty, is not JSON or is some other JSON value.
 * Cloud may have taken the sessions, and said nothing about who can read
 * them.
 */
class PresenceAnswerUnreadableError extends Error {
  constructor(status: number) {
    super(`Session presence sync failed: MindGraph Cloud's answer (HTTP ${status}) could not be read.`);
    this.name = "PresenceAnswerUnreadableError";
  }
}

async function responseBody(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text().catch(() => "");
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  // fetch reports the socket error as its cause.
  const cause = (error as { cause?: unknown }).cause;
  const source = isRecord(cause) || cause instanceof Error ? cause : error;
  const code = (source as { code?: unknown }).code;
  if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) return true;
  return error instanceof TypeError && /fetch failed/i.test(error.message);
}

/** Why a call to Cloud failed, for the backoff and the bar. */
export function classifyShellError(error: unknown): ShellSyncErrorKind {
  if (error instanceof DesktopSignInRequiredError) return "needs_sign_in";
  // A token refresh that could not reach MindGraph (or was answered 5xx/429):
  // the same sign-in may work in a moment, so the bar shows offline.
  if (error instanceof DesktopCredentialError) return error.code === "unreachable" ? "network" : "needs_sign_in";
  if (error instanceof ShellHttpError) {
    if (isQuotaExceeded(error.status, error.body)) return "limit_reached";
    if (isManagementDenied(error.status, error.body)) return "denied";
    return error.status >= 500 ? "server" : "http";
  }
  if (error instanceof ShellRpcStatusError && error.code === "quota_exceeded") return "limit_reached";
  // Backs off and is tried again like a server failure.
  if (error instanceof PresenceAnswerUnreadableError) return "server";
  if (isNetworkError(error)) return "network";
  return "other";
}

function errorText(error: unknown): string {
  return boundedString(error instanceof Error ? error.message : String(error), 240) || "Unknown error.";
}

const SAFE_PATH_SEGMENT_RE = /^[a-zA-Z0-9._:@-]{1,128}$/;

function sanitizePathSegmentId(raw: unknown, maxLen = 128): string {
  const cleaned = boundedString(raw, maxLen);
  if (
    !cleaned ||
    cleaned === "." ||
    cleaned === ".." ||
    cleaned.includes("..") ||
    cleaned.includes("/") ||
    cleaned.includes("\\") ||
    !SAFE_PATH_SEGMENT_RE.test(cleaned)
  ) {
    return "";
  }
  return cleaned;
}

const VALID_BINDING_MODES = new Set([
  "cockpit_assigned",
  "auto_hook",
  "explicit_user",
  "suggested",
  "unassigned",
]);
const VALID_BINDING_KINDS = new Set([
  "ticket_claim",
  "ticket_observing",
  "theme_lane",
  "local_task",
  "board_story_readonly",
  "objective_only",
  "unassigned",
]);
const VALID_ALIGNMENTS = new Set(["on_track", "drifted", "blocked", "ready_to_close", "unassigned"]);
const VALID_DRIFT_STATES = new Set(["aligned", "drifting", "topic_shifted", "unknown"]);

function boundedString(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, " ").trim();
  return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen);
}

function boundedPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0 || value > 100) return null;
  return Math.round(value);
}

function sanitizeSessionPresence(raw: unknown): SessionPresenceRecord | null {
  if (!isRecord(raw)) return null;
  const sessionKey = boundedString(raw.session_key, 128);
  if (!sessionKey) return null;
  const rawBinding = isRecord(raw.binding) ? raw.binding : {};
  const modeStr = boundedString(rawBinding.binding_mode, 32);
  const kindStr = boundedString(rawBinding.binding_kind, 32);
  const alignStr = boundedString(raw.alignment, 32);
  const driftStateStr = boundedString(raw.drift_state, 32);
  const prUrlRaw = boundedString(raw.pr_url, 256);
  const prUrl =
    prUrlRaw.startsWith("https://") || prUrlRaw.startsWith("http://") ? prUrlRaw : undefined;
  const currentStep = boundedString(raw.current_step, 160) || undefined;
  const detailsRaw = Array.isArray(raw.details) ? raw.details : [];
  const details: string[] = [];
  for (const item of detailsRaw.slice(0, 4)) {
    const s = boundedString(item, 120);
    if (s) details.push(s);
  }
  const observedAt =
    typeof raw.observed_at === "number" && Number.isFinite(raw.observed_at) && raw.observed_at > 0
      ? Math.floor(raw.observed_at)
      : Math.floor(Date.now() / 1000);

  const objUid = boundedString(rawBinding.objective_uid, 96);
  const laneId = boundedString(rawBinding.lane_id, 96);
  const taskUid = boundedString(rawBinding.task_uid, 96);
  const defaultBindingKind: SessionPresenceBinding["binding_kind"] = taskUid
    ? "ticket_observing"
    : laneId
      ? "theme_lane"
      : objUid
        ? "objective_only"
        : "unassigned";

  const peerDeliveryMode =
    parsePeerDeliveryMode(raw.peer_delivery_mode) ??
    (isRecord(raw.capabilities)
      ? parsePeerDeliveryMode(raw.capabilities.peer_delivery_mode)
      : undefined);

  // Explicitly construct allowlisted fields only (never carries raw `cwd` paths).
  return {
    session_key: sessionKey,
    mindgraph_session_uid: boundedString(raw.mindgraph_session_uid, 96),
    binding: {
      objective_uid: objUid,
      lane_id: laneId,
      task_uid: taskUid,
      binding_mode: (VALID_BINDING_MODES.has(modeStr)
        ? modeStr
        : "unassigned") as SessionPresenceBinding["binding_mode"],
      binding_kind: (VALID_BINDING_KINDS.has(kindStr)
        ? kindStr
        : defaultBindingKind) as SessionPresenceBinding["binding_kind"],
    },
    harness: boundedString(raw.harness, 32),
    host_label: boundedString(raw.host_label, 48),
    repo_id: boundedString(raw.repo_id, 160),
    branch: boundedString(raw.branch, 64),
    ...(prUrl ? { pr_url: prUrl } : {}),
    state: boundedString(raw.state, 24) || "idle",
    alignment: (VALID_ALIGNMENTS.has(alignStr)
      ? alignStr
      : "unassigned") as SessionPresenceRecord["alignment"],
    ...(VALID_DRIFT_STATES.has(driftStateStr)
      ? { drift_state: driftStateStr as SessionPresenceRecord["drift_state"] }
      : {}),
    drift_note: boundedString(raw.drift_note, 140),
    needs_attention: boundedString(raw.needs_attention, 24) || "none",
    blocker: boundedString(raw.blocker, 160),
    goal_inferred: boundedString(raw.goal_inferred, 120),
    ...(currentStep ? { current_step: currentStep } : {}),
    last_done: boundedString(raw.last_done, 120),
    next_step: boundedString(raw.next_step, 120),
    summary: boundedString(raw.summary, 500),
    details,
    ctx_used: boundedPercent(raw.ctx_used),
    wk_left: boundedPercent(raw.wk_left),
    digest: boundedString(raw.digest, 32),
    observed_at: observedAt,
    ...(peerDeliveryMode
      ? {
          peer_delivery_mode: peerDeliveryMode,
          capabilities: { peer_delivery_mode: peerDeliveryMode },
        }
      : {}),
  };
}

/** GET Cloud's widget snapshot. The event feed (`/feed`) is not a snapshot. */
async function defaultFetchFeed(env: NodeJS.ProcessEnv): Promise<unknown> {
  const auth = await getValidDesktopToken(env);
  // A loopback server may run without an API key; it is still connected.
  const status = auth ? undefined : desktopConnectionStatus(env);
  const baseUrl = auth?.baseUrl ?? (status?.authMode === "loopback" ? status.baseUrl : undefined);
  if (!baseUrl) {
    throw new Error("MindGraph is not connected.");
  }
  const base = assertEvalBaseUrl(baseUrl, env).replace(/\/+$/, "");
  const url = new URL(`${base}/v1/work-dashboard/widgets`);
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (auth) {
    headers.Authorization = `Bearer ${auth.token}`;
  }
  const orgId = auth?.orgId ?? status?.orgId;
  if (orgId) {
    headers["X-MindGraph-Org"] = orgId;
  }
  const response = await fetch(url, {
    method: "GET",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    throw new ShellFeedUnsupportedError(response.status);
  }
  if (!response.ok) {
    throw new ShellHttpError(response.status, await responseBody(response), "Work feed sync failed");
  }
  return (await response.json()) as unknown;
}

function clonePresenceRecords(sessions: SessionPresenceRecord[]): SessionPresenceRecord[] {
  return sessions.map((s) => ({
    ...s,
    binding: { ...s.binding },
    details: [...s.details],
    ...(s.capabilities ? { capabilities: { ...s.capabilities } } : {}),
  }));
}

function hashPresencePayload(sessions: SessionPresenceRecord[]): string {
  const normalized = sessions.map(({ observed_at: _observedAt, ...rest }) => rest);
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

class ShellRpcStatusError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ShellRpcStatusError";
  }
}

/** Whether Cloud recently refused (or lacked) the per-device routes. */
interface DeviceRouteMemory {
  unavailableUntil: number;
  now: () => number;
  note: (channel: string, message: string) => void;
}

type DesktopToken = NonNullable<Awaited<ReturnType<typeof getValidDesktopToken>>>;

/**
 * The token a presence call goes out with, when it belongs to the sign-in
 * Cloud was asked on. The sign-in is read from disk again here and may have
 * been replaced since, by another server, organization or account, by
 * another sign-in of the same account, or by another API key. What Cloud
 * said about presence holds for the sign-in it said it to, so a call on any
 * other is not made; nor on a browser sign-in whose record has no local id,
 * which cannot be told from the one before it.
 */
async function presenceToken(env: NodeJS.ProcessEnv, askedOn: string | undefined): Promise<DesktopToken> {
  const auth = await getValidDesktopToken(env);
  if (!auth) {
    throw new ShellRpcStatusError("not_connected", "MindGraph is not connected.");
  }
  const told = auth.authMode !== "device_grant" || auth.signInId !== undefined;
  if (askedOn !== undefined && (!told || desktopSignInKey({ ...auth, credential: auth.token }) !== askedOn)) {
    throw new ShellRpcStatusError(
      "not_connected",
      "MindGraph's sign-in changed during presence sync; nothing was sent.",
    );
  }
  return auth;
}

async function defaultPushPresence(
  env: NodeJS.ProcessEnv,
  sessions: SessionPresenceRecord[],
  device: LocalDeviceIdentity | undefined,
  routes: DeviceRouteMemory,
  askedOn?: string,
): Promise<ShellPresenceAck> {
  const auth = await presenceToken(env, askedOn);
  const base = assertEvalBaseUrl(auth.baseUrl, env).replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (auth.orgId) {
    headers["X-MindGraph-Org"] = auth.orgId;
  }
  const ack = async (accepted: Response): Promise<ShellPresenceAck> => {
    // Only a JSON object is an answer. Anything else is a failed push, not
    // an answer that names no visibility.
    let body: unknown;
    try {
      body = JSON.parse(await accepted.text());
    } catch {
      body = undefined;
    }
    if (!isRecord(body)) throw new PresenceAnswerUnreadableError(accepted.status);
    const said = body.presence_visibility;
    // The lease by the answer's own two times, so this machine's clock and Cloud's need not agree.
    const time = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : NaN);
    const leaseMs = time(body.lease_expires_at) - time(body.updated_at);
    return { presenceVisibility: typeof said === "string" ? said : null, ...(leaseMs > 0 ? { leaseMs } : {}) };
  };

  // Without a saved device id there is no device route to use: publish
  // through the member-level route that predates it. The same holds for an
  // hour after Cloud refused or lacked the device route.
  const useDeviceRoute = device !== undefined && routes.unavailableUntil <= routes.now();
  const deviceResp = useDeviceRoute
    ? await fetch(
        new URL(`${base}/v1/work-dashboard/devices/${encodeURIComponent(device.device_id)}/sessions`),
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            device: {
              display_name: device.display_name,
              platform: device.platform,
            },
            sessions,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        },
      )
    : undefined;
  if (deviceResp?.ok) {
    routes.unavailableUntil = 0;
    return ack(deviceResp);
  }
  if (deviceResp) {
    const body = await responseBody(deviceResp);
    // Fall back to the member route on a Cloud without the device route
    // (404/405) and on one that refuses it to browser sign-in tokens.
    const denied = isManagementDenied(deviceResp.status, body);
    if (!denied && deviceResp.status !== 404 && deviceResp.status !== 405) {
      throw new ShellHttpError(deviceResp.status, body, "Session presence sync failed");
    }
    routes.unavailableUntil = routes.now() + DEVICE_ROUTE_RECHECK_MS;
    routes.note(
      "device routes",
      denied
        ? "MindGraph Cloud does not let this sign-in use the device presence route yet; publishing through the member route for an hour."
        : `MindGraph Cloud has no device presence route (HTTP ${deviceResp.status}); publishing through the member route for an hour.`,
    );
  }
  const legacyUrl = new URL(`${base}/v1/work-dashboard/sessions`);
  const legacyResp = await fetch(legacyUrl, {
    method: "PUT",
    headers,
    body: JSON.stringify({ sessions }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (legacyResp.ok) {
    return ack(legacyResp);
  }
  throw new ShellHttpError(legacyResp.status, await responseBody(legacyResp), "Session presence sync failed");
}

const SENSITIVE_PATH_KEYS = new Set([
  "cwd",
  "working_dir",
  "workingdir",
  "home_dir",
  "homedir",
  "work_dir",
  "workdir",
  "repo_path",
  "repopath",
]);

function stripSensitiveValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return null;
  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveValue(item, depth + 1));
  }
  if (isRecord(value)) {
    return stripCwdFromObject(value, depth + 1);
  }
  return value;
}

function stripCwdFromObject(value: unknown, depth = 0): Record<string, unknown> {
  if (!isRecord(value) || depth > 16) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_PATH_KEYS.has(k.toLowerCase())) continue;
    out[k] = stripSensitiveValue(v, depth + 1);
  }
  return out;
}

/** A signal that ends when either of two does, with that one's reason. */
function eitherSignal(a: AbortSignal, b: AbortSignal): AbortSignal {
  // `AbortSignal.any` came with Node 20.3; 20.0 to 20.2 are still supported.
  if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
  const either = new AbortController();
  const ended = [a, b].find((signal) => signal.aborted);
  if (ended) {
    either.abort(ended.reason);
    return either.signal;
  }
  // The first to end takes both listeners away: the other signal may live on.
  const end = (event: Event) => {
    a.removeEventListener("abort", end);
    b.removeEventListener("abort", end);
    either.abort((event.target as AbortSignal).reason);
  };
  a.addEventListener("abort", end);
  b.addEventListener("abort", end);
  return either.signal;
}

async function authedCloudJsonRequest(
  env: NodeJS.ProcessEnv,
  method: "GET" | "POST" | "PATCH",
  pathAndQuery: string,
  body?: unknown,
  /** The token to call with, when the caller has already read it. */
  token?: DesktopToken,
  /** Ends the call sooner than its ten seconds; it never lets it run longer. */
  signal?: AbortSignal,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const auth = token ?? (await getValidDesktopToken(env));
  if (!auth) {
    throw new ShellRpcStatusError("not_connected", "MindGraph is not connected.");
  }
  const base = assertEvalBaseUrl(auth.baseUrl, env).replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.token}`,
    Accept: "application/json",
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
  };
  if (auth.orgId) {
    headers["X-MindGraph-Org"] = auth.orgId;
  }
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(new URL(`${base}${pathAndQuery}`), {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: "error",
    signal: signal ? eitherSignal(signal, timeout) : timeout,
  });
  const text = await response.text().catch(() => "");
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      const val = JSON.parse(text) as unknown;
      if (isRecord(val)) parsed = val;
    } catch {
      // Ignore non-JSON body.
    }
  }
  return { status: response.status, data: parsed };
}

/**
 * Ask Cloud who can read session presence, before any is sent. The request
 * carries the sign-in and nothing about a session, and goes out only on the
 * sign-in with the key `askedOn`. A server without the read is
 * `unsupported`; a failure to get an answer throws.
 */
async function defaultReadPresenceVisibility(
  env: NodeJS.ProcessEnv,
  askedOn?: string,
  signal?: AbortSignal,
): Promise<PresenceVisibilityAnswer> {
  const token = await presenceToken(env, askedOn);
  const { status, data } = await authedCloudJsonRequest(env, "GET", "/v1/work-dashboard/sessions", undefined, token, signal);
  if (status === 404 || status === 405 || status === 501 || isManagementDenied(status, data)) return "unsupported";
  if (status < 200 || status >= 300) throw new ShellHttpError(status, data, "Session presence check failed");
  if (statesMemberPresence(data, { requireScope: true })) return "member";
  return data.presence_visibility === undefined ? "absent" : "other_value";
}

/**
 * The RPC error for a refused session-control call. A Cloud that refuses these
 * routes to browser sign-in tokens answers `not_available`.
 */
function sessionControlError(
  status: number,
  data: Record<string, unknown>,
  what: string,
): ShellRpcStatusError {
  if (isManagementDenied(status, data)) {
    return new ShellRpcStatusError("not_available", SESSION_CONTROLS_UNAVAILABLE_TEXT);
  }
  if (isQuotaExceeded(status, data)) return new ShellRpcStatusError("quota_exceeded", QUOTA_TEXT);
  const code = typeof data.code === "string" && data.code ? data.code : `http_${status}`;
  return new ShellRpcStatusError(
    code,
    typeof data.error === "string" ? data.error : `${what} (HTTP ${status}).`,
  );
}

async function defaultBindSessionTarget(
  env: NodeJS.ProcessEnv,
  params: ShellBindSessionParams,
): Promise<Record<string, unknown>> {
  const { status, data } = await authedCloudJsonRequest(
    env,
    "PATCH",
    `/v1/work-dashboard/execution-sessions/${encodeURIComponent(params.session_id)}/binding`,
    {
      objective_uid: params.objective_uid ?? null,
      lane_id: params.lane_id ?? null,
      ticket_uid: params.ticket_uid ?? null,
      binding_kind: params.binding_kind,
      binding_source: params.binding_source,
      expected_binding_version: params.expected_binding_version,
      handoff: Boolean(params.handoff),
    },
  );
  if (status === 409) {
    return { ...data, conflict: true, status };
  }
  if (status < 200 || status >= 300) {
    throw sessionControlError(status, data, "Session binding update failed");
  }
  return { ...data, conflict: false };
}

async function defaultEnqueueSessionCommand(
  env: NodeJS.ProcessEnv,
  params: ShellEnqueueCommandParams,
): Promise<Record<string, unknown>> {
  const ttl =
    typeof params.expires_in_seconds === "number" && Number.isFinite(params.expires_in_seconds)
      ? Math.max(1, Math.min(1800, Math.floor(params.expires_in_seconds)))
      : 600;
  const { status, data } = await authedCloudJsonRequest(
    env,
    "POST",
    `/v1/work-dashboard/execution-sessions/${encodeURIComponent(params.session_id)}/commands`,
    {
      command_type: params.command_type,
      payload: stripCwdFromObject(params.payload ?? {}),
      idempotency_key: params.idempotency_key,
      expires_in_seconds: ttl,
    },
  );
  if (status < 200 || status >= 300) {
    throw sessionControlError(status, data, "Enqueue command failed");
  }
  return data;
}

async function defaultPollDeviceCommands(
  env: NodeJS.ProcessEnv,
  device: LocalDeviceIdentity | undefined,
  includeRecent = false,
): Promise<{
  device_id: string;
  commands: ExecutionCommandRecord[];
  expired_count?: number;
  available?: boolean;
}> {
  // No saved device id: no command queue can be addressed to this machine.
  if (!device) return { device_id: "", commands: [], expired_count: 0, available: false };
  const qs = includeRecent ? "?include_recent=true" : "";
  const { status, data } = await authedCloudJsonRequest(
    env,
    "GET",
    `/v1/work-dashboard/devices/${encodeURIComponent(device.device_id)}/commands${qs}`,
  );
  // An older Cloud has no command queue; today's refuses it to browser sign-in tokens.
  if (status === 404 || status === 405 || status === 501 || isManagementDenied(status, data)) {
    return { device_id: device.device_id, commands: [], expired_count: 0, available: false };
  }
  if (status < 200 || status >= 300) {
    throw new ShellHttpError(status, data, "Poll device commands failed");
  }
  return {
    device_id: typeof data.device_id === "string" ? data.device_id : device.device_id,
    commands: Array.isArray(data.commands) ? (data.commands as ExecutionCommandRecord[]) : [],
    expired_count: typeof data.expired_count === "number" ? data.expired_count : 0,
  };
}

async function defaultAckDeviceCommand(
  env: NodeJS.ProcessEnv,
  device: LocalDeviceIdentity | undefined,
  params: ShellAckCommandParams,
): Promise<ExecutionCommandRecord> {
  if (!device) {
    throw new ShellRpcStatusError(
      "not_available",
      "This machine has no saved device id, so it has no device commands to acknowledge.",
    );
  }
  const { status, data } = await authedCloudJsonRequest(
    env,
    "POST",
    `/v1/work-dashboard/devices/${encodeURIComponent(device.device_id)}/commands/${encodeURIComponent(params.command_id)}/ack`,
    {
      status: params.status,
      ...(params.receipt ? { receipt: stripCwdFromObject(params.receipt) } : {}),
    },
  );
  if (status < 200 || status >= 300) {
    throw sessionControlError(status, data, "Ack device command failed");
  }
  return data as unknown as ExecutionCommandRecord;
}

async function defaultPromoteSessionTicket(
  env: NodeJS.ProcessEnv,
  params: ShellPromoteTicketParams,
): Promise<Record<string, unknown>> {
  const { status, data } = await authedCloudJsonRequest(
    env,
    "POST",
    `/v1/work-dashboard/execution-sessions/${encodeURIComponent(params.session_id)}/promote-ticket`,
    {
      project_uid: params.project_uid,
      ...(params.title ? { title: params.title } : {}),
      ...(params.lane_id ? { lane_id: params.lane_id } : {}),
    },
  );
  if (status < 200 || status >= 300) {
    throw sessionControlError(status, data, "Promote ticket failed");
  }
  return data;
}

async function probeSocketState(sockPath: string): Promise<"alive" | "dead" | "indeterminate"> {
  return new Promise((resolve) => {
    const probe = net.createConnection({ path: sockPath });
    let settled = false;
    const finish = (state: "alive" | "dead" | "indeterminate") => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolve(state);
    };
    const timer = setTimeout(() => finish("indeterminate"), 150);
    probe.once("connect", () => {
      clearTimeout(timer);
      finish("alive");
    });
    probe.once("error", (err) => {
      clearTimeout(timer);
      const code = (err as NodeJS.ErrnoException).code;
      finish(code === "ENOENT" || code === "ECONNREFUSED" ? "dead" : "indeterminate");
    });
  });
}

async function removeStaleSocket(sockPath: string, ephemeral = false): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(sockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to bind over symlink at ${sockPath}`);
  }
  if (stat.isSocket()) {
    const state = await probeSocketState(sockPath);
    if (state === "alive") {
      throw new Error(`Another MindGraph shell daemon is already listening on ${sockPath}`);
    }
    // D2.2: --ephemeral must ONLY unlink/replace on ENOENT/ECONNREFUSED ("dead"),
    // never on timeout or ECONNRESET ("indeterminate"), so a slow live daemon is never overwritten.
    if (ephemeral && state !== "dead") {
      throw new Error(`MindGraph shell daemon at ${sockPath} may still be alive (${state}); refusing to replace socket`);
    }
    fs.rmSync(sockPath, { force: true });
    return;
  }
  if (stat.isFile()) {
    fs.rmSync(sockPath, { force: true });
    return;
  }
  throw new Error(`Cannot bind Unix socket at non-socket path ${sockPath}`);
}

/**
 * How long the service stays off a sign-in that `desktop disconnect` has
 * said it is about to remove. The command says when it is done; this ends
 * the wait when it never does.
 */
export const DISCONNECT_HOLD_MS = 30_000;

/** The daemon renews the browser sign-in this long before it expires. */
export const TOKEN_REFRESH_AHEAD_MS = 10 * 60_000;
/** After a failed renewal, wait at most this long before the next try. */
const TOKEN_RETRY_MAX_MS = 2 * 60_000;

/** Renew the stored browser sign-in when it expires within `TOKEN_REFRESH_AHEAD_MS`. */
async function defaultRefreshTokenAhead(env: NodeJS.ProcessEnv, now: () => number): Promise<boolean> {
  const record = loadDeviceAuth(env);
  if (!record || record.expiresAt - now() > TOKEN_REFRESH_AHEAD_MS) return false;
  // A refused sign-in makes no network call until a new sign-in.
  if (desktopSignInRequired(env)) return false;
  await getValidDesktopToken(env, { now, skewMs: TOKEN_REFRESH_AHEAD_MS });
  return true;
}

/** Cloud is asked only with presence to send, so an hour's hold does not end by itself. */
const PRESENCE_ASKED_AGAIN_TEXT = "Cloud is asked again after an hour, when there is presence to send";
/** What `desktop doctor` and `desktop status` say while presence is held. */
export const PRESENCE_HELD_TEXT = "Session presence: held until MindGraph Cloud keeps it private";
export const PRESENCE_PUBLISHED_TEXT =
  "Session presence: published, visible to you (and to your organization's owners and admins)";
/** Cloud is asked only with presence to send, so this does not say it is being asked now. */
export const PRESENCE_CHECKING_TEXT =
  "Session presence: held until MindGraph Cloud says whether it keeps presence private; it is asked before anything is sent";
export const PRESENCE_SERVICE_STOPPED_TEXT =
  "Session presence: not sent, because the MindGraph shell service is not running";
/** Cloud is not asked again on this sign-in: its read would say the same, and the sessions would go out again. */
export const PRESENCE_CONTRADICTED_TEXT =
  "Session presence: held, because MindGraph Cloud took it without saying that it keeps it private, after saying so when asked; it stays held until the service is restarted with systemctl --user restart mindgraph-shell.service";
export const PRESENCE_ANSWER_UNREADABLE_TEXT =
  `Session presence: held, because MindGraph Cloud's answers when it took presence could not be read; ${PRESENCE_ASKED_AGAIN_TEXT}`;
/** Cloud answered the question with a refusal, which says nothing about who can read presence. */
function presenceNotAnsweredText(httpStatus?: number): string {
  const status = httpStatus === undefined ? "" : ` (HTTP ${httpStatus})`;
  return `Session presence: held, because MindGraph Cloud did not answer whether it keeps presence private${status}; ${PRESENCE_ASKED_AGAIN_TEXT}`;
}
/** For a running service that answers without saying, as one from before an upgrade does. */
export const PRESENCE_UNSTATED_TEXT =
  "Session presence: unknown, because the running MindGraph shell service did not say; if MindGraph was just upgraded, restart it with systemctl --user restart mindgraph-shell.service";

/** The line `desktop doctor` and `desktop status` print for the service's presence state. */
export function presenceStatusText(status: ShellPresenceStatus): string {
  if (status.state === "published") return PRESENCE_PUBLISHED_TEXT;
  switch (status.reason) {
    case "not_private":
      return PRESENCE_HELD_TEXT;
    case "not_answered":
      return presenceNotAnsweredText(status.httpStatus);
    case "contradicted":
      return PRESENCE_CONTRADICTED_TEXT;
    case "answer_unreadable":
      return PRESENCE_ANSWER_UNREADABLE_TEXT;
    case "needs_sign_in":
      return `Session presence: not sent. ${SIGN_IN_AGAIN_TEXT}`;
    case "limit_reached":
      return `Session presence: not sent. ${QUOTA_TEXT}`;
    case "refused":
      return "Session presence: not sent, because MindGraph Cloud does not permit this member to publish it";
    case "retrying":
      return "Session presence: not sent, because MindGraph Cloud failed recently; it is retried later";
    default:
      return PRESENCE_CHECKING_TEXT;
  }
}

/**
 * What the daemon knows, on this connection, about who can read presence on
 * Cloud. Presence carries each session's repository, goal, branch and next
 * steps, so it is sent only while this is `member`, and only on the
 * connection that was asked. Kept in memory only: a restart or another
 * sign-in asks again.
 */
type PresenceVisibility =
  | { state: "unknown" }
  | { state: "member"; confirmedAt: number; connection: string }
  | { state: "not_member"; why: Exclude<PresenceVisibilityAnswer, "member">; recheckAt: number }
  // Cloud answered the question with a refusal (`status`), which is no answer.
  | { state: "not_answered"; status: number; recheckAt: number }
  // Cloud's answers to pushes could not be read `PRESENCE_UNREADABLE_LIMIT` times in a row.
  | { state: "answer_unreadable"; recheckAt: number }
  | { state: "unreadable"; recheckAt: number };

/** A moment on the wall clock and on the clock that only moves forward. */
type Mark = { at: number; steadyAt: number };

const PRESENCE_NOT_PRIVATE_HOLD =
  "Session presence was not sent: it is held until MindGraph Cloud keeps it private to you.";
const PRESENCE_CONTRADICTED_HOLD =
  "Session presence was not sent: MindGraph Cloud took it without saying that it keeps it private to you, after saying so when asked. It is held until the MindGraph shell service restarts.";
const PRESENCE_ANSWER_UNREADABLE_HOLD = `Session presence was not sent: MindGraph Cloud's answers when it took presence could not be read. ${PRESENCE_ASKED_AGAIN_TEXT}.`;

const PRESENCE_NOT_MEMBER_DETAIL: Record<Exclude<PresenceVisibilityAnswer, "member">, string> = {
  absent: "its answer names no presence visibility",
  other_value: "its answer does not limit presence to its member",
  unsupported: "it does not answer the presence read",
};

/** How often the daemon re-checks an active repository's recognition entry. */
export const RECOGNITION_REFRESH_MS = 30 * 60_000;

/** Ask Cloud again about a recognised repository: a confirmed one is
 * recorded afresh; one that is no longer on loses its entry. A lookup that
 * could not be made leaves the entry. */
async function defaultRefreshRecognition(env: NodeJS.ProcessEnv, root: string): Promise<void> {
  clearRuntimeConsentCache();
  const decision = await resolveRuntimeConsent(root, { env });
  if (decision.state === "on" || decision.reason === "could_not_check") return;
  forgetRecognitionsAt(root, env);
}

export function createShellDaemon(opts: ShellDaemonOptions = {}): ShellDaemon {
  const env = opts.env ?? process.env;
  const sockPath = opts.socketPath ?? shellSocketPath(env);
  if (!path.isAbsolute(sockPath)) {
    throw new Error(`Shell daemon requires an absolute Unix socket path, got: ${sockPath}`);
  }

  // Undefined when the id cannot be persisted: presence then uses the
  // member-level route and device commands are unavailable. A refused
  // MINDGRAPH_HOME throws here, before the socket is bound.
  const deviceIdentity: LocalDeviceIdentity | undefined = loadOrCreateDeviceIdentity(env);
  const deviceId = deviceIdentity?.device_id ?? "";
  const now = opts.now ?? (() => Date.now());
  const monotonic = opts.monotonic ?? (() => performance.now());
  const log = opts.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  // One journal line per distinct problem on each channel, until it clears.
  const logged = new Map<string, string>();
  const note = (channel: string, message: string): void => {
    if (logged.get(channel) === message) return;
    logged.set(channel, message);
    log(`MindGraph shell daemon (${channel}): ${message}`);
  };
  const deviceRoutes: DeviceRouteMemory = { unavailableUntil: 0, now, note };
  const fetchFeed: ShellFeedFetcher = opts.fetchFeed ?? (() => defaultFetchFeed(env));
  const pushPresence: ShellPresencePusher =
    opts.pushPresence ??
    ((sessions, askedOn) => defaultPushPresence(env, sessions, deviceIdentity, deviceRoutes, askedOn));
  const bindSessionTarget =
    opts.bindSessionTarget ?? ((p: ShellBindSessionParams) => defaultBindSessionTarget(env, p));
  const enqueueSessionCommand =
    opts.enqueueSessionCommand ??
    ((p: ShellEnqueueCommandParams) => defaultEnqueueSessionCommand(env, p));
  const pollDeviceCommands =
    opts.pollDeviceCommands ??
    ((includeRecent?: boolean) => defaultPollDeviceCommands(env, deviceIdentity, includeRecent));
  const ackDeviceCommand =
    opts.ackDeviceCommand ??
    ((p: ShellAckCommandParams) => defaultAckDeviceCommand(env, deviceIdentity, p));
  const promoteSessionTicket =
    opts.promoteSessionTicket ??
    ((p: ShellPromoteTicketParams) => defaultPromoteSessionTicket(env, p));
  const notify: BlockerNotifier = opts.notify ?? defaultNotifyBlocker;
  const checkQuietMode: QuietModeCheck = opts.quietMode ?? (() => false);
  // The stored sign-in and its key, from one read. A status handed in by a
  // test carries no credential and no local id, so its key names the account only.
  const readSignIn = (): { status: DesktopConnectionStatus; key: string | undefined } => {
    if (opts.readSignIn) return opts.readSignIn();
    if (!opts.getConnectionStatus) return desktopSignIn(env);
    const status = opts.getConnectionStatus();
    return { status, key: status.connected ? desktopSignInKey(status) : undefined };
  };
  const pollIntervalMs = opts.pollIntervalMs ?? 0;
  const refreshTokenAhead = opts.refreshTokenAhead ?? (() => defaultRefreshTokenAhead(env, now));
  const tokenRenewal = { inFlight: false, failures: 0, retryAt: 0 };
  const readPresenceVisibility =
    opts.readPresenceVisibility ??
    ((askedOn?: string) => defaultReadPresenceVisibility(env, askedOn, opts.presenceReadSignal?.()));
  const refreshRecognition = opts.refreshRecognition ?? ((root: string) => defaultRefreshRecognition(env, root));
  const recognitionCheckedAt = new Map<string, number>();
  let recognitionInFlight = false;

  let server: net.Server | undefined;
  const activeSockets = new Set<net.Socket>();
  let pollTimer: NodeJS.Timeout | undefined;
  let ephemeralIdleTimer: NodeJS.Timeout | undefined;
  let boundIno: number | undefined;
  let activeRpcCount = 0;
  let running = false;
  let disconnected = false;
  const ephemeral = opts.ephemeral === true;
  const ephemeralIdleMs = opts.ephemeralIdleMs ?? 60_000;
  let cockpitPresence: SessionPresenceRecord[] = [];
  let snapshot: ShellSummarySnapshot | undefined;
  let sessionPresence: SessionPresenceRecord[] = [];
  let activeProject: ActiveProjectSummary | null = null;
  let presenceUpdatedAt: string | null = null;
  // What Cloud last took from this daemon, and on which sign-in.
  let sent: (Mark & { signIn: string; hash: string; count: number; leaseMs?: number }) | undefined;
  // When a publisher last reported its sessions.
  let reported: Mark | undefined;
  // When the service last tried a renewal of its own.
  let renewalTried: Mark | undefined;
  // The sign-in a push is going out on right now.
  let pushingOn: string | undefined;
  // A withdrawal Cloud failed to take, to send again.
  let withdrawal: { signIn: string; attempts: number; retryAt: number } | undefined;
  // The sign-in `desktop disconnect` is about to remove, and until when, on
  // the clock that only moves forward, the service stays off it.
  let leaving: { signIn: string; until: number } | undefined;
  let cachedDeviceCommands: ExecutionCommandRecord[] = [];
  let runtime: ShellRuntimeState = loadShellRuntimeState(env);
  let syncQueue: Promise<unknown> = Promise.resolve();
  let presenceQueue: Promise<void> = Promise.resolve();
  // Which server said it has no work feed, and when to ask it again.
  let feedUnsupported: { baseUrl: string | undefined; recheckAt: number } | undefined;
  let feedAvailable = false;

  const remotePeerClient: PeerRemoteClient = createPeerRemoteClient({
    env,
    localDeviceId: deviceId,
    getAuthForTenant: async (tenantNs, { background = false } = {}) => {
      if (opts.getRemoteAuth) return opts.getRemoteAuth(tenantNs);
      const { status, key } = readSignIn();
      if (
        disconnected ||
        !status.connected ||
        status.authMode !== "device_grant" ||
        !key ||
        leavingNow(key)
      ) {
        return undefined;
      }
      if (tenantNsFromSignInKey(key) !== tenantNs) return undefined;
      if (backgroundBlock()) return undefined;
      const holdRenewal = background && now() < tokenRenewal.retryAt;
      const tok = await getValidDesktopToken(env, { now, ...(holdRenewal ? { refresh: "never" as const } : {}) });
      if (!tok || tok.authMode !== "device_grant") return undefined;
      // The sign-in may have been replaced or removed during the call. A token
      // of any other one is not for this caller.
      const tokenKey = desktopSignInKey({ ...tok, credential: tok.token });
      return sameSignIn(key, tokenKey) && !disconnected && !leavingNow(tokenKey) ? tok : undefined;
    },
    isSignedIn: (tenantNs) =>
      activeDeviceGrantTenantNs() === tenantNs || (!disconnected && deviceAuthUnreadable(env)),
    onInboundCommand: (tenantNs, cmd) => peerBroker.receiveRemotePeerMessage(tenantNs, cmd),
    fetchFn: opts.fetchFn,
    now,
    cacheTtlMs: opts.remoteCacheTtlMs,
    sseIdleCloseMs: opts.sseIdleCloseMs,
    sseReconnectBaseMs: opts.sseReconnectBaseMs,
    log,
  });

  function activeDeviceGrantTenantNs(): string | undefined {
    if (disconnected) return undefined;
    const { status, key } = readSignIn();
    if (!status.connected || status.authMode !== "device_grant" || !key || leavingNow(key)) {
      return undefined;
    }
    return tenantNsFromSignInKey(key);
  }

  function buildMergedPresence(): SessionPresenceRecord[] {
    const merged = clonePresenceRecords(cockpitPresence);
    const activeNs = activeDeviceGrantTenantNs();
    if (!activeNs) return merged;

    const localPeers = peerBroker.exportPresenceForTenant(activeNs);
    if (localPeers.length === 0) return merged;

    const byKey = new Map<string, number>();
    for (let i = 0; i < merged.length; i += 1) {
      byKey.set(merged[i].session_key, i);
    }

    for (const lp of localPeers) {
      const existingIdx = byKey.get(lp.session_key);
      if (existingIdx !== undefined) {
        // Preserve every Cockpit field and ticket/lane binding untouched;
        // enrich with allowlisted live `peer_delivery_mode`.
        merged[existingIdx] = {
          ...merged[existingIdx],
          peer_delivery_mode: lp.peer_delivery_mode,
          capabilities: {
            ...merged[existingIdx].capabilities,
            peer_delivery_mode: lp.peer_delivery_mode,
          },
        };
      } else {
        merged.push({
          session_key: lp.session_key,
          mindgraph_session_uid: "",
          binding: {
            objective_uid: "",
            lane_id: "",
            task_uid: "",
            binding_mode: "unassigned",
            binding_kind: "unassigned",
          },
          harness: boundedString(lp.harness, 32) || "generic",
          host_label: boundedString(lp.host_label, 48),
          repo_id: boundedString(lp.repo_id, 160),
          branch: boundedString(lp.branch, 64),
          state: lp.state,
          alignment: "unassigned",
          drift_note: "",
          needs_attention: "none",
          blocker: "",
          goal_inferred: "",
          ...(lp.current_step ? { current_step: boundedString(lp.current_step, 160) } : {}),
          last_done: "",
          next_step: "",
          summary: "",
          details: [],
          ctx_used: null,
          wk_left: null,
          digest: "",
          observed_at: lp.observed_at,
          peer_delivery_mode: lp.peer_delivery_mode,
          capabilities: { peer_delivery_mode: lp.peer_delivery_mode },
        });
      }
    }

    return merged.slice(0, 64);
  }

  function handleLocalPeersChanged(changedTenantNs?: string): void {
    const { status, key } = readSignIn();
    if (disconnected && status.connected && status.authMode === "device_grant" && key && !leavingNow(key)) {
      // Signed in again since the disconnect. A service without polling learns it from the first
      // session that registers under the new sign-in.
      const signedInNs = tenantNsFromSignInKey(key);
      if (signedInNs && peerBroker.livePeerCountForTenant(signedInNs) > 0) disconnected = false;
    }
    if (
      disconnected ||
      !status.connected ||
      status.authMode !== "device_grant" ||
      !key ||
      leavingNow(key)
    ) {
      remotePeerClient.setLocalPeersActive(false, undefined);
      return;
    }
    noteConnection(key);
    const activeNs = tenantNsFromSignInKey(key);
    if (!activeNs) {
      remotePeerClient.setLocalPeersActive(false, undefined);
      return;
    }
    if (changedTenantNs !== undefined && changedTenantNs !== activeNs) return;

    const liveCount = peerBroker.livePeerCountForTenant(activeNs);
    remotePeerClient.setLocalPeersActive(liveCount > 0, activeNs);

    // Publish the merged authoritative device snapshot on active/idle/listening/detach
    // transitions (including non-Omarchy `mindgraph-cli` installs).
    const nowMs = now();
    const merged = buildMergedPresence();
    sessionPresence = merged;
    presenceUpdatedAt = new Date(nowMs).toISOString();
    presenceUpdatedAtMs = nowMs;
    reported = mark(nowMs);
    const payloadHash = hashPresencePayload(merged);
    presenceQueue = presenceQueue
      .catch(() => undefined)
      .then(async () => {
        await syncPresence(merged, payloadHash, nowMs);
      });
  }

  const peerBroker = new PeerBroker({
    env,
    localDeviceId: deviceId || stableAgentId(),
    defaultDeviceLabel: deviceIdentity?.display_name || os.hostname() || "local",
    now,
    pidAlive: opts.pidAlive,
    remoteBridge: remotePeerClient,
    onLocalPeersChanged: handleLocalPeersChanged,
  });

  // The daemon owns the cadence of every background call to Cloud.
  // The key of the sign-in last read from disk (`desktopSignInKey`). It
  // holds a browser sign-in's local id or a hash of an API key: never log
  // it, answer with it or store it.
  let connectionKey: string | undefined;
  let quotaPausedUntil = 0;
  let presenceUpdatedAtMs = 0;
  let panelSeenAt: number | undefined;
  const feedSync: {
    lastAttemptAt?: number;
    lastSuccessAt?: number;
    failingSince?: number;
    failures: number;
    lastError?: { kind: ShellSyncErrorKind; message: string; at: number };
  } = { failures: 0 };
  const commandPoll: {
    lastAttemptAt?: number;
    windowMs: number;
    failures: number;
    deviceId: string;
  } = {
    windowMs: SHELL_MIN_POLL_MS,
    failures: 0,
    deviceId,
  };
  const presenceRetry = { failures: 0, retryAt: 0 };
  let presenceRefusedUntil = 0;
  let visibility: PresenceVisibility = { state: "unknown" };
  // Sign-ins whose Cloud took a push without saying that presence is visible
  // to its member only, after saying so when asked. Nothing more goes out on
  // them while this service runs, and they are not asked again: the read
  // would say the same and the sessions would go out once more.
  const presenceContradicted = new Set<string>();
  // How many push answers in a row could not be read, by sign-in. Cloud may
  // hold the sessions of such a push.
  const unreadableAnswers = new Map<string, number>();

  function feedSupport(status: DesktopConnectionStatus): ShellFeedSupport {
    if (feedUnsupported && feedUnsupported.baseUrl === status.baseUrl) return "unsupported";
    return feedAvailable ? "available" : "unknown";
  }

  /** Forget backoffs, pauses and refusals: a new connection starts fresh. */
  function resetCloudState(): void {
    quotaPausedUntil = 0;
    feedSync.lastAttemptAt = undefined;
    feedSync.lastSuccessAt = undefined;
    feedSync.failingSince = undefined;
    feedSync.failures = 0;
    feedSync.lastError = undefined;
    commandPoll.lastAttemptAt = undefined;
    commandPoll.windowMs = SHELL_MIN_POLL_MS;
    commandPoll.failures = 0;
    commandPoll.deviceId = deviceId;
    presenceRetry.failures = 0;
    presenceRetry.retryAt = 0;
    presenceRefusedUntil = 0;
    visibility = { state: "unknown" };
    // What an earlier sign-in's Cloud holds ends with its lease.
    sent = undefined;
    deviceRoutes.unavailableUntil = 0;
    logged.clear();
  }

  function tenantNsFromSignInKey(key: string): string | undefined {
    try {
      const parts = JSON.parse(key) as unknown;
      if (!Array.isArray(parts) || parts.length < 6) return undefined;
      const [authMode, baseUrl, orgId, , , apiKeyHash] = parts as string[];
      if (authMode === "device_grant") {
        return computeTenantNamespace({
          baseUrl: baseUrl || "https://api.mindgraph.cloud",
          orgId: orgId || undefined,
          credKind: "device_grant",
          principalId: key,
        });
      }
      if (authMode === "api_key") {
        return computeTenantNamespace({
          baseUrl: baseUrl || "https://api.mindgraph.cloud",
          orgId: orgId || undefined,
          credKind: "api_key",
          principalId: apiKeyHash || key,
        });
      }
      if (authMode === "loopback") {
        return computeTenantNamespace({
          baseUrl: baseUrl || "http://127.0.0.1",
          orgId: orgId || undefined,
          credKind: "loopback",
          principalId: "loopback",
        });
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  function noteConnection(key: string): void {
    if (connectionKey !== undefined && connectionKey !== key) {
      resetCloudState();
      // D1.1: When switching desktop accounts (not a same-sign-in refresh/id backfill),
      // immediately drop the previous account's peer registrations, leases, and active waits.
      if (!sameSignIn(connectionKey, key)) {
        cockpitPresence = [];
        remotePeerClient.reset();
        const prevNs = tenantNsFromSignInKey(connectionKey);
        peerBroker.unregisterNamespace(prevNs ? { tenant_ns: prevNs } : { all: true });
      }
    }
    connectionKey = key;
  }

  /** Whether the sign-in with this key is still the one in use: the answer to a call made on it counts. */
  function stillOn(key: string | undefined): boolean {
    if (disconnected || key === undefined) return false;
    const current = readSignIn().key;
    return current !== undefined && sameSignIn(key, current);
  }

  function mark(t: number): Mark {
    return { at: t, steadyAt: monotonic() };
  }

  /**
   * How long ago `from` was. The clock that only moves forward measures it,
   * so a wall clock set back cannot stretch it; the wall clock adds the time
   * a suspend hid from the other.
   */
  function since(from: Mark, t: number): number {
    return Math.max(monotonic() - from.steadyAt, t - from.at);
  }

  /** How long presence Cloud took may go unrenewed: two minutes, or less
   * when its answer named a shorter lease, down to a floor. A longer lease
   * changes nothing. */
  function renewWithinMs(taken: { leaseMs?: number }): number {
    if (taken.leaseMs === undefined) return PRESENCE_LEASE_RENEW_MS;
    return Math.min(PRESENCE_LEASE_RENEW_MS, Math.max(PRESENCE_RENEW_MIN_MS, (taken.leaseMs * 2) / 3));
  }

  function cadence() {
    return SHELL_CADENCES[loadShellCadence(env)];
  }

  function panelOpen(t: number): boolean {
    return panelSeenAt !== undefined && t - panelSeenAt < PANEL_OPEN_TTL_MS;
  }

  function presenceActive(t: number): boolean {
    return sessionPresence.length > 0 && t - presenceUpdatedAtMs < PRESENCE_ACTIVE_WINDOW_MS;
  }

  /** The work-feed interval before any backoff: active or idle. */
  function baseFeedIntervalMs(t: number): number {
    const timings = cadence();
    return panelOpen(t) || presenceActive(t) ? timings.activeMs : timings.idleMs;
  }

  /** Failures that back the feed off; sign-in and quota have their own gates. */
  function feedBackingOff(): boolean {
    const kind = feedSync.lastError?.kind;
    if (feedSync.failures === 0 || kind === undefined) return false;
    return kind !== "network" && kind !== "needs_sign_in" && kind !== "limit_reached";
  }

  function feedIntervalMs(t: number): number {
    const base = baseFeedIntervalMs(t);
    if (!feedBackingOff()) return base;
    return Math.min(Math.max(base, shellBackoffMs(feedSync.failures)), Math.max(base, SHELL_MAX_BACKOFF_MS));
  }

  /** Why no background call may go to Cloud now, if any. Makes no network call. */
  function backgroundBlock(): "needs_sign_in" | "limit_reached" | undefined {
    if (desktopSignInRequired(env)) return "needs_sign_in";
    if (quotaPausedUntil > now()) return "limit_reached";
    return undefined;
  }

  function pauseForQuota(body?: Record<string, unknown>): void {
    quotaPausedUntil = now() + QUOTA_PAUSE_MS;
    const plan = typeof body?.plan === "string" && body.plan ? body.plan : undefined;
    const limit =
      typeof body?.limit === "number" || typeof body?.limit === "string" ? `, ${body.limit} calls` : "";
    const detail = plan ? ` (${plan} plan${limit})` : "";
    note(
      "quota",
      `MindGraph Cloud reports this organization's monthly API calls are used up${detail}; background sync pauses for an hour.`,
    );
  }

  /** Classify a failed call, pause for a quota answer, and report it once. */
  function cloudFailure(channel: string, error: unknown): ShellSyncErrorKind {
    const kind = classifyShellError(error);
    if (kind === "limit_reached") {
      pauseForQuota(error instanceof ShellHttpError ? error.body : undefined);
    } else {
      note(channel, errorText(error));
    }
    return kind;
  }

  function connectionState(t: number): ShellConnectionState {
    const blocked = backgroundBlock();
    if (blocked) return blocked;
    if (feedSync.failures > 0) {
      if (feedSync.lastError?.kind === "network") return "offline";
      // Server errors for three cadences.
      const since = feedSync.failingSince;
      if (feedBackingOff() && since !== undefined && t - since > 3 * baseFeedIntervalMs(t)) return "offline";
    }
    // Nothing synced for three idle cadences: the bar's data is stale.
    const lastSuccess = feedSync.lastSuccessAt;
    if (lastSuccess !== undefined && t - lastSuccess > 3 * cadence().idleMs) return "offline";
    return "connected";
  }

  function syncStatus(t: number): ShellSyncStatus {
    const iso = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());
    const error = feedSync.lastError;
    return {
      lastAttemptAt: iso(feedSync.lastAttemptAt),
      lastError: error ? { kind: error.kind, message: error.message, at: new Date(error.at).toISOString() } : null,
      intervalMs: feedIntervalMs(t),
      cadence: loadShellCadence(env),
      pausedUntil: quotaPausedUntil > t ? new Date(quotaPausedUntil).toISOString() : null,
    };
  }

  /** Whether Cloud said, on this connection, that presence is visible to its member only. */
  function presenceVisibleNow(): "member" | "not_member" | "not_answered" | "contradicted" | "answer_unreadable" | "checking" {
    if (opts.presencePrivate) return opts.presencePrivate() ? "member" : "not_member";
    if (connectionKey !== undefined && presenceContradicted.has(connectionKey)) return "contradicted";
    // What one connection's Cloud said does not carry over to another.
    if (visibility.state === "member") return visibility.connection === connectionKey ? "member" : "checking";
    return visibility.state === "unknown" || visibility.state === "unreadable" ? "checking" : visibility.state;
  }

  /** Stop sending presence to a Cloud that did not say it is visible to its member only. */
  function holdForVisibility(why: Exclude<PresenceVisibilityAnswer, "member">, t: number): void {
    visibility = { state: "not_member", why, recheckAt: t + PRESENCE_VISIBILITY_RECHECK_MS };
    note(
      "presence visibility",
      `MindGraph Cloud did not say that session presence is visible to you and your organization's owners and admins only (${PRESENCE_NOT_MEMBER_DETAIL[why]}); it is held, and ${PRESENCE_ASKED_AGAIN_TEXT}.`,
    );
  }

  /** Send nothing more on a sign-in whose Cloud took a push without saying
   * what it said when asked, and do not ask it again. */
  function contradicted(signIn: string, why: "absent" | "other_value"): void {
    presenceContradicted.add(signIn);
    if (sent?.signIn === signIn) sent = undefined;
    if (visibility.state === "member" && visibility.connection === signIn) visibility = { state: "unknown" };
    note(
      "presence visibility",
      `MindGraph Cloud took session presence without saying that it is visible to you and your organization's owners and admins only (${PRESENCE_NOT_MEMBER_DETAIL[why]}), after saying so when asked. Nothing more is sent on this sign-in until this service restarts.`,
    );
  }

  /**
   * Count a push answer that could not be read. Cloud may have taken the
   * sessions and did not say who can read them: after
   * `PRESENCE_UNREADABLE_LIMIT` in a row, replace what it may hold with an
   * empty list and hold the sign-in for an hour, after which Cloud is asked
   * again once there is presence to send. An answer that can be read starts
   * the count again.
   */
  async function unreadableAnswer(signIn: string, t: number): Promise<void> {
    const inARow = (unreadableAnswers.get(signIn) ?? 0) + 1;
    unreadableAnswers.set(signIn, inARow);
    if (inARow < PRESENCE_UNREADABLE_LIMIT) return;
    if (sent?.signIn === signIn) sent = undefined;
    if (!disconnected && connectionKey === signIn) {
      visibility = { state: "answer_unreadable", recheckAt: t + PRESENCE_VISIBILITY_RECHECK_MS };
    }
    note(
      "presence visibility",
      `MindGraph Cloud's answer to session presence could not be read ${PRESENCE_UNREADABLE_LIMIT} times in a row, so it did not say who can read it; presence is withdrawn and held, and ${PRESENCE_ASKED_AGAIN_TEXT}.`,
    );
    await withdrawPresence(signIn);
  }

  /**
   * Ask Cloud who can read presence, when that is not known and asking is
   * due. Only called with presence to send; never while the sign-in, the
   * quota, a refusal or a backoff holds calls back, and never on a sign-in
   * whose Cloud contradicted itself.
   */
  async function ensurePresenceVisibility(t: number): Promise<void> {
    const askedOn = connectionKey;
    if (opts.presencePrivate || askedOn === undefined) return;
    const known = presenceVisibleNow();
    if (known === "member" || known === "contradicted") return;
    if ("recheckAt" in visibility && visibility.recheckAt > t) return;
    if (backgroundBlock() || presenceRefusedUntil > t || presenceRetry.retryAt > t) return;
    // The answer counts only for the connection that was asked: not after a
    // disconnect, and not for a sign-in that replaced it meanwhile.
    const sameConnection = (): boolean => {
      currentConnection();
      return !disconnected && connectionKey === askedOn;
    };
    let answer: PresenceVisibilityAnswer;
    try {
      answer = await readPresenceVisibility(askedOn);
    } catch (error) {
      if (!sameConnection()) return;
      if (error instanceof ShellHttpError && isViewerDenied(error.status, error.body)) {
        presenceRefusedUntil = t + DEVICE_ROUTE_RECHECK_MS;
        note(
          "presence",
          "MindGraph Cloud does not permit this member to publish session presence (read-only viewer).",
        );
        return;
      }
      const kind = cloudFailure("presence", error);
      if (kind === "server") {
        presenceRetry.failures += 1;
        presenceRetry.retryAt = t + shellBackoffMs(presenceRetry.failures);
      }
      // A refusal that is no server failure will not change by the minute.
      // It is no answer either: it says nothing about who can read presence.
      if (error instanceof ShellHttpError && (kind === "http" || kind === "denied")) {
        visibility = { state: "not_answered", status: error.status, recheckAt: t + PRESENCE_VISIBILITY_RECHECK_MS };
        note(
          "presence visibility",
          `MindGraph Cloud did not answer whether session presence is visible to you and your organization's owners and admins only (HTTP ${error.status}); presence is held, and ${PRESENCE_ASKED_AGAIN_TEXT}.`,
        );
        return;
      }
      visibility = { state: "unreadable", recheckAt: Math.max(presenceRetry.retryAt, t + SHELL_MIN_POLL_MS) };
      return;
    }
    if (!sameConnection()) return;
    presenceRetry.failures = 0;
    presenceRetry.retryAt = 0;
    logged.delete("presence");
    if (answer === "member") {
      visibility = { state: "member", confirmedAt: t, connection: askedOn };
      logged.delete("presence visibility");
    } else {
      holdForVisibility(answer, t);
    }
  }

  /** Why session presence is not sent to Cloud right now, if it is held back. */
  function presenceHold(t: number): string | undefined {
    const blocked = backgroundBlock();
    if (blocked === "needs_sign_in") return `Session presence was not sent. ${SIGN_IN_AGAIN_TEXT}`;
    if (blocked === "limit_reached") return `Session presence was not sent. ${QUOTA_TEXT}`;
    // Nothing about a session leaves this machine unless Cloud said that
    // other members cannot read it.
    const visible = presenceVisibleNow();
    if (visible === "not_member") return PRESENCE_NOT_PRIVATE_HOLD;
    if (visible === "not_answered" && visibility.state === "not_answered") {
      return `Session presence was not sent: MindGraph Cloud did not answer whether it keeps presence private to you (HTTP ${visibility.status}). ${PRESENCE_ASKED_AGAIN_TEXT}.`;
    }
    if (visible === "contradicted") return PRESENCE_CONTRADICTED_HOLD;
    if (visible === "answer_unreadable") return PRESENCE_ANSWER_UNREADABLE_HOLD;
    if (presenceRefusedUntil > t) {
      return "Session presence was not sent: MindGraph Cloud does not permit this member to publish it.";
    }
    if (visible === "checking") {
      return "Session presence was not sent: MindGraph Cloud could not be asked whether it keeps presence private; it is asked again later.";
    }
    if (presenceRetry.retryAt > t) {
      return "Session presence was not sent: MindGraph Cloud failed recently; it is retried later.";
    }
    return undefined;
  }

  function presenceStatus(t: number): ShellPresenceStatus {
    const confirmedAt = visibility.state === "member" ? new Date(visibility.confirmedAt).toISOString() : null;
    const held = (reason: ShellPresenceHoldReason): ShellPresenceStatus => ({ state: "held", reason, confirmedAt });
    const blocked = backgroundBlock();
    if (blocked) return held(blocked);
    const visible = presenceVisibleNow();
    if (visible === "not_member") return held("not_private");
    if (visible === "not_answered" && visibility.state === "not_answered") {
      return { ...held("not_answered"), httpStatus: visibility.status };
    }
    if (visible === "contradicted" || visible === "answer_unreadable") return held(visible);
    if (presenceRefusedUntil > t) return held("refused");
    if (visible === "checking") return held("checking");
    if (presenceRetry.retryAt > t) return held("retrying");
    return { state: "published", reason: null, confirmedAt };
  }

  /** The RPC error for a session control while the sign-in or the quota holds calls back. */
  function controlHold(): { code: string; message: string } | undefined {
    const blocked = backgroundBlock();
    if (blocked === "needs_sign_in") return { code: "needs_sign_in", message: SIGN_IN_AGAIN_TEXT };
    if (blocked === "limit_reached") return { code: "quota_exceeded", message: QUOTA_TEXT };
    return undefined;
  }

  /** The bar panel polls with `panel: "open"`: sync at once when it opens, at most once a minute. */
  function notePanelOpen(): void {
    const t = now();
    const opening = !panelOpen(t);
    panelSeenAt = t;
    if (!opening || backgroundBlock()) return;
    const since = feedSync.lastAttemptAt === undefined ? Infinity : t - feedSync.lastAttemptAt;
    const floor = feedBackingOff() ? feedIntervalMs(t) : SHELL_MIN_POLL_MS;
    if (since >= floor) void syncNow().catch(() => undefined);
  }

  function stopPolling(): void {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }

  function startPolling(): void {
    stopPolling();
    if (pollIntervalMs > 0 && running && !disconnected) {
      pollTimer = setInterval(() => {
        void syncIfDue().catch(() => {
          // Background poll errors are retried when the next sync is due.
        });
      }, pollIntervalMs);
      pollTimer.unref();
    }
  }

  function currentConnection(): DesktopConnectionStatus {
    if (disconnected) {
      return { connected: false, authMode: "none" };
    }
    const { status, key } = readSignIn();
    if (key !== undefined) noteConnection(key);
    if (!status.connected) {
      // Credentials were removed externally; clear cached in-memory snapshot immediately.
      snapshot = undefined;
      cockpitPresence = [];
      sessionPresence = [];
      activeProject = null;
      presenceUpdatedAt = null;
      sent = undefined;
      cachedDeviceCommands = [];
      remotePeerClient.reset();
    }
    return status;
  }

  /**
   * Whether `desktop disconnect` is removing the sign-in with this key. The
   * service then does not connect on it again, so nothing goes out on it,
   * until the command says it is done, another sign-in is the stored one, or
   * `DISCONNECT_HOLD_MS` has passed without the command finishing. A sign-in
   * that is given its local id meanwhile is still the one being removed.
   */
  function leavingNow(key: string | undefined): boolean {
    if (!leaving) return false;
    if (key !== undefined && sameSignIn(leaving.signIn, key) && monotonic() < leaving.until) return true;
    leaving = undefined;
    return false;
  }

  function clearOnDisconnect(): void {
    // Cloud may hold sessions from a push still going out, from the last one
    // it took, from one whose answer could not be read, or from one whose
    // withdrawal it has not taken yet.
    const unread = connectionKey !== undefined && unreadableAnswers.has(connectionKey) ? connectionKey : undefined;
    const pending = connectionKey !== undefined && withdrawal?.signIn === connectionKey ? connectionKey : undefined;
    const withdrawFrom = disconnected
      ? undefined
      : (pushingOn ?? (sent && sent.count > 0 ? sent.signIn : undefined) ?? unread ?? pending);
    disconnected = true;
    snapshot = undefined;
    feedUnsupported = undefined;
    feedAvailable = false;
    resetCloudState();
    connectionKey = undefined;
    cockpitPresence = [];
    sessionPresence = [];
    presenceUpdatedAt = null;
    cachedDeviceCommands = [];
    remotePeerClient.reset();
    stopPolling();
    clearShellRuntimeState(env);
    runtime = { v: 1, notifiedEpisodes: [], dismissedEpisodes: [] };
    if (withdrawFrom !== undefined) {
      // Never blocks or fails the local disconnect.
      presenceQueue = presenceQueue.catch(() => undefined).then(() => withdrawPresence(withdrawFrom));
    }
  }

  /**
   * Replace what Cloud holds with an empty list, which carries nothing about
   * a session. It goes out on the sign-in that got the sessions and on no
   * other: when that sign-in is gone nothing is sent, and Cloud's copy ends
   * with its lease. A try that Cloud fails to take is made again later,
   * `PRESENCE_WITHDRAW_ATTEMPTS` times in all. Never throws.
   */
  async function withdrawPresence(signIn: string, attempt = 1): Promise<void> {
    withdrawal = undefined;
    if (readSignIn().key !== signIn) return;
    try {
      await pushPresence([], signIn);
    } catch (error) {
      const kind = classifyShellError(error);
      if (kind !== "server" && kind !== "network") return;
      if (attempt < PRESENCE_WITHDRAW_ATTEMPTS) {
        withdrawal = { signIn, attempts: attempt, retryAt: now() + shellBackoffMs(attempt) };
        return;
      }
      note(
        "presence withdrawal",
        `MindGraph Cloud did not take the empty list that replaces the session presence it holds (${errorText(error)}); its copy ends with its lease.`,
      );
    }
  }

  /** Send a withdrawal Cloud failed to take again, once its wait is over. */
  async function retryWithdrawal(t: number): Promise<void> {
    if (!withdrawal || withdrawal.retryAt > t || backgroundBlock()) return;
    await withdrawPresence(withdrawal.signIn, withdrawal.attempts + 1);
  }

  /**
   * Bring Cloud's copy of session presence in line with `records`: asks Cloud
   * who can read presence when that is due, and sends only on the sign-in
   * that was asked. A `renewal` comes from the service's own schedule, not a
   * publisher: it only sends again what this sign-in's Cloud already took,
   * and asks nothing. Runs inside the presence queue.
   */
  async function syncPresence(
    records: SessionPresenceRecord[],
    hash: string,
    t: number,
    renewal = false,
  ): Promise<{ synced: boolean; error?: string }> {
    const outcome = await sendPresence(records, hash, t, renewal);
    await retryWithdrawal(t);
    return outcome;
  }

  async function sendPresence(
    records: SessionPresenceRecord[],
    hash: string,
    t: number,
    renewal: boolean,
  ): Promise<{ synced: boolean; error?: string }> {
    // Read the sign-in again: it may have been removed or replaced while this
    // waited behind an earlier push, and what the old sign-in's Cloud said
    // about presence does not carry over.
    const live = currentConnection();
    const signIn = connectionKey;
    if (!live.connected || signIn === undefined) {
      return { synced: false, error: "MindGraph disconnected during presence sync." };
    }
    const taken = sent?.signIn === signIn ? sent : undefined;
    const unrenewedFor = taken && taken.count > 0 && records.length > 0 ? since(taken, t) : 0;
    if (renewal) {
      if (!taken || unrenewedFor < renewWithinMs(taken) || presenceVisibleNow() !== "member") return { synced: false };
      // A publisher that stopped reporting is not renewed for ever: its sessions end with Cloud's lease.
      if (!reported || since(reported, t) >= PRESENCE_ACTIVE_WINDOW_MS) return { synced: false };
      // A renewal that failed is not tried again on every tick.
      if (renewalTried && since(renewalTried, t) < PRESENCE_RENEW_MIN_MS) return { synced: false };
    } else {
      // Unchanged presence is sent again only to renew its lease.
      const due = taken !== undefined && unrenewedFor >= Math.min(cadence().keepaliveMs, renewWithinMs(taken));
      if (taken?.hash === hash && !due) return { synced: true };
      await ensurePresenceVisibility(t);
    }
    // Held back, not lost: the next publish after the hold sends it.
    const held = presenceHold(t);
    if (held) return { synced: false, error: held };
    if (connectionKey !== signIn) {
      return { synced: false, error: "MindGraph's sign-in changed during presence sync; nothing was sent." };
    }
    pushingOn = signIn;
    const sentAt = mark(t);
    if (renewal) renewalTried = sentAt;
    try {
      const ack = await pushPresence(clonePresenceRecords(records), signIn);
      unreadableAnswers.delete(signIn);
      const said = ack ? ack.presenceVisibility : null;
      if (!opts.presencePrivate && said !== PRESENCE_VISIBILITY_MEMBER) {
        // Cloud took the push without saying that other members cannot read
        // it: replace what it now holds with an empty list, and send this
        // sign-in nothing more.
        contradicted(signIn, said === null ? "absent" : "other_value");
        if (records.length > 0) await withdrawPresence(signIn);
        return { synced: false, error: PRESENCE_CONTRADICTED_HOLD };
      }
      if (!disconnected && connectionKey === signIn) {
        sent = { ...sentAt, signIn, hash, count: records.length, ...(ack?.leaseMs ? { leaseMs: ack.leaseMs } : {}) };
      }
      // What Cloud has just taken stands in place of anything an empty list was to replace.
      if (withdrawal?.signIn === signIn) withdrawal = undefined;
      presenceRetry.failures = 0;
      presenceRetry.retryAt = 0;
      logged.delete("presence");
      return { synced: true };
    } catch (error) {
      if (error instanceof ShellHttpError && isViewerDenied(error.status, error.body)) {
        presenceRefusedUntil = t + DEVICE_ROUTE_RECHECK_MS;
        note(
          "presence",
          "MindGraph Cloud does not permit this member to publish session presence (read-only viewer).",
        );
      } else if (cloudFailure("presence", error) === "server") {
        presenceRetry.failures += 1;
        presenceRetry.retryAt = t + shellBackoffMs(presenceRetry.failures);
      }
      if (error instanceof PresenceAnswerUnreadableError) await unreadableAnswer(signIn, t);
      return {
        synced: false,
        error:
          boundedString(error instanceof Error ? error.message : String(error), 200) ||
          "Upstream presence sync failed.",
      };
    } finally {
      pushingOn = undefined;
    }
  }

  function filterBlockersForConnection(
    blockers: BlockerSummary[],
    status: DesktopConnectionStatus,
  ): BlockerSummary[] {
    return blockers.filter((b) => {
      if (b.work_state === "resolved") return false;
      if (status.orgId && b.org_id !== status.orgId) return false;
      return true;
    });
  }

  function buildSummary(): ShellSummaryResponse {
    const prefs = loadWidgetPreferences(env);
    const status = currentConnection();

    if (!status.connected) {
      return {
        connected: false,
        state: "signed_out",
        authMode: "none",
        syncedAt: null,
        cursor: null,
        memberId: null,
        enabledWidgets: [...prefs.enabledWidgets],
        notifyBlockers: prefs.notifyBlockers,
        dismissedEpisodes: [],
        widgets: emptyWidgets(),
        counts: emptyCounts(),
        feed: "unknown",
      };
    }

    const enabled = new Set<WidgetKind>(prefs.enabledWidgets);
    const widgets = emptyWidgets();
    const counts = emptyCounts();

    if (snapshot) {
      const blockers = filterBlockersForConnection(snapshot.blockers, status);
      if (enabled.has("objectives")) {
        widgets.objectives = snapshot.objectives.map((item) => ({ ...item }));
      }
      if (enabled.has("blockers")) {
        widgets.blockers = blockers.map((item) => ({ ...item }));
      }
      if (enabled.has("decisions")) {
        widgets.decisions = snapshot.decisions.map((item) => ({ ...item }));
      }
      if (enabled.has("updates")) {
        widgets.updates = snapshot.updates.map((item) => ({ ...item }));
      }
      if (enabled.has("tasks")) {
        widgets.tasks = snapshot.tasks.map((item) => ({ ...item }));
      }
      if (enabled.has("lanes")) {
        widgets.lanes = snapshot.lanes.map((item) => ({ ...item }));
      }
      // Counts come from the whole snapshot, whichever widgets are enabled.
      const all: ShellSummaryWidgets = { ...snapshot, blockers };
      for (const kind of WIDGET_KINDS) {
        counts[kind] = all[kind].length;
      }
    }

    const latestRuntime = loadShellRuntimeState(env);
    runtime = latestRuntime;
    const t = now();

    return {
      connected: true,
      state: connectionState(t),
      authMode: status.authMode,
      syncedAt: snapshot?.syncedAt ?? null,
      cursor: snapshot?.cursor ?? runtime.cursor ?? null,
      memberId: snapshot?.memberId ?? status.accountId ?? null,
      enabledWidgets: [...prefs.enabledWidgets],
      notifyBlockers: prefs.notifyBlockers,
      dismissedEpisodes: [...runtime.dismissedEpisodes],
      widgets,
      counts,
      feed: feedSupport(status),
      sync: syncStatus(t),
      presence: presenceStatus(t),
      ...(activeProject ? { activeProject: { ...activeProject } } : {}),
    };
  }

  async function runSyncOnce(): Promise<ShellSyncResult> {
    const { status: liveStatus, key: liveKey } = readSignIn();
    const beingRemoved = leavingNow(liveKey);
    if (!liveStatus.connected || liveKey === undefined || beingRemoved) {
      if (!beingRemoved) clearOnDisconnect();
      return {
        synced: false,
        connected: false,
        cursor: null,
        syncedAt: null,
        alertsDelivered: 0,
        openBlockers: 0,
      };
    }

    disconnected = false;
    noteConnection(liveKey);
    runtime = loadShellRuntimeState(env);

    // Nothing goes to Cloud while the sign-in needs renewing or the quota pause holds.
    const blocked = backgroundBlock();
    if (blocked) {
      return {
        synced: false,
        connected: true,
        cursor: snapshot?.cursor ?? null,
        syncedAt: snapshot?.syncedAt ?? null,
        alertsDelivered: 0,
        openBlockers: 0,
        state: blocked,
      };
    }

    const unsupportedResult: ShellSyncResult = {
      synced: false,
      connected: true,
      cursor: null,
      syncedAt: null,
      alertsDelivered: 0,
      openBlockers: 0,
      feed: "unsupported",
    };
    if (
      feedUnsupported &&
      feedUnsupported.baseUrl === liveStatus.baseUrl &&
      now() < feedUnsupported.recheckAt
    ) {
      return unsupportedResult;
    }

    const staleResult: ShellSyncResult = {
      synced: false,
      connected: false,
      cursor: null,
      syncedAt: null,
      alertsDelivered: 0,
      openBlockers: 0,
    };
    const attemptAt = now();
    feedSync.lastAttemptAt = attemptAt;
    let nextSnapshot: ShellSummarySnapshot;
    try {
      nextSnapshot = parseWidgetSnapshot(await fetchFeed());
    } catch (error) {
      if (!stillOn(liveKey)) return staleResult;
      if (error instanceof ShellFeedUnsupportedError) {
        feedUnsupported = {
          baseUrl: liveStatus.baseUrl,
          recheckAt: now() + FEED_UNSUPPORTED_RECHECK_MS,
        };
        feedAvailable = false;
        snapshot = undefined;
        return unsupportedResult;
      }
      const kind = cloudFailure("feed", error);
      feedSync.failures += 1;
      feedSync.failingSince ??= attemptAt;
      feedSync.lastError = { kind, message: errorText(error), at: attemptAt };
      throw error;
    }

    // If the sign-in was removed or replaced while fetchFeed was awaiting, discard the stale response.
    if (!stillOn(liveKey)) return staleResult;

    // Only an accepted snapshot makes the feed available.
    feedUnsupported = undefined;
    feedAvailable = true;
    feedSync.failures = 0;
    feedSync.failingSince = undefined;
    feedSync.lastError = undefined;
    feedSync.lastSuccessAt = now();
    logged.delete("feed");
    snapshot = nextSnapshot;

    const prefs = loadWidgetPreferences(env);
    const quiet = Boolean(await checkQuietMode());
    if (!stillOn(liveKey)) return staleResult;
    const scopedBlockers = liveStatus.orgId
      ? nextSnapshot.blockers.filter((b) => b.org_id === liveStatus.orgId)
      : nextSnapshot.blockers;

    const evaluation = evaluateBlockerInterruptions({
      blockers: scopedBlockers,
      currentMemberId: nextSnapshot.memberId || liveStatus.accountId || "",
      prefs,
      runtime: {
        ...runtime,
        cursor: nextSnapshot.cursor,
      },
      quietMode: quiet,
    });

    runtime = {
      ...evaluation.nextRuntime,
      cursor: nextSnapshot.cursor,
    };
    saveShellRuntimeState(runtime, env);

    for (const alert of evaluation.alerts) {
      await notify(alert);
    }

    return {
      synced: true,
      connected: true,
      cursor: nextSnapshot.cursor ?? null,
      syncedAt: nextSnapshot.syncedAt,
      alertsDelivered: evaluation.alerts.length,
      openBlockers: evaluation.openBlockers.length,
      feed: "available",
      state: "connected",
    };
  }

  function syncNow(): Promise<ShellSyncResult> {
    const task = syncQueue.then(() => runSyncOnce());
    syncQueue = task.catch(() => undefined);
    return task;
  }

  /**
   * The daemon's cadence: the work feed every minute while a coding session
   * reports presence or the bar panel is open, every 10 minutes otherwise
   * (5 and 30 with `shell-cadence slow`), doubling up to 30 minutes after a
   * refusal or a server error. Signed-out, needs-sign-in and quota-paused
   * ticks make no network call.
   */
  function syncIfDue(): Promise<ShellSyncResult | undefined> {
    const t = now();
    if (feedSync.lastAttemptAt !== undefined && t - feedSync.lastAttemptAt < feedIntervalMs(t)) {
      return Promise.resolve(undefined);
    }
    return syncNow();
  }

  async function handleRpcRequest(raw: unknown, signal?: AbortSignal): Promise<ShellRpcResponse> {
    if (!isRecord(raw)) {
      return {
        id: null,
        ok: false,
        error: { code: "invalid_request", message: "Request must be a JSON object." },
      };
    }

    const id =
      typeof raw.id === "string" || typeof raw.id === "number" ? raw.id : null;
    const method = typeof raw.method === "string" ? raw.method : "";
    const params = isRecord(raw.params) ? raw.params : {};

    try {
      switch (method) {
        case "ping": {
          const status = currentConnection();
          const result: ShellPingResponse = {
            connected: status.connected,
            authMode: status.authMode,
            syncedAt: status.connected ? (snapshot?.syncedAt ?? null) : null,
            cursor: status.connected ? (snapshot?.cursor ?? runtime.cursor ?? null) : null,
          };
          return { id, ok: true, result };
        }

        // Local peer broker RPCs: strictly bypass `currentConnection().connected`
        // so same-machine peer sessions work offline and under API keys.
        case "register_peer":
          return { id, ok: true, result: peerBroker.registerPeer(params) };
        case "heartbeat_peer":
          return { id, ok: true, result: peerBroker.heartbeatPeer(params) };
        case "unregister_peer":
          return { id, ok: true, result: peerBroker.unregisterPeer(params) };
        case "unregister_checkout":
          return { id, ok: true, result: peerBroker.unregisterCheckout(params) };
        case "unregister_namespace":
          return { id, ok: true, result: peerBroker.unregisterNamespace(params) };
        case "resolve_peer_by_pid":
          return { id, ok: true, result: peerBroker.resolvePeerByPid(params) };
        case "list_peers":
          return { id, ok: true, result: await peerBroker.listPeers(params) };
        case "send_peer_message":
          return { id, ok: true, result: await peerBroker.sendPeerMessage(params, signal) };
        case "lease_peer_inbox":
          return { id, ok: true, result: peerBroker.leasePeerInbox(params) };
        case "ack_peer_message":
          return { id, ok: true, result: peerBroker.ackPeerMessage(params) };
        case "subscribe_peer_inbox":
          return { id, ok: true, result: await peerBroker.subscribePeerInbox(params, signal) };
        case "set_peers_paused":
          return { id, ok: true, result: peerBroker.setPeersPaused(params) };
        case "get_peers_status":
          return {
            id,
            ok: true,
            result: {
              ...peerBroker.getPeersStatus(params),
              remote_stream_active: remotePeerClient.isStreamActive(),
            },
          };

        case "get_summary": {
          // If an ephemeral daemon receives a widget summary request, enable polling.
          if (ephemeral && !pollTimer && pollIntervalMs > 0) startPolling();
          // The bar panel asks with panel "open" while it is open.
          if (params.panel === "open" && currentConnection().connected) notePanelOpen();
          return { id, ok: true, result: buildSummary() };
        }

        case "report_active_project": {
          const status = currentConnection();
          if (!status.connected) {
            return {
              id,
              ok: false,
              error: { code: "signed_out", message: "MindGraph is signed out." },
            };
          }
          const rawName = typeof params?.name === "string" ? params.name.trim() : "";
          if (!rawName || rawName.length > 200) {
            return {
              id,
              ok: false,
              error: { code: "invalid_params", message: "name must be a non-empty string." },
            };
          }
          activeProject = {
            name: rawName,
            ...(typeof params?.repo_id === "string" && params.repo_id.trim()
              ? { repo_id: params.repo_id.trim().slice(0, 256) }
              : {}),
            ...(typeof params?.space_uid === "string" && params.space_uid.trim()
              ? { space_uid: params.space_uid.trim().slice(0, 256) }
              : {}),
            ...(typeof params?.harness === "string" && params.harness.trim()
              ? { harness: params.harness.trim().slice(0, 64) }
              : {}),
            reportedAt: new Date().toISOString(),
          };
          return { id, ok: true, result: { activeProject } };
        }

        case "get_preferences": {
          return { id, ok: true, result: loadWidgetPreferences(env) };
        }

        case "set_preferences": {
          const current = loadWidgetPreferences(env);
          let enabledWidgets = current.enabledWidgets;
          let notifyBlockers = current.notifyBlockers;

          if ("enabledWidgets" in params) {
            if (
              !Array.isArray(params.enabledWidgets) ||
              !params.enabledWidgets.every((w) => typeof w === "string")
            ) {
              return {
                id,
                ok: false,
                error: {
                  code: "invalid_params",
                  message: "enabledWidgets must be an array of widget names.",
                },
              };
            }
            enabledWidgets = params.enabledWidgets as WidgetKind[];
          }

          if ("notifyBlockers" in params) {
            if (typeof params.notifyBlockers !== "boolean") {
              return {
                id,
                ok: false,
                error: {
                  code: "invalid_params",
                  message: "notifyBlockers must be a boolean.",
                },
              };
            }
            notifyBlockers = params.notifyBlockers;
          }

          const saved = saveWidgetPreferences({ enabledWidgets, notifyBlockers }, env);
          return { id, ok: true, result: saved };
        }

        case "dismiss_blocker": {
          const org_id = typeof params.org_id === "string" ? params.org_id : "";
          const blocker_id = typeof params.blocker_id === "string" ? params.blocker_id : "";
          const blocking_episode =
            typeof params.blocking_episode === "string" ? params.blocking_episode : "";

          if (!org_id || !blocker_id || !blocking_episode) {
            return {
              id,
              ok: false,
              error: {
                code: "invalid_params",
                message: "dismiss_blocker requires org_id, blocker_id, and blocking_episode.",
              },
            };
          }

          const target = { org_id, blocker_id, blocking_episode };
          const latest = loadShellRuntimeState(env);
          runtime = dismissBlockerAlert(latest, target);
          saveShellRuntimeState(runtime, env);
          return {
            id,
            ok: true,
            result: {
              dismissed: true,
              dedupeKey: blockerEpisodeKey(target),
              dismissedEpisodes: [...runtime.dismissedEpisodes],
            },
          };
        }

        case "list_work_targets": {
          const status = currentConnection();
          const result: ShellWorkTargetsResponse = !status.connected
            ? {
                connected: false,
                deviceId,
                syncedAt: null,
                objectives: [],
                lanes: [],
                tasks: [],
                decisions: [],
              }
            : {
                connected: true,
                deviceId,
                syncedAt: snapshot?.syncedAt ?? null,
                objectives: snapshot ? snapshot.objectives.map((item) => ({ ...item })) : [],
                lanes: snapshot ? snapshot.lanes.map((item) => ({ ...item })) : [],
                tasks: snapshot ? snapshot.tasks.map((item) => ({ ...item })) : [],
                decisions: snapshot ? snapshot.decisions.map((item) => ({ ...item })) : [],
              };
          return { id, ok: true, result };
        }

        case "publish_session_presence": {
          const status = currentConnection();
          if (!status.connected) {
            return {
              id,
              ok: false,
              error: {
                code: "not_connected",
                message: "MindGraph is not connected; session presence was not stored.",
              },
            };
          }
          if (!Array.isArray(params.sessions)) {
            return {
              id,
              ok: false,
              error: {
                code: "invalid_params",
                message: "publish_session_presence requires a sessions array.",
              },
            };
          }
          const sanitized: SessionPresenceRecord[] = [];
          for (const item of params.sessions.slice(0, 64)) {
            const rec = sanitizeSessionPresence(item);
            if (rec) sanitized.push(rec);
          }
          const nowMs = now();
          const updatedAt = new Date(nowMs).toISOString();
          cockpitPresence = sanitized;
          const merged = buildMergedPresence();
          sessionPresence = merged;
          presenceUpdatedAt = updatedAt;
          presenceUpdatedAtMs = nowMs;
          reported = mark(nowMs);
          const payloadHash = hashPresencePayload(merged);
          let outcome: { synced: boolean; error?: string } = { synced: true };
          const pushTask = presenceQueue
            .catch(() => undefined)
            .then(async () => {
              outcome = await syncPresence(merged, payloadHash, nowMs);
            });
          presenceQueue = pushTask;
          await pushTask;

          const result: ShellPublishPresenceResult = {
            accepted: sanitized.length,
            deviceId,
            updatedAt,
            cloudSynced: outcome.synced,
            ...(outcome.error ? { cloudError: outcome.error } : {}),
          };
          return { id, ok: true, result };
        }

        case "get_session_presence": {
          const status = currentConnection();
          const result: ShellPresenceResponse = !status.connected
            ? {
                connected: false,
                deviceId,
                updatedAt: null,
                sessions: [],
              }
            : {
                connected: true,
                deviceId,
                updatedAt: presenceUpdatedAt,
                sessions: clonePresenceRecords(sessionPresence),
              };
          return { id, ok: true, result };
        }

        case "bind_session_target": {
          const status = currentConnection();
          if (!status.connected || status.authMode === "loopback") {
            return {
              id,
              ok: false,
              error: { code: "not_connected", message: "MindGraph is not connected." },
            };
          }
          const held = controlHold();
          if (held) return { id, ok: false, error: held };
          const sessionId = sanitizePathSegmentId(params.session_id, 128);
          const expectedVersion =
            typeof params.expected_binding_version === "number" &&
            Number.isInteger(params.expected_binding_version) &&
            params.expected_binding_version >= 1
              ? params.expected_binding_version
              : NaN;
          if (!sessionId || !Number.isFinite(expectedVersion)) {
            return {
              id,
              ok: false,
              error: {
                code: "invalid_params",
                message:
                  "bind_session_target requires valid session_id and positive integer expected_binding_version.",
              },
            };
          }
          const result = await bindSessionTarget({
            session_id: sessionId,
            objective_uid:
              typeof params.objective_uid === "string"
                ? boundedString(params.objective_uid, 96) || null
                : null,
            lane_id:
              typeof params.lane_id === "string" ? boundedString(params.lane_id, 96) || null : null,
            ticket_uid:
              typeof params.ticket_uid === "string"
                ? boundedString(params.ticket_uid, 96) || null
                : null,
            binding_kind:
              typeof params.binding_kind === "string"
                ? boundedString(params.binding_kind, 32)
                : undefined,
            binding_source:
              typeof params.binding_source === "string"
                ? boundedString(params.binding_source, 32)
                : undefined,
            expected_binding_version: expectedVersion,
            handoff: Boolean(params.handoff),
          });
          return { id, ok: true, result };
        }

        case "enqueue_session_command": {
          const status = currentConnection();
          if (!status.connected || status.authMode === "loopback") {
            return {
              id,
              ok: false,
              error: { code: "not_connected", message: "MindGraph is not connected." },
            };
          }
          const held = controlHold();
          if (held) return { id, ok: false, error: held };
          const sessionId = sanitizePathSegmentId(params.session_id, 128);
          const commandType = boundedString(params.command_type, 32);
          const idempotencyKey =
            boundedString(params.idempotency_key, 128) || `cmd-${crypto.randomUUID()}`;
          if (
            !sessionId ||
            !["bind_target", "steer", "pause", "resume", "handoff_ticket"].includes(commandType)
          ) {
            return {
              id,
              ok: false,
              error: {
                code: "invalid_params",
                message:
                  "enqueue_session_command requires valid session_id and valid command_type.",
              },
            };
          }
          const result = await enqueueSessionCommand({
            session_id: sessionId,
            command_type: commandType as ShellEnqueueCommandParams["command_type"],
            payload: stripCwdFromObject(params.payload ?? {}),
            idempotency_key: idempotencyKey,
            expires_in_seconds:
              typeof params.expires_in_seconds === "number" &&
              Number.isFinite(params.expires_in_seconds)
                ? params.expires_in_seconds
                : undefined,
          });
          return { id, ok: true, result };
        }

        case "poll_device_commands": {
          const status = currentConnection();
          if (!status.connected || status.authMode === "loopback") {
            return {
              id,
              ok: true,
              result: {
                connected: false,
                device_id: deviceId,
                commands: [],
                expired_count: 0,
              },
            };
          }
          // The watcher asks every few seconds; Cloud is asked at most once per
          // window, and never while the sign-in needs renewing or quota pauses.
          const t = now();
          const answer = (commands: ExecutionCommandRecord[], expired = 0) => ({
            id,
            ok: true as const,
            result: {
              connected: true,
              device_id: commandPoll.deviceId || deviceId,
              commands: commands.map((c) => ({ ...c })),
              expired_count: expired,
            },
          });
          if (backgroundBlock()) return answer([]);
          const lastPoll = commandPoll.lastAttemptAt;
          if (lastPoll !== undefined && t - lastPoll < commandPoll.windowMs) return answer(cachedDeviceCommands);
          commandPoll.lastAttemptAt = t;
          const askedOn = connectionKey;
          const stale = {
            id,
            ok: true as const,
            result: { connected: false, device_id: deviceId, commands: [], expired_count: 0 },
          };
          const backOff = () => {
            commandPoll.failures += 1;
            commandPoll.windowMs = Math.max(shellBackoffMs(commandPoll.failures), SHELL_MIN_POLL_MS);
            cachedDeviceCommands = [];
          };
          let polled: Awaited<ReturnType<typeof pollDeviceCommands>>;
          try {
            polled = await pollDeviceCommands(Boolean(params.include_recent));
          } catch (error) {
            if (!stillOn(askedOn)) return stale;
            const kind = cloudFailure("commands", error);
            if (kind === "network") {
              commandPoll.windowMs = Math.max(cadence().activeMs, SHELL_MIN_POLL_MS);
              cachedDeviceCommands = [];
            } else {
              backOff();
            }
            // A server, network, sign-in or quota failure is "no commands for now".
            if (kind === "http" || kind === "other") throw error;
            return answer([]);
          }
          if (!stillOn(askedOn)) return stale;
          if (polled.available === false) {
            backOff();
            note(
              "commands",
              "MindGraph Cloud offers no device command queue to this sign-in yet; polling backs off up to 30 minutes.",
            );
            return answer([]);
          }
          // Success: back to the shortest window, and the device routes work again.
          commandPoll.failures = 0;
          commandPoll.windowMs = Math.max(cadence().activeMs, SHELL_MIN_POLL_MS);
          commandPoll.deviceId = polled.device_id || deviceId;
          deviceRoutes.unavailableUntil = 0;
          logged.delete("commands");
          logged.delete("device routes");
          cachedDeviceCommands = polled.commands.map((c) => ({ ...c }));
          return answer(cachedDeviceCommands, polled.expired_count ?? 0);
        }

        case "ack_device_command": {
          const status = currentConnection();
          if (!status.connected || status.authMode === "loopback") {
            return {
              id,
              ok: false,
              error: { code: "not_connected", message: "MindGraph is not connected." },
            };
          }
          const held = controlHold();
          if (held) return { id, ok: false, error: held };
          const commandId = sanitizePathSegmentId(params.command_id, 128);
          const ackStatus = boundedString(params.status, 32);
          if (
            !commandId ||
            !["delivered", "acknowledged", "rejected", "failed"].includes(ackStatus)
          ) {
            return {
              id,
              ok: false,
              error: {
                code: "invalid_params",
                message: "ack_device_command requires valid command_id and valid status.",
              },
            };
          }
          const updated = await ackDeviceCommand({
            command_id: commandId,
            status: ackStatus as ShellAckCommandParams["status"],
            receipt: isRecord(params.receipt) ? stripCwdFromObject(params.receipt) : undefined,
          });
          cachedDeviceCommands = cachedDeviceCommands.filter((c) => c.command_id !== commandId);
          return { id, ok: true, result: updated };
        }

        case "promote_session_to_ticket": {
          const status = currentConnection();
          if (!status.connected || status.authMode === "loopback") {
            return {
              id,
              ok: false,
              error: { code: "not_connected", message: "MindGraph is not connected." },
            };
          }
          const held = controlHold();
          if (held) return { id, ok: false, error: held };
          const sessionId = sanitizePathSegmentId(params.session_id, 128);
          const projectUid = boundedString(params.project_uid, 96);
          if (!sessionId || !projectUid) {
            return {
              id,
              ok: false,
              error: {
                code: "invalid_params",
                message: "promote_session_to_ticket requires valid session_id and project_uid.",
              },
            };
          }
          const result = await promoteSessionTicket({
            session_id: sessionId,
            project_uid: projectUid,
            title:
              typeof params.title === "string"
                ? boundedString(params.title, 160) || undefined
                : undefined,
            lane_id:
              typeof params.lane_id === "string"
                ? boundedString(params.lane_id, 96) || undefined
                : undefined,
          });
          return { id, ok: true, result };
        }

        case "sync": {
          const result = await syncNow();
          return { id, ok: true, result };
        }

        case "disconnect": {
          // `withdraw` comes from a caller that is about to remove the stored
          // sign-in, which is still there: the next tick must not connect on
          // it again and send its sessions. The plain request that follows
          // says the sign-in is gone.
          const stored = params.withdraw === true ? readSignIn().key : undefined;
          leaving = stored === undefined ? undefined : { signIn: stored, until: monotonic() + DISCONNECT_HOLD_MS };
          clearOnDisconnect();
          peerBroker.unregisterNamespace({ all: true });
          // Such a caller is answered only once the withdrawal has gone out
          // with the sign-in, or been given up.
          if (params.withdraw === true) await presenceQueue.catch(() => undefined);
          return { id, ok: true, result: { disconnected: true } };
        }

        default:
          return {
            id,
            ok: false,
            error: {
              code: "method_not_found",
              message: `Unknown method: ${method || "(empty)"}`,
            },
          };
      }
    } catch (error) {
      if (error instanceof PeerBrokerError) {
        return { id, ok: false, error: { code: error.code, message: boundedString(error.message, 240) } };
      }
      if (error instanceof DesktopSignInRequiredError) {
        return { id, ok: false, error: { code: error.code, message: boundedString(error.message, 240) } };
      }
      if (error instanceof ShellHttpError) {
        if (isQuotaExceeded(error.status, error.body)) pauseForQuota(error.body);
        return {
          id,
          ok: false,
          error: {
            code: error.code ?? `http_${error.status}`,
            message: boundedString(error.message, 240) || "Request failed.",
          },
        };
      }
      if (error instanceof ShellRpcStatusError) {
        if (error.code === "quota_exceeded") pauseForQuota();
        return {
          id,
          ok: false,
          error: {
            code: error.code,
            message: boundedString(error.message, 240) || "Request failed.",
          },
        };
      }
      return {
        id,
        ok: false,
        error: {
          code: "internal_error",
          message:
            boundedString(error instanceof Error ? error.message : String(error), 240) ||
            "Internal error.",
        },
      };
    }
  }

  function handleConnection(socket: net.Socket): void {
    activeSockets.add(socket);
    socket.setEncoding("utf8");
    const abort = new AbortController();
    let buffer = "";
    let chain: Promise<void> = Promise.resolve();

    const writeResponse = (response: ShellRpcResponse) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify(response)}\n`);
      }
    };

    const processLine = (line: string) => {
      chain = chain.then(async () => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          writeResponse({
            id: null,
            ok: false,
            error: { code: "parse_error", message: "Malformed JSON request." },
          });
          return;
        }
        activeRpcCount += 1;
        try {
          const response = await handleRpcRequest(parsed, abort.signal);
          writeResponse(response);
        } finally {
          activeRpcCount -= 1;
        }
      });
    };

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_RPC_LINE_BYTES) {
        writeResponse({
          id: null,
          ok: false,
          error: { code: "invalid_request", message: "Request exceeds maximum size." },
        });
        socket.destroy();
        return;
      }
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        processLine(line);
        newlineIndex = buffer.indexOf("\n");
      }
    });

    socket.on("end", () => {
      if (buffer.trim().length > 0) {
        processLine(buffer);
        buffer = "";
      }
    });

    socket.on("close", () => {
      abort.abort();
      activeSockets.delete(socket);
    });

    socket.on("error", () => {
      abort.abort();
      activeSockets.delete(socket);
    });
  }

  function unlinkSocketIfOwned(): void {
    if (boundIno === undefined) {
      fs.rmSync(sockPath, { force: true });
      return;
    }
    try {
      const stat = fs.statSync(sockPath);
      if (stat.ino === boundIno) {
        fs.unlinkSync(sockPath);
      }
    } catch {
      // Already gone or replaced.
    }
  }

  function stopEphemeralIdleTimer(): void {
    if (ephemeralIdleTimer) {
      clearInterval(ephemeralIdleTimer);
      ephemeralIdleTimer = undefined;
    }
  }

  function startEphemeralIdleTimer(): void {
    stopEphemeralIdleTimer();
    if (!ephemeral || !running) return;
    const checkEveryMs = Math.min(5_000, Math.max(25, Math.floor(ephemeralIdleMs / 4)));
    ephemeralIdleTimer = setInterval(() => {
      if (!running) return;
      // Keep Cloud presence leases alive on --ephemeral `mindgraph-cli` installs
      // while >= 1 local peer session is live, without enabling widget polling.
      const activeNs = activeDeviceGrantTenantNs();
      if (activeNs && peerBroker.livePeerCountForTenant(activeNs) > 0) {
        void renewPresenceIfDue().catch(() => undefined);
        return;
      }
      if (activeRpcCount > 0) return;
      if (!peerBroker.isIdleFor(ephemeralIdleMs)) return;
      const lockPath = peerBrokerLockPath(sockPath);
      if (!acquirePeerBrokerLock(lockPath)) return;
      // Re-check idle state under peer-broker.lock before closing.
      if (!running || activeRpcCount > 0 || !peerBroker.isIdleFor(ephemeralIdleMs)) {
        releasePeerBrokerLock(lockPath);
        return;
      }
      void stop()
        .finally(() => {
          releasePeerBrokerLock(lockPath);
          opts.onEphemeralExit?.();
        });
    }, checkEveryMs);
    ephemeralIdleTimer.unref?.();
  }

  async function start(): Promise<void> {
    if (running) return;

    const dir = path.dirname(sockPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    await removeStaleSocket(sockPath, ephemeral);

    // In --ephemeral mode, bind on a short sibling path (`.s.<6-hex>`, shorter
    // than `shell.sock` so it never exceeds AF_UNIX sun_path), set mode 0600,
    // then atomically rename into `sockPath`. This eliminates both the pre-chmod
    // permission race and libuv's unconditional unlink of `_pipeName` during
    // `srv.close()`, making inode-fenced idle exit exact.
    const listenTarget = ephemeral
      ? path.join(dir, `.s.${crypto.randomBytes(3).toString("hex")}`)
      : sockPath;
    const srv = net.createServer(handleConnection);
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        srv.removeListener("listening", onListening);
        if (ephemeral) fs.rmSync(listenTarget, { force: true });
        reject(err);
      };
      const onListening = () => {
        srv.removeListener("error", onError);
        try {
          fs.chmodSync(listenTarget, 0o600);
          if (ephemeral) fs.renameSync(listenTarget, sockPath);
          boundIno = fs.statSync(sockPath).ino;
          resolve();
        } catch (err) {
          if (ephemeral) fs.rmSync(listenTarget, { force: true });
          srv.close(() => reject(err));
        }
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      // Unix domain socket path ONLY — never bind any TCP port.
      srv.listen(listenTarget);
    });

    server = srv;
    running = true;
    runtime = loadShellRuntimeState(env);
    if (!ephemeral) {
      startPolling();
    } else {
      startEphemeralIdleTimer();
    }
  }

  async function stop(): Promise<void> {
    stopPolling();
    stopEphemeralIdleTimer();
    remotePeerClient.stop();
    peerBroker.shutdown();
    const srv = server;
    server = undefined;
    running = false;

    for (const sock of activeSockets) {
      sock.destroy();
    }
    activeSockets.clear();

    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    unlinkSocketIfOwned();
  }

  async function refreshTokenIfDue(): Promise<boolean> {
    if (disconnected || tokenRenewal.inFlight || now() < tokenRenewal.retryAt) return false;
    tokenRenewal.inFlight = true;
    try {
      const refreshed = await refreshTokenAhead();
      tokenRenewal.failures = 0;
      tokenRenewal.retryAt = 0;
      logged.delete("token");
      return refreshed;
    } catch (error) {
      tokenRenewal.failures += 1;
      tokenRenewal.retryAt = now() + Math.min(shellBackoffMs(tokenRenewal.failures), TOKEN_RETRY_MAX_MS);
      note("token", `Could not renew the sign-in ahead of expiry: ${errorText(error)}`);
      return false;
    } finally {
      tokenRenewal.inFlight = false;
    }
  }

  async function refreshRecognitionsIfDue(): Promise<number> {
    if (disconnected || recognitionInFlight) return 0;
    const status = currentConnection();
    if (!status.connected || status.authMode !== "device_grant" || backgroundBlock()) return 0;
    const t = now();
    // The repository the MCP server last reported (report_active_project),
    // and those of active presence sessions.
    const active = new Set<string>();
    if (activeProject?.repo_id) active.add(activeProject.repo_id);
    if (presenceActive(t)) for (const record of sessionPresence) active.add(record.repo_id);
    if (!active.size) return 0;
    const due = [...new Set(
      loadRecognitionEntries(env)
        .filter((entry) => active.has(entry.origin))
        .map((entry) => entry.root),
    )].filter((root) => t - (recognitionCheckedAt.get(root) ?? -Infinity) >= RECOGNITION_REFRESH_MS);
    if (!due.length) return 0;
    recognitionInFlight = true;
    try {
      for (const root of due) {
        recognitionCheckedAt.set(root, t);
        try {
          await refreshRecognition(root);
        } catch (error) {
          note("recognition", `Could not re-check a recognised repository: ${errorText(error)}`);
        }
      }
    } finally {
      recognitionInFlight = false;
    }
    return due.length;
  }

  function renewPresenceIfDue(): Promise<boolean> {
    const task = presenceQueue
      .catch(() => undefined)
      .then(async () => {
        const t = now();
        const merged = buildMergedPresence();
        sessionPresence = merged;
        const activeNs = activeDeviceGrantTenantNs();
        if (activeNs && peerBroker.livePeerCountForTenant(activeNs) > 0) {
          reported = mark(t);
        }
        return (await syncPresence(merged, hashPresencePayload(merged), t, true)).synced;
      });
    presenceQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  function getState(): ShellDaemonState {
    const status = currentConnection();
    return {
      running,
      socketPath: sockPath,
      connected: status.connected,
      authMode: status.authMode,
      cursor: status.connected ? (snapshot?.cursor ?? runtime.cursor) : undefined,
      syncedAt: status.connected ? snapshot?.syncedAt : undefined,
      snapshot: status.connected && snapshot ? cloneSnapshot(snapshot) : undefined,
      runtime: cloneRuntime(runtime),
      pollingActive: pollTimer !== undefined,
    };
  }

  return {
    socketPath: sockPath,
    start,
    stop,
    syncNow,
    syncIfDue,
    refreshTokenIfDue,
    refreshRecognitionsIfDue,
    renewPresenceIfDue,
    clearOnDisconnect,
    getState,
  };
}

/**
 * Lightweight client helper for Omarchy widgets and CLI commands to query
 * the user-level shell daemon over its Unix domain socket.
 */
export async function queryShellDaemon<T = unknown>(
  socketPath: string,
  request: ShellRpcRequest,
  /** How long to wait for the answer, in milliseconds, or a signal that ends the wait. */
  wait: number | AbortSignal = 5_000,
): Promise<ShellRpcResponse<T>> {
  if (!path.isAbsolute(socketPath)) {
    throw new Error(`queryShellDaemon requires an absolute Unix socket path, got: ${socketPath}`);
  }
  const waited = (ms?: number) => new Error(`Timed out waiting for shell daemon response${ms === undefined ? "" : ` after ${ms}ms`}.`);
  if (typeof wait !== "number" && wait.aborted) throw waited();

  return new Promise<ShellRpcResponse<T>>((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    socket.setEncoding("utf8");

    let settled = false;
    let buffer = "";

    const cleanup = () => {
      clearTimeout(timer);
      if (typeof wait !== "number") wait.removeEventListener("abort", giveUp);
      socket.removeAllListeners();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };

    const succeed = (response: ShellRpcResponse<T>) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.end();
      resolve(response);
    };

    const giveUp = () => fail(waited(typeof wait === "number" ? wait : undefined));
    const timer = typeof wait === "number" ? setTimeout(giveUp, wait) : undefined;
    if (typeof wait !== "number") wait.addEventListener("abort", giveUp, { once: true });

    socket.once("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx === -1) return;
      const line = buffer.slice(0, newlineIdx).trim();
      try {
        const parsed = JSON.parse(line) as ShellRpcResponse<T>;
        succeed(parsed);
      } catch {
        fail(new Error("Received invalid JSON response from shell daemon."));
      }
    });

    socket.once("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });

    socket.once("close", () => {
      if (!settled) {
        const trimmed = buffer.trim();
        if (trimmed) {
          try {
            const parsed = JSON.parse(trimmed) as ShellRpcResponse<T>;
            succeed(parsed);
            return;
          } catch {
            // Fall through to premature close error.
          }
        }
        fail(new Error("Shell daemon closed connection before sending a response."));
      }
    });
  });
}
