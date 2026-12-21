import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearDeviceAuth,
  saveDeviceAuth,
  type DeviceAuthRecord,
} from "../src/device-auth.js";
import {
  createShellDaemon,
  FEED_UNSUPPORTED_RECHECK_MS,
  ShellFeedUnsupportedError,
  parseWidgetSnapshot,
  queryShellDaemon,
  shellSocketPath,
  type SessionPresenceRecord,
  type ShellDaemon,
  type ShellPingResponse,
  type ShellPublishPresenceResult,
  type ShellSummaryResponse,
  type ShellSummarySnapshot,
  type ShellSyncResult,
} from "../src/shell-daemon.js";
import {
  loadShellRuntimeState,
  loadWidgetPreferences,
  shellRuntimeStatePath,
  type BlockerAlert,
  type BlockerSummary,
  type WidgetPreferences,
} from "../src/shell-widgets.js";
import { tempDir } from "./fixtures/consent.js";

let tmp: string;
let env: NodeJS.ProcessEnv;
const runningDaemons: ShellDaemon[] = [];

function track(daemon: ShellDaemon): ShellDaemon {
  runningDaemons.push(daemon);
  return daemon;
}

function makeDeviceAuth(overrides: Partial<DeviceAuthRecord> = {}): DeviceAuthRecord {
  return {
    v: 1,
    baseUrl: "http://127.0.0.1:18900",
    dashboardUrl: "http://127.0.0.1:18901",
    orgId: "org_demo",
    accountId: "usr_me",
    grantId: "grant_1",
    signInId: "sign-in-1",
    clientId: "mindgraph-omarchy",
    accessToken: "atk_demo",
    refreshToken: "rtk_demo",
    expiresAt: Date.now() + 3_600_000,
    scopes: ["graph:read", "board:read"],
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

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

function makeFullSnapshot(overrides: Partial<ShellSummarySnapshot> = {}): ShellSummarySnapshot {
  return {
    cursor: "cur_1",
    syncedAt: "2026-11-27T18:00:00.000Z",
    memberId: "usr_me",
    objectives: [
      {
        objective_id: "obj_trust",
        title: "Help engineers trust recalled decisions",
        latest_measure: "3/3 citation cases passing",
        measured_at: "2026-11-27T17:30:00.000Z",
        detail_url: "https://mindgraph.cloud/dashboard/objectives/obj_trust",
      },
    ],
    blockers: [makeBlocker()],
    decisions: [
      {
        decision_id: "dec_1",
        story_uid: "story_citation_source",
        title: "Approve revision r2 for unavailable citation fallback",
        requested_by: "planner-agent",
        href: "/dashboard/projects/proj_1?tab=board&card=story_citation_source",
      },
    ],
    updates: [
      {
        event_id: "evt_1",
        story_uid: "story_citation_source",
        title: "Evidence ready",
        summary: "Measured 3/3 fixture cases passed on commit abc123",
        href: "/dashboard/projects/proj_1?tab=board&card=story_citation_source",
      },
    ],
    tasks: [
      {
        task_uid: "task_local_1",
        title: "Verify renamed file citation recovery",
        worker_or_checkout: "~/Code/mindgraph-fixture",
        next_step: "Run acceptance fixture suite",
        destination_url: "https://mindgraph.cloud/dashboard/tasks/task_local_1",
        local_handoff: true,
      },
    ],
    lanes: [
      {
        lane_id: "memory-quality",
        objective_id: "obj_trust",
        name: "Memory quality",
        state: "active",
        href: "/dashboard/projects/proj_1?tab=lanes",
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  tmp = tempDir("mg-daemon-");
  const store = path.join(tmp, "store");
  fs.mkdirSync(store, { mode: 0o700 });
  env = { MINDGRAPH_HOME: store, MINDGRAPH_EVAL: "1" };
});

afterEach(async () => {
  while (runningDaemons.length > 0) {
    const d = runningDaemons.pop()!;
    await d.stop();
  }
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("Omarchy shell plugin Unix domain socket daemon", () => {
  it("resolves shellSocketPath using XDG_RUNTIME_DIR outside eval mode and runtime dir in eval mode", () => {
    const prodEnv: NodeJS.ProcessEnv = {
      XDG_RUNTIME_DIR: "/run/user/1000",
      MINDGRAPH_HOME: env.MINDGRAPH_HOME,
    };
    expect(shellSocketPath(prodEnv)).toBe("/run/user/1000/mindgraph/shell.sock");

    const evalEnvWithXdg: NodeJS.ProcessEnv = {
      XDG_RUNTIME_DIR: "/run/user/1000",
      MINDGRAPH_HOME: env.MINDGRAPH_HOME,
      MINDGRAPH_EVAL: "1",
    };
    expect(shellSocketPath(evalEnvWithXdg)).toBe(
      path.join(env.MINDGRAPH_HOME!, "runtime", "shell.sock"),
    );

    const noXdgEnv: NodeJS.ProcessEnv = {
      MINDGRAPH_HOME: env.MINDGRAPH_HOME,
    };
    expect(shellSocketPath(noXdgEnv)).toBe(
      path.join(env.MINDGRAPH_HOME!, "runtime", "shell.sock"),
    );
  });

  it("binds a mode 0600 Unix domain socket with zero TCP listeners and cleans stale sockets", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    const createdServers: net.Server[] = [];
    const origCreateServer = net.createServer.bind(net);
    vi.spyOn(net, "createServer").mockImplementation(((...args: unknown[]) => {
      const srv = (origCreateServer as (...a: unknown[]) => net.Server)(...args);
      createdServers.push(srv);
      return srv;
    }) as typeof net.createServer);

    const expectedSock = shellSocketPath(env);
    fs.mkdirSync(path.dirname(expectedSock), { recursive: true, mode: 0o700 });
    // Leave a stale socket/file behind before start.
    fs.writeFileSync(expectedSock, "stale", { mode: 0o600 });

    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        fetchFeed: async () => makeFullSnapshot(),
        notify: () => {},
      }),
    );

    await daemon.start();

    // Mode 0600 on the Unix domain socket.
    const stat = fs.lstatSync(daemon.socketPath);
    expect(stat.isSocket()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);

    // Server bound strictly to the Unix socket path (string), never a TCP port object.
    expect(createdServers).toHaveLength(1);
    const addr = createdServers[0].address();
    expect(typeof addr).toBe("string");
    expect(addr).toBe(daemon.socketPath);

    // Ping over the real Unix socket works.
    const ping = await queryShellDaemon<ShellPingResponse>(daemon.socketPath, {
      id: 1,
      method: "ping",
    });
    expect(ping).toEqual({
      id: 1,
      ok: true,
      result: {
        connected: true,
        authMode: "device_grant",
        syncedAt: null,
        cursor: null,
      },
    });

    await daemon.stop();
    expect(fs.existsSync(daemon.socketPath)).toBe(false);
  });

  it("serves get_summary across all 6 widget categories and respects persisted WidgetPreferences", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    const alerts: BlockerAlert[] = [];

    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        fetchFeed: async () =>
          makeFullSnapshot({
            blockers: [
              makeBlocker({ blocker_id: "blk_open" }),
              makeBlocker({ blocker_id: "blk_done", work_state: "resolved" }),
              // Foreign org blocker must be permission-filtered out.
              makeBlocker({ blocker_id: "blk_foreign", org_id: "org_other" }),
            ],
          }),
        notify: (alert) => {
          alerts.push(alert);
        },
      }),
    );

    await daemon.start();

    // Default preferences enable only ["blockers"] with notifyBlockers: true.
    const defaultPrefs = await queryShellDaemon<WidgetPreferences>(daemon.socketPath, {
      id: "prefs-1",
      method: "get_preferences",
    });
    expect(defaultPrefs).toEqual({
      id: "prefs-1",
      ok: true,
      result: { v: 1, enabledWidgets: ["blockers", "decisions", "lanes"], notifyBlockers: true },
    });

    // Enable all 6 widgets via set_preferences and verify persistence.
    const allSix = await queryShellDaemon<WidgetPreferences>(daemon.socketPath, {
      id: "prefs-2",
      method: "set_preferences",
      params: {
        enabledWidgets: ["objectives", "blockers", "decisions", "updates", "tasks", "lanes"],
        notifyBlockers: true,
      },
    });
    expect(allSix.ok).toBe(true);
    expect(loadWidgetPreferences(env).enabledWidgets).toEqual([
      "objectives",
      "blockers",
      "decisions",
      "updates",
      "tasks",
      "lanes",
    ]);

    const syncRes = await queryShellDaemon<ShellSyncResult>(daemon.socketPath, {
      id: "sync-1",
      method: "sync",
    });
    expect(syncRes).toMatchObject({
      id: "sync-1",
      ok: true,
      result: {
        synced: true,
        connected: true,
        cursor: "cur_1",
        alertsDelivered: 1,
        openBlockers: 1,
      },
    });

    const summary = await queryShellDaemon<ShellSummaryResponse>(daemon.socketPath, {
      id: "sum-1",
      method: "get_summary",
    });
    expect(summary.ok).toBe(true);
    if (!summary.ok) throw new Error("expected ok");
    expect(summary.result.connected).toBe(true);
    expect(summary.result.state).toBe("connected");
    expect(summary.result.authMode).toBe("device_grant");
    expect(summary.result.cursor).toBe("cur_1");
    expect(summary.result.widgets.objectives).toHaveLength(1);
    expect(summary.result.widgets.blockers.map((b) => b.blocker_id)).toEqual(["blk_open"]);
    expect(summary.result.widgets.decisions).toHaveLength(1);
    expect(summary.result.widgets.updates).toHaveLength(1);
    expect(summary.result.widgets.tasks).toHaveLength(1);
    expect(summary.result.widgets.lanes).toHaveLength(1);
    expect(summary.result.counts).toEqual({
      objectives: 1,
      blockers: 1,
      decisions: 1,
      updates: 1,
      tasks: 1,
      lanes: 1,
    });

    // Restricting enabledWidgets hides disabled widgets from get_summary while preserving notifyBlockers.
    await queryShellDaemon(daemon.socketPath, {
      id: "prefs-3",
      method: "set_preferences",
      params: { enabledWidgets: ["objectives", "lanes"], notifyBlockers: true },
    });

    const filtered = await queryShellDaemon<ShellSummaryResponse>(daemon.socketPath, {
      id: "sum-2",
      method: "get_summary",
    });
    expect(filtered.ok).toBe(true);
    if (!filtered.ok) throw new Error("expected ok");
    expect(filtered.result.enabledWidgets).toEqual(["objectives", "lanes"]);
    expect(filtered.result.widgets.objectives).toHaveLength(1);
    expect(filtered.result.widgets.lanes).toHaveLength(1);
    expect(filtered.result.widgets.blockers).toEqual([]);
    expect(filtered.result.widgets.decisions).toEqual([]);
    expect(filtered.result.widgets.updates).toEqual([]);
    expect(filtered.result.widgets.tasks).toEqual([]);
    // Counts still cover the whole snapshot, so the bar's numbers do not depend on which widgets show.
    expect(filtered.result.counts).toEqual({
      objectives: 1,
      blockers: 1,
      decisions: 1,
      updates: 1,
      tasks: 1,
      lanes: 1,
    });
    expect(alerts).toHaveLength(1);
  });

  it("stops asking a server without a work feed until the recheck interval passes", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    let calls = 0;
    let supported = false;
    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        notify: () => {},
        fetchFeed: async () => {
          calls += 1;
          if (!supported) throw new ShellFeedUnsupportedError(404);
          return makeFullSnapshot({ cursor: "cur_1" });
        },
      }),
    );
    await daemon.start();

    const first = await daemon.syncNow();
    expect(first).toMatchObject({ synced: false, connected: true, feed: "unsupported" });
    const summary = await queryShellDaemon<ShellSummaryResponse>(daemon.socketPath, {
      id: 1,
      method: "get_summary",
    });
    expect(summary.ok && summary.result.connected).toBe(true);
    expect(summary.ok && summary.result.feed).toBe("unsupported");

    // Within the interval the daemon does not call the server again.
    expect((await daemon.syncNow()).feed).toBe("unsupported");
    expect(calls).toBe(1);

    // After it, the daemon asks again and picks up a server that gained the feed.
    supported = true;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + FEED_UNSUPPORTED_RECHECK_MS + 1);
      const later = await daemon.syncNow();
      expect(later).toMatchObject({ synced: true, feed: "available", cursor: "cur_1" });
    } finally {
      vi.useRealTimers();
    }
    expect(calls).toBe(2);
  });

  it("still reports other feed failures as errors", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        fetchFeed: async () => {
          throw new Error("Shell feed sync failed (HTTP 500).");
        },
      }),
    );
    await daemon.start();
    await expect(daemon.syncNow()).rejects.toThrow("HTTP 500");
  });

  it("accepts a partial widget snapshot, refuses other bodies, and marks the feed available only after a snapshot", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    const lines: string[] = [];
    let body: unknown = { cursor: "3", reset: false, needs_you_count: 1, events: [] };
    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        notify: () => {},
        log: (line) => lines.push(line),
        fetchFeed: async () => body,
      }),
    );
    await daemon.start();

    // The event feed's body is not a widget snapshot: refused, reported once, feed not available.
    await expect(daemon.syncNow()).rejects.toThrow("did not answer with a widget snapshot");
    await expect(daemon.syncNow()).rejects.toThrow("did not answer with a widget snapshot");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("widget snapshot");
    let summary = await queryShellDaemon<ShellSummaryResponse>(daemon.socketPath, { id: 1, method: "get_summary" });
    expect(summary.ok && summary.result.feed).toBe("unknown");
    expect(summary.ok && summary.result.syncedAt).toBeNull();

    // A snapshot with only some arrays, a null cursor and a stray row is accepted.
    body = { cursor: null, syncedAt: "2026-11-27T18:00:00.000Z", memberId: "usr_me", lanes: [{ lane_id: "l1", name: "Lane", state: "active" }, "junk"] };
    const ok = await daemon.syncNow();
    expect(ok).toMatchObject({ synced: true, feed: "available", cursor: null, syncedAt: "2026-11-27T18:00:00.000Z" });
    summary = await queryShellDaemon<ShellSummaryResponse>(daemon.socketPath, { id: 2, method: "get_summary" });
    if (!summary.ok) throw new Error("expected ok");
    expect(summary.result.feed).toBe("available");
    expect(summary.result.widgets.lanes).toEqual([{ lane_id: "l1", name: "Lane", state: "active" }]);
    expect(summary.result.widgets.blockers).toEqual([]);
    expect(summary.result.counts).toMatchObject({ lanes: 1, decisions: 0, objectives: 0 });

    // A new problem after a success is reported again.
    body = "not json";
    await expect(daemon.syncNow()).rejects.toThrow("widget snapshot");
    expect(lines).toHaveLength(2);
  });

  it("parses Cloud's widget snapshot shape", () => {
    expect(() => parseWidgetSnapshot(null)).toThrow();
    expect(() => parseWidgetSnapshot({ events: [] })).toThrow();
    const now = new Date("2026-01-02T03:04:05.000Z");
    expect(parseWidgetSnapshot({ decisions: [{ decision_id: "d", title: "T", href: "/x" }] }, now)).toEqual({
      syncedAt: now.toISOString(),
      memberId: "",
      objectives: [],
      blockers: [],
      decisions: [{ decision_id: "d", title: "T", href: "/x" }],
      updates: [],
      tasks: [],
      lanes: [],
    });
  });

  it("delivers blocker notifications once per episode, defers in quiet mode, and keeps dismissed blockers open", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    let quiet = true;
    const delivered: BlockerAlert[] = [];
    let currentBlockers: BlockerSummary[] = [
      makeBlocker({ blocker_id: "blk_mine", blocking_episode: "ep_1" }),
      makeBlocker({ blocker_id: "blk_suspended", lane_state: "suspended" }),
      makeBlocker({ blocker_id: "blk_teammate", required_responder_id: "usr_other" }),
    ];

    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        quietMode: () => quiet,
        notify: (alert) => {
          delivered.push(alert);
        },
        fetchFeed: async () =>
          makeFullSnapshot({
            cursor: "cur_q",
            blockers: currentBlockers,
          }),
      }),
    );

    await daemon.start();

    // Quiet mode defers notification without marking notified.
    const quietSync = await daemon.syncNow();
    expect(quietSync.alertsDelivered).toBe(0);
    expect(delivered).toHaveLength(0);
    expect(loadShellRuntimeState(env).notifiedEpisodes).toEqual([]);

    // Lift quiet mode -> eligible stopped active-lane blocker fires exactly once.
    quiet = false;
    const activeSync = await daemon.syncNow();
    expect(activeSync.alertsDelivered).toBe(1);
    expect(delivered.map((a) => a.dedupeKey)).toEqual(["org_demo:blk_mine:ep_1"]);

    // Subsequent sync with same episode produces zero duplicates.
    const replaySync = await daemon.syncNow();
    expect(replaySync.alertsDelivered).toBe(0);
    expect(delivered).toHaveLength(1);

    // Dismissing blocker records dismiss in runtime state, leaving blocker OPEN in get_summary.
    const dismissRes = await queryShellDaemon<{
      dismissed: boolean;
      dedupeKey: string;
      dismissedEpisodes: string[];
    }>(daemon.socketPath, {
      id: "dismiss-1",
      method: "dismiss_blocker",
      params: {
        org_id: "org_demo",
        blocker_id: "blk_mine",
        blocking_episode: "ep_1",
      },
    });
    expect(dismissRes).toEqual({
      id: "dismiss-1",
      ok: true,
      result: {
        dismissed: true,
        dedupeKey: "org_demo:blk_mine:ep_1",
        dismissedEpisodes: ["org_demo:blk_mine:ep_1"],
      },
    });

    const summary = await queryShellDaemon<ShellSummaryResponse>(daemon.socketPath, {
      id: "sum-open",
      method: "get_summary",
    });
    expect(summary.ok).toBe(true);
    if (!summary.ok) throw new Error("expected ok");
    expect(summary.result.widgets.blockers.map((b) => b.blocker_id)).toContain("blk_mine");
    expect(summary.result.dismissedEpisodes).toContain("org_demo:blk_mine:ep_1");

    // Reopening the blocker under a new blocking_episode fires a fresh alert once.
    currentBlockers = [makeBlocker({ blocker_id: "blk_mine", blocking_episode: "ep_2" })];
    const reopenedSync = await daemon.syncNow();
    expect(reopenedSync.alertsDelivered).toBe(1);
    expect(delivered.map((a) => a.dedupeKey)).toEqual([
      "org_demo:blk_mine:ep_1",
      "org_demo:blk_mine:ep_2",
    ]);
  });

  it("clears in-memory snapshot, on-disk runtime state, and polling timer on disconnect", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    let fetchCount = 0;

    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        pollIntervalMs: 60_000,
        notify: () => {},
        fetchFeed: async () => {
          fetchCount += 1;
          return makeFullSnapshot({ cursor: `cur_${fetchCount}` });
        },
      }),
    );

    await daemon.start();
    expect(daemon.getState().pollingActive).toBe(true);

    await queryShellDaemon(daemon.socketPath, { id: "sync-pre", method: "sync" });
    expect(fs.existsSync(shellRuntimeStatePath(env))).toBe(true);
    expect(daemon.getState().snapshot?.blockers).toHaveLength(1);

    // Disconnect via RPC wipes in-memory snapshot, stops polling, removes runtime file.
    const disc = await queryShellDaemon<{ disconnected: boolean }>(daemon.socketPath, {
      id: "disc-1",
      method: "disconnect",
    });
    expect(disc).toEqual({
      id: "disc-1",
      ok: true,
      result: { disconnected: true },
    });

    const stateAfter = daemon.getState();
    expect(stateAfter.connected).toBe(false);
    expect(stateAfter.pollingActive).toBe(false);
    expect(stateAfter.snapshot).toBeUndefined();
    expect(fs.existsSync(shellRuntimeStatePath(env))).toBe(false);

    // get_summary and ping reflect signed_out / empty state immediately.
    const summaryAfter = await queryShellDaemon<ShellSummaryResponse>(daemon.socketPath, {
      id: "sum-after",
      method: "get_summary",
    });
    expect(summaryAfter.ok).toBe(true);
    if (!summaryAfter.ok) throw new Error("expected ok");
    expect(summaryAfter.result.connected).toBe(false);
    expect(summaryAfter.result.state).toBe("signed_out");
    expect(summaryAfter.result.widgets).toEqual({
      objectives: [],
      blockers: [],
      decisions: [],
      updates: [],
      tasks: [],
      lanes: [],
    });

    const pingAfter = await queryShellDaemon<ShellPingResponse>(daemon.socketPath, {
      id: "ping-after",
      method: "ping",
    });
    expect(pingAfter).toEqual({
      id: "ping-after",
      ok: true,
      result: {
        connected: false,
        authMode: "none",
        syncedAt: null,
        cursor: null,
      },
    });
  });

  it("reflects external credential removal in get_summary and handles malformed RPCs gracefully", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        notify: () => {},
        fetchFeed: async () => makeFullSnapshot(),
      }),
    );

    await daemon.start();
    await daemon.syncNow();

    // Remove device-auth.json externally (as `mindgraph-mcp desktop disconnect` does).
    clearDeviceAuth(env);

    const summary = await queryShellDaemon<ShellSummaryResponse>(daemon.socketPath, {
      id: "ext-1",
      method: "get_summary",
    });
    expect(summary.ok).toBe(true);
    if (!summary.ok) throw new Error("expected ok");
    expect(summary.result.connected).toBe(false);
    expect(summary.result.state).toBe("signed_out");
    expect(summary.result.widgets.blockers).toEqual([]);

    // Unknown method returns structured RPC error without crashing the daemon.
    const unknown = await queryShellDaemon(daemon.socketPath, {
      id: "bad-1",
      method: "no_such_method",
    });
    expect(unknown).toEqual({
      id: "bad-1",
      ok: false,
      error: {
        code: "method_not_found",
        message: "Unknown method: no_such_method",
      },
    });

    // Invalid params on dismiss_blocker return invalid_params error.
    const invalidDismiss = await queryShellDaemon(daemon.socketPath, {
      id: "bad-2",
      method: "dismiss_blocker",
      params: { org_id: "org_demo" },
    });
    expect(invalidDismiss.ok).toBe(false);
    if (!invalidDismiss.ok) {
      expect(invalidDismiss.error.code).toBe("invalid_params");
    }
  });

  it("publishes sanitized session presence, lists work targets, and clears presence on disconnect", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        notify: () => {},
        fetchFeed: async () => makeFullSnapshot(),
      }),
    );

    await daemon.start();
    await daemon.syncNow();

    const targets = await queryShellDaemon<{
      connected: boolean;
      objectives: Array<{ objective_id: string }>;
      lanes: Array<{ lane_id: string }>;
      tasks: Array<{ task_uid: string }>;
    }>(daemon.socketPath, { id: "wt-1", method: "list_work_targets" });
    expect(targets.ok).toBe(true);
    if (!targets.ok) throw new Error("expected ok");
    expect(targets.result.connected).toBe(true);
    expect(targets.result.objectives).toHaveLength(1);
    expect(targets.result.lanes).toHaveLength(1);
    expect(targets.result.tasks).toHaveLength(1);

    const pub = await queryShellDaemon<{ accepted: number; updatedAt: string }>(daemon.socketPath, {
      id: "pub-1",
      method: "publish_session_presence",
      params: {
        sessions: [
          {
            session_key: "azdaha:claude:sess-1",
            mindgraph_session_uid: "s_123",
            cwd: "/home/secret/private-path",
            binding: {
              objective_uid: "obj-1",
              lane_id: "lane-1",
              task_uid: "t-1",
              binding_mode: "explicit_user",
              binding_kind: "local_task",
            },
            harness: "claude",
            host_label: "azdaha",
            repo_id: "github.com/shuruheel/mindgraph-cloud",
            branch: "main",
            state: "working",
            alignment: "on_track",
            needs_attention: "none",
            goal_inferred: "Ship citation fallback",
            summary: "Implementing citation fallback behavior.",
            details: ["Edited src/citations.ts"],
            ctx_used: 34,
            wk_left: 88,
            digest: "abc123",
            observed_at: 1795932100,
          },
        ],
      },
    });
    expect(pub.ok).toBe(true);
    if (!pub.ok) throw new Error("expected ok");
    expect(pub.result.accepted).toBe(1);

    const readBack = await queryShellDaemon<{
      connected: boolean;
      sessions: Array<Record<string, unknown>>;
    }>(daemon.socketPath, { id: "pres-1", method: "get_session_presence" });
    expect(readBack.ok).toBe(true);
    if (!readBack.ok) throw new Error("expected ok");
    expect(readBack.result.sessions).toHaveLength(1);
    expect(readBack.result.sessions[0].session_key).toBe("azdaha:claude:sess-1");
    expect("cwd" in readBack.result.sessions[0]).toBe(false);

    // Disconnect wipes presence and work targets immediately.
    await queryShellDaemon(daemon.socketPath, { id: "disc-pres", method: "disconnect" });
    const afterDisc = await queryShellDaemon<{ connected: boolean; sessions: unknown[] }>(
      daemon.socketPath,
      { id: "pres-2", method: "get_session_presence" },
    );
    expect(afterDisc.ok).toBe(true);
    if (!afterDisc.ok) throw new Error("expected ok");
    expect(afterDisc.result.connected).toBe(false);
    expect(afterDisc.result.sessions).toEqual([]);
  });

  it("forwards sanitized session presence upstream, deduplicates unchanged payloads, and pushes on change", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    const pushedPayloads: SessionPresenceRecord[][] = [];

    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        notify: () => {},
        fetchFeed: async () => makeFullSnapshot(),
        pushPresence: async (sessions) => {
          pushedPayloads.push(sessions);
        },
      }),
    );

    await daemon.start();

    const baseSession = {
      session_key: "azdaha:claude:sess-sync",
      mindgraph_session_uid: "s_sync",
      cwd: "/home/secret/must-never-leave",
      binding: {
        objective_uid: "obj-1",
        lane_id: "lane-1",
        task_uid: "t-1",
        binding_mode: "explicit_user",
        binding_kind: "local_task",
      },
      harness: "claude",
      host_label: "azdaha",
      repo_id: "github.com/shuruheel/mindgraph-cloud",
      branch: "feat/presence",
      state: "working",
      alignment: "on_track",
      needs_attention: "none",
      goal_inferred: "Sync coding session presence",
      summary: "Forwarding sanitized presence upstream.",
      details: ["Edited src/shell-daemon.ts"],
      ctx_used: 42,
      wk_left: 75,
      digest: "hash001",
      observed_at: 1795932100,
    };

    const first = await queryShellDaemon<ShellPublishPresenceResult>(daemon.socketPath, {
      id: "sync-pub-1",
      method: "publish_session_presence",
      params: { sessions: [baseSession] },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected ok");
    expect(first.result.accepted).toBe(1);
    expect(first.result.cloudSynced).toBe(true);
    expect(first.result.cloudError).toBeUndefined();
    expect(pushedPayloads).toHaveLength(1);
    expect(pushedPayloads[0]).toHaveLength(1);
    expect(pushedPayloads[0][0].session_key).toBe("azdaha:claude:sess-sync");
    expect("cwd" in (pushedPayloads[0][0] as unknown as Record<string, unknown>)).toBe(false);

    // Identical payload with only observed_at bumped skips redundant upstream push.
    const second = await queryShellDaemon<ShellPublishPresenceResult>(daemon.socketPath, {
      id: "sync-pub-2",
      method: "publish_session_presence",
      params: { sessions: [{ ...baseSession, observed_at: 1795932160 }] },
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("expected ok");
    expect(second.result.accepted).toBe(1);
    expect(second.result.cloudSynced).toBe(true);
    expect(pushedPayloads).toHaveLength(1);

    // Meaningful change triggers a new upstream push.
    const third = await queryShellDaemon<ShellPublishPresenceResult>(daemon.socketPath, {
      id: "sync-pub-3",
      method: "publish_session_presence",
      params: { sessions: [{ ...baseSession, state: "idle", observed_at: 1795932200 }] },
    });
    expect(third.ok).toBe(true);
    if (!third.ok) throw new Error("expected ok");
    expect(third.result.cloudSynced).toBe(true);
    expect(pushedPayloads).toHaveLength(2);
    expect(pushedPayloads[1][0].state).toBe("idle");
  });

  it("keeps local session presence intact when upstream push fails and retries on next publish", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    let attempts = 0;

    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        notify: () => {},
        fetchFeed: async () => makeFullSnapshot(),
        pushPresence: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error("Session presence sync failed (HTTP 404).");
          }
        },
      }),
    );

    await daemon.start();

    const sessionPayload = {
      session_key: "azdaha:codex:sess-404",
      harness: "codex",
      host_label: "azdaha",
      repo_id: "github.com/shuruheel/mindgraph-mcp",
      branch: "main",
      state: "working",
      alignment: "on_track",
      summary: "Cloud endpoint not deployed yet.",
      observed_at: 1795932300,
    };

    const failedPub = await queryShellDaemon<ShellPublishPresenceResult>(daemon.socketPath, {
      id: "fail-pub-1",
      method: "publish_session_presence",
      params: { sessions: [sessionPayload] },
    });
    expect(failedPub.ok).toBe(true);
    if (!failedPub.ok) throw new Error("expected ok");
    expect(failedPub.result.accepted).toBe(1);
    expect(failedPub.result.cloudSynced).toBe(false);
    expect(failedPub.result.cloudError).toContain("HTTP 404");

    // Local HUD/widgets still read back the session despite upstream failure.
    const readBack = await queryShellDaemon<{
      connected: boolean;
      sessions: SessionPresenceRecord[];
    }>(daemon.socketPath, { id: "fail-get-1", method: "get_session_presence" });
    expect(readBack.ok).toBe(true);
    if (!readBack.ok) throw new Error("expected ok");
    expect(readBack.result.connected).toBe(true);
    expect(readBack.result.sessions).toHaveLength(1);
    expect(readBack.result.sessions[0].session_key).toBe("azdaha:codex:sess-404");

    // Because the first push failed, the dedupe hash was not recorded and the same payload retries.
    const retryPub = await queryShellDaemon<ShellPublishPresenceResult>(daemon.socketPath, {
      id: "fail-pub-2",
      method: "publish_session_presence",
      params: { sessions: [{ ...sessionPayload, observed_at: 1795932360 }] },
    });
    expect(retryPub.ok).toBe(true);
    if (!retryPub.ok) throw new Error("expected ok");
    expect(retryPub.result.cloudSynced).toBe(true);
    expect(retryPub.result.cloudError).toBeUndefined();
    expect(attempts).toBe(2);
  });

  it("clears local presence, issues best-effort upstream wipe, and resets dedupe hash on disconnect", async () => {
    saveDeviceAuth(makeDeviceAuth(), env);
    const pushedPayloads: SessionPresenceRecord[][] = [];

    const daemon = track(
      createShellDaemon({
        // Cloud keeps presence visible to its member here (the default asks it first).
        presencePrivate: () => true,
        env,
        notify: () => {},
        fetchFeed: async () => makeFullSnapshot(),
        pushPresence: async (sessions) => {
          pushedPayloads.push(sessions);
        },
      }),
    );

    await daemon.start();
    await daemon.syncNow();

    const sessionPayload = {
      session_key: "azdaha:claude:sess-disc",
      harness: "claude",
      host_label: "azdaha",
      repo_id: "github.com/shuruheel/mindgraph-cloud",
      branch: "main",
      state: "working",
      alignment: "on_track",
      summary: "Before disconnect",
      observed_at: 1795932400,
    };

    const first = await queryShellDaemon<ShellPublishPresenceResult>(daemon.socketPath, {
      id: "disc-pub-1",
      method: "publish_session_presence",
      params: { sessions: [sessionPayload] },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected ok");
    expect(first.result.cloudSynced).toBe(true);
    expect(pushedPayloads).toHaveLength(1);

    // Disconnect wipes local presence, best-effort pushes [], and resets dedupe hash.
    const disc = await queryShellDaemon<{ disconnected: boolean }>(daemon.socketPath, {
      id: "disc-cmd",
      method: "disconnect",
    });
    expect(disc).toEqual({ id: "disc-cmd", ok: true, result: { disconnected: true } });
    expect(pushedPayloads).toHaveLength(2);
    expect(pushedPayloads[1]).toEqual([]);

    const afterDisc = await queryShellDaemon<{ connected: boolean; sessions: unknown[] }>(
      daemon.socketPath,
      { id: "disc-get", method: "get_session_presence" },
    );
    expect(afterDisc.ok).toBe(true);
    if (!afterDisc.ok) throw new Error("expected ok");
    expect(afterDisc.result.connected).toBe(false);
    expect(afterDisc.result.sessions).toEqual([]);

    // Reconnect (credentials still valid in env) and republish identical session:
    // dedupe hash was cleared on disconnect, so upstream push runs again.
    await daemon.syncNow();
    const afterReconnect = await queryShellDaemon<ShellPublishPresenceResult>(daemon.socketPath, {
      id: "disc-pub-2",
      method: "publish_session_presence",
      params: { sessions: [{ ...sessionPayload, observed_at: 1795932500 }] },
    });
    expect(afterReconnect.ok).toBe(true);
    if (!afterReconnect.ok) throw new Error("expected ok");
    expect(afterReconnect.result.cloudSynced).toBe(true);
    expect(pushedPayloads).toHaveLength(3);
    expect(pushedPayloads[2]).toHaveLength(1);
    expect(pushedPayloads[2][0].session_key).toBe("azdaha:claude:sess-disc");
  });

  it("persists stable device.json (0600), pushes to /devices/{id}/sessions, falls back to /sessions on 404, and degrades gracefully when undeployed", async () => {
    let deviceEndpointStatus = 200;
    let legacyEndpointStatus = 200;
    const received: Array<{
      method: string;
      url: string;
      authorization: string | undefined;
      orgHeader: string | undefined;
      contentType: string | undefined;
      accept: string | undefined;
      body: {
        device?: { display_name?: string; platform?: string };
        sessions: Array<Record<string, unknown>>;
      };
    }> = [];

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const text = Buffer.concat(chunks).toString("utf8");
      const reqUrl = req.url || "";
      received.push({
        method: req.method || "",
        url: reqUrl,
        authorization: req.headers.authorization,
        orgHeader: req.headers["x-mindgraph-org"] as string | undefined,
        contentType: req.headers["content-type"],
        accept: req.headers.accept,
        body: JSON.parse(text) as {
          device?: { display_name?: string; platform?: string };
          sessions: Array<Record<string, unknown>>;
        },
      });
      const status = reqUrl.includes("/devices/") ? deviceEndpointStatus : legacyEndpointStatus;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: status < 400 }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      saveDeviceAuth(
        makeDeviceAuth({
          baseUrl: `http://127.0.0.1:${port}`,
          accessToken: "atk_presence_test",
          orgId: "org_presence",
        }),
        env,
      );

      const daemon = track(
        createShellDaemon({
          // Cloud keeps presence visible to its member here (the default asks it first).
          presencePrivate: () => true,
          env,
          notify: () => {},
          fetchFeed: async () => makeFullSnapshot(),
        }),
      );
      await daemon.start();

      // Verify device.json was persisted with owner-only mode 0600 and stays stable across calls.
      const deviceFile = path.join(env.MINDGRAPH_HOME!, "device.json");
      expect(fs.existsSync(deviceFile)).toBe(true);
      const mode = fs.statSync(deviceFile).mode & 0o777;
      expect(mode).toBe(0o600);
      const persistedDevice = JSON.parse(fs.readFileSync(deviceFile, "utf8")) as {
        device_id: string;
        display_name: string;
        platform: string;
      };
      expect(persistedDevice.device_id).toMatch(/^[a-zA-Z0-9._:-]{1,64}$/);

      const okRes = await queryShellDaemon<ShellPublishPresenceResult>(daemon.socketPath, {
        id: "http-pub-1",
        method: "publish_session_presence",
        params: {
          sessions: [
            {
              session_key: "sophia:claude:s1",
              cwd: "/home/shuruheel/private",
              harness: "claude",
              host_label: "sophia",
              repo_id: "github.com/shuruheel/mindgraph-mcp",
              branch: "feat/unified-execution-sessions",
              state: "working",
              alignment: "on_track",
              current_step: "Syncing device identity",
              observed_at: 1795932600,
            },
          ],
        },
      });
      expect(okRes.ok).toBe(true);
      if (!okRes.ok) throw new Error("expected ok");
      expect(okRes.result.accepted).toBe(1);
      expect(okRes.result.cloudSynced).toBe(true);
      expect(okRes.result.deviceId).toBe(persistedDevice.device_id);

      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        method: "PUT",
        url: `/v1/work-dashboard/devices/${encodeURIComponent(persistedDevice.device_id)}/sessions`,
        authorization: "Bearer atk_presence_test",
        orgHeader: "org_presence",
        contentType: "application/json",
        accept: "application/json",
      });
      expect(received[0].body.device?.platform).toBe(process.platform);
      expect(received[0].body.sessions).toHaveLength(1);
      expect(received[0].body.sessions[0].session_key).toBe("sophia:claude:s1");
      expect("cwd" in received[0].body.sessions[0]).toBe(false);

      // Simulate older server where /devices/{id}/sessions is 404 but legacy /sessions is 200.
      deviceEndpointStatus = 404;
      legacyEndpointStatus = 200;
      const fallbackRes = await queryShellDaemon<ShellPublishPresenceResult>(daemon.socketPath, {
        id: "http-pub-fallback",
        method: "publish_session_presence",
        params: {
          sessions: [
            {
              session_key: "sophia:claude:s1",
              harness: "claude",
              host_label: "sophia",
              repo_id: "github.com/shuruheel/mindgraph-mcp",
              branch: "feat/unified-execution-sessions",
              state: "working",
              alignment: "on_track",
              current_step: "Fallback check",
              observed_at: 1795932650,
            },
          ],
        },
      });
      expect(fallbackRes.ok).toBe(true);
      if (!fallbackRes.ok) throw new Error("expected ok");
      expect(fallbackRes.result.cloudSynced).toBe(true);
      expect(received).toHaveLength(3);
      expect(received[1].url).toBe(
        `/v1/work-dashboard/devices/${encodeURIComponent(persistedDevice.device_id)}/sessions`,
      );
      expect(received[2].url).toBe("/v1/work-dashboard/sessions");

      // Simulate completely undeployed cloud returning 404 on both endpoints.
      deviceEndpointStatus = 404;
      legacyEndpointStatus = 404;
      const errRes = await queryShellDaemon<ShellPublishPresenceResult>(daemon.socketPath, {
        id: "http-pub-2",
        method: "publish_session_presence",
        params: {
          sessions: [
            {
              session_key: "sophia:claude:s1",
              harness: "claude",
              host_label: "sophia",
              repo_id: "github.com/shuruheel/mindgraph-mcp",
              branch: "feat/unified-execution-sessions",
              state: "idle",
              alignment: "on_track",
              observed_at: 1795932700,
            },
          ],
        },
      });
      expect(errRes.ok).toBe(true);
      if (!errRes.ok) throw new Error("expected ok");
      expect(errRes.result.accepted).toBe(1);
      expect(errRes.result.cloudSynced).toBe(false);
      expect(errRes.result.cloudError).toContain("HTTP 404");

      const readBack = await queryShellDaemon<{
        connected: boolean;
        deviceId?: string;
        sessions: SessionPresenceRecord[];
      }>(daemon.socketPath, { id: "http-get-1", method: "get_session_presence" });
      expect(readBack.ok).toBe(true);
      if (!readBack.ok) throw new Error("expected ok");
      expect(readBack.result.deviceId).toBe(persistedDevice.device_id);
      expect(readBack.result.sessions[0].state).toBe("idle");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports bind_session_target (including 409 conflict), enqueue/poll/ack device commands, and promote_session_to_ticket", async () => {
    const requests: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    let bindReturnsConflict = false;
    const pendingCommands: Array<Record<string, unknown>> = [];

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const text = Buffer.concat(chunks).toString("utf8");
      const parsedBody = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
      const reqUrl = req.url || "";
      requests.push({ method: req.method || "", url: reqUrl, body: parsedBody });

      if (req.method === "PATCH" && reqUrl.endsWith("/binding")) {
        if (bindReturnsConflict) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              code: "ticket_already_claimed",
              claimed_by_session_id: "cloud:ms-1",
              suggested_binding_kind: "ticket_observing",
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session: { session_id: "sophia:claude:s1", binding_version: 2 } }));
        return;
      }

      if (req.method === "POST" && reqUrl.endsWith("/commands")) {
        const cmd = {
          command_id: "cmd_test_1",
          org_id: "org_p2",
          member_id: "usr_1",
          device_id: "sophia-test",
          session_id: "sophia:claude:s1",
          command_type: parsedBody?.command_type ?? "steer",
          payload: parsedBody?.payload ?? {},
          status: "pending",
          idempotency_key: parsedBody?.idempotency_key ?? "k1",
          created_by: "usr_1",
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        pendingCommands.push(cmd);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ command: cmd, device_online: true, deduplicated: false }));
        return;
      }

      if (req.method === "GET" && reqUrl.includes("/devices/") && reqUrl.endsWith("/commands")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ device_id: "sophia-test", commands: pendingCommands, expired_count: 0 }));
        return;
      }

      if (req.method === "POST" && reqUrl.includes("/commands/") && reqUrl.endsWith("/ack")) {
        const acked = {
          ...(pendingCommands[0] ?? { command_id: "cmd_test_1" }),
          status: parsedBody?.status ?? "delivered",
          receipt: parsedBody?.receipt ?? null,
        };
        pendingCommands.length = 0;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(acked));
        return;
      }

      if (req.method === "POST" && reqUrl.endsWith("/promote-ticket")) {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ticket_uid: "draft-1234", status: "draft" }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const testEnv = { ...env, MINDGRAPH_DEVICE_ID: "sophia-test" };
      saveDeviceAuth(
        makeDeviceAuth({
          baseUrl: `http://127.0.0.1:${port}`,
          accessToken: "atk_p2_test",
          orgId: "org_p2",
        }),
        testEnv,
      );

      const daemon = track(
        createShellDaemon({
          // Cloud keeps presence visible to its member here (the default asks it first).
          presencePrivate: () => true,
          env: testEnv,
          notify: () => {},
          fetchFeed: async () => makeFullSnapshot(),
        }),
      );
      await daemon.start();

      // 1. Bind target conflict surfaces cleanly without crashing daemon.
      bindReturnsConflict = true;
      const conflictRes = await queryShellDaemon<Record<string, unknown>>(daemon.socketPath, {
        id: "p2-bind-1",
        method: "bind_session_target",
        params: {
          session_id: "sophia:claude:s1",
          ticket_uid: "ticket-42",
          binding_kind: "ticket_claim",
          expected_binding_version: 1,
        },
      });
      expect(conflictRes.ok).toBe(true);
      if (!conflictRes.ok) throw new Error("expected ok");
      expect(conflictRes.result.conflict).toBe(true);
      expect(conflictRes.result.code).toBe("ticket_already_claimed");

      // 2. Valid bind succeeds.
      bindReturnsConflict = false;
      const okBind = await queryShellDaemon<Record<string, unknown>>(daemon.socketPath, {
        id: "p2-bind-2",
        method: "bind_session_target",
        params: {
          session_id: "sophia:claude:s1",
          ticket_uid: "ticket-42",
          binding_kind: "ticket_observing",
          expected_binding_version: 1,
        },
      });
      expect(okBind.ok).toBe(true);
      if (!okBind.ok) throw new Error("expected ok");
      expect(okBind.result.conflict).toBe(false);

      // 3. Enqueue steer command strips cwd recursively (including inside arrays) and defaults TTL to 600s.
      const enqRes = await queryShellDaemon<Record<string, unknown>>(daemon.socketPath, {
        id: "p2-cmd-1",
        method: "enqueue_session_command",
        params: {
          session_id: "sophia:claude:s1",
          command_type: "steer",
          payload: {
            prompt: "Focus on unit tests",
            cwd: "/home/secret/path",
            steps: [{ name: "test", cwd: "/home/nested/secret", workingDir: "/tmp/x" }],
          },
          idempotency_key: "idem-p2-1",
        },
      });
      expect(enqRes.ok).toBe(true);
      const enqReq = requests.find((r) => r.method === "POST" && r.url.endsWith("/commands"));
      expect(enqReq?.body?.expires_in_seconds).toBe(600);
      expect(JSON.stringify(enqReq?.body?.payload ?? {})).not.toContain("secret");
      expect(JSON.stringify(enqReq?.body?.payload ?? {})).not.toContain("workingDir");

      // Dot-segment path traversal on session_id is rejected with invalid_params.
      const badSid = await queryShellDaemon<Record<string, unknown>>(daemon.socketPath, {
        id: "p2-bad-sid",
        method: "bind_session_target",
        params: { session_id: "..", expected_binding_version: 1 },
      });
      expect(badSid.ok).toBe(false);
      if (!badSid.ok) expect(badSid.error.code).toBe("invalid_params");

      // 4. Poll + Ack device command.
      const pollRes = await queryShellDaemon<{ commands: Array<{ command_id: string }> }>(
        daemon.socketPath,
        { id: "p2-poll-1", method: "poll_device_commands" },
      );
      expect(pollRes.ok).toBe(true);
      if (!pollRes.ok) throw new Error("expected ok");
      expect(pollRes.result.commands).toHaveLength(1);
      expect(pollRes.result.commands[0].command_id).toBe("cmd_test_1");

      const ackRes = await queryShellDaemon<{ status: string }>(daemon.socketPath, {
        id: "p2-ack-1",
        method: "ack_device_command",
        params: {
          command_id: "cmd_test_1",
          status: "delivered",
          receipt: { method: "copied_to_clipboard" },
        },
      });
      expect(ackRes.ok).toBe(true);
      if (!ackRes.ok) throw new Error("expected ok");
      expect(ackRes.result.status).toBe("delivered");

      // 5. Promote session to draft ticket.
      const promoRes = await queryShellDaemon<{ ticket_uid: string; status: string }>(
        daemon.socketPath,
        {
          id: "p2-promo-1",
          method: "promote_session_to_ticket",
          params: {
            session_id: "sophia:claude:s1",
            project_uid: "proj-1",
            title: "Draft promoted work",
          },
        },
      );
      expect(promoRes.ok).toBe(true);
      if (!promoRes.ok) throw new Error("expected ok");
      expect(promoRes.result.status).toBe("draft");
      expect(promoRes.result.ticket_uid).toBe("draft-1234");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fetches widget snapshots from GET /v1/work-dashboard/widgets and normalizes partial arrays", async () => {
    const receivedUrls: string[] = [];
    let returnPartial = false;

    const server = http.createServer((req, res) => {
      const reqUrl = req.url || "";
      receivedUrls.push(`${req.method} ${reqUrl}`);
      if (req.method === "GET" && reqUrl.startsWith("/v1/work-dashboard/widgets")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (returnPartial) {
          res.end(
            JSON.stringify({
              syncedAt: "2026-11-30T11:05:00.000Z",
              memberId: "usr-partial",
              tasks: [{ task_uid: "t-partial", title: "Partial Task", status: "ready" }],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            cursor: "cur-widgets-1",
            syncedAt: "2026-11-30T11:00:00.000Z",
            memberId: "usr-widgets",
            objectives: [
              {
                objective_id: "obj-live-1",
                title: "Ship Unified Cockpit",
                detail_url: "/dashboard/projects/proj-1?tab=board&objective=obj-live-1",
              },
            ],
            blockers: [],
            decisions: [],
            updates: [],
            tasks: [
              {
                task_uid: "task-live-1",
                title: "Hydrate widgets endpoint",
                objective_id: "obj-live-1",
                status: "review",
                repo_id: "github.com/shuruheel/mindgraph-cloud",
                destination_url: "/dashboard/projects/proj-1?tab=board&card=task-live-1",
              },
            ],
            lanes: [],
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      saveDeviceAuth(
        makeDeviceAuth({
          baseUrl: `http://127.0.0.1:${port}`,
          accessToken: "atk_widgets_test",
          orgId: "org_widgets",
        }),
        env,
      );

      const daemon = track(
        createShellDaemon({
          // Cloud keeps presence visible to its member here (the default asks it first).
          presencePrivate: () => true,
          env,
          notify: () => {},
        }),
      );
      await daemon.start();

      const syncRes = await queryShellDaemon<{
        synced: boolean;
        syncedAt: string | null;
        cursor: string | null;
      }>(daemon.socketPath, { id: "widgets-sync-1", method: "sync" });
      expect(syncRes.ok).toBe(true);
      if (!syncRes.ok) throw new Error("expected ok");
      expect(syncRes.result.synced).toBe(true);
      expect(syncRes.result.syncedAt).toBe("2026-11-30T11:00:00.000Z");
      expect(syncRes.result.cursor).toBe("cur-widgets-1");

      const targetsRes = await queryShellDaemon<{
        connected: boolean;
        syncedAt: string | null;
        objectives: Array<{ objective_id: string; title: string }>;
        tasks: Array<{ task_uid: string; objective_id?: string | null }>;
      }>(daemon.socketPath, { id: "widgets-targets-1", method: "list_work_targets" });
      expect(targetsRes.ok).toBe(true);
      if (!targetsRes.ok) throw new Error("expected ok");
      expect(targetsRes.result.objectives).toHaveLength(1);
      expect(targetsRes.result.objectives[0].objective_id).toBe("obj-live-1");
      expect(targetsRes.result.tasks).toHaveLength(1);
      expect(targetsRes.result.tasks[0].task_uid).toBe("task-live-1");

      expect(receivedUrls.some((u) => u.startsWith("GET /v1/work-dashboard/widgets"))).toBe(true);
      expect(receivedUrls.some((u) => u.includes("/v1/work-dashboard/feed"))).toBe(false);

      // Partial snapshot omitting optional widget arrays must not crash cloneSnapshot().
      returnPartial = true;
      const partialRes = await queryShellDaemon<{ synced: boolean; syncedAt: string | null }>(
        daemon.socketPath,
        { id: "widgets-sync-partial", method: "sync" },
      );
      expect(partialRes.ok).toBe(true);
      if (!partialRes.ok) throw new Error("expected ok");
      expect(partialRes.result.synced).toBe(true);
      expect(partialRes.result.syncedAt).toBe("2026-11-30T11:05:00.000Z");

      const partialTargets = await queryShellDaemon<{
        objectives: unknown[];
        tasks: Array<{ task_uid: string }>;
      }>(daemon.socketPath, { id: "widgets-targets-partial", method: "list_work_targets" });
      expect(partialTargets.ok).toBe(true);
      if (!partialTargets.ok) throw new Error("expected ok");
      expect(partialTargets.result.objectives).toEqual([]);
      expect(partialTargets.result.tasks).toHaveLength(1);
      expect(partialTargets.result.tasks[0].task_uid).toBe("t-partial");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
