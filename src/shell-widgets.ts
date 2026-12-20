import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mindgraphConfigDir, mindgraphRuntimeDir } from "./hook-env.js";

/**
 * Omarchy Shell Plugin — Widget preferences, cached summary state, and
 * blocker interruption deduplication engine.
 *
 * Enforces the Work Dashboard interruption contract:
 * - Six independently selectable widgets: objectives, blockers, decisions,
 *   updates, tasks, lanes.
 * - Hiding the Blockers widget and muting interruptions are independent choices.
 * - Desktop notifications fire ONLY when work has actually stopped, the lane is
 *   active, the signed-in member is the required responder, notifications are
 *   enabled, and quiet mode is off.
 * - Deduplicated by (org_id, blocker_id, blocking_episode) across reconnects
 *   and widgets. Dismissing a notification never resolves the blocker.
 */

export const WIDGET_KINDS = [
  "objectives",
  "blockers",
  "decisions",
  "updates",
  "tasks",
  "lanes",
] as const;

export type WidgetKind = (typeof WIDGET_KINDS)[number];

export interface WidgetPreferences {
  v: 1;
  enabledWidgets: WidgetKind[];
  notifyBlockers: boolean;
}

export interface BlockerSummary {
  org_id: string;
  blocker_id: string;
  blocking_episode: string;
  story_uid: string;
  lane_id: string;
  lane_state: "active" | "suspended";
  work_state: "stopped" | "running" | "awaiting_acknowledgement" | "resolved";
  required_responder_id: string;
  question: string;
  thread_url: string;
}

export interface BlockerAlert {
  dedupeKey: string;
  blocker: BlockerSummary;
}

export interface ShellRuntimeState {
  v: 1;
  cursor?: string;
  /** Dedupe keys `(org_id:blocker_id:blocking_episode)` already notified. */
  notifiedEpisodes: string[];
  /** Dedupe keys dismissed by the user (blocker stays open in widgets/feed). */
  dismissedEpisodes: string[];
  updatedAt?: string;
}

export const DEFAULT_WIDGET_PREFERENCES: WidgetPreferences = {
  v: 1,
  enabledWidgets: ["blockers", "decisions", "lanes"],
  notifyBlockers: true,
};

const PREFS_FILENAME = "desktop-widgets.json";
const RUNTIME_STATE_FILENAME = "widget-cache.json";

export function widgetPreferencesPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphConfigDir(env).dir, PREFS_FILENAME);
}

export function shellRuntimeStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphRuntimeDir(env), RUNTIME_STATE_FILENAME);
}

function writeAtomicJson(file: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

export function loadWidgetPreferences(env: NodeJS.ProcessEnv = process.env): WidgetPreferences {
  // Resolved outside the try: a refused home throws, never reads as defaults.
  const file = widgetPreferencesPath(env);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const validSet = new Set<string>(WIDGET_KINDS);
    const enabled = Array.isArray(parsed.enabledWidgets)
      ? [...new Set(parsed.enabledWidgets.filter((w): w is WidgetKind => typeof w === "string" && validSet.has(w)))]
      : [...DEFAULT_WIDGET_PREFERENCES.enabledWidgets];
    return {
      v: 1,
      enabledWidgets: enabled,
      notifyBlockers: typeof parsed.notifyBlockers === "boolean" ? parsed.notifyBlockers : true,
    };
  } catch {
    return {
      v: 1,
      enabledWidgets: [...DEFAULT_WIDGET_PREFERENCES.enabledWidgets],
      notifyBlockers: DEFAULT_WIDGET_PREFERENCES.notifyBlockers,
    };
  }
}

export function saveWidgetPreferences(
  prefs: Omit<WidgetPreferences, "v">,
  env: NodeJS.ProcessEnv = process.env,
): WidgetPreferences {
  const validSet = new Set<string>(WIDGET_KINDS);
  const normalized: WidgetPreferences = {
    v: 1,
    enabledWidgets: [...new Set(prefs.enabledWidgets.filter((w) => validSet.has(w)))],
    notifyBlockers: Boolean(prefs.notifyBlockers),
  };
  writeAtomicJson(widgetPreferencesPath(env), normalized);
  return normalized;
}

