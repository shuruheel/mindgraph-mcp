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

export interface OmarchyBarStatus {
  text: string;
  tooltip: string;
  class: "signed-out" | "idle" | "attention" | "blocker";
  alt: "signed-out" | "idle" | "attention" | "blocker";
  connected: boolean;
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

/** The lane and decision fields the panel reads. */
export interface BarLaneInput { name: string; state: "active" | "suspended"; blocker_count?: number; lane_url: string }
export interface BarDecisionInput { prompt: string; decision_url: string }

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
 */
export function formatBarStatus(opts: {
  connected: boolean;
  blockers?: BlockerSummary[];
  decisionsCount?: number;
  lanesCount?: number;
  /** The connected server has no work feed, as with a self-hosted server. */
  feedUnsupported?: boolean;
  server?: BarServer;
  /** host[:port] of a non-Cloud server, shown in the tooltip. */
  serverHost?: string;
  /** Pending decisions; their count replaces `decisionsCount` when given. */
  decisions?: BarDecisionInput[];
  lanes?: BarLaneInput[];
  /** Dashboard origin that feed links resolve against. */
  dashboardUrl?: string;
  /** Basename of the most recently active repository session. */
  activeProject?: string;
}): OmarchyBarStatus {
  if (!opts.connected) {
    return {
      text: "MindGraph",
      tooltip: "MindGraph is signed out — open Omarchy menu to connect.",
      class: "signed-out",
      alt: "signed-out",
      connected: false,
      activeBlockers: 0,
      pausedBlockers: 0,
      pendingDecisions: 0,
      needsYou: [],
      moreNeedsYou: 0,
      lanes: [],
    };
  }
  const open = (opts.blockers ?? []).filter((b) => b.work_state !== "resolved");
  const activeBlockers = open.filter(
    (b) => b.work_state === "stopped" && b.lane_state === "active",
  );
  const pausedBlockers = open.filter((b) => b.lane_state === "suspended");
  const pendingDecisions = Math.max(0, opts.decisions?.length ?? opts.decisionsCount ?? 0);
  const link = (target: unknown) => {
    const url = dashboardLink(opts.dashboardUrl, target);
    return url ? { url } : {};
  };
  const waiting: BarPanelItem[] = [
    ...activeBlockers.map((b) => ({ kind: "blocker" as const, title: barTitle(b.question), ...link(b.thread_url) })),
    ...(opts.decisions ?? []).map((d) => ({ kind: "decision" as const, title: barTitle(d.prompt), ...link(d.decision_url) })),
    ...open.filter((b) => !activeBlockers.includes(b))
      .map((b) => ({
        kind: b.lane_state === "suspended" ? "paused-blocker" as const : "blocker" as const,
        title: barTitle(b.question),
        ...link(b.thread_url),
      })),
  ].filter((item) => item.title !== "");
  const panel = {
    needsYou: waiting.slice(0, BAR_NEEDS_YOU_MAX),
    moreNeedsYou: Math.max(0, waiting.length - BAR_NEEDS_YOU_MAX),
    lanes: (opts.lanes ?? []).slice(0, BAR_LANES_MAX).map((lane) => ({
      name: barTitle(lane.name),
      state: lane.state === "suspended" ? "suspended" as const : "active" as const,
      blockers: Math.max(0, Math.trunc(Number(lane.blocker_count) || 0)),
      ...link(lane.lane_url),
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
      activeBlockers: 0,
      pausedBlockers: pausedBlockers.length,
      pendingDecisions,
      ...(opts.server ? { server: opts.server } : {}),
      ...panel,
    };
  }
  const where = opts.serverHost ? ` (${opts.serverHost})` : "";
  const projectSuffix = opts.activeProject ? ` · ${opts.activeProject}` : "";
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
        : `Connected${projectSuffix} · ${opts.lanesCount ?? 0} lane(s) active.`,
    class: "idle",
    alt: "idle",
    connected: true,
    activeBlockers: 0,
    pausedBlockers: pausedBlockers.length,
    pendingDecisions: 0,
    ...(opts.server ? { server: opts.server } : {}),
    ...panel,
    ...(opts.activeProject ? { activeProject: opts.activeProject } : {}),
  };
}
