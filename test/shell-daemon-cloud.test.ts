import crypto from "node:crypto";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DISCONNECT_WITHDRAW_WAIT_MS, SHELL_SYNC_TICK_MS, runDesktop } from "../src/desktop.js";
import type { DesktopIo } from "../src/desktop-setup.js";
import {
  REVOKE_LOCK_WAIT_MS,
  REVOKE_TIMEOUT_MS,
  SIGN_IN_AGAIN_TEXT,
  clearDeviceAuth,
  desktopSignIn,
  getValidDesktopToken,
  loadDeviceAuth,
  saveDeviceAuth,
  type DeviceAuthRecord,
} from "../src/device-auth.js";
import {
  DEVICE_ROUTE_RECHECK_MS,
  DISCONNECT_HOLD_MS,
  MANAGEMENT_DENIED_MESSAGE,
  PRESENCE_ACTIVE_WINDOW_MS,
  PRESENCE_ANSWER_UNREADABLE_TEXT,
  PRESENCE_CHECKING_TEXT,
  PRESENCE_CONTRADICTED_TEXT,
  PRESENCE_HELD_TEXT,
  PRESENCE_LEASE_RENEW_MS,
  PRESENCE_PUBLISHED_TEXT,
  PRESENCE_RENEW_MIN_MS,
  PRESENCE_SERVICE_STOPPED_TEXT,
  PRESENCE_UNREADABLE_LIMIT,
  PRESENCE_UNSTATED_TEXT,
  PRESENCE_VISIBILITY_RECHECK_MS,
  PRESENCE_WITHDRAW_ATTEMPTS,
  QUOTA_PAUSE_MS,
  SESSION_CONTROLS_UNAVAILABLE_TEXT,
  SHELL_MIN_POLL_MS,
  TOKEN_REFRESH_AHEAD_MS,
  createShellDaemon,
  isManagementDenied,
  isQuotaExceeded,
  presenceStatusText,
  queryShellDaemon,
  shellSocketPath,
  statesMemberPresence,
  type ShellDaemon,
  type ShellDaemonOptions,
  type ShellPresenceHoldReason,
  type ShellPublishPresenceResult,
  type ShellSummaryResponse,
} from "../src/shell-daemon.js";
import { BAR_REMEDIES, barSyncTime, saveShellCadence, type OmarchyBarStatus } from "../src/shell-widgets.js";
import { CLOUD_RULES, CloudRulesFake, fillTemplate, type CloudRulesFakeOptions, type FakeReply, type FakeRequest } from "./support/cloud-rules-fake.js";
import { tempDir } from "./fixtures/consent.js";

// The shell daemon's default Cloud calls against the cloud-rules fake: the
// widget snapshot, the management denial of the device routes, the cadence
// and backoff, the needs-sign-in latch and the quota pause.

const DEVICE_ID = "test-device-1";
const DEVICE_PRESENCE = `/v1/work-dashboard/devices/${DEVICE_ID}/sessions`;
const MEMBER_PRESENCE = "/v1/work-dashboard/sessions";
const COMMANDS = `/v1/work-dashboard/devices/${DEVICE_ID}/commands`;
const WIDGETS = "/v1/work-dashboard/widgets";

let tmp: string;
let env: NodeJS.ProcessEnv;
const fakes: CloudRulesFake[] = [];
const daemons: ShellDaemon[] = [];

beforeEach(() => {
  tmp = tempDir("mg-daemon-cloud-");
  const store = path.join(tmp, "store");
  fs.mkdirSync(store, { mode: 0o700 });
  env = { MINDGRAPH_HOME: store, MINDGRAPH_EVAL: "1", MINDGRAPH_DEVICE_ID: DEVICE_ID };
});

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.stop()));
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function startFake(options: CloudRulesFakeOptions = {}): Promise<CloudRulesFake> {
  const fake = await CloudRulesFake.start(options);
  fakes.push(fake);
  return fake;
}

async function startDaemon(extra: Partial<ShellDaemonOptions> = {}) {
  // The wall clock, and one that only moves forward, as the service's does.
  const clock = { t: Date.now(), steady: 1_000 };
  const lines: string[] = [];
  const daemon = createShellDaemon({
    // Cloud keeps presence visible to its member here (the default asks it first).
    presencePrivate: () => true,
    env,
    notify: () => {},
    now: () => clock.t,
    monotonic: () => clock.steady,
    log: (line) => lines.push(line),
    ...extra,
  });
  await daemon.start();
  daemons.push(daemon);
  const rpc = async <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>) => {
    const res = await queryShellDaemon<T>(daemon.socketPath, { id: method, method, ...(params ? { params } : {}) });
    return res;
  };
  return {
    daemon,
    lines,
    rpc,
    advance: (ms: number) => {
      clock.t += ms;
      clock.steady += ms;
    },
    /** Move the wall clock alone, as a correction of the time does. */
    stepWallClock: (ms: number) => void (clock.t += ms),
    now: () => clock.t,
  };
}

/** A signed-in desktop on a fake Cloud, and its daemon. */
async function signedIn(options: CloudRulesFakeOptions = {}, extra: Partial<ShellDaemonOptions> = {}) {
  const fake = await startFake(options);
  saveDeviceAuth(fake.issueDeviceSession(), env);
  return { fake, ...(await startDaemon(extra)) };
}

function session(state = "working") {
  return {
    session_key: "host-1:claude:s1",
    harness: "claude",
    host_label: "host-1",
    repo_id: "github.com/example/sample",
    branch: "main",
    state,
    alignment: "on_track",
    observed_at: 1795932600,
  };
}

function calls(fake: CloudRulesFake): string[] {
  return fake.requests.map((r) => `${r.method} ${r.path} ${r.status}`);
}

/** What a `mindgraph-mcp desktop ...` command prints. */
async function desktop(...args: string[]): Promise<string[]> {
  const shown: string[] = [];
  const io: DesktopIo = {
    cwd: tmp,
    env,
    stdin: { isTTY: false },
    stdout: { isTTY: false },
    out: (line) => shown.push(line),
    ask: async () => "",
  };
  await runDesktop(args, io);
  return shown;
}

async function barStatus(...flags: string[]): Promise<OmarchyBarStatus> {
  return JSON.parse((await desktop("bar-status", "--json", ...flags)).at(-1)!) as OmarchyBarStatus;
}

async function summary(rpc: Awaited<ReturnType<typeof startDaemon>>["rpc"]): Promise<ShellSummaryResponse> {
  const res = await rpc<ShellSummaryResponse>("get_summary");
  if (!res.ok) throw new Error(res.error.message);
  return res.result;
}