export function loadShellRuntimeState(env: NodeJS.ProcessEnv = process.env): ShellRuntimeState {
  const file = shellRuntimeStatePath(env);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return {
      v: 1,
      cursor: typeof parsed.cursor === "string" ? parsed.cursor : undefined,
      notifiedEpisodes: Array.isArray(parsed.notifiedEpisodes)
        ? parsed.notifiedEpisodes.filter((k): k is string => typeof k === "string")
        : [],
      dismissedEpisodes: Array.isArray(parsed.dismissedEpisodes)
        ? parsed.dismissedEpisodes.filter((k): k is string => typeof k === "string")
        : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined,
    };
  } catch {
    return { v: 1, notifiedEpisodes: [], dismissedEpisodes: [] };
  }
}

export function saveShellRuntimeState(
  state: ShellRuntimeState,
  env: NodeJS.ProcessEnv = process.env,
): void {
  writeAtomicJson(shellRuntimeStatePath(env), {
    ...state,
    v: 1,
    updatedAt: new Date().toISOString(),
  });
}

export function clearShellRuntimeState(env: NodeJS.ProcessEnv = process.env): void {
  fs.rmSync(shellRuntimeStatePath(env), { force: true });
}

/**
 * How often the shell daemon talks to MindGraph Cloud. Every authenticated
 * request counts against the organization's monthly API calls, so `slow`
 * trades freshness for fewer calls.
 */
export type ShellCadence = "normal" | "slow";
export const SHELL_CADENCE_NAMES: readonly ShellCadence[] = ["normal", "slow"];

export interface ShellCadenceTimings {
  /** Work-feed interval while a coding session reports presence or the bar panel is open. */
  activeMs: number;
  /** Work-feed interval otherwise. */
  idleMs: number;
  /** Re-send unchanged session presence this often, so Cloud keeps listing
   * it. Cloud drops a session 180 s after its last renewal. */
  keepaliveMs: number;
}

export const SHELL_CADENCES: Record<ShellCadence, ShellCadenceTimings> = {
  normal: { activeMs: 60_000, idleMs: 10 * 60_000, keepaliveMs: 60_000 },
  slow: { activeMs: 5 * 60_000, idleMs: 30 * 60_000, keepaliveMs: 2 * 60_000 },
};

const CADENCE_FILENAME = "shell-cadence.json";

export function shellCadencePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mindgraphConfigDir(env).dir, CADENCE_FILENAME);
}

export function loadShellCadence(env: NodeJS.ProcessEnv = process.env): ShellCadence {
  // Resolved outside the try: a refused home throws, never reads as the default.
  const file = shellCadencePath(env);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return parsed.cadence === "slow" ? "slow" : "normal";
  } catch {
    return "normal";
  }
}

export function saveShellCadence(cadence: ShellCadence, env: NodeJS.ProcessEnv = process.env): ShellCadence {
  writeAtomicJson(shellCadencePath(env), { v: 1, cadence });
  return cadence;
}

export function describeShellCadence(cadence: ShellCadence): string {
  const t = SHELL_CADENCES[cadence];
  const minutes = (ms: number) => (ms === 60_000 ? "every minute" : `every ${ms / 60_000} minutes`);
  return `Shell cadence: ${cadence}. The work feed syncs ${minutes(t.activeMs)} while a coding session is active or the panel is open, and ${minutes(t.idleMs)} otherwise. Session presence is renewed ${minutes(t.keepaliveMs)}.`;
}

export function blockerEpisodeKey(blocker: Pick<BlockerSummary, "org_id" | "blocker_id" | "blocking_episode">): string {
  return `${blocker.org_id}:${blocker.blocker_id}:${blocker.blocking_episode}`;
}

/**
 * Evaluates which open blockers should raise a desktop interruption right now,
 * updating the persisted dedupe set for every newly alerted episode.
 *
 * Notice that `prefs.enabledWidgets` (whether the Blockers widget is shown in
 * the bar) does NOT suppress or force notifications; `prefs.notifyBlockers`
 * controls interruptions independently.
 */
