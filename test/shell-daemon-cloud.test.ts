import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDesktop } from "../src/desktop.js";
import type { DesktopIo } from "../src/desktop-setup.js";
import { SIGN_IN_AGAIN_TEXT, saveDeviceAuth } from "../src/device-auth.js";
import {
  DEVICE_ROUTE_RECHECK_MS,
  MANAGEMENT_DENIED_MESSAGE,
  QUOTA_PAUSE_MS,
  SESSION_CONTROLS_UNAVAILABLE_TEXT,
  createShellDaemon,
  isManagementDenied,
  isQuotaExceeded,
  queryShellDaemon,
  type ShellDaemon,
  type ShellDaemonOptions,
  type ShellPublishPresenceResult,
  type ShellSummaryResponse,
} from "../src/shell-daemon.js";
import { BAR_REMEDIES, barSyncTime, saveShellCadence, type OmarchyBarStatus } from "../src/shell-widgets.js";
import { CLOUD_RULES, CloudRulesFake, fillTemplate, type CloudRulesFakeOptions } from "./support/cloud-rules-fake.js";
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
  const clock = { t: Date.now() };
  const lines: string[] = [];
  const daemon = createShellDaemon({
    // Cloud keeps presence private here (the default holds it).
    presencePrivate: () => true,
    env,
    notify: () => {},
    now: () => clock.t,
    log: (line) => lines.push(line),
    ...extra,
  });
  await daemon.start();
  daemons.push(daemon);
  const rpc = async <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>) => {
    const res = await queryShellDaemon<T>(daemon.socketPath, { id: method, method, ...(params ? { params } : {}) });
    return res;
  };
  return { daemon, lines, rpc, advance: (ms: number) => void (clock.t += ms), now: () => clock.t };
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

async function barStatus(...flags: string[]): Promise<OmarchyBarStatus> {
  const shown: string[] = [];
  const io: DesktopIo = {
    cwd: tmp,
    env,
    stdin: { isTTY: false },
    stdout: { isTTY: false },
    out: (line) => shown.push(line),
    ask: async () => "",
  };
  await runDesktop(["bar-status", "--json", ...flags], io);
  return JSON.parse(shown.at(-1)!) as OmarchyBarStatus;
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

  it("slow cadence: 5 minutes active, 30 idle, and presence renewed every 5 minutes", async () => {
    saveShellCadence("slow", env);
    const { fake, daemon, rpc, advance } = await signedIn({ allowlist: "device-sessions" });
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
    advance(4 * 60_000);
    await rpc("publish_session_presence", { sessions: [session()] });
    expect(pushes()).toBe(2);
    await daemon.syncIfDue();
    expect(feeds()).toBe(3);

    // Normal cadence renews unchanged presence every minute.
    saveShellCadence("normal", env);
    advance(61_000);
    await rpc("publish_session_presence", { sessions: [session()] });
    expect(pushes()).toBe(3);
  });
});
