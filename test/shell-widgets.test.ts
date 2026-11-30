import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BAR_REMEDIES,
  SHELL_CADENCES,
  barSyncTime,
  clearShellRuntimeState,
  describeShellCadence,
  dismissBlockerAlert,
  evaluateBlockerInterruptions,
  formatBarStatus,
  loadShellCadence,
  loadShellRuntimeState,
  loadWidgetPreferences,
  saveShellCadence,
  saveShellRuntimeState,
  saveWidgetPreferences,
  shellCadencePath,
  type BlockerSummary,
} from "../src/shell-widgets.js";
import { tempDir } from "./fixtures/consent.js";

let tmp: string;
let env: NodeJS.ProcessEnv;

function makeBlocker(overrides: Partial<BlockerSummary> = {}): BlockerSummary {
  return {
    org_id: "org_demo",
    blocker_id: "blk_1",
    blocking_episode: "ep_1",
    story_uid: "story_renamed_citation",
    lane_id: "memory-quality",
    lane_state: "active",
    work_state: "stopped",
    required_responder_id: "usr_me",
    question: "Which renamed-file fixture should the worker use?",
    thread_url: "https://mindgraph.cloud/dashboard/stories/story_renamed_citation#blk_1",
    ...overrides,
  };
}

beforeEach(() => {
  tmp = tempDir("mg-widgets-");
  const store = path.join(tmp, "store");
  fs.mkdirSync(store, { mode: 0o700 });
  env = { MINDGRAPH_HOME: store, MINDGRAPH_EVAL: "1" };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("Omarchy shell widgets & blocker interruption engine", () => {
  it("persists widget selections independently of notification preference", () => {
    expect(loadWidgetPreferences(env)).toEqual({
      v: 1,
      enabledWidgets: ["blockers", "decisions", "lanes"],
      notifyBlockers: true,
    });

    // Hiding the Blockers widget while keeping notifications enabled works independently.
    saveWidgetPreferences({ enabledWidgets: ["objectives", "lanes"], notifyBlockers: true }, env);
    const prefs = loadWidgetPreferences(env);
    expect(prefs.enabledWidgets).toEqual(["objectives", "lanes"]);
    expect(prefs.notifyBlockers).toBe(true);

    const evalResult = evaluateBlockerInterruptions({
      blockers: [makeBlocker()],
      currentMemberId: "usr_me",
      prefs,
      runtime: loadShellRuntimeState(env),
    });
    expect(evalResult.alerts).toHaveLength(1);
  });

  it("alerts only for stopped work in active lanes assigned to the signed-in responder and deduplicates across reconnects", () => {
    const prefs = loadWidgetPreferences(env);
    const blockers = [
      makeBlocker({ blocker_id: "blk_mine" }),
      makeBlocker({ blocker_id: "blk_paused", lane_state: "suspended" }),
      makeBlocker({ blocker_id: "blk_other_person", required_responder_id: "usr_teammate" }),
      makeBlocker({ blocker_id: "blk_awaiting", work_state: "awaiting_acknowledgement" }),
    ];

    const first = evaluateBlockerInterruptions({
      blockers,
      currentMemberId: "usr_me",
      prefs,
      runtime: loadShellRuntimeState(env),
    });
    expect(first.alerts.map((a) => a.blocker.blocker_id)).toEqual(["blk_mine"]);
    expect(first.openBlockers).toHaveLength(4);

    saveShellRuntimeState(first.nextRuntime, env);

    // Replaying the same episode after reconnect produces zero duplicate alerts.
    const replay = evaluateBlockerInterruptions({
      blockers,
      currentMemberId: "usr_me",
      prefs,
      runtime: loadShellRuntimeState(env),
    });
    expect(replay.alerts).toHaveLength(0);

    // A new blocking_episode on the same blocker triggers one fresh alert.
    const reopened = evaluateBlockerInterruptions({
      blockers: [makeBlocker({ blocker_id: "blk_mine", blocking_episode: "ep_2" })],
      currentMemberId: "usr_me",
      prefs,
      runtime: loadShellRuntimeState(env),
    });
    expect(reopened.alerts).toHaveLength(1);
    expect(reopened.alerts[0].dedupeKey).toBe("org_demo:blk_mine:ep_2");
  });

  it("respects quiet mode, separates dismiss from resolution, and clears runtime state on disconnect", () => {
    const prefs = loadWidgetPreferences(env);
    const blocker = makeBlocker();

    // Quiet mode defers notification without marking the episode as notified.
    const quiet = evaluateBlockerInterruptions({
      blockers: [blocker],
      currentMemberId: "usr_me",
      prefs,
      runtime: loadShellRuntimeState(env),
      quietMode: true,
    });
    expect(quiet.alerts).toHaveLength(0);
    expect(quiet.nextRuntime.notifiedEpisodes).toEqual([]);

    // Once quiet mode lifts, eligibility is rechecked and the alert fires.
    const active = evaluateBlockerInterruptions({
      blockers: [blocker],
      currentMemberId: "usr_me",
      prefs,
      runtime: quiet.nextRuntime,
      quietMode: false,
    });
    expect(active.alerts).toHaveLength(1);

    // Dismissing records the UI dismiss without removing the open blocker.
    const dismissed = dismissBlockerAlert(active.nextRuntime, blocker);
    saveShellRuntimeState(dismissed, env);
    expect(loadShellRuntimeState(env).dismissedEpisodes).toContain("org_demo:blk_1:ep_1");
    expect(active.openBlockers).toHaveLength(1);

    // Disconnect wipes runtime cache completely.
    clearShellRuntimeState(env);
    expect(loadShellRuntimeState(env).notifiedEpisodes).toEqual([]);
    expect(loadShellRuntimeState(env).dismissedEpisodes).toEqual([]);
  });

  it("formatBarStatus names where a non-Cloud server runs", () => {
    const local = formatBarStatus({ connected: true, server: "local", serverHost: "127.0.0.1:18790", feedUnsupported: true });
    expect(local).toMatchObject({ class: "idle", connected: true, server: "local" });
    expect(local.tooltip).toBe("MindGraph on this computer (127.0.0.1:18790).");
    expect(formatBarStatus({ connected: true, server: "self-hosted", serverHost: "mg.example.org" }).tooltip)
      .toBe("MindGraph on your server (mg.example.org).");
    expect(formatBarStatus({ connected: true, feedUnsupported: true }).tooltip).toBe("Connected · this server has no work feed.");
    const cloud = formatBarStatus({ connected: true, server: "cloud" });
    expect(cloud.tooltip).toBe("Connected · 0 lanes.");
    expect(cloud.state).toBe("connected");
    expect(formatBarStatus({ connected: true, lanesCount: 1 }).tooltip).toBe("Connected · 1 lane.");
    expect(cloud.server).toBe("cloud");
    expect(formatBarStatus({ connected: false }).server).toBeUndefined();
  });

  it("formatBarStatus produces Waybar/omarchy-shell payloads without inflating paused-lane blockers", () => {
    expect(formatBarStatus({ connected: false }).class).toBe("signed-out");

    const pausedOnly = formatBarStatus({
      connected: true,
      blockers: [
        makeBlocker({ lane_state: "suspended", work_state: "stopped" }),
      ],
      decisionsCount: 0,
      lanesCount: 2,
    });
    expect(pausedOnly.class).toBe("idle");
    expect(pausedOnly.activeBlockers).toBe(0);
    expect(pausedOnly.pausedBlockers).toBe(1);

    const active = formatBarStatus({
      connected: true,
      blockers: [makeBlocker({ lane_state: "active", work_state: "stopped" })],
      decisionsCount: 2,
    });
    expect(active.class).toBe("blocker");
    expect(active.text).toBe("MindGraph · 1 blocked");
    expect(active.activeBlockers).toBe(1);
    expect(active.pendingDecisions).toBe(2);
  });

  it("formatBarStatus lists what needs the person, most urgent first, with dashboard links only", () => {
    const bar = formatBarStatus({
      connected: true,
      dashboardUrl: "https://mindgraph.cloud",
      blockers: [
        makeBlocker({ blocker_id: "p", lane_state: "suspended", question: "Paused one", thread_url: "/dashboard/projects/p?card=1" }),
        makeBlocker({ blocker_id: "a", question: "Which  region?\u0007\nNow", thread_url: "/dashboard/projects/p?tab=board&card=2" }),
        makeBlocker({ blocker_id: "r", work_state: "resolved", question: "Done" }),
      ],
      decisions: [
        { title: "Approve the merge", href: "https://evil.example/steal" },
        { title: "x".repeat(200), href: "javascript:alert(1)" },
      ],
      lanes: [
        // Cloud's lanes carry no blocker count; the bar counts open blockers by lane_id.
        { lane_id: "memory-quality", name: "Billing", state: "active", href: "/dashboard/projects/p?lane=b" },
        { name: "Docs", state: "suspended", href: "//evil.example/x" },
      ],
    });
    expect(bar.needsYou.map((item) => [item.kind, item.title, item.url])).toEqual([
      ["blocker", "Which region? Now", "https://mindgraph.cloud/dashboard/projects/p?tab=board&card=2"],
      ["decision", "Approve the merge", undefined],
      ["decision", `${"x".repeat(89)}…`, undefined],
      ["paused-blocker", "Paused one", "https://mindgraph.cloud/dashboard/projects/p?card=1"],
    ]);
    expect(bar.pendingDecisions).toBe(2);
    expect(bar.lanes).toEqual([
      { name: "Billing", state: "active", blockers: 2, url: "https://mindgraph.cloud/dashboard/projects/p?lane=b" },
      { name: "Docs", state: "suspended", blockers: 0 },
    ]);

    const many = formatBarStatus({
      connected: true,
      dashboardUrl: "https://mindgraph.cloud",
      blockers: Array.from({ length: 8 }, (_, i) => makeBlocker({ blocker_id: `b${i}`, question: `Q${i}` })),
    });
    expect(many.needsYou).toHaveLength(5);
    expect(many.moreNeedsYou).toBe(3);

    // Without a dashboard (a self-hosted server) nothing is linked.
    expect(formatBarStatus({ connected: true, blockers: [makeBlocker({})] }).needsYou[0].url).toBeUndefined();
    expect(formatBarStatus({ connected: false }).needsYou).toEqual([]);
  });

  it("formatBarStatus says when the sign-in needs renewing, the bar is offline or the monthly limit is reached", () => {
    const blockers = [makeBlocker({})];
    const signIn = formatBarStatus({ connected: true, state: "needs_sign_in", blockers });
    expect(signIn).toMatchObject({ state: "needs_sign_in", connected: true, class: "signed-out", text: "MindGraph · Sign in again" });
    expect(signIn.tooltip).toBe(`Sign in again · ${BAR_REMEDIES.needs_sign_in.remedy}`);
    // What was last synced stays listed in the panel.
    expect(signIn.needsYou).toHaveLength(1);

    const syncedAt = "2026-11-27T18:05:00.000Z";
    expect(barSyncTime(syncedAt)).toMatch(/^\d{2}:\d{2}$/);
    expect(barSyncTime("not a time")).toBeUndefined();
    const offline = formatBarStatus({ connected: true, state: "offline", syncedAt, lanesCount: 2 });
    expect(offline).toMatchObject({ state: "offline", class: "idle", text: "MindGraph · Offline" });
    expect(offline.tooltip).toBe(`Offline · last synced ${barSyncTime(syncedAt)} · ${BAR_REMEDIES.offline.remedy}`);
    expect(formatBarStatus({ connected: true, state: "offline" }).tooltip).toBe(
      `Offline · not synced yet · ${BAR_REMEDIES.offline.remedy}`,
    );

    const limit = formatBarStatus({ connected: true, state: "limit_reached", blockers });
    expect(limit).toMatchObject({ state: "limit_reached", class: "blocker", text: "MindGraph · Monthly limit reached" });
    expect(limit.tooltip).toBe(`Monthly limit reached · ${BAR_REMEDIES.limit_reached.remedy}`);

    // A stored credential is never reported as signed out, and signed out ignores any state.
    expect(formatBarStatus({ connected: true, state: "signed_out" }).state).toBe("connected");
    expect(formatBarStatus({ connected: false, state: "offline" })).toMatchObject({
      state: "signed_out",
      tooltip: BAR_REMEDIES.signed_out.remedy,
    });
    // The whole snapshot's count wins over the decisions listed in the panel.
    expect(formatBarStatus({ connected: true, decisionsCount: 3, decisions: [] })).toMatchObject({
      pendingDecisions: 3,
      text: "MindGraph · 3 to review",
    });
  });

  it("stores the shell cadence beside the widget preferences", () => {
    expect(loadShellCadence(env)).toBe("normal");
    expect(saveShellCadence("slow", env)).toBe("slow");
    expect(loadShellCadence(env)).toBe("slow");
    expect(fs.statSync(shellCadencePath(env)).mode & 0o777).toBe(0o600);
    expect(SHELL_CADENCES).toEqual({
      normal: { activeMs: 60_000, idleMs: 600_000, keepaliveMs: 60_000 },
      slow: { activeMs: 300_000, idleMs: 1_800_000, keepaliveMs: 300_000 },
    });
    expect(describeShellCadence("slow")).toBe(
      "Shell cadence: slow. The work feed syncs every 5 minutes while a coding session is active or the panel is open, and every 30 minutes otherwise. Session presence is renewed every 5 minutes.",
    );
    fs.writeFileSync(shellCadencePath(env), "{broken");
    expect(loadShellCadence(env)).toBe("normal");
  });
});