export function evaluateBlockerInterruptions(opts: {
  blockers: BlockerSummary[];
  currentMemberId: string;
  prefs: WidgetPreferences;
  runtime: ShellRuntimeState;
  quietMode?: boolean;
}): { alerts: BlockerAlert[]; nextRuntime: ShellRuntimeState; openBlockers: BlockerSummary[] } {
  const notified = new Set(opts.runtime.notifiedEpisodes);
  const alerts: BlockerAlert[] = [];

  // Open blockers remain visible in widgets/feed regardless of dismissal or mute.
  const openBlockers = opts.blockers.filter((b) => b.work_state !== "resolved");

  if (opts.prefs.notifyBlockers && !opts.quietMode) {
    for (const blocker of openBlockers) {
      if (blocker.work_state !== "stopped") continue;
      if (blocker.lane_state !== "active") continue;
      if (blocker.required_responder_id !== opts.currentMemberId) continue;
      const key = blockerEpisodeKey(blocker);
      if (notified.has(key)) continue;
      notified.add(key);
      alerts.push({ dedupeKey: key, blocker });
    }
  }

  return {
    alerts,
    openBlockers,
    nextRuntime: {
      ...opts.runtime,
      notifiedEpisodes: [...notified],
    },
  };
}

/**
 * Records that the user dismissed a desktop notification popup without
 * resolving the underlying blocker.
 */
export function dismissBlockerAlert(
  runtime: ShellRuntimeState,
  blocker: Pick<BlockerSummary, "org_id" | "blocker_id" | "blocking_episode">,
): ShellRuntimeState {
  const key = blockerEpisodeKey(blocker);
  const dismissed = new Set(runtime.dismissedEpisodes);
  dismissed.add(key);
  return {
    ...runtime,
    dismissedEpisodes: [...dismissed],
  };
}

/**
 * What the bar says about its connection. `needs_sign_in`: the token endpoint
 * refused the stored sign-in. `offline`: the last sync failed for a network
 * reason, or nothing has synced for three cadences. `limit_reached`: Cloud
 * answered that the organization's monthly API calls are used up.
 */
export type BarState = "signed_out" | "needs_sign_in" | "offline" | "limit_reached" | "connected";

export const BAR_STATES: readonly BarState[] = ["signed_out", "needs_sign_in", "offline", "limit_reached", "connected"];

export function isBarState(value: unknown): value is BarState {
  return typeof value === "string" && (BAR_STATES as readonly string[]).includes(value);
}

/** The bar's status word and remedy for each state other than `connected`. */
export const BAR_REMEDIES: Record<Exclude<BarState, "connected">, { status: string; remedy: string }> = {
  signed_out: { status: "Signed out", remedy: "Sign in again: open MindGraph in the app launcher." },
  needs_sign_in: {
    status: "Sign in again",
    remedy: "Open MindGraph in the app launcher, or run /usr/bin/mindgraph-mcp desktop welcome.",
  },
  offline: { status: "Offline", remedy: "MindGraph Cloud cannot be reached; the bar keeps retrying on its own." },
  limit_reached: {
    status: "Monthly limit reached",
    remedy:
      "This organization has used its MindGraph Cloud API calls for the month, so the bar pauses its updates for an hour. They resume when the allowance resets or the plan changes.",
  },
};