describe("shell daemon against today's Cloud and Cloud with the device routes", () => {
  it("pins the management-denial text to the fake's rule and accepts the coming code", () => {
    expect(CLOUD_RULES.rules.management_denied).toEqual({ status: 403, body: { error: MANAGEMENT_DENIED_MESSAGE } });
    expect(isManagementDenied(403, CLOUD_RULES.rules.management_denied.body)).toBe(true);
    expect(isManagementDenied(403, { error: "other", code: "management_route_denied" })).toBe(true);
    expect(isManagementDenied(403, CLOUD_RULES.rules.viewer_denied.body)).toBe(false);
    expect(isManagementDenied(401, CLOUD_RULES.rules.management_denied.body)).toBe(false);
    expect(isQuotaExceeded(429, { error: "monthly API call limit exceeded", plan: "free", limit: 10_000 })).toBe(true);
    expect(isQuotaExceeded(429, { error: "slow down" })).toBe(false);
  });

  it("syncs Cloud's widget snapshot from /widgets, with no cursor, and the bar lists its decisions and lanes", async () => {
    const { fake, daemon, rpc } = await signedIn();
    const queries: string[] = [];
    const widgets = CLOUD_RULES.work_dashboard.widgets as {
      blockers: Array<{ question: string; thread_url: string }>;
      decisions: Array<{ title: string; href: string }>;
      lanes: Array<{ href: string }>;
    };
    fake.route("GET", WIDGETS, (request) => {
      queries.push(request.query.toString());
      // The fake's own /widgets answer, recorded with its query string.
      return {
        status: 200,
        body: fillTemplate(widgets, { now: new Date().toISOString(), member: fake.account.sub, org: fake.account.org }),
      };
    });

    expect(await daemon.syncNow()).toMatchObject({ synced: true, feed: "available", cursor: "3", state: "connected" });
    expect(await daemon.syncNow()).toMatchObject({ synced: true });
    expect(calls(fake)).toEqual([`GET ${WIDGETS} 200`, `GET ${WIDGETS} 200`]);
    expect(queries).toEqual(["", ""]);

    const result = await summary(rpc);
    expect(result).toMatchObject({ state: "connected", feed: "available", memberId: fake.account.sub });
    expect(result.counts).toEqual({ objectives: 0, blockers: 1, decisions: 1, updates: 1, tasks: 1, lanes: 1 });
    expect(result.widgets.decisions).toEqual([widgets.decisions[0]]);

    const bar = await barStatus();
    const dashboard = (href: string) => `${fake.baseUrl}${href}`;
    expect(bar).toMatchObject({ state: "connected", class: "blocker", pendingDecisions: 1, activeBlockers: 1 });
    expect(bar.needsYou).toEqual([
      { kind: "blocker", title: widgets.blockers[0].question, url: dashboard(widgets.blockers[0].thread_url) },
      { kind: "decision", title: widgets.decisions[0].title, url: dashboard(widgets.decisions[0].href) },
    ]);
    expect(bar.lanes).toEqual([{ name: "Sample lane", state: "active", blockers: 1, url: dashboard(widgets.lanes[0].href) }]);
  });

  it("today's Cloud: presence falls back to the member route on the denial and skips the device route for an hour", async () => {
    const { fake, rpc, advance, lines } = await signedIn({ allowlist: "base" });
    const first = await rpc<ShellPublishPresenceResult>("publish_session_presence", { sessions: [session("working")] });
    expect(first.ok && first.result).toMatchObject({ accepted: 1, cloudSynced: true, deviceId: DEVICE_ID });
    expect(calls(fake)).toEqual([`PUT ${DEVICE_PRESENCE} 403`, `PUT ${MEMBER_PRESENCE} 200`]);
    expect(fake.requests[0].code).toBeUndefined();

    fake.clearRequests();
    await rpc("publish_session_presence", { sessions: [session("idle")] });
    expect(calls(fake)).toEqual([`PUT ${MEMBER_PRESENCE} 200`]);

    fake.clearRequests();
    advance(DEVICE_ROUTE_RECHECK_MS + 1);
    await rpc("publish_session_presence", { sessions: [session("working")] });
    expect(calls(fake)).toEqual([`PUT ${DEVICE_PRESENCE} 403`, `PUT ${MEMBER_PRESENCE} 200`]);
    expect(lines.filter((line) => line.includes("device presence route"))).toHaveLength(1);
  });

  it("Cloud with the device routes: presence uses the device route only", async () => {
    const { fake, rpc } = await signedIn({ allowlist: "device-sessions" });
    const res = await rpc<ShellPublishPresenceResult>("publish_session_presence", { sessions: [session()] });
    expect(res.ok && res.result.cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([`PUT ${DEVICE_PRESENCE} 200`]);
  });

  it("today's Cloud: the command poll answers the watcher from cache and doubles from 60 s to 30 minutes", async () => {
    const { fake, rpc, advance, lines } = await signedIn({ allowlist: "base" });
    const pollTimes: number[] = [];
    // The local watcher asks every 10 s for 32 minutes.
    for (let second = 0; second < 32 * 60; second += 10) {
      const before = fake.count((r) => r.path === COMMANDS);
      const res = await rpc<{ connected: boolean; commands: unknown[] }>("poll_device_commands");
      expect(res.ok && res.result).toMatchObject({ connected: true, commands: [] });
      if (fake.count((r) => r.path === COMMANDS) > before) pollTimes.push(second);
      advance(10_000);
    }
    expect(pollTimes).toEqual([0, 60, 180, 420, 900, 1860]);
    expect(fake.requests.every((r) => r.status === 403)).toBe(true);
    expect(lines.filter((line) => line.includes("command queue"))).toHaveLength(1);

    // A connection change starts over at once.
    const other = await startFake({ allowlist: "base" });
    saveDeviceAuth(other.issueDeviceSession(), env);
    await rpc("poll_device_commands");
    expect(other.count((r) => r.path === COMMANDS)).toBe(1);
  });

  it("today's Cloud: session controls answer not_available", async () => {
    const { fake, rpc } = await signedIn({ allowlist: "base" });
    const controls: Array<[string, Record<string, unknown>]> = [
      ["bind_session_target", { session_id: "host-1:claude:s1", expected_binding_version: 1 }],
      ["enqueue_session_command", { session_id: "host-1:claude:s1", command_type: "steer", idempotency_key: "k1" }],
      ["ack_device_command", { command_id: "cmd-1", status: "delivered" }],
      ["promote_session_to_ticket", { session_id: "host-1:claude:s1", project_uid: "project-sample" }],
    ];
    for (const [method, params] of controls) {
      expect(await rpc(method, params)).toMatchObject({
        ok: false,
        error: { code: "not_available", message: SESSION_CONTROLS_UNAVAILABLE_TEXT },
      });
    }
    expect(fake.requests.map((r) => r.status)).toEqual([403, 403, 403, 403]);

    fake.configure({ allowlist: "device-sessions" });
    for (const [method, params] of controls) {
      expect((await rpc(method, params)).ok).toBe(true);
    }
  });

  it("Cloud with the device routes: polls at most once a minute, and a command after a backoff resets it", async () => {
    const { fake, rpc, advance } = await signedIn({ allowlist: "base" });
    // Presence falls back to the member route while the device routes are refused.
    await rpc("publish_session_presence", { sessions: [session("working")] });
    expect(calls(fake)).toEqual([`PUT ${DEVICE_PRESENCE} 403`, `PUT ${MEMBER_PRESENCE} 200`]);
    const pollTimes: number[] = [];
    const watch = async (until: number, from: number) => {
      for (let second = from; second < until; second += 10) {
        const before = fake.count((r) => r.path === COMMANDS);
        await rpc("poll_device_commands");
        if (fake.count((r) => r.path === COMMANDS) > before) pollTimes.push(second);
        advance(10_000);
      }
    };
    await watch(200, 0);
    expect(pollTimes).toEqual([0, 60, 180]);

    // Cloud deploys the device routes, and a command waits for this device.
    fake.configure({ allowlist: "device-sessions" });
    const command = {
      command_id: "cmd-1",
      org_id: fake.account.org,
      member_id: fake.account.sub,
      device_id: DEVICE_ID,
      session_id: "host-1:claude:s1",
      command_type: "steer",
      payload: {},
      status: "pending",
      idempotency_key: "k1",
      created_by: fake.account.sub,
      expires_at: "2026-01-02T03:14:05+00:00",
      created_at: "2026-01-02T03:04:05+00:00",
      updated_at: "2026-01-02T03:04:05+00:00",
    };
    fake.route("GET", COMMANDS, () => ({ status: 200, body: { device_id: DEVICE_ID, commands: [command], expired_count: 0 } }));
    await watch(800, 200);
    expect(pollTimes).toEqual([0, 60, 180, 420, 480, 540, 600, 660, 720, 780]);
    const cached = await rpc<{ commands: Array<{ command_id: string }> }>("poll_device_commands");
    expect(cached.ok && cached.result.commands.map((c) => c.command_id)).toEqual(["cmd-1"]);

    // A working device route also ends the presence fallback at once.
    fake.clearRequests();
    await rpc("publish_session_presence", { sessions: [session("idle")] });
    expect(calls(fake)).toEqual([`PUT ${DEVICE_PRESENCE} 200`]);
  });

  it("backs the command poll off after a server error and answers no commands meanwhile", async () => {
    const { fake, rpc, advance } = await signedIn({ allowlist: "device-sessions" });
    fake.route("GET", COMMANDS, () => ({ status: 503, body: { error: "unavailable" } }));
    let polls = 0;
    for (let second = 0; second < 240; second += 10) {
      const res = await rpc<{ commands: unknown[] }>("poll_device_commands");
      expect(res.ok && res.result.commands).toEqual([]);
      advance(10_000);
      polls = fake.count((r) => r.path === COMMANDS);
    }
    expect(polls).toBe(3);
  });

  it("a forced invalid_grant costs one token call across feed, presence and command poll, and the bar says Sign in again", async () => {
    const fake = await startFake({ allowlist: "device-sessions" });
    saveDeviceAuth({ ...fake.issueDeviceSession(), expiresAt: Date.now() - 1_000 }, env);
    fake.revokeRefreshFamilies();
    const { daemon, rpc, advance } = await startDaemon();

    await expect(daemon.syncNow()).rejects.toThrow(SIGN_IN_AGAIN_TEXT);
    const pub = await rpc<ShellPublishPresenceResult>("publish_session_presence", { sessions: [session()] });
    expect(pub.ok && pub.result).toMatchObject({ accepted: 1, cloudSynced: false });
    expect(pub.ok && pub.result.cloudError).toContain("Sign in again");
    const poll = await rpc<{ commands: unknown[] }>("poll_device_commands");
    expect(poll.ok && poll.result.commands).toEqual([]);
    expect(await daemon.syncNow()).toMatchObject({ synced: false, connected: true, state: "needs_sign_in" });
    advance(60 * 60_000);
    expect(await daemon.syncIfDue()).toMatchObject({ state: "needs_sign_in" });
    expect(await rpc("bind_session_target", { session_id: "s1", expected_binding_version: 1 })).toMatchObject({
      ok: false,
      error: { code: "needs_sign_in" },
    });
    expect(calls(fake)).toEqual(["POST /oauth/token 400"]);
    expect(fake.requests[0].code).toBe("invalid_grant");

    expect((await summary(rpc)).state).toBe("needs_sign_in");
    const bar = await barStatus();
    expect(bar).toMatchObject({ connected: true, state: "needs_sign_in", text: "MindGraph · Sign in again" });
    expect(bar.tooltip).toBe(`Sign in again · ${BAR_REMEDIES.needs_sign_in.remedy}`);

    // A new sign-in rewrites device-auth.json, which ends the latch.
    saveDeviceAuth(fake.issueDeviceSession(), env);
    expect(await daemon.syncNow()).toMatchObject({ synced: true, state: "connected" });
    expect((await barStatus()).state).toBe("connected");
  });

  it("makes no network call while signed out", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { daemon, rpc } = await startDaemon();
    expect(await daemon.syncNow()).toMatchObject({ synced: false, connected: false });
    await daemon.syncIfDue();
    expect(await rpc("publish_session_presence", { sessions: [session()] })).toMatchObject({ ok: false, error: { code: "not_connected" } });
    expect(await rpc("poll_device_commands")).toMatchObject({ ok: true, result: { connected: false, commands: [] } });
    expect(await rpc("bind_session_target", { session_id: "s1", expected_binding_version: 1 })).toMatchObject({
      ok: false,
      error: { code: "not_connected" },
    });
    expect((await summary(rpc)).state).toBe("signed_out");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("says Offline · last synced HH:MM after a network failure, and when nothing synced for three cadences", async () => {
    const { fake, daemon, rpc, advance } = await signedIn();
    await daemon.syncNow();
    const syncedAt = (await summary(rpc)).syncedAt;
    expect(syncedAt).toBeTruthy();

    // Stale: three idle cadences without a sync.
    advance(3 * 10 * 60_000 + 1);
    expect((await summary(rpc)).state).toBe("offline");
    await daemon.syncNow();
    expect((await summary(rpc)).state).toBe("connected");

    // The network goes away.
    await fake.close();
    fakes.splice(fakes.indexOf(fake), 1);
    await expect(daemon.syncNow()).rejects.toThrow();
    const offline = await summary(rpc);
    expect(offline.state).toBe("offline");
    expect(offline.sync?.lastError?.kind).toBe("network");
    const bar = await barStatus();
    expect(bar).toMatchObject({ state: "offline", text: "MindGraph · Offline" });
    expect(bar.tooltip).toBe(`Offline · last synced ${barSyncTime(offline.syncedAt)} · ${BAR_REMEDIES.offline.remedy}`);
  });

  it("backs the feed off after server errors, and says Offline once they last three cadences", async () => {
    const { fake, daemon, rpc, advance } = await signedIn({ allowlist: "device-sessions" });
    fake.route("GET", WIDGETS, () => ({ status: 503, body: { error: "unavailable" } }));
    // A published session makes the cadence active (60 s).
    await rpc("publish_session_presence", { sessions: [session()] });
    const attempts: number[] = [];
    for (let second = 0; second < 600; second += 15) {
      const before = fake.count((r) => r.path === WIDGETS);
      await daemon.syncIfDue().catch(() => undefined);
      if (fake.count((r) => r.path === WIDGETS) > before) attempts.push(second);
      if (second === 15) expect((await summary(rpc)).state).toBe("connected");
      advance(15_000);
      if (second % 120 === 0) await rpc("publish_session_presence", { sessions: [session()] });
    }
    expect(attempts).toEqual([0, 60, 180, 420]);
    const state = await summary(rpc);
    expect(state.state).toBe("offline");
    expect(state.sync).toMatchObject({ intervalMs: 480_000, lastError: { kind: "server" } });
  });

  it("pauses every background call for an hour after a quota 429, and the bar says Monthly limit reached", async () => {
    const { fake, daemon, rpc, advance, lines } = await signedIn({
      allowlist: "device-sessions",
      quota: { plan: "free", limit: 0, used: 0 },
    });
    await expect(daemon.syncNow()).rejects.toThrow("HTTP 429");
    expect(calls(fake)).toEqual([`GET ${WIDGETS} 429`]);

    expect(await daemon.syncNow()).toMatchObject({ synced: false, state: "limit_reached" });
    const pub = await rpc<ShellPublishPresenceResult>("publish_session_presence", { sessions: [session()] });
    expect(pub.ok && pub.result.cloudSynced).toBe(false);
    expect(await rpc("poll_device_commands")).toMatchObject({ ok: true, result: { commands: [] } });
    expect(await rpc("enqueue_session_command", { session_id: "s1", command_type: "steer", idempotency_key: "k" })).toMatchObject({
      ok: false,
      error: { code: "quota_exceeded" },
    });
    expect(fake.requests).toHaveLength(1);
    expect(lines.filter((line) => line.includes("monthly API calls"))).toEqual([
      "MindGraph shell daemon (quota): MindGraph Cloud reports this organization's monthly API calls are used up (free plan, 0 calls); background sync pauses for an hour.",
    ]);

    const state = await summary(rpc);
    expect(state.state).toBe("limit_reached");
    expect(state.sync?.pausedUntil).toBeTruthy();
    const bar = await barStatus();
    expect(bar).toMatchObject({ state: "limit_reached", text: "MindGraph · Monthly limit reached" });

    fake.configure({ quota: null });
    advance(QUOTA_PAUSE_MS + 1);
    expect(await daemon.syncNow()).toMatchObject({ synced: true });
  });

  it("a read-only viewer's presence refusal is reported once and not retried for an hour", async () => {
    const { fake, rpc, lines } = await signedIn({ allowlist: "device-sessions", viewer: true });
    const first = await rpc<ShellPublishPresenceResult>("publish_session_presence", { sessions: [session("working")] });
    expect(first.ok && first.result.cloudSynced).toBe(false);
    await rpc("publish_session_presence", { sessions: [session("idle")] });
    expect(calls(fake)).toEqual([`PUT ${DEVICE_PRESENCE} 403`]);
    expect(lines.filter((line) => line.includes("read-only viewer"))).toHaveLength(1);
  });
});

describe("the daemon's cadence", () => {
  it("syncs every 10 minutes when idle and every minute while a session reports presence", async () => {
    const { fake, daemon, rpc, advance } = await signedIn({ allowlist: "device-sessions" });
    const feeds = () => fake.count((r) => r.path === WIDGETS);
    await daemon.syncIfDue();
    expect(feeds()).toBe(1);
    advance(5 * 60_000);
    expect(await daemon.syncIfDue()).toBeUndefined();
    advance(5 * 60_000);
    await daemon.syncIfDue();
    expect(feeds()).toBe(2);

    await rpc("publish_session_presence", { sessions: [session()] });
    advance(30_000);
    await daemon.syncIfDue();
    expect(feeds()).toBe(2);
    advance(30_000);
    await daemon.syncIfDue();
    expect(feeds()).toBe(3);
    expect((await summary(rpc)).sync).toMatchObject({ intervalMs: 60_000, cadence: "normal" });
  });

  it("syncs at once when the bar panel opens, then keeps the active cadence while it stays open", async () => {
    const { fake, daemon, rpc, advance } = await signedIn({ allowlist: "device-sessions" });
    const feeds = () => fake.count((r) => r.path === WIDGETS);
    await daemon.syncIfDue();
    advance(2 * 60_000);
    await barStatus("--panel");
    await vi.waitFor(() => expect(feeds()).toBe(2));

    // The panel polls every 15 s while open: no extra sync, and a minute later the next one.
    for (let i = 0; i < 3; i += 1) {
      advance(15_000);
      await rpc("get_summary", { panel: "open" });
      expect(await daemon.syncIfDue()).toBeUndefined();
    }
    advance(15_000);
    await rpc("get_summary", { panel: "open" });
    await daemon.syncIfDue();
    expect(feeds()).toBe(3);

    // A poll without --panel does not count as open.
    advance(60_000);
    await barStatus();
    expect(await daemon.syncIfDue()).toBeUndefined();
    expect(feeds()).toBe(3);
  });

  it("slow cadence: 5 minutes active, 30 idle, and presence renewed every 2 minutes, inside Cloud's lease", async () => {
    saveShellCadence("slow", env);
    const { fake, daemon, rpc, advance } = await signedIn(
      { allowlist: "device-sessions", presenceVisibility: "member" },
      { presencePrivate: undefined },
    );
    const feeds = () => fake.count((r) => r.path === WIDGETS);
    const pushes = () => fake.count((r) => r.path === DEVICE_PRESENCE);
    await daemon.syncIfDue();
    advance(29 * 60_000);
    expect(await daemon.syncIfDue()).toBeUndefined();
    advance(60_000);
    await daemon.syncIfDue();
    expect(feeds()).toBe(2);

    await rpc("publish_session_presence", { sessions: [session()] });
    expect(pushes()).toBe(1);
    advance(61_000);
    await rpc("publish_session_presence", { sessions: [session()] });
    expect(pushes()).toBe(1);
    expect(await daemon.syncIfDue()).toBeUndefined();
    advance(PRESENCE_LEASE_RENEW_MS - 61_000);
    await rpc("publish_session_presence", { sessions: [session()] });
    expect(pushes()).toBe(2);
    advance(3 * 60_000);
    await daemon.syncIfDue();
    expect(feeds()).toBe(3);
    await rpc("publish_session_presence", { sessions: [session()] });
    expect(pushes()).toBe(3);

    // Normal cadence renews unchanged presence every minute.
    saveShellCadence("normal", env);
    advance(61_000);
    await rpc("publish_session_presence", { sessions: [session()] });
    expect(pushes()).toBe(4);
  });
});

describe("session presence goes only to a Cloud that keeps it visible to its member", () => {
  const READ = `GET ${MEMBER_PRESENCE} 200`;
  const DEVICE_PUSH = `PUT ${DEVICE_PRESENCE} 200`;
  const HELD = "held until MindGraph Cloud keeps it private";
  const CONTRADICTED = "without saying that it keeps it private";
  const UNREADABLE = "could not be read";
  const ASKED_LATER = "it is asked again later";
  const ASKED_AFTER_AN_HOUR = "Cloud is asked again after an hour, when there is presence to send";
  const MEMBER_READ: FakeReply = {
    status: 200,
    body: { updated_at: null, sessions: [], presence_visibility: "member", scope: "member" },
  };

  /** A signed-in daemon that asks Cloud itself, as the service does. */
  const asking = (options: CloudRulesFakeOptions = {}, extra: Partial<ShellDaemonOptions> = {}) =>
    signedIn({ allowlist: "device-sessions", ...options }, { presencePrivate: undefined, ...extra });

  type Rpc = Awaited<ReturnType<typeof startDaemon>>["rpc"];
  type Started = Awaited<ReturnType<typeof startDaemon>>;

  /** Let `ms` pass as the service does: every tick it asks whether the presence it holds is due for renewal. */
  async function ticks({ daemon, advance }: Pick<Started, "daemon" | "advance">, ms: number): Promise<void> {
    for (let passed = 0; passed < ms; passed += SHELL_SYNC_TICK_MS) {
      advance(SHELL_SYNC_TICK_MS);
      await daemon.renewPresenceIfDue();
    }
  }

  /** How long after now each push in the next `ms` of ticks arrives. */
  async function pushTimes(started: Started & { fake: CloudRulesFake }, ms: number): Promise<number[]> {
    const pushes = () => started.fake.count((r) => r.method === "PUT" && r.path === DEVICE_PRESENCE);
    const start = started.now();
    const times: number[] = [];
    for (let seen = pushes(); started.now() - start < ms; ) {
      await ticks(started, SHELL_SYNC_TICK_MS);
      if (pushes() > seen) times.push(started.now() - start);
      seen = pushes();
    }
    return times;
  }

  async function publish(rpc: Rpc, state = "working"): Promise<ShellPublishPresenceResult> {
    const res = await rpc<ShellPublishPresenceResult>("publish_session_presence", { sessions: [session(state)] });
    if (!res.ok) throw new Error(res.error.message);
    return res.result;
  }

  /** The sessions Cloud lists for this member. */
  async function listedByCloud(fake: CloudRulesFake): Promise<unknown[]> {
    const response = await fetch(`${fake.baseUrl}${MEMBER_PRESENCE}`, {
      headers: { Authorization: `Bearer ${fake.issueDeviceSession().accessToken}` },
    });
    return ((await response.json()) as { sessions: unknown[] }).sessions;
  }

  /** The account a request to the fake was made as. */
  const madeAs = (request: FakeRequest): string =>
    String(CloudRulesFake.claimsOf(String(request.headers.authorization).replace(/^Bearer /, "")).sub);

  /** A sign-in of another member of the fake's organization, on the same server. */
  function anotherMember(fake: CloudRulesFake): DeviceAuthRecord {
    const sub = crypto.randomUUID();
    const { refreshToken: _refreshToken, ...record } = fake.issueDeviceSession();
    return { ...record, accountId: sub, grantId: crypto.randomUUID(), accessToken: fake.mintAccessToken({ sub }) };
  }

  /** Every file under the test's MindGraph home but the named one, as one text. */
  function storedText(except: string): string {
    const home = env.MINDGRAPH_HOME!;
    return (fs.readdirSync(home, { recursive: true }) as string[])
      .map((name) => path.join(home, name))
      .filter((file) => path.basename(file) !== except && fs.statSync(file).isFile())
      .map((file) => fs.readFileSync(file, "utf8"))
      .join("\n");
  }

  it("recognises only an answer that says member, and member scope when the answer is a read", () => {
    const read = { requireScope: true };
    expect(statesMemberPresence({ presence_visibility: "member", scope: "member" }, read)).toBe(true);
    for (const body of [
      {},
      { scope: "member" },
      { presence_visibility: "member" },
      { presence_visibility: "member", scope: "org" },
      { presence_visibility: "org", scope: "member" },
      { presence_visibility: "MEMBER", scope: "member" },
      { presence_visibility: "", scope: "member" },
      { presence_visibility: 1, scope: "member" },
      { presence_visibility: null, scope: "member" },
      null,
      "member",
      ["member"],
    ]) {
      expect(statesMemberPresence(body, read), JSON.stringify(body)).toBe(false);
    }
    // A push answer names no scope.
    expect(statesMemberPresence({ presence_visibility: "member" }, { requireScope: false })).toBe(true);
    expect(statesMemberPresence({ presence_visibility: "org" }, { requireScope: false })).toBe(false);
  });

  it("a Cloud that does not say so gets one read and no presence, and is asked again an hour later", async () => {
    const started = await asking();
    const { fake, rpc, advance, lines } = started;
    expect((await summary(rpc)).presence).toEqual({ state: "held", reason: "checking", confirmedAt: null });

    const first = await publish(rpc);
    expect(first).toMatchObject({ accepted: 1, cloudSynced: false });
    expect(first.cloudError).toContain(HELD);
    expect(calls(fake)).toEqual([READ]);
    expect((await summary(rpc)).presence).toEqual({ state: "held", reason: "not_private", confirmedAt: null });

    advance(PRESENCE_VISIBILITY_RECHECK_MS - 1_000);
    expect((await publish(rpc, "idle")).cloudSynced).toBe(false);
    expect(calls(fake)).toEqual([READ]);
    // The hour being over asks nothing by itself: the next report with presence to send does.
    advance(2_000);
    await ticks(started, 4 * SHELL_SYNC_TICK_MS);
    expect(calls(fake)).toEqual([READ]);
    expect((await publish(rpc)).cloudSynced).toBe(false);
    expect(calls(fake)).toEqual([READ, READ]);
    expect(lines.filter((line) => line.includes("presence visibility"))).toHaveLength(1);
    expect(lines.find((line) => line.includes("presence visibility"))).toContain(`it is held, and ${ASKED_AFTER_AN_HOUR}`);

    // Cloud starts saying so: the next hourly read finds it, and presence goes out.
    fake.configure({ presenceVisibility: "member" });
    advance(PRESENCE_VISIBILITY_RECHECK_MS + 1);
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([READ, READ, READ, DEVICE_PUSH]);
    expect(await listedByCloud(fake)).toHaveLength(1);
  });

  it("a Cloud that says member is asked once, then gets presence on the device route", async () => {
    const { fake, rpc, now } = await asking({ presenceVisibility: "member" });
    expect(await publish(rpc, "working")).toMatchObject({ accepted: 1, cloudSynced: true, deviceId: DEVICE_ID });
    expect((await publish(rpc, "idle")).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH, DEVICE_PUSH]);
    expect((await summary(rpc)).presence).toEqual({
      state: "published",
      reason: null,
      confirmedAt: new Date(now()).toISOString(),
    });
  });

  it("a Cloud that says member but refuses the device route gets presence on the member route", async () => {
    const { fake, rpc } = await asking({ allowlist: "base", presenceVisibility: "member" });
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([READ, `PUT ${DEVICE_PRESENCE} 403`, `PUT ${MEMBER_PRESENCE} 200`]);
  });

  it.each([
    ["another value", { presence_visibility: "org", scope: "member" }],
    ["member for a read that covers the organization", { presence_visibility: "member", scope: "org" }],
    ["member and no scope", { presence_visibility: "member" }],
    ["a value that is not text", { presence_visibility: true, scope: "member" }],
  ])("a read answered with %s holds presence", async (_name, said) => {
    const { fake, rpc } = await asking({ presenceVisibility: "member" });
    fake.route("GET", MEMBER_PRESENCE, () => ({ status: 200, body: { updated_at: null, sessions: [], ...said } }));
    const res = await publish(rpc);
    expect(res.cloudSynced).toBe(false);
    expect(res.cloudError).toContain(HELD);
    expect(calls(fake)).toEqual([READ]);
  });

  it.each<[string, FakeReply]>([
    ["404", { status: 404 }],
    ["405", { status: 405 }],
    ["501", { status: 501 }],
    ["the management denial", CLOUD_RULES.rules.management_denied],
  ])("a server that answers the read with %s gets no presence, and is asked again an hour later", async (_name, refusal) => {
    const { fake, rpc, advance } = await asking({ presenceVisibility: "member" });
    let answer = refusal;
    fake.route("GET", MEMBER_PRESENCE, () => answer);
    expect((await publish(rpc)).cloudError).toContain(HELD);
    await publish(rpc, "idle");
    expect(calls(fake)).toEqual([`GET ${MEMBER_PRESENCE} ${refusal.status}`]);

    answer = MEMBER_READ;
    advance(PRESENCE_VISIBILITY_RECHECK_MS + 1);
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(calls(fake).slice(1)).toEqual([READ, DEVICE_PUSH]);
  });

  it.each<[string, FakeReply]>([
    ["400", { status: 400, body: { error: "bad request" } }],
    ["401", { status: 401, body: { error: "unauthorized" } }],
    ["a 403 that is neither the management nor the viewer denial", { status: 403, body: { error: "forbidden" } }],
    ["409", { status: 409, body: { error: "conflict" } }],
    ["a 429 that is not the monthly limit", { status: 429, body: { error: "slow down" } }],
  ])("a server that answers the read with %s gets no presence, and is asked again an hour later, not every minute", async (_name, refusal) => {
    const { fake, rpc, advance, lines } = await asking({ presenceVisibility: "member" });
    let answer = refusal;
    fake.route("GET", MEMBER_PRESENCE, () => answer);
    // A refusal is no answer: it is reported as one, with its status, and not as a Cloud that does not keep presence private.
    const NOT_ANSWERED = "did not answer whether it keeps presence private";
    const refused = (await publish(rpc)).cloudError;
    expect(refused).toContain(`${NOT_ANSWERED} to you (HTTP ${refusal.status})`);
    expect(refused).toContain(ASKED_AFTER_AN_HOUR);
    expect(refused).not.toContain(HELD);
    expect((await summary(rpc)).presence).toEqual({ state: "held", reason: "not_answered", confirmedAt: null, httpStatus: refusal.status });
    const line = `Session presence: held, because MindGraph Cloud ${NOT_ANSWERED} (HTTP ${refusal.status}); ${ASKED_AFTER_AN_HOUR}`;
    expect(await desktop("status")).toContain(line);
    expect(await desktop("doctor")).toContain(line);
    for (const command of ["status", "doctor"]) {
      expect(JSON.parse((await desktop(command, "--json"))[0])).toMatchObject({ presence: "held", presenceReason: "not_answered" });
    }
    const logged = lines.filter((entry) => entry.includes("presence visibility"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`did not answer whether session presence is visible to you and your organization's owners and admins only (HTTP ${refusal.status})`);
    expect(logged[0]).toContain(`presence is held, and ${ASKED_AFTER_AN_HOUR}`);
    expect(logged[0]).not.toContain("names no presence visibility");
    for (let minute = 0; minute < 59; minute += 1) {
      advance(SHELL_MIN_POLL_MS);
      await publish(rpc, minute % 2 ? "working" : "idle");
    }
    expect(calls(fake)).toEqual([`GET ${MEMBER_PRESENCE} ${refusal.status}`]);

    answer = MEMBER_READ;
    advance(SHELL_MIN_POLL_MS + 1);
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(calls(fake).slice(1)).toEqual([READ, DEVICE_PUSH]);
  });

  it("a read that fails with a server error backs off, then is asked again", async () => {
    const { fake, rpc, advance } = await asking({ presenceVisibility: "member" });
    let answer: FakeReply = { status: 503, body: { error: "unavailable" } };
    fake.route("GET", MEMBER_PRESENCE, () => answer);
    const first = await publish(rpc);
    expect(first.cloudSynced).toBe(false);
    expect(first.cloudError).toContain(ASKED_LATER);
    expect((await summary(rpc)).presence).toMatchObject({ state: "held", reason: "checking" });

    advance(SHELL_MIN_POLL_MS - 1_000);
    expect((await publish(rpc, "idle")).cloudError).toContain(ASKED_LATER);
    expect(calls(fake)).toEqual([`GET ${MEMBER_PRESENCE} 503`]);

    answer = MEMBER_READ;
    advance(2_000);
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([`GET ${MEMBER_PRESENCE} 503`, READ, DEVICE_PUSH]);
  });

  it("a read that cannot reach Cloud sends nothing, and is tried again a minute later", async () => {
    let reads = 0;
    const { fake, rpc, advance } = await asking(
      { presenceVisibility: "member" },
      {
        readPresenceVisibility: async () => {
          reads += 1;
          throw new TypeError("fetch failed");
        },
      },
    );
    expect((await publish(rpc)).cloudError).toContain(ASKED_LATER);
    advance(SHELL_MIN_POLL_MS - 1_000);
    await publish(rpc, "idle");
    expect(reads).toBe(1);
    advance(2_000);
    await publish(rpc);
    expect(reads).toBe(2);
    expect(calls(fake)).toEqual([]);
  });

  it("a read that times out sends nothing, and is tried again a minute later", async () => {
    // Each read gets its own signal, as it gets its own ten seconds from the service.
    let waiting = new AbortController();
    const { fake, rpc, advance } = await asking(
      { presenceVisibility: "member" },
      { presenceReadSignal: () => (waiting = new AbortController()).signal },
    );
    let reads = 0;
    fake.route("GET", MEMBER_PRESENCE, () => {
      reads += 1;
      // The first read's time is up while Cloud is still answering.
      if (reads === 1) waiting.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      return MEMBER_READ;
    });
    const pushes = () => fake.count((r) => r.method === "PUT");

    // The answer that comes after the read gave up counts for nothing.
    const first = await publish(rpc);
    expect(first.cloudSynced).toBe(false);
    expect(first.cloudError).toContain(ASKED_LATER);
    expect((await summary(rpc)).presence).toMatchObject({ state: "held", reason: "checking" });

    advance(SHELL_MIN_POLL_MS - 1_000);
    expect((await publish(rpc, "idle")).cloudError).toContain(ASKED_LATER);
    expect(reads).toBe(1);
    expect(pushes()).toBe(0);

    advance(2_000);
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(reads).toBe(2);
    expect(pushes()).toBe(1);
  });

  describe.each<[string, boolean]>([
    ["", true],
    [", also where AbortSignal.any is missing", false],
  ])("a read with a signal of its own%s", (_name, native) => {
    const any = AbortSignal.any;
    beforeEach(() => {
      if (!native) (AbortSignal as { any?: unknown }).any = undefined;
    });
    afterEach(() => {
      AbortSignal.any = any;
    });
    const TIMED_OUT = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

    /** A read whose ten seconds the test ends, in place of a clock. */
    function tenSeconds(): AbortController {
      const ten = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (ms === 10_000 ? ten.signal : timeout(ms)));
      return ten;
    }

    it("still gives up when its ten seconds are over, though its own signal never ends", async () => {
      const ten = tenSeconds();
      const own = new AbortController();
      const { fake, rpc } = await asking({ presenceVisibility: "member" }, { presenceReadSignal: () => own.signal });
      fake.route("GET", MEMBER_PRESENCE, () => {
        ten.abort(TIMED_OUT());
        return MEMBER_READ;
      });
      const res = await publish(rpc);
      expect(res.cloudSynced).toBe(false);
      expect(res.cloudError).toContain(ASKED_LATER);
      expect(fake.count((r) => r.method === "PUT")).toBe(0);
      // Its own signal may live on: the read leaves nothing listening on it.
      expect(getEventListeners(own.signal, "abort")).toEqual([]);
    });

    it("gives up when its own signal ends before the ten seconds", async () => {
      const ten = tenSeconds();
      const own = new AbortController();
      const { fake, rpc } = await asking({ presenceVisibility: "member" }, { presenceReadSignal: () => own.signal });
      fake.route("GET", MEMBER_PRESENCE, () => {
        own.abort(TIMED_OUT());
        return MEMBER_READ;
      });
      const res = await publish(rpc);
      expect(res.cloudSynced).toBe(false);
      expect(res.cloudError).toContain(ASKED_LATER);
      expect(fake.count((r) => r.method === "PUT")).toBe(0);
      expect(getEventListeners(ten.signal, "abort")).toEqual([]);
    });

    it("leaves nothing listening on its own signal once the ten seconds of an answered read are over", async () => {
      const ten = tenSeconds();
      const own = new AbortController();
      const { rpc } = await asking({ presenceVisibility: "member" }, { presenceReadSignal: () => own.signal });
      expect((await publish(rpc)).cloudSynced).toBe(true);
      ten.abort(TIMED_OUT());
      expect(getEventListeners(own.signal, "abort")).toEqual([]);
    });
  });

  it("a Cloud that stops saying member on a push gets an empty list in place of what it held, and nothing more on that sign-in", async () => {
    const { fake, rpc, advance, lines } = await asking({ presenceVisibility: "member" });
    expect((await publish(rpc, "working")).cloudSynced).toBe(true);
    expect(await listedByCloud(fake)).toHaveLength(1);

    fake.configure({ presenceVisibility: null });
    fake.clearRequests();
    const res = await publish(rpc, "idle");
    expect(res.cloudSynced).toBe(false);
    expect(res.cloudError).toContain(CONTRADICTED);
    expect(calls(fake)).toEqual([DEVICE_PUSH, DEVICE_PUSH]);
    expect(await listedByCloud(fake)).toEqual([]);
    expect((await summary(rpc)).presence).toEqual({ state: "held", reason: "contradicted", confirmedAt: null });

    fake.clearRequests();
    advance(PRESENCE_VISIBILITY_RECHECK_MS + 1);
    expect((await publish(rpc, "working")).cloudError).toContain(CONTRADICTED);
    expect(calls(fake)).toEqual([]);
    expect(lines.filter((line) => line.includes("presence visibility"))).toHaveLength(1);
  });

  it("holds presence on a sign-in whose Cloud says member when asked but not when it takes a push, and does not ask it again", async () => {
    const { fake, daemon, rpc, advance, lines } = await asking({ presenceVisibility: "member" });
    const pushed: number[] = [];
    fake.route("PUT", DEVICE_PRESENCE, (request) => {
      pushed.push((request.body as { sessions: unknown[] }).sessions.length);
      return { status: 200, body: { accepted: 1 } };
    });
    const first = await publish(rpc);
    expect(first.cloudSynced).toBe(false);
    // The sessions, then the empty list that replaces them.
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH, DEVICE_PUSH]);
    expect(pushed).toEqual([1, 0]);

    // Its read still says member, so asking again would send the sessions again: it is not asked.
    fake.clearRequests();
    for (const wait of [PRESENCE_VISIBILITY_RECHECK_MS + 1, 24 * PRESENCE_VISIBILITY_RECHECK_MS]) {
      advance(wait);
      expect((await publish(rpc, "idle")).cloudSynced).toBe(false);
      expect((await publish(rpc, "working")).cloudSynced).toBe(false);
    }
    expect(calls(fake)).toEqual([]);
    expect(pushed).toEqual([1, 0]);
    expect(lines.filter((line) => line.includes("presence visibility"))).toHaveLength(1);
    expect(first.cloudError).toContain(CONTRADICTED);
    expect((await summary(rpc)).presence).toEqual({ state: "held", reason: "contradicted", confirmedAt: null });
    expect(await desktop("status")).toContain(PRESENCE_CONTRADICTED_TEXT);
    expect(JSON.parse((await desktop("doctor", "--json"))[0])).toMatchObject({ presence: "held", presenceReason: "contradicted" });

    // Another sign-in is asked for itself, and coming back to the held one changes nothing for it.
    const held = loadDeviceAuth(env)!;
    fake.deactivateGrant();
    saveDeviceAuth(fake.issueDeviceSession(), env);
    await publish(rpc);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH, DEVICE_PUSH]);
    saveDeviceAuth(held, env);
    fake.clearRequests();
    expect((await publish(rpc, "idle")).cloudError).toContain(CONTRADICTED);
    expect(calls(fake)).toEqual([]);

    // A restarted service asks again.
    await daemon.stop();
    const restarted = await startDaemon({ presencePrivate: undefined });
    await publish(restarted.rpc);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH, DEVICE_PUSH]);
  });

  it("sends the empty list only on the sign-in that got the sessions, and nothing when that sign-in is gone", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    const asked = fake.issueDeviceSession();
    const other = anotherMember(fake);
    saveDeviceAuth(asked, env);
    const { rpc } = await startDaemon({ presencePrivate: undefined });
    const requests: string[] = [];
    fake.route("GET", MEMBER_PRESENCE, (request) => {
      requests.push(`GET as ${madeAs(request)}`);
      return MEMBER_READ;
    });
    fake.route("PUT", DEVICE_PRESENCE, (request) => {
      const count = (request.body as { sessions: unknown[] }).sessions.length;
      requests.push(`PUT ${count} as ${madeAs(request)}`);
      if (madeAs(request) === other.accountId) return { status: 200, body: { accepted: count, presence_visibility: "member" } };
      // The other member signs in while this push is answered, and the answer does not say member.
      saveDeviceAuth(other, env);
      return { status: 200, body: { accepted: count } };
    });

    expect((await publish(rpc)).cloudSynced).toBe(false);
    expect(requests).toEqual([`GET as ${asked.accountId}`, `PUT 1 as ${asked.accountId}`]);

    // The other member's presence was not replaced, and theirs is sent once Cloud has been asked as them.
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(requests.slice(2)).toEqual([`GET as ${other.accountId}`, `PUT 1 as ${other.accountId}`]);
  });

  it("does not hand an empty list to the pusher once the sign-in that got the sessions is no longer the stored one", async () => {
    const fake = await startFake({ allowlist: "device-sessions" });
    saveDeviceAuth(fake.issueDeviceSession(), env);
    const pushed: number[] = [];
    const { rpc } = await startDaemon({
      presencePrivate: undefined,
      readPresenceVisibility: async () => "member",
      pushPresence: async (sessions) => {
        pushed.push(sessions.length);
        // Another member signs in while the push is out, and its answer does not say member.
        saveDeviceAuth(anotherMember(fake), env);
        return { presenceVisibility: null };
      },
    });
    expect((await publish(rpc)).cloudSynced).toBe(false);
    expect(pushed).toEqual([1]);
  });

  it("a disconnect withdraws presence on the sign-in that got it, and sends nothing once another has replaced it", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    const asked = fake.issueDeviceSession();
    const other = anotherMember(fake);
    saveDeviceAuth(asked, env);
    const { daemon, rpc } = await startDaemon({ presencePrivate: undefined });
    const requests: string[] = [];
    fake.route("GET", MEMBER_PRESENCE, (request) => {
      requests.push(`GET as ${madeAs(request)}`);
      return MEMBER_READ;
    });
    fake.route("PUT", DEVICE_PRESENCE, (request) => {
      const count = (request.body as { sessions: unknown[] }).sessions.length;
      requests.push(`PUT ${count} as ${madeAs(request)}`);
      return { status: 200, body: { accepted: count, presence_visibility: "member" } };
    });
    const me = asked.accountId;
    const them = other.accountId;

    expect((await publish(rpc)).cloudSynced).toBe(true);
    await rpc("disconnect");
    // The same sign-in connects again: the publish waits behind the withdrawal.
    await daemon.syncNow();
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(requests).toEqual([`GET as ${me}`, `PUT 1 as ${me}`, `PUT 0 as ${me}`, `GET as ${me}`, `PUT 1 as ${me}`]);

    // The other member signs in, and the disconnect comes before the service has looked at the file.
    saveDeviceAuth(other, env);
    await rpc("disconnect");
    await daemon.syncNow();
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(requests.slice(5)).toEqual([`GET as ${them}`, `PUT 1 as ${them}`]);
  });

  /**
   * What `mindgraph-mcp desktop disconnect` prints when its question is
   * answered yes at a terminal. Its wait for the service to withdraw presence
   * runs on no clock here: it ends when the service answers, or when the
   * test's own signal says so.
   */
  async function disconnectFromCli(extra: Partial<DesktopIo> = {}): Promise<string> {
    const shown: string[] = [];
    await runDesktop(["disconnect"], {
      cwd: tmp,
      env,
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      out: (line) => shown.push(line),
      ask: async () => "y",
      withdrawWaitSignal: () => new AbortController().signal,
      ...extra,
    });
    return shown.join("\n");
  }
  const REVOKED = `POST ${CLOUD_RULES.token.revocation_endpoint} 200`;

  it("desktop disconnect has the service withdraw presence before it revokes and removes the sign-in", async () => {
    const { fake, rpc } = await asking({ presenceVisibility: "member" });
    await publish(rpc);
    expect(await listedByCloud(fake)).toHaveLength(1);
    fake.clearRequests();

    expect(await disconnectFromCli()).toContain("revoked device access remotely");
    // The empty list goes out while the sign-in can still send it.
    expect(calls(fake)).toEqual([DEVICE_PUSH, REVOKED]);
    expect(await listedByCloud(fake)).toEqual([]);
    expect(loadDeviceAuth(env)).toBeUndefined();
    expect((await summary(rpc)).state).toBe("signed_out");
  });

  it("desktop disconnect waits for a withdrawal that is queued behind a push still going out", async () => {
    const { fake, rpc } = await asking({ presenceVisibility: "member" });
    await publish(rpc);
    const pushed: number[] = [];
    let arrived = (): void => {};
    let release = (): void => {};
    const inFlight = new Promise<void>((resolve) => (arrived = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    fake.route("PUT", DEVICE_PRESENCE, async (request) => {
      const count = (request.body as { sessions: unknown[] }).sessions.length;
      pushed.push(count);
      if (pushed.length === 1) {
        arrived();
        await held;
      }
      return { status: 200, body: { accepted: count, presence_visibility: "member" } };
    });
    fake.clearRequests();
    const publishing = publish(rpc, "idle");
    await inFlight;

    const disconnecting = disconnectFromCli();
    // The service has the request once it says it is signed out: each look is
    // one request to it, with no wait between. The sessions are answered only then.
    while ((await summary(rpc)).state !== "signed_out");
    release();
    expect(await disconnecting).toContain("revoked device access remotely");
    await publishing;
    expect(pushed).toEqual([1, 0]);
    expect(calls(fake)).toEqual([DEVICE_PUSH, DEVICE_PUSH, REVOKED]);
  });

  it("desktop disconnect does not wait for a service that takes too long to withdraw, and still disconnects", async () => {
    const { fake, rpc } = await asking({ presenceVisibility: "member" });
    await publish(rpc);
    let answer = (): void => {};
    const late = new Promise<void>((resolve) => (answer = resolve));
    // The command's wait is over once Cloud has the empty list and before it answers.
    const waited = new AbortController();
    fake.route("PUT", DEVICE_PRESENCE, async () => {
      waited.abort();
      await late;
      return { status: 200, body: { accepted: 0, presence_visibility: "member" } };
    });
    fake.clearRequests();

    expect(await disconnectFromCli({ withdrawWaitSignal: () => waited.signal })).toContain("revoked device access remotely");
    // The empty list was sent and is still unanswered when the sign-in is revoked.
    expect(calls(fake)).toEqual([`PUT ${DEVICE_PRESENCE} 0`, REVOKED]);
    expect(loadDeviceAuth(env)).toBeUndefined();
    answer();
    expect((await summary(rpc)).state).toBe("signed_out");
  });

  it("a request to the service whose wait is already over is not waited for", async () => {
    const { daemon } = await startDaemon();
    const over = new AbortController();
    over.abort();
    await expect(queryShellDaemon(daemon.socketPath, { id: "ping", method: "ping" }, over.signal)).rejects.toThrow("Timed out waiting for shell daemon response.");
    // The service is as it was: the next request is answered.
    expect(await queryShellDaemon(daemon.socketPath, { id: "ping", method: "ping" }, new AbortController().signal)).toMatchObject({ ok: true });
  });

  it("desktop disconnect is done, at its slowest, before the service would connect on the sign-in again", () => {
    // Its waits for the withdrawal, for a renewal in flight and for the revocation's answer, then its word to the service.
    expect(DISCONNECT_WITHDRAW_WAIT_MS + REVOKE_LOCK_WAIT_MS + REVOKE_TIMEOUT_MS + 1_500).toBeLessThan(DISCONNECT_HOLD_MS);
  });

  it("desktop disconnect works with no service running", async () => {
    const { fake, daemon, rpc } = await asking({ presenceVisibility: "member" });
    await publish(rpc);
    await daemon.stop();
    fake.clearRequests();
    expect(await disconnectFromCli()).toContain("revoked device access remotely");
    expect(calls(fake)).toEqual([REVOKED]);
    expect(loadDeviceAuth(env)).toBeUndefined();
  });

  /** One tick of the service: everything `startShellSync` asks of it. */
  async function tick(daemon: ShellDaemon): Promise<void> {
    await daemon.refreshTokenIfDue();
    await daemon.syncIfDue();
    await daemon.refreshRecognitionsIfDue();
    await daemon.renewPresenceIfDue();
  }

  /** A publisher's report, whether or not the service takes it. */
  const report = (rpc: Rpc, state: string) => rpc<ShellPublishPresenceResult>("publish_session_presence", { sessions: [session(state)] });

  /** A service that `desktop disconnect` has asked to withdraw presence, with the sign-in still stored. */
  async function beingDisconnected() {
    const started = await asking({ presenceVisibility: "member" });
    await publish(started.rpc);
    started.fake.clearRequests();
    await started.rpc("disconnect", { withdraw: true });
    expect(calls(started.fake)).toEqual([DEVICE_PUSH]);
    expect(await listedByCloud(started.fake)).toEqual([]);
    started.fake.clearRequests();
    return started;
  }

  it("stays off a sign-in that desktop disconnect is about to remove: ticks and a publisher's report send nothing", async () => {
    const started = await beingDisconnected();
    const { fake, daemon, rpc, advance, stepWallClock } = started;
    for (let passed = 0; passed + SHELL_SYNC_TICK_MS < DISCONNECT_HOLD_MS; passed += SHELL_SYNC_TICK_MS) {
      await tick(daemon);
      expect(await report(rpc, passed ? "idle" : "working")).toMatchObject({ ok: false, error: { code: "not_connected" } });
      advance(SHELL_SYNC_TICK_MS);
    }
    // The wait is counted on the clock that only moves forward: setting the time ahead does not end it.
    stepWallClock(2 * DISCONNECT_HOLD_MS);
    await tick(daemon);
    expect(await report(rpc, "working")).toMatchObject({ ok: false });
    expect(calls(fake)).toEqual([]);
    expect(await listedByCloud(fake)).toEqual([]);
    expect((await summary(rpc)).state).toBe("signed_out");
    expect(loadDeviceAuth(env)).toBeDefined();
  });

  it.each<[string, (started: Awaited<ReturnType<typeof beingDisconnected>>) => Promise<unknown> | void]>([
    ["the command says it is done", ({ rpc }) => rpc("disconnect")],
    ["another sign-in is stored", ({ fake }) => void saveDeviceAuth(fake.issueDeviceSession(), env)],
    ["thirty seconds pass without the command finishing", ({ advance }) => advance(1)],
  ])("connects again on a sign-in that desktop disconnect did not remove once %s", async (_name, end) => {
    const started = await beingDisconnected();
    const { fake, daemon, rpc, advance } = started;
    advance(DISCONNECT_HOLD_MS - 1);
    await tick(daemon);
    expect(await report(rpc, "idle")).toMatchObject({ ok: false });
    expect(calls(fake)).toEqual([]);

    await end(started);
    await tick(daemon);
    expect((await publish(rpc, "idle")).cloudSynced).toBe(true);
    // Cloud is asked afresh before the sessions go out again.
    expect(calls(fake)).toEqual([`GET ${WIDGETS} 200`, READ, DEVICE_PUSH]);
  });

  /** A service asked to withdraw presence on a sign-in whose record has no local id yet, which is then given one. */
  async function givenItsIdWhileBeingDisconnected() {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    olderSignIn(fake);
    const started = await startDaemon({ presencePrivate: undefined });
    await started.rpc("disconnect", { withdraw: true });
    // Before the command revokes the sign-in, another reader of the token gives the record its id.
    await getValidDesktopToken(env);
    expect(loadDeviceAuth(env)?.signInId).toBeTruthy();
    return { fake, ...started };
  }

  it("stays off a sign-in that desktop disconnect is about to remove when the sign-in is given its local id meanwhile", async () => {
    const { fake, daemon, rpc } = await givenItsIdWhileBeingDisconnected();
    await tick(daemon);
    expect(await report(rpc, "working")).toMatchObject({ ok: false, error: { code: "not_connected" } });
    expect(calls(fake)).toEqual([]);
    expect((await summary(rpc)).state).toBe("signed_out");

    // It is the same sign-in and the same wait, which ends when the command says it is done.
    await rpc("disconnect");
    await tick(daemon);
    expect((await publish(rpc, "idle")).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([`GET ${WIDGETS} 200`, READ, DEVICE_PUSH]);
  });

  it("connects on another member's sign-in stored after one with no local id was to be removed", async () => {
    const { fake, daemon, rpc } = await givenItsIdWhileBeingDisconnected();
    saveDeviceAuth(anotherMember(fake), env);
    await tick(daemon);
    expect((await publish(rpc, "idle")).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([`GET ${WIDGETS} 200`, READ, DEVICE_PUSH]);
  });

  it.each<[string, FakeReply]>([
    ["a server error", { status: 503, body: { error: "unavailable" } }],
    ["an answer that cannot be read", { status: 200, text: "<html>" }],
  ])("a disconnect sends again a withdrawal that met %s, while the sign-in can still send it", async (_name, failure) => {
    const { fake, rpc } = await asking({ presenceVisibility: "member" });
    const pushed: string[] = [];
    let failing = true;
    fake.route("PUT", DEVICE_PRESENCE, (request) => {
      const count = (request.body as { sessions: unknown[] }).sessions.length;
      pushed.push(count ? "sessions" : "empty");
      // Cloud takes the sessions without saying member, then fails the empty list that replaces them.
      if (count) return { status: 200, body: { accepted: count } };
      return failing ? failure : { status: 200, body: { accepted: 0 } };
    });
    expect((await publish(rpc)).cloudError).toContain(CONTRADICTED);
    expect(pushed).toEqual(["sessions", "empty"]);

    failing = false;
    await rpc("disconnect", { withdraw: true });
    expect(pushed).toEqual(["sessions", "empty", "empty"]);
  });

  it("tries a withdrawal that Cloud fails to take a few times, further apart, then leaves it to the lease", async () => {
    const { fake, rpc, advance, lines } = await asking({ presenceVisibility: "member" });
    const pushed: string[] = [];
    fake.route("PUT", DEVICE_PRESENCE, (request) => {
      const count = (request.body as { sessions: unknown[] }).sessions.length;
      pushed.push(count ? "sessions" : "empty");
      // Cloud takes the sessions without saying member, then fails every empty list.
      return count ? { status: 200, body: { accepted: count } } : { status: 503, body: { error: "unavailable" } };
    });
    await publish(rpc);
    expect(pushed).toEqual(["sessions", "empty"]);

    // The second try waits a minute and the third two more; a publish before then sends nothing.
    advance(SHELL_MIN_POLL_MS - 1_000);
    await publish(rpc, "idle");
    expect(pushed).toHaveLength(2);
    advance(1_000);
    await publish(rpc);
    expect(pushed).toHaveLength(3);
    advance(2 * SHELL_MIN_POLL_MS - 1_000);
    await publish(rpc, "idle");
    expect(pushed).toHaveLength(3);
    advance(1_000);
    await publish(rpc);
    expect(pushed).toEqual(["sessions", "empty", "empty", "empty"]);
    expect(PRESENCE_WITHDRAW_ATTEMPTS).toBe(3);

    for (let hour = 0; hour < 5; hour += 1) {
      advance(60 * 60_000);
      await publish(rpc, hour % 2 ? "working" : "idle");
    }
    expect(pushed).toHaveLength(4);
    expect(lines.filter((line) => line.includes("presence withdrawal"))).toHaveLength(1);
  });

  it.each<[string, FakeReply, number]>([
    ["takes it", { status: 200, body: { accepted: 0 } }, 2],
    ["refuses it", CLOUD_RULES.rules.viewer_denied, 1],
  ])("stops trying a withdrawal once Cloud %s", async (_name, later, tries) => {
    const { fake, rpc, advance } = await asking({ presenceVisibility: "member" });
    const empties: number[] = [];
    fake.route("PUT", DEVICE_PRESENCE, (request) => {
      const count = (request.body as { sessions: unknown[] }).sessions.length;
      if (count) return { status: 200, body: { accepted: count } };
      empties.push(empties.length);
      // The first empty list meets a server error, unless Cloud refuses it outright.
      return empties.length === 1 && tries > 1 ? { status: 503, body: { error: "unavailable" } } : later;
    });
    await publish(rpc);
    for (let minute = 0; minute < 10; minute += 1) {
      advance(SHELL_MIN_POLL_MS);
      await publish(rpc, minute % 2 ? "working" : "idle");
    }
    expect(empties).toHaveLength(tries);
  });

  it("drops a withdrawal that waits to be tried again once the same sign-in has presence again", async () => {
    const { fake, daemon, rpc, advance } = await asking({ presenceVisibility: "member" });
    const pushed: number[] = [];
    fake.route("PUT", DEVICE_PRESENCE, (request) => {
      const count = (request.body as { sessions: unknown[] }).sessions.length;
      pushed.push(count);
      return count
        ? { status: 200, body: { accepted: count, presence_visibility: "member" } }
        : { status: 503, body: { error: "unavailable" } };
    });
    await publish(rpc);
    await rpc("disconnect");
    await daemon.syncNow();
    await publish(rpc);
    expect(pushed).toEqual([1, 0, 1]);

    // Tried again now, the empty list would replace the sessions Cloud has just taken.
    advance(SHELL_MIN_POLL_MS);
    await publish(rpc);
    expect(pushed).toEqual([1, 0, 1, 1]);
  });

  /** How a 200 to a push can fail to be an answer: the fake's reply, or a body that breaks off as it arrives. */
  type Unreadable = FakeReply | "cut";
  const UNREADABLE_ANSWERS: [string, Unreadable][] = [
    ["an empty body", { text: "" }],
    ["a body that is not JSON", { text: "<html>bad gateway</html>" }],
    ["a JSON array", { text: "[]" }],
    ["a JSON string", { text: JSON.stringify("member") }],
    ["JSON null", { text: "null" }],
    ["a body that breaks off before it arrives", "cut"],
  ];

  /**
   * Answer the device push with `answer(sessions)`: a reply, "cut" for a 200
   * whose body breaks off, or nothing for the fake's own answer. Returns the
   * number of sessions in each push.
   */
  function answerPushes(fake: CloudRulesFake, answer: (sessions: number) => Unreadable | undefined): number[] {
    const pushed: number[] = [];
    const ok = (count: number): FakeReply => ({ status: 200, body: { accepted: count, presence_visibility: "member" } });
    let cut = false;
    fake.route("PUT", DEVICE_PRESENCE, (request) => {
      const count = (request.body as { sessions: unknown[] }).sessions.length;
      pushed.push(count);
      const reply = answer(count);
      cut = reply === "cut";
      return reply === undefined || reply === "cut" ? ok(count) : { status: 200, ...reply };
    });
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await realFetch(input, init);
      if (init?.method !== "PUT" || !cut) return response;
      const body = new ReadableStream({ start: (controller) => controller.error(new TypeError("terminated")) });
      return new Response(body, { status: response.status });
    });
    return pushed;
  }

  it.each(UNREADABLE_ANSWERS)("counts a push answered 200 with %s as a failed push that backs off, not as a contradiction", async (_name, unreadable) => {
    const { fake, rpc, advance } = await asking({ presenceVisibility: "member" });
    let answers = 0;
    const pushed = answerPushes(fake, () => ((answers += 1) === 1 ? unreadable : undefined));

    const first = await publish(rpc);
    expect(first.cloudSynced).toBe(false);
    expect(first.cloudError).toContain(UNREADABLE);
    expect(first.cloudError).not.toContain(CONTRADICTED);
    expect((await summary(rpc)).presence).toMatchObject({ state: "held", reason: "retrying" });

    // It waits as after a server error, then sends the sessions again; nothing is withdrawn or asked.
    advance(SHELL_MIN_POLL_MS - 1_000);
    expect((await publish(rpc, "idle")).cloudSynced).toBe(false);
    expect(pushed).toEqual([1]);
    advance(1_000);
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(pushed).toEqual([1, 1]);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH, DEVICE_PUSH]);
    expect((await summary(rpc)).presence).toMatchObject({ state: "published" });
  });

  /** Publish until the push that the backoff after `failures` failed pushes lets through. */
  async function publishAfterBackoff(started: Started, failures: number, state = "working"): Promise<ShellPublishPresenceResult> {
    started.advance(SHELL_MIN_POLL_MS * 2 ** Math.max(0, failures - 1));
    return publish(started.rpc, state);
  }

  it("withdraws and holds a sign-in for an hour after three push answers in a row that could not be read, then asks again", async () => {
    const started = await asking({ presenceVisibility: "member" });
    const { fake, rpc, advance, lines } = started;
    let readable = false;
    const pushed = answerPushes(fake, (sessions) => (sessions && !readable ? { text: "" } : undefined));
    expect(PRESENCE_UNREADABLE_LIMIT).toBe(3);

    await publish(rpc);
    await publishAfterBackoff(started, 1, "idle");
    expect(pushed).toEqual([1, 1]);
    expect((await summary(rpc)).presence).toMatchObject({ state: "held", reason: "retrying" });
    const third = await publishAfterBackoff(started, 2);
    // The third is followed by the empty list that replaces what Cloud may hold.
    expect(pushed).toEqual([1, 1, 1, 0]);
    expect(third.cloudError).toContain(UNREADABLE);
    expect(third.cloudError).not.toContain(CONTRADICTED);
    expect((await summary(rpc)).presence).toEqual({ state: "held", reason: "answer_unreadable", confirmedAt: null });
    expect(await desktop("status")).toContain(PRESENCE_ANSWER_UNREADABLE_TEXT);
    expect(JSON.parse((await desktop("doctor", "--json"))[0])).toMatchObject({ presence: "held", presenceReason: "answer_unreadable" });
    expect(lines.filter((line) => line.includes("could not be read 3 times in a row"))).toHaveLength(1);
    // What is said of the hour is what happens: Cloud is asked again only with presence to send.
    expect(lines.find((line) => line.includes("could not be read 3 times in a row"))).toContain(ASKED_AFTER_AN_HOUR);

    // Held for the hour: nothing is sent and nothing is asked.
    fake.clearRequests();
    advance(PRESENCE_VISIBILITY_RECHECK_MS - 5 * SHELL_MIN_POLL_MS);
    const heldFor = (await publish(rpc, "idle")).cloudError;
    expect(heldFor).toContain(UNREADABLE);
    expect(heldFor).toContain(ASKED_AFTER_AN_HOUR);
    await ticks(started, 4 * SHELL_MIN_POLL_MS);
    expect(calls(fake)).toEqual([]);

    // Then Cloud is asked again. One more answer that cannot be read holds it for another hour.
    advance(SHELL_MIN_POLL_MS + 1);
    expect((await publish(rpc)).cloudError).toContain(UNREADABLE);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH, DEVICE_PUSH]);
    expect(pushed).toEqual([1, 1, 1, 0, 1, 0]);
    expect((await summary(rpc)).presence).toMatchObject({ state: "held", reason: "answer_unreadable" });

    // And an answer that can be read lifts it.
    readable = true;
    advance(PRESENCE_VISIBILITY_RECHECK_MS + 1);
    expect((await publish(rpc, "idle")).cloudSynced).toBe(true);
    expect((await summary(rpc)).presence).toMatchObject({ state: "published" });
  });

  it("starts counting again after a push answer that can be read", async () => {
    const started = await asking({ presenceVisibility: "member" });
    const answers: (Unreadable | undefined)[] = [{ text: "" }, { text: "" }, undefined, { text: "" }, { text: "" }];
    const pushed = answerPushes(started.fake, () => answers.shift());

    await publish(started.rpc);
    await publishAfterBackoff(started, 1, "idle");
    expect((await publishAfterBackoff(started, 2)).cloudSynced).toBe(true);
    await publish(started.rpc, "idle");
    await publishAfterBackoff(started, 1);
    // Two before the readable answer and two after it: no three in a row, so no hold and no empty list.
    expect(pushed).toEqual([1, 1, 1, 1, 1]);
    expect((await summary(started.rpc)).presence).toMatchObject({ state: "held", reason: "retrying" });

    expect((await publishAfterBackoff(started, 2, "idle")).cloudSynced).toBe(true);
    expect((await summary(started.rpc)).presence).toMatchObject({ state: "published" });
  });

  it("does not count a contradiction as an answer that could not be read, nor the other way round", async () => {
    const started = await asking({ presenceVisibility: "member" });
    const answers: Unreadable[] = [{ text: "" }, { text: "" }, { body: { accepted: 1 } }];
    const pushed = answerPushes(started.fake, (sessions) => (sessions ? answers.shift() : undefined));
    await publish(started.rpc);
    await publishAfterBackoff(started, 1, "idle");
    // An object that names no visibility is the contradiction, whatever came before it.
    expect((await publishAfterBackoff(started, 2)).cloudError).toContain(CONTRADICTED);
    expect(pushed).toEqual([1, 1, 1, 0]);
    expect((await summary(started.rpc)).presence).toMatchObject({ state: "held", reason: "contradicted" });
  });

  it("tries a withdrawal whose answer could not be read again like one that met a server error", async () => {
    const started = await asking({ presenceVisibility: "member" });
    // Cloud takes the sessions without saying member, then answers every empty list with a body that is not JSON.
    const pushed = answerPushes(started.fake, (sessions) => (sessions ? { body: { accepted: sessions } } : { text: "ok" }));
    await publish(started.rpc);
    await ticks(started, 60 * SHELL_MIN_POLL_MS);
    expect(pushed).toEqual([1, 0, 0, 0]);
    expect(started.lines.filter((line) => line.includes("presence withdrawal"))).toHaveLength(1);
  });

  it("a disconnect withdraws what a push with an answer that could not be read may have left with Cloud", async () => {
    const started = await asking({ presenceVisibility: "member" });
    const pushed = answerPushes(started.fake, (sessions) => (sessions ? { text: "" } : undefined));
    await publish(started.rpc);
    expect(pushed).toEqual([1]);
    await started.rpc("disconnect");
    await started.daemon.renewPresenceIfDue();
    expect(pushed).toEqual([1, 0]);
  });

  it("renews the presence of a publisher that reported once and went quiet, inside Cloud's lease", async () => {
    const started = await asking({ presenceVisibility: "member" });
    await publish(started.rpc);
    started.fake.clearRequests();

    // Cloud's lease is 180 s: every renewal arrives well inside it, and Cloud is not asked again.
    expect(await pushTimes(started, 9 * 60_000)).toEqual([120_000, 240_000, 360_000, 480_000]);
    expect(calls(started.fake)).toEqual([DEVICE_PUSH, DEVICE_PUSH, DEVICE_PUSH, DEVICE_PUSH]);
    expect(await listedByCloud(started.fake)).toHaveLength(1);
    expect((await summary(started.rpc)).presence).toMatchObject({ state: "published" });
  });

  it("renews a publisher that reports less often than the renewal is due, on the slow cadence too", async () => {
    saveShellCadence("slow", env);
    const started = await asking({ presenceVisibility: "member" });
    const pushes = () => started.fake.count((r) => r.method === "PUT" && r.path === DEVICE_PRESENCE);
    await publish(started.rpc);
    const pushedAt = [started.now()];
    // It reports every 100 s; the service ticks every 15 s in between.
    for (let report = 0; report < 6; report += 1) {
      for (let passed = 0; passed < 100_000; passed += 5_000) {
        const seen = pushes();
        started.advance(5_000);
        if (passed % SHELL_SYNC_TICK_MS === 0) await started.daemon.renewPresenceIfDue();
        if (passed === 95_000) await publish(started.rpc);
        if (pushes() > seen) pushedAt.push(started.now());
      }
    }
    const gaps = pushedAt.slice(1).map((at, index) => at - pushedAt[index]);
    expect(gaps.length).toBeGreaterThan(3);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(PRESENCE_LEASE_RENEW_MS + SHELL_SYNC_TICK_MS);
  });

  it("stops renewing a publisher that has been silent for ten minutes, until it reports again", async () => {
    const started = await asking({ presenceVisibility: "member" });
    await publish(started.rpc);
    expect(PRESENCE_ACTIVE_WINDOW_MS).toBe(10 * 60_000);
    expect((await pushTimes(started, 30 * 60_000)).at(-1)).toBe(480_000);

    await publish(started.rpc);
    expect(await pushTimes(started, 5 * 60_000)).toEqual([120_000, 240_000]);
  });

  type Withdrawal = (started: Started & { fake: CloudRulesFake }) => Promise<unknown>;
  it.each<[string, Withdrawal]>([
    ["the publisher reported no sessions", ({ rpc }) => rpc("publish_session_presence", { sessions: [] })],
    [
      "Cloud took a push without saying member",
      ({ fake, rpc }) => {
        fake.configure({ presenceVisibility: null });
        return publish(rpc, "idle");
      },
    ],
    ["a disconnect", ({ rpc }) => rpc("disconnect")],
    ["the sign-in was removed", async () => clearDeviceAuth(env)],
    ["Cloud refused this member's presence", async ({ fake }) => fake.configure({ viewer: true })],
    ["the monthly limit was reached", async ({ fake }) => fake.configure({ quota: { plan: "free", limit: 0, used: 0 } })],
  ])("renews nothing once %s", async (_name, withdraw) => {
    const started = await asking({ presenceVisibility: "member" });
    await publish(started.rpc);
    await withdraw(started);
    // The renewal that meets a refusal or the limit is the last one.
    await ticks(started, PRESENCE_LEASE_RENEW_MS);
    started.fake.clearRequests();
    await ticks(started, 8 * 60_000);
    expect(calls(started.fake)).toEqual([]);
  });

  it("renews nothing on a sign-in that replaced the one whose presence it holds, and does not ask it either", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    const asked = fake.issueDeviceSession();
    saveDeviceAuth(asked, env);
    const started = await startDaemon({ presencePrivate: undefined });
    await publish(started.rpc);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH]);

    saveDeviceAuth(anotherMember(fake), env);
    await ticks(started, 8 * 60_000);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH]);

    // The first sign-in comes back: what Cloud held for it has lapsed, and only a publish sends again.
    saveDeviceAuth(asked, env);
    await ticks(started, 8 * 60_000);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH]);
  });

  it("sends no renewal with a sign-in that replaced the asked one on file just before it", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    const asked = fake.issueDeviceSession();
    saveDeviceAuth(asked, env);
    // The service still sees the asked sign-in; the file changes before the renewal goes out.
    const seen = desktopSignIn(env);
    const started = await startDaemon({ presencePrivate: undefined, readSignIn: () => seen });
    await publish(started.rpc);
    saveDeviceAuth(anotherMember(fake), env);
    await ticks(started, 8 * 60_000);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH]);
  });

  it("keeps renewing when the wall clock steps backwards", async () => {
    const started = await asking({ presenceVisibility: "member" });
    const pushes = () => started.fake.count((r) => r.method === "PUT" && r.path === DEVICE_PRESENCE);
    await publish(started.rpc);

    // A publisher that keeps reporting the same sessions.
    started.stepWallClock(-60 * 60_000);
    started.advance(PRESENCE_LEASE_RENEW_MS);
    await publish(started.rpc);
    expect(pushes()).toBe(2);

    // And one that went quiet.
    started.stepWallClock(-60 * 60_000);
    expect(await pushTimes(started, 5 * 60_000)).toEqual([120_000, 240_000]);
  });

  it("renews at once after a pause the steady clock did not count, as after a suspend", async () => {
    const started = await asking({ presenceVisibility: "member" });
    const pushes = () => started.fake.count((r) => r.method === "PUT" && r.path === DEVICE_PRESENCE);
    await publish(started.rpc);
    started.stepWallClock(5 * 60_000);
    await started.daemon.renewPresenceIfDue();
    expect(pushes()).toBe(2);
  });

  it.each<[string, Record<string, unknown>, number]>([
    ["names a shorter lease: at two thirds of it", { updated_at: "2030-01-01T00:00:00.000Z", lease_expires_at: "2030-01-01T00:01:30.000Z" }, 60_000],
    ["names a longer lease: still every two minutes", { updated_at: "2030-01-01T00:00:00.000Z", lease_expires_at: "2030-01-01T01:00:00.000Z" }, PRESENCE_LEASE_RENEW_MS],
    ["names a lease of a few seconds: no more often than the floor", { updated_at: "2030-01-01T00:00:00.000Z", lease_expires_at: "2030-01-01T00:00:03.000Z" }, PRESENCE_RENEW_MIN_MS],
    ["names a lease that ended before it began", { updated_at: "2030-01-01T00:00:00.000Z", lease_expires_at: "2029-01-01T00:00:00.000Z" }, PRESENCE_LEASE_RENEW_MS],
    ["names a lease that is not a time", { updated_at: 12, lease_expires_at: "soon" }, PRESENCE_LEASE_RENEW_MS],
    ["names no lease", {}, PRESENCE_LEASE_RENEW_MS],
  ])("renews by the lease an answer names only within bounds: one that %s", async (_name, lease, every) => {
    const started = await asking({ presenceVisibility: "member" });
    started.fake.route("PUT", DEVICE_PRESENCE, (request) => ({
      status: 200,
      body: { accepted: (request.body as { sessions: unknown[] }).sessions.length, presence_visibility: "member", ...lease },
    }));
    await publish(started.rpc);
    expect(PRESENCE_RENEW_MIN_MS).toBe(30_000);
    expect(await pushTimes(started, 2 * every)).toEqual([every, 2 * every]);
  });

  it("tries a renewal that fails again no more often than every thirty seconds, and no longer than the publisher's last report allows", async () => {
    const started = await asking({ presenceVisibility: "member" });
    await publish(started.rpc);
    started.fake.route("PUT", DEVICE_PRESENCE, () => ({ status: 400, body: { error: "bad request" } }));
    started.fake.clearRequests();
    expect((await pushTimes(started, 4 * 60_000)).slice(0, 4)).toEqual([120_000, 150_000, 180_000, 210_000]);

    await ticks(started, 60 * 60_000);
    const tries = calls(started.fake);
    expect(new Set(tries)).toEqual(new Set([`PUT ${DEVICE_PRESENCE} 400`]));
    // From two minutes after the report to ten, every thirty seconds.
    expect(tries).toHaveLength(16);
  });

  it("drops a withdrawal that waits to be tried again once another sign-in is the stored one, and sends that one nothing", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    const asked = fake.issueDeviceSession();
    const other = anotherMember(fake);
    saveDeviceAuth(asked, env);
    const started = await startDaemon({ presencePrivate: undefined });
    const requests: string[] = [];
    fake.route("GET", MEMBER_PRESENCE, (request) => {
      requests.push(`GET as ${madeAs(request)}`);
      return MEMBER_READ;
    });
    fake.route("PUT", DEVICE_PRESENCE, (request) => {
      const count = (request.body as { sessions: unknown[] }).sessions.length;
      requests.push(`PUT ${count} as ${madeAs(request)}`);
      // Cloud takes the sessions without saying member, then fails the empty list.
      return count ? { status: 200, body: { accepted: count } } : { status: 503, body: { error: "unavailable" } };
    });
    await publish(started.rpc);
    const sentAsAsked = [`GET as ${asked.accountId}`, `PUT 1 as ${asked.accountId}`, `PUT 0 as ${asked.accountId}`];
    expect(requests).toEqual(sentAsAsked);

    // The other member signs in before the second try is due: it is not made, as either of them.
    saveDeviceAuth(other, env);
    await ticks(started, 30 * SHELL_MIN_POLL_MS);
    expect(requests).toEqual(sentAsAsked);

    // It was dropped, not kept for the first sign-in's return.
    saveDeviceAuth(asked, env);
    await ticks(started, 30 * SHELL_MIN_POLL_MS);
    expect(requests).toEqual(sentAsAsked);
  });

  it("sends no renewal queued behind a push that comes back without saying member", async () => {
    const started = await asking({ presenceVisibility: "member" });
    const pushed: number[] = [];
    let arrived = (): void => {};
    let release = (): void => {};
    const inFlight = new Promise<void>((resolve) => (arrived = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    started.fake.route("PUT", DEVICE_PRESENCE, async (request) => {
      const count = (request.body as { sessions: unknown[] }).sessions.length;
      pushed.push(count);
      if (pushed.length !== 2) return { status: 200, body: { accepted: count, presence_visibility: "member" } };
      // The second push stays in flight, and its answer does not say member.
      arrived();
      await held;
      return { status: 200, body: { accepted: count } };
    });
    await publish(started.rpc);
    // The renewal is due, and the tick asks for it while a publisher's push is out.
    started.advance(PRESENCE_LEASE_RENEW_MS);
    const second = publish(started.rpc, "idle");
    await inFlight;
    const renewal = started.daemon.renewPresenceIfDue();
    release();

    expect((await second).cloudError).toContain(CONTRADICTED);
    expect(await renewal).toBe(false);
    // The sessions twice, then the empty list; the renewal added nothing.
    expect(pushed).toEqual([1, 1, 0]);
    await ticks(started, 5 * SHELL_MIN_POLL_MS);
    expect(pushed).toEqual([1, 1, 0]);
  });

  it("stops renewing ten minutes after the publisher's last report when the wall clock has stepped back", async () => {
    const started = await asking({ presenceVisibility: "member" });
    await publish(started.rpc);
    started.stepWallClock(-60 * 60_000);
    expect(await pushTimes(started, 4 * 60_000)).toEqual([120_000, 240_000]);
    // And when it steps back again part of the way through.
    started.stepWallClock(-24 * 60 * 60_000);
    expect(await pushTimes(started, 30 * 60_000)).toEqual([120_000, 240_000]);
  });

  it("tries a withdrawal that Cloud failed to take on a disconnect again from the tick", async () => {
    const started = await asking({ presenceVisibility: "member" });
    const pushed: number[] = [];
    started.fake.route("PUT", DEVICE_PRESENCE, (request) => {
      const count = (request.body as { sessions: unknown[] }).sessions.length;
      pushed.push(count);
      return count
        ? { status: 200, body: { accepted: count, presence_visibility: "member" } }
        : { status: 503, body: { error: "unavailable" } };
    });
    await publish(started.rpc);
    await started.rpc("disconnect");
    await ticks(started, 60 * 60_000);
    expect(pushed).toEqual([1, 0, 0, 0]);
  });

  it("makes neither the read nor the push while the sign-in needs renewing", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    saveDeviceAuth({ ...fake.issueDeviceSession(), expiresAt: Date.now() - 1_000 }, env);
    fake.revokeRefreshFamilies();
    const { daemon, rpc } = await startDaemon({ presencePrivate: undefined });
    await expect(daemon.syncNow()).rejects.toThrow(SIGN_IN_AGAIN_TEXT);

    const res = await publish(rpc);
    expect(res.cloudSynced).toBe(false);
    expect(res.cloudError).toContain("Sign in again");
    expect(calls(fake)).toEqual(["POST /oauth/token 400"]);
    expect((await summary(rpc)).presence).toMatchObject({ state: "held", reason: "needs_sign_in" });
    // The refusal is on file, so the commands say it without asking the service.
    expect(await desktop("status")).toContain(`Session presence: not sent. ${SIGN_IN_AGAIN_TEXT}`);
    expect(JSON.parse((await desktop("doctor", "--json"))[0])).toMatchObject({ presence: "held", presenceReason: "needs_sign_in" });
  });

  it("makes neither the read nor the push while the quota pause holds", async () => {
    const { fake, rpc } = await asking({ presenceVisibility: "member", quota: { plan: "free", limit: 0, used: 0 } });
    const first = await publish(rpc);
    expect(first.cloudSynced).toBe(false);
    expect(first.cloudError).toContain("background sync pauses for an hour");
    expect((await publish(rpc, "idle")).cloudSynced).toBe(false);
    expect(calls(fake)).toEqual([`GET ${MEMBER_PRESENCE} 429`]);
    expect((await summary(rpc)).presence).toMatchObject({ state: "held", reason: "limit_reached" });
  });

  it("a read-only viewer is refused on the push, and neither route is tried again for an hour", async () => {
    const { fake, rpc } = await asking({ presenceVisibility: "member", viewer: true });
    expect((await publish(rpc, "working")).cloudSynced).toBe(false);
    await publish(rpc, "idle");
    expect(calls(fake)).toEqual([READ, `PUT ${DEVICE_PRESENCE} 403`]);
    expect((await summary(rpc)).presence).toMatchObject({ state: "held", reason: "refused" });
  });

  it("asks again after a sign-in to another Cloud, and carries no answer over", async () => {
    const { fake, rpc } = await asking({ presenceVisibility: "member" });
    expect((await publish(rpc)).cloudSynced).toBe(true);

    const other = await startFake({ allowlist: "device-sessions" });
    saveDeviceAuth(other.issueDeviceSession(), env);
    fake.clearRequests();
    const res = await publish(rpc, "idle");
    expect(res.cloudSynced).toBe(false);
    expect(res.cloudError).toContain(HELD);
    expect(calls(other)).toEqual([READ]);
    expect(calls(fake)).toEqual([]);
  });

  it("sends nothing when the sign-in is replaced while Cloud is being asked", async () => {
    const { fake, rpc } = await asking({ presenceVisibility: "member" });
    const other = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    fake.route("GET", MEMBER_PRESENCE, () => {
      saveDeviceAuth(other.issueDeviceSession(), env);
      return MEMBER_READ;
    });
    expect((await publish(rpc)).cloudSynced).toBe(false);
    expect(calls(fake)).toEqual([READ]);
    expect(calls(other)).toEqual([]);

    // The new Cloud is asked for itself before it gets anything.
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(calls(other)).toEqual([READ, DEVICE_PUSH]);
  });

  it("asks the new Cloud before sending when the sign-in is replaced while an earlier push is in flight", async () => {
    const { fake, rpc } = await asking({ presenceVisibility: "member" });
    expect((await publish(rpc, "working")).cloudSynced).toBe(true);
    const other = await startFake({ allowlist: "device-sessions" });

    let arrived!: () => void;
    let answer!: () => void;
    const inFlight = new Promise<void>((resolve) => (arrived = resolve));
    const released = new Promise<void>((resolve) => (answer = resolve));
    fake.route("PUT", DEVICE_PRESENCE, async () => {
      arrived();
      await released;
      return { status: 200, body: { accepted: 1, presence_visibility: "member" } };
    });
    const second = publish(rpc, "idle");
    await inFlight;
    // A third publish waits behind the push in flight.
    const third = publish(rpc, "working");
    await vi.waitFor(async () => {
      const stored = await rpc<{ sessions: { state: string }[] }>("get_session_presence");
      expect(stored.ok && stored.result.sessions[0]?.state).toBe("working");
    });

    saveDeviceAuth(other.issueDeviceSession(), env);
    answer();
    expect((await second).cloudSynced).toBe(true);
    const waited = await third;
    expect(waited.cloudSynced).toBe(false);
    expect(waited.cloudError).toContain(HELD);
    expect(calls(other)).toEqual([READ]);
  });

  it("sends nothing with a sign-in that replaced the asked one on file just before the push", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    const asked = fake.issueDeviceSession();
    saveDeviceAuth(asked, env);
    const other = await startFake({ allowlist: "device-sessions" });
    // The service last saw the asked sign-in; the file changes once Cloud has answered.
    const seen = desktopSignIn(env);
    const { rpc } = await startDaemon({ presencePrivate: undefined, readSignIn: () => seen });
    fake.route("GET", MEMBER_PRESENCE, () => {
      saveDeviceAuth(other.issueDeviceSession(), env);
      return MEMBER_READ;
    });

    const res = await publish(rpc);
    expect(calls(other)).toEqual([]);
    expect(calls(fake)).toEqual([READ]);
    expect(res.cloudSynced).toBe(false);
    expect(res.cloudError).toContain("sign-in changed");
  });

  it("sends nothing as another member of the same organization on the same server who signed in just before the push, and asks again", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    const asked = fake.issueDeviceSession();
    const other = anotherMember(fake);
    expect(other).toMatchObject({ baseUrl: asked.baseUrl, orgId: asked.orgId });
    saveDeviceAuth(asked, env);
    // The service last saw the asked sign-in; the file changes once Cloud has answered.
    let seen = desktopSignIn(env);
    let onRead = () => void saveDeviceAuth(other, env);
    const { rpc } = await startDaemon({ presencePrivate: undefined, readSignIn: () => seen });
    const requests: string[] = [];
    fake.route("GET", MEMBER_PRESENCE, (request) => {
      requests.push(`GET as ${madeAs(request)}`);
      onRead();
      return MEMBER_READ;
    });
    fake.route("PUT", DEVICE_PRESENCE, (request) => {
      requests.push(`PUT as ${madeAs(request)}`);
      return { status: 200, body: { accepted: 1, presence_visibility: "member" } };
    });

    const res = await publish(rpc);
    expect(requests).toEqual([`GET as ${asked.accountId}`]);
    expect(res.cloudSynced).toBe(false);
    expect(res.cloudError).toContain("sign-in changed");

    // Once the service sees the new sign-in, Cloud is asked as that member before anything is sent.
    seen = desktopSignIn(env);
    onRead = () => {};
    expect((await publish(rpc)).cloudSynced).toBe(true);
    expect(requests).toEqual([`GET as ${asked.accountId}`, `GET as ${other.accountId}`, `PUT as ${other.accountId}`]);
  });

  it("asks again after a new sign-in of the same account, also on the same grant", async () => {
    const { fake, rpc } = await asking({ presenceVisibility: "member" });
    expect((await publish(rpc, "working")).cloudSynced).toBe(true);
    const before = loadDeviceAuth(env)!;

    // Only its local id tells the new sign-in from the one before it.
    const again = fake.issueDeviceSession();
    expect(again).toMatchObject({ baseUrl: before.baseUrl, orgId: before.orgId, accountId: before.accountId, grantId: before.grantId });
    expect(again.signInId).not.toBe(before.signInId);
    saveDeviceAuth(again, env);
    fake.clearRequests();
    expect((await publish(rpc, "idle")).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH]);
  });

  it("asks again after a sign-in to another organization on the same server", async () => {
    const { fake, rpc } = await asking({ presenceVisibility: "member" });
    expect((await publish(rpc, "working")).cloudSynced).toBe(true);
    const before = loadDeviceAuth(env)!;

    const org = crypto.randomUUID();
    saveDeviceAuth({ ...before, orgId: org, accessToken: fake.mintAccessToken({ org }) }, env);
    fake.clearRequests();
    expect((await publish(rpc, "idle")).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH]);
  });

  it("asks again when another API key of the same organization and server replaces the stored one, and keeps no trace of either key", async () => {
    const keys = ["mg_live_fake_first_not_real", "mg_live_fake_second_not_real"];
    const fake = await startFake({
      allowlist: "device-sessions",
      presenceVisibility: "member",
      apiKeys: keys.map((key) => ({ key })),
    });
    const hooks = path.join(env.MINDGRAPH_HOME!, "hooks.json");
    const store = (apiKey: string) =>
      fs.writeFileSync(hooks, JSON.stringify({ baseUrl: fake.baseUrl, apiKey, orgId: fake.account.org }), { mode: 0o600 });
    store(keys[0]);
    const { rpc, lines } = await startDaemon({ presencePrivate: undefined });
    expect((await publish(rpc, "working")).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH]);

    store(keys[1]);
    fake.clearRequests();
    expect((await publish(rpc, "idle")).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH]);
    expect(fake.requests.map((r) => r.credential)).toEqual(["apikey", "apikey"]);

    // The keys are told apart by a hash held in memory: neither it nor a key is logged, answered or stored.
    const said = [...lines, JSON.stringify(await summary(rpc)), storedText("hooks.json")].join("\n");
    for (const key of keys) {
      expect(said).not.toContain(key);
      expect(said).not.toContain(crypto.createHash("sha256").update(key).digest("hex"));
    }
  });

  it("asks afresh, and sends nothing on the old answer, when a sign-in that names no grant and no account is replaced by another like it", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    // Neither record names a grant or an account: only their local ids tell them apart.
    const bare = ({ grantId: _grantId, accountId: _accountId, ...record }: DeviceAuthRecord): DeviceAuthRecord => record;
    const first = bare(fake.issueDeviceSession());
    const second = bare(anotherMember(fake));
    expect(second).toMatchObject({ baseUrl: first.baseUrl, orgId: first.orgId });
    const who = (request: FakeRequest) => (madeAs(request) === fake.account.sub ? "first" : "second");
    const requests: string[] = [];
    // Cloud says member to the first, and names no visibility to the second.
    fake.route("GET", MEMBER_PRESENCE, (request) => {
      requests.push(`GET as the ${who(request)}`);
      return who(request) === "first" ? MEMBER_READ : { status: 200, body: { updated_at: null, sessions: [] } };
    });
    fake.route("PUT", DEVICE_PRESENCE, (request) => {
      requests.push(`PUT as the ${who(request)}`);
      return { status: 200, body: { accepted: 1, presence_visibility: "member" } };
    });
    saveDeviceAuth(first, env);
    const { rpc } = await startDaemon({ presencePrivate: undefined });
    expect((await publish(rpc, "working")).cloudSynced).toBe(true);
    expect(requests).toEqual(["GET as the first", "PUT as the first"]);

    // The second signs in while the service runs: the record is replaced and nothing tells the service.
    saveDeviceAuth(second, env);
    const res = await publish(rpc, "idle");
    expect(requests.slice(2)).toEqual(["GET as the second"]);
    expect(res.cloudSynced).toBe(false);
    expect(res.cloudError).toContain(HELD);
  });

  /** A signed-in desktop whose record has no local id, as an earlier version stored it. */
  function olderSignIn(fake: CloudRulesFake): void {
    const { signInId: _signInId, ...record } = fake.issueDeviceSession();
    saveDeviceAuth(record, env);
  }

  it("asks and sends nothing on a sign-in whose record has no local id until it has been given one", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    olderSignIn(fake);
    const { rpc } = await startDaemon({ presencePrivate: undefined });
    // The first report meets the record as it was stored: it is given its id, and nothing goes out without one.
    expect((await publish(rpc, "working")).cloudSynced).toBe(false);
    expect(calls(fake)).toEqual([]);
    expect(loadDeviceAuth(env)?.signInId).toBeTruthy();

    expect((await publish(rpc, "working")).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH]);
  });

  it.skipIf(process.getuid?.() === 0)("asks and sends nothing on a sign-in whose record has no local id and cannot be given one", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    olderSignIn(fake);
    const { rpc } = await startDaemon({ presencePrivate: undefined });
    // The record cannot be rewritten: its folder takes no new file.
    fs.chmodSync(env.MINDGRAPH_HOME!, 0o500);
    try {
      for (const state of ["working", "idle"]) {
        expect((await publish(rpc, state)).cloudSynced).toBe(false);
      }
    } finally {
      fs.chmodSync(env.MINDGRAPH_HOME!, 0o700);
    }
    expect(calls(fake)).toEqual([]);
    expect(loadDeviceAuth(env)?.signInId).toBeUndefined();
  });

  it("keeps a sign-in's local id on this machine: it is in no request, log line, answer or printed status", async () => {
    const started = await asking({ presenceVisibility: "member" });
    const { fake, daemon, rpc, lines } = started;
    const id = loadDeviceAuth(env)!.signInId!;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    // Every request this process makes, whole: where it goes, its headers and its body.
    const sent: string[] = [];
    const send = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      sent.push(JSON.stringify([request.url, [...request.headers], await request.clone().text()]));
      return send(request);
    });

    await daemon.syncNow();
    expect((await publish(rpc)).cloudSynced).toBe(true);
    await renewToken(started);
    await ticks(started, PRESENCE_LEASE_RENEW_MS);
    const answers = [await rpc("ping"), await rpc("get_summary"), await rpc("get_session_presence")];
    // The sign-in's own record is the one file that holds it.
    const stored = storedText("device-auth.json");
    const printed = [
      ...(await desktop("status")),
      ...(await desktop("status", "--json")),
      ...(await desktop("doctor")),
      ...(await desktop("doctor", "--json")),
      await disconnectFromCli(),
    ];
    expect(calls(fake)).toEqual(expect.arrayContaining([READ, DEVICE_PUSH, `GET ${WIDGETS} 200`, `POST ${CLOUD_RULES.token.token_endpoint} 200`, REVOKED]));
    // The capture holds headers and bodies: the bearer token and the renewal's form are in it.
    expect(sent.length).toBeGreaterThanOrEqual(fake.requests.length);
    expect(sent.join("\n")).toContain("Bearer ");
    expect(sent.join("\n")).toContain("grant_type=refresh_token");
    for (const text of [...sent, ...lines, JSON.stringify(answers), ...printed, stored, storedText("device-auth.json")]) {
      expect(text).not.toContain(id);
    }
  });

  /** A browser sign-in whose stored record names no grant, as an older sign-in's does. */
  function withoutGrant(fake: CloudRulesFake): DeviceAuthRecord {
    const { grantId: _grantId, ...record } = fake.issueDeviceSession();
    return record;
  }

  /** Let the stored access token come due and have the service renew it, as it does every hour. */
  async function renewToken({ daemon, advance, now }: Started): Promise<void> {
    const before = loadDeviceAuth(env)!;
    advance(before.expiresAt - now() - TOKEN_REFRESH_AHEAD_MS + 1_000);
    expect(await daemon.refreshTokenIfDue()).toBe(true);
    const after = loadDeviceAuth(env)!;
    expect(after.accessToken).not.toBe(before.accessToken);
    expect(after.grantId).toBe(before.grantId);
    // A renewal is the same sign-in: it keeps its local id.
    expect(before.signInId).toBeTruthy();
    expect(after.signInId).toBe(before.signInId);
  }

  it("keeps what Cloud said to a sign-in whose record names no grant when its access token is renewed", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    saveDeviceAuth(withoutGrant(fake), env);
    const started = await startDaemon({ presencePrivate: undefined });
    expect((await publish(started.rpc, "working")).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH]);

    await renewToken(started);
    fake.clearRequests();
    expect((await publish(started.rpc, "idle")).cloudSynced).toBe(true);
    expect(calls(fake)).toEqual([DEVICE_PUSH]);
  });

  it("keeps a sign-in whose record names no grant held when its access token is renewed after its Cloud contradicted itself", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    saveDeviceAuth(withoutGrant(fake), env);
    const started = await startDaemon({ presencePrivate: undefined });
    fake.route("PUT", DEVICE_PRESENCE, () => ({ status: 200, body: { accepted: 1 } }));
    expect((await publish(started.rpc)).cloudError).toContain(CONTRADICTED);
    expect(calls(fake)).toEqual([READ, DEVICE_PUSH, DEVICE_PUSH]);

    // Renewed twice: nothing is asked and nothing is sent, however often the token changes.
    for (const state of ["idle", "working"]) {
      await renewToken(started);
      fake.clearRequests();
      expect((await publish(started.rpc, state)).cloudError).toContain(CONTRADICTED);
      await ticks(started, PRESENCE_LEASE_RENEW_MS);
      expect(calls(fake)).toEqual([]);
    }
    expect((await summary(started.rpc)).presence).toMatchObject({ state: "held", reason: "contradicted" });
    expect(started.lines.filter((line) => line.includes("presence visibility"))).toHaveLength(1);
  });

  it("keeps the monthly-limit pause of a sign-in whose record names no grant when its access token is renewed", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member", quota: { plan: "free", limit: 0, used: 0 } });
    saveDeviceAuth(withoutGrant(fake), env);
    const started = await startDaemon({ presencePrivate: undefined });
    expect((await publish(started.rpc)).cloudError).toContain("background sync pauses for an hour");

    await renewToken(started);
    fake.clearRequests();
    expect((await publish(started.rpc, "idle")).cloudSynced).toBe(false);
    expect(calls(fake)).toEqual([]);
    expect((await summary(started.rpc)).presence).toMatchObject({ state: "held", reason: "limit_reached" });
  });

  it("sends nothing when MindGraph is disconnected while Cloud is being asked", async () => {
    const { fake, daemon, rpc } = await asking({ presenceVisibility: "member" });
    fake.route("GET", MEMBER_PRESENCE, () => {
      daemon.clearOnDisconnect();
      return MEMBER_READ;
    });
    expect((await publish(rpc)).cloudSynced).toBe(false);
    expect(calls(fake)).toEqual([READ]);
  });

  it("does not ask at start or on a feed sync, only when there is presence to send", async () => {
    const { fake, daemon } = await asking({ presenceVisibility: "member" });
    await daemon.syncNow();
    await daemon.syncIfDue();
    expect(calls(fake)).toEqual([`GET ${WIDGETS} 200`]);
  });

  it("says in one line whether presence is sent, and to whom it is visible", () => {
    const held = (reason: ShellPresenceHoldReason) => presenceStatusText({ state: "held", reason, confirmedAt: null });
    expect(presenceStatusText({ state: "published", reason: null, confirmedAt: null })).toBe(PRESENCE_PUBLISHED_TEXT);
    expect(PRESENCE_PUBLISHED_TEXT).toContain("visible to you (and to your organization's owners and admins)");
    expect(held("not_private")).toBe(PRESENCE_HELD_TEXT);
    expect(held("contradicted")).toBe(PRESENCE_CONTRADICTED_TEXT);
    expect(held("answer_unreadable")).toBe(PRESENCE_ANSWER_UNREADABLE_TEXT);
    expect(PRESENCE_ANSWER_UNREADABLE_TEXT).toContain("could not be read");
    // After the hour Cloud is asked only once there is presence to send, and the lines say so.
    expect(PRESENCE_ANSWER_UNREADABLE_TEXT).toContain(ASKED_AFTER_AN_HOUR);
    expect(PRESENCE_ANSWER_UNREADABLE_TEXT).not.toContain("for an hour");
    expect(held("not_answered")).toBe(`Session presence: held, because MindGraph Cloud did not answer whether it keeps presence private; ${ASKED_AFTER_AN_HOUR}`);
    expect(presenceStatusText({ state: "held", reason: "not_answered", confirmedAt: null, httpStatus: 403 })).toContain("keeps presence private (HTTP 403); Cloud is asked again");
    // It names the one thing that always lifts the hold.
    expect(PRESENCE_CONTRADICTED_TEXT).toContain("until the service is restarted with systemctl --user restart mindgraph-shell.service");
    expect(PRESENCE_CONTRADICTED_TEXT).not.toMatch(/sign in/i);
    expect(held("checking")).toBe(PRESENCE_CHECKING_TEXT);
    // Cloud is asked only with presence to send, so the line does not say it is being asked now.
    expect(PRESENCE_CHECKING_TEXT).toContain("held until MindGraph Cloud says whether it keeps presence private");
    expect(PRESENCE_CHECKING_TEXT).toContain("it is asked before anything is sent");
    expect(held("retrying")).toContain("MindGraph Cloud failed recently; it is retried later");
    expect(held("needs_sign_in")).toBe(`Session presence: not sent. ${SIGN_IN_AGAIN_TEXT}`);
    expect(held("limit_reached")).toContain("background sync pauses for an hour");
    expect(held("refused")).toContain("does not permit this member to publish it");
  });

  it("desktop status and doctor say presence is not sent when no service answers", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    saveDeviceAuth(fake.issueDeviceSession(), env);
    expect(await desktop("status")).toContain(PRESENCE_SERVICE_STOPPED_TEXT);
    expect(JSON.parse((await desktop("status", "--json"))[0])).toMatchObject({ presence: "not_running", presenceReason: null });
    expect(JSON.parse((await desktop("doctor", "--json"))[0])).toMatchObject({ presence: "not_running", presenceReason: null });
    expect(await desktop("doctor")).toContain(PRESENCE_SERVICE_STOPPED_TEXT);
    expect(calls(fake)).toEqual([]);
  });

  it("desktop status and doctor do not call a running service stopped when it does not say what it does with presence", async () => {
    const fake = await startFake({ allowlist: "device-sessions", presenceVisibility: "member" });
    saveDeviceAuth(fake.issueDeviceSession(), env);
    // A service from before it reported presence, still running after an upgrade.
    const socketPath = shellSocketPath(env);
    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    const older = net.createServer((socket) => {
      socket.once("data", (line) => {
        const { id } = JSON.parse(String(line)) as { id: string };
        socket.end(`${JSON.stringify({ id, ok: true, result: { connected: true, state: "connected" } })}\n`);
      });
    });
    await new Promise<void>((resolve) => older.listen(socketPath, resolve));
    try {
      expect(await desktop("status")).toContain(PRESENCE_UNSTATED_TEXT);
      expect(JSON.parse((await desktop("status", "--json"))[0])).toMatchObject({ presence: "unknown", presenceReason: null });
      expect(JSON.parse((await desktop("doctor", "--json"))[0])).toMatchObject({ presence: "unknown", presenceReason: null });
      expect(await desktop("doctor")).toContain(PRESENCE_UNSTATED_TEXT);
    } finally {
      await new Promise((resolve) => older.close(resolve));
    }
  });

  it("says a failed push is retried later", async () => {
    const { fake, rpc } = await asking({ presenceVisibility: "member" });
    fake.route("PUT", DEVICE_PRESENCE, () => ({ status: 503, body: { error: "unavailable" } }));
    expect((await publish(rpc)).cloudSynced).toBe(false);
    expect((await summary(rpc)).presence).toMatchObject({ state: "held", reason: "retrying" });
    expect((await desktop("status")).join("\n")).toContain("MindGraph Cloud failed recently; it is retried later");
  });

  it("desktop status and doctor say what the running service says", async () => {
    const { fake, rpc, advance } = await asking({ presenceVisibility: "member" });
    // No presence to send yet, so Cloud has not been asked.
    expect(await desktop("status")).toContain(PRESENCE_CHECKING_TEXT);
    expect(calls(fake)).toEqual([]);

    await publish(rpc);
    expect(await desktop("status")).toContain(PRESENCE_PUBLISHED_TEXT);
    expect(JSON.parse((await desktop("status", "--json"))[0])).toMatchObject({ presence: "published", presenceReason: null });
    expect(JSON.parse((await desktop("doctor", "--json"))[0])).toMatchObject({ presence: "published", presenceReason: null });
    expect(await desktop("doctor")).toContain(PRESENCE_PUBLISHED_TEXT);

    fake.configure({ presenceVisibility: null });
    advance(PRESENCE_LEASE_RENEW_MS);
    await publish(rpc);
    expect(await desktop("status")).toContain(PRESENCE_CONTRADICTED_TEXT);
    expect(JSON.parse((await desktop("doctor", "--json"))[0])).toMatchObject({ presence: "held", presenceReason: "contradicted" });
  });
});