/** Local `HH:MM` of an ISO time, for "last synced"; undefined when unknown. */
export function barSyncTime(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return undefined;
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

function stateTooltip(state: Exclude<BarState, "connected" | "signed_out">, syncedAt: string | null | undefined): string {
  const { status, remedy } = BAR_REMEDIES[state];
  if (state !== "offline") return `${status} · ${remedy}`;
  const time = barSyncTime(syncedAt);
  return `${status} · ${time ? `last synced ${time}` : "not synced yet"} · ${remedy}`;
}

export interface OmarchyBarStatus {
  text: string;
  tooltip: string;
  class: "signed-out" | "idle" | "attention" | "blocker";
  alt: "signed-out" | "idle" | "attention" | "blocker";
  /** A sign-in or key is stored; `state` says whether it currently works. */
  connected: boolean;
  state: BarState;
  activeBlockers: number;
  pausedBlockers: number;
  pendingDecisions: number;
  /** Where the connected server runs; absent when signed out. */
  server?: BarServer;
  /** Most recently active repository name reported by a coding-agent shim. */
  activeProject?: string;
  /** Open blockers and pending decisions, most urgent first, for the panel. */
  needsYou: BarPanelItem[];
  /** How many more wait beyond `needsYou`. */
  moreNeedsYou: number;
  /** Active and paused lanes for the panel. */
  lanes: BarPanelLane[];
}

export interface BarPanelItem {
  kind: "blocker" | "paused-blocker" | "decision";
  title: string;
  /** Absolute dashboard link; absent when the server gave none we trust. */
  url?: string;
}

export interface BarPanelLane {
  name: string;
  state: "active" | "suspended";
  blockers: number;
  url?: string;
}

/** The lane and decision fields the panel reads, as Cloud's widget snapshot names them. */
export interface BarLaneInput { lane_id?: string; name: string; state: "active" | "suspended"; href?: string | null }
export interface BarDecisionInput { title: string; href?: string | null }

export const BAR_NEEDS_YOU_MAX = 5;
export const BAR_LANES_MAX = 4;
const BAR_TITLE_MAX = 90;

function barTitle(value: unknown): string {
  const flat = (typeof value === "string" ? value : "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  return flat.length <= BAR_TITLE_MAX ? flat : `${flat.slice(0, BAR_TITLE_MAX - 1).trimEnd()}…`;
}

/**
 * Resolve a link from the work feed against the dashboard. The panel opens the
 * result in a browser, so anything that leaves the dashboard's origin is dropped.
 */
export function dashboardLink(dashboardUrl: string | undefined, target: unknown): string | undefined {
  if (!dashboardUrl || typeof target !== "string" || !target) return undefined;
  try {
    const base = new URL(dashboardUrl);
    if (base.protocol !== "https:" && base.protocol !== "http:") return undefined;
    const resolved = new URL(target, base);
    if (resolved.origin !== base.origin || resolved.username || resolved.password) return undefined;
    return resolved.href;
  } catch {
    return undefined;
  }
}

/** `cloud` is MindGraph Cloud, `local` a server on this computer, `self-hosted` any other. */
export type BarServer = "cloud" | "local" | "self-hosted";

/**
 * Format cached shell-daemon widget summaries into a Waybar / omarchy-shell
 * custom-module JSON payload (`{ text, tooltip, class, alt, ... }`).
 * Only active-lane stopped blockers trigger the `blocker` alert class; paused-lane
 * blockers remain visible in tooltip without inflating active urgency.
 * A `state` other than `connected` replaces the text and tooltip with its
 * remedy (`BAR_REMEDIES`); the cached lists stay in the panel.
 */
export function formatBarStatus(opts: {
  connected: boolean;
  /** The daemon's view of the connection; defaults to `connected` or `signed_out`. */
  state?: BarState;
  /** When the work feed last synced, for "Offline · last synced HH:MM". */
  syncedAt?: string | null;
  blockers?: BlockerSummary[];
  /** Pending decisions in the whole snapshot; replaces `decisions.length` when given. */
  decisionsCount?: number;
  /** Lanes in the whole snapshot. */
  lanesCount?: number;
  /** The connected server has no work feed, as with a self-hosted server. */
  feedUnsupported?: boolean;
  server?: BarServer;
  /** host[:port] of a non-Cloud server, shown in the tooltip. */
  serverHost?: string;
  /** Pending decisions to list in the panel. */
  decisions?: BarDecisionInput[];
  lanes?: BarLaneInput[];
  /** Dashboard origin that feed links resolve against. */
  dashboardUrl?: string;
  /** Basename of the most recently active repository session. */
  activeProject?: string;
  /** The shell service is not answering under a browser sign-in: the hooks
   * rely on it to renew the sign-in, so they will skip. */
  serviceStopped?: boolean;
}): OmarchyBarStatus {
  const bar = formatBarStatusInner(opts);
  if (!opts.connected || !opts.serviceStopped) return bar;
  return { ...bar, tooltip: `${bar.tooltip} ${SERVICE_STOPPED_TEXT}` };
}

/** What the bar and `desktop doctor` say when the shell service is stopped. */
export const SERVICE_STOPPED_TEXT = "MindGraph's background service is stopped, so session hooks will skip.";

function formatBarStatusInner(opts: Parameters<typeof formatBarStatus>[0]): OmarchyBarStatus {
  if (!opts.connected) {
    return {
      text: "MindGraph",
      tooltip: BAR_REMEDIES.signed_out.remedy,
      class: "signed-out",
      alt: "signed-out",
      connected: false,
      state: "signed_out",
      activeBlockers: 0,
      pausedBlockers: 0,
      pendingDecisions: 0,
      needsYou: [],
      moreNeedsYou: 0,
      lanes: [],
    };
  }
  const bar = formatConnectedBar(opts);
  const state = opts.state && opts.state !== "signed_out" ? opts.state : "connected";
  if (state === "connected") return bar;
  return {
    ...bar,
    text: `MindGraph · ${BAR_REMEDIES[state].status}`,
    tooltip: stateTooltip(state, opts.syncedAt),
    ...(state === "needs_sign_in" ? { class: "signed-out" as const, alt: "signed-out" as const } : {}),
    state,
  };
}

function formatConnectedBar(opts: Parameters<typeof formatBarStatus>[0]): OmarchyBarStatus {
  const open = (opts.blockers ?? []).filter((b) => b.work_state !== "resolved");
  const activeBlockers = open.filter(
    (b) => b.work_state === "stopped" && b.lane_state === "active",
  );
  const pausedBlockers = open.filter((b) => b.lane_state === "suspended");
  const pendingDecisions = Math.max(0, opts.decisionsCount ?? opts.decisions?.length ?? 0);
  const link = (target: unknown) => {
    const url = dashboardLink(opts.dashboardUrl, target);
    return url ? { url } : {};
  };
  const waiting: BarPanelItem[] = [
    ...activeBlockers.map((b) => ({ kind: "blocker" as const, title: barTitle(b.question), ...link(b.thread_url) })),
    ...(opts.decisions ?? []).map((d) => ({ kind: "decision" as const, title: barTitle(d.title), ...link(d.href) })),
    ...open.filter((b) => !activeBlockers.includes(b))
      .map((b) => ({
        kind: b.lane_state === "suspended" ? "paused-blocker" as const : "blocker" as const,
        title: barTitle(b.question),
        ...link(b.thread_url),
      })),
  ].filter((item) => item.title !== "");
  // Cloud's lanes carry no blocker count: count the open blockers in each lane.
  const laneBlockers = (lane: BarLaneInput) =>
    typeof lane.lane_id === "string" && lane.lane_id ? open.filter((b) => b.lane_id === lane.lane_id).length : 0;
  const panel = {
    needsYou: waiting.slice(0, BAR_NEEDS_YOU_MAX),
    moreNeedsYou: Math.max(0, waiting.length - BAR_NEEDS_YOU_MAX),
    lanes: (opts.lanes ?? []).slice(0, BAR_LANES_MAX).map((lane) => ({
      name: barTitle(lane.name),
      state: lane.state === "suspended" ? "suspended" as const : "active" as const,
      blockers: laneBlockers(lane),
      ...link(lane.href),
    })).filter((lane) => lane.name !== ""),
  };

  if (activeBlockers.length > 0) {
    const first = activeBlockers[0];
    return {
      text: `MindGraph · ${activeBlockers.length} blocked`,
      tooltip: `Needs you: ${first.question}${pausedBlockers.length ? ` (+${pausedBlockers.length} paused)` : ""}`,
      class: "blocker",
      alt: "blocker",
      connected: true,
      state: "connected",
      activeBlockers: activeBlockers.length,
      pausedBlockers: pausedBlockers.length,
      pendingDecisions,
      ...(opts.server ? { server: opts.server } : {}),
      ...panel,
    };
  }
  if (pendingDecisions > 0) {
    return {
      text: `MindGraph · ${pendingDecisions} to review`,
      tooltip: `${pendingDecisions} story decision(s) waiting for your approval.`,
      class: "attention",
      alt: "attention",
      connected: true,
      state: "connected",
      activeBlockers: 0,
      pausedBlockers: pausedBlockers.length,
      pendingDecisions,
      ...(opts.server ? { server: opts.server } : {}),
      ...panel,
    };
  }
  const where = opts.serverHost ? ` (${opts.serverHost})` : "";
  const projectSuffix = opts.activeProject ? ` · ${opts.activeProject}` : "";
  const lanes = Math.max(0, opts.lanesCount ?? 0);
  return {
    text: "MindGraph",
    tooltip: opts.server === "local"
      ? `MindGraph on this computer${where}${projectSuffix}.`
      : opts.server === "self-hosted"
        ? `MindGraph on your server${where}${projectSuffix}.`
        : opts.feedUnsupported
          ? `Connected${projectSuffix} · this server has no work feed.`
          : pausedBlockers.length > 0
        ? `Connected${projectSuffix} · ${pausedBlockers.length} blocker(s) in paused lane(s).`
        : `Connected${projectSuffix} · ${lanes} ${lanes === 1 ? "lane" : "lanes"}.`,
    class: "idle",
    alt: "idle",
    connected: true,
    state: "connected",
    activeBlockers: 0,
    pausedBlockers: pausedBlockers.length,
    pendingDecisions: 0,
    ...(opts.server ? { server: opts.server } : {}),
    ...panel,
    ...(opts.activeProject ? { activeProject: opts.activeProject } : {}),
  };
}
