import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserDeviceSignIn } from "../src/browser-connect.js";
import { saveDeviceAuth } from "../src/device-auth.js";
import {
  DEVICE_FILENAME,
  DEVICE_ID_RE,
  LEGACY_DEVICE_ID_FILENAME,
  loadOrCreateDeviceIdentity,
} from "../src/device-identity.js";
import { HOME_REFUSED } from "../src/hook-env.js";
import { createShellDaemon, queryShellDaemon, type ShellDaemon, type ShellPublishPresenceResult } from "../src/shell-daemon.js";
import { CloudRulesFake } from "./support/cloud-rules-fake.js";
import { makeRepo, snapshotTree, tempDir } from "./fixtures/consent.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const cleanup: string[] = [];
const fakes: CloudRulesFake[] = [];
const daemons: ShellDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
  vi.restoreAllMocks();
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function store(): { dir: string; env: NodeJS.ProcessEnv } {
  const base = tempDir("mindgraph-device-");
  cleanup.push(base);
  const dir = path.join(base, "store");
  fs.mkdirSync(dir, { mode: 0o700 });
  return { dir, env: { MINDGRAPH_HOME: dir } };
}

function stored(dir: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(dir, DEVICE_FILENAME), "utf8")) as Record<string, unknown>;
}

describe("the device identity", () => {
  it("creates device.json once: a random UUID with no hostname, mode 0600, written whole", () => {
    const { dir, env } = store();
    const first = loadOrCreateDeviceIdentity(env);
    expect(first?.device_id).toMatch(UUID);
    expect(first?.device_id).not.toContain(os.hostname());
    expect(stored(dir)).toEqual({
      device_id: first!.device_id,
      display_name: expect.any(String),
      platform: process.platform,
      created_at: expect.any(String),
    });
    expect(fs.statSync(path.join(dir, DEVICE_FILENAME)).mode & 0o777).toBe(0o600);
    // The temporary file was published and removed; nothing else was left.
    expect(fs.readdirSync(dir)).toEqual([DEVICE_FILENAME]);
    expect(loadOrCreateDeviceIdentity(env)).toEqual(first);
  });

  it("uses the device.json another process created at the same moment instead of replacing it", () => {
    const { dir, env } = store();
    const file = path.join(dir, DEVICE_FILENAME);
    const theirs = {
      device_id: "0f0e0d0c-1111-4222-8333-944455556666",
      display_name: "other process",
      platform: process.platform,
      created_at: "2026-01-01T00:00:00.000Z",
    };
    const link = fs.linkSync.bind(fs);
    vi.spyOn(fs, "linkSync").mockImplementation((existing, target) => {
      // The other process publishes between this one's read and its publish.
      fs.writeFileSync(file, JSON.stringify(theirs), { mode: 0o600 });
      link(existing, target);
    });
    expect(loadOrCreateDeviceIdentity(env)?.device_id).toBe(theirs.device_id);
    expect(stored(dir)).toEqual(theirs);
    expect(fs.readdirSync(dir)).toEqual([DEVICE_FILENAME]);
  });

  it("still creates device.json on a filesystem without hard links", () => {
    const { dir, env } = store();
    vi.spyOn(fs, "linkSync").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });
    const identity = loadOrCreateDeviceIdentity(env);
    expect(identity?.device_id).toMatch(UUID);
    expect(stored(dir).device_id).toBe(identity?.device_id);
    expect(fs.readdirSync(dir)).toEqual([DEVICE_FILENAME]);
  });

  it("adopts the 0.37.0 device-id when it fits the OAuth rule, and leaves that file as it was", () => {
    const { dir, env } = store();
    const legacy = "3b9a1f0e-1111-4222-8333-944455556666";
    fs.writeFileSync(path.join(dir, LEGACY_DEVICE_ID_FILENAME), `${legacy}\n`, { mode: 0o600 });
    // The daemon's older device.json loses to it: a grant may be keyed to the sign-in's id.
    fs.writeFileSync(path.join(dir, DEVICE_FILENAME), JSON.stringify({ device_id: "laptop-0a1b2c3d", display_name: "laptop", platform: "linux" }));
    expect(loadOrCreateDeviceIdentity(env)?.device_id).toBe(legacy);
    expect(stored(dir)).toMatchObject({ device_id: legacy, display_name: "laptop", created_at: expect.any(String) });
    expect(fs.readFileSync(path.join(dir, LEGACY_DEVICE_ID_FILENAME), "utf8")).toBe(`${legacy}\n`);
  });

  it("adopts the daemon's older device.json id when it fits the OAuth rule", () => {
    const { dir, env } = store();
    fs.writeFileSync(path.join(dir, DEVICE_FILENAME), JSON.stringify({ device_id: "laptop-0a1b2c3d", display_name: "laptop", platform: "linux" }));
    expect(loadOrCreateDeviceIdentity(env)?.device_id).toBe("laptop-0a1b2c3d");
    expect(stored(dir).created_at).toEqual(expect.any(String));
  });

  it("replaces an id the OAuth rule refuses (a ':' the daemon allowed, a bad device-id) with a fresh one", () => {
    const { dir, env } = store();
    fs.writeFileSync(path.join(dir, LEGACY_DEVICE_ID_FILENAME), "not valid/id\n");
    fs.writeFileSync(path.join(dir, DEVICE_FILENAME), JSON.stringify({ device_id: "host:with-colon", display_name: "x", platform: "linux" }));
    expect(DEVICE_ID_RE.test("host:with-colon")).toBe(false);
    const identity = loadOrCreateDeviceIdentity(env);
    expect(identity?.device_id).toMatch(UUID);
    expect(stored(dir).device_id).toBe(identity?.device_id);
    // A device.json this version wrote with a refused id is replaced too.
    fs.writeFileSync(path.join(dir, DEVICE_FILENAME), JSON.stringify({ device_id: "a:b", created_at: "2026-01-01T00:00:00Z" }));
    expect(loadOrCreateDeviceIdentity(env)?.device_id).toMatch(UUID);
  });

  it("never follows or replaces a symlinked device.json, and then has no id", () => {
    const { dir, env } = store();
    const target = path.join(dir, "elsewhere.json");
    fs.writeFileSync(target, JSON.stringify({ device_id: "planted-id", created_at: "2026-01-01T00:00:00Z" }));
    fs.symlinkSync(target, path.join(dir, DEVICE_FILENAME));
    expect(loadOrCreateDeviceIdentity(env)).toBeUndefined();
    expect(fs.lstatSync(path.join(dir, DEVICE_FILENAME)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ device_id: "planted-id", created_at: "2026-01-01T00:00:00Z" });
  });

  it("returns no id when it cannot be persisted, rather than a new one each time", () => {
    const { dir, env } = store();
    fs.chmodSync(dir, 0o500);
    try {
      expect(loadOrCreateDeviceIdentity(env)).toBeUndefined();
      expect(loadOrCreateDeviceIdentity(env)).toBeUndefined();
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("honours MINDGRAPH_DEVICE_ID only in an evaluation run, and only in memory", () => {
    const { dir, env } = store();
    const evalIdentity = loadOrCreateDeviceIdentity({ ...env, MINDGRAPH_EVAL: "1", MINDGRAPH_DEVICE_ID: "trial-device" });
    expect(evalIdentity?.device_id).toBe("trial-device");
    expect(fs.readdirSync(dir)).toEqual([]);
    const normal = loadOrCreateDeviceIdentity({ ...env, MINDGRAPH_DEVICE_ID: "trial-device" });
    expect(normal?.device_id).toMatch(UUID);
  });

  it("reads and writes nothing in an evaluation run without its own MINDGRAPH_HOME", () => {
    const account = tempDir("mindgraph-device-account-");
    cleanup.push(account);
    vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: account });
    fs.mkdirSync(path.join(account, ".mindgraph"));
    fs.writeFileSync(path.join(account, ".mindgraph", DEVICE_FILENAME), JSON.stringify({ device_id: "real-id", created_at: "x" }));
    const before = snapshotTree(account);
    expect(loadOrCreateDeviceIdentity({ MINDGRAPH_EVAL: "1" })).toBeUndefined();
    expect(snapshotTree(account)).toEqual(before);
  });

  it("throws home_refused for a MINDGRAPH_HOME inside a git work tree", () => {
    const repo = makeRepo(path.join(store().dir, "repo"));
    expect(() => loadOrCreateDeviceIdentity({ MINDGRAPH_HOME: path.join(repo, "store") })).toThrow(HOME_REFUSED);
    expect(() =>
      loadOrCreateDeviceIdentity({ MINDGRAPH_HOME: path.join(repo, "store"), MINDGRAPH_EVAL: "1", MINDGRAPH_DEVICE_ID: "x" }),
    ).toThrow(HOME_REFUSED);
    expect(fs.existsSync(path.join(repo, "store"))).toBe(false);
  });
});

describe("one device id for the sign-in and the daemon", () => {
  async function signIn(fake: CloudRulesFake, env: NodeJS.ProcessEnv): Promise<URL> {
    let authorize: URL | undefined;
    const record = await browserDeviceSignIn({
      dashboard: fake.baseUrl,
      env,
      deviceLabel: "test machine",
      openUrl: (url) => {
        authorize = new URL(url);
        void fetch(url);
      },
      pollIntervalMs: 5,
      timeoutMs: 5_000,
    });
    saveDeviceAuth(record, env);
    return authorize!;
  }

  async function publish(env: NodeJS.ProcessEnv): Promise<ShellPublishPresenceResult> {
    const daemon = createShellDaemon({ env, notify: () => {}, presencePrivate: () => true });
    daemons.push(daemon);
    await daemon.start();
    const reply = await queryShellDaemon<ShellPublishPresenceResult>(daemon.socketPath, {
      id: "presence",
      method: "publish_session_presence",
      params: {
        sessions: [
          {
            session_key: "host:claude:s1",
            harness: "claude",
            state: "working",
            alignment: "on_track",
            observed_at: Math.floor(Date.now() / 1000),
          },
        ],
      },
    });
    if (!reply.ok) throw new Error(JSON.stringify(reply));
    return reply.result;
  }

  it("sends device.json's id on authorize and reports presence under /devices/{id}", async () => {
    const fake = await CloudRulesFake.start({ allowlist: "device-sessions" });
    fakes.push(fake);
    const { env } = store();
    const authorize = await signIn(fake, env);
    const id = loadOrCreateDeviceIdentity(env)!.device_id;
    expect(authorize.searchParams.get("device_id")).toBe(id);
    const result = await publish(env);
    expect(result).toMatchObject({ cloudSynced: true, deviceId: id });
    expect(fake.requests.filter((r) => r.method === "PUT").map((r) => r.path)).toEqual([
      `/v1/work-dashboard/devices/${id}/sessions`,
    ]);
  });

  it("without a persisted id: no device_id on authorize, and presence through the member route", async () => {
    const fake = await CloudRulesFake.start({ allowlist: "device-sessions" });
    fakes.push(fake);
    const { dir, env } = store();
    fs.symlinkSync(path.join(dir, "nowhere.json"), path.join(dir, DEVICE_FILENAME));
    const authorize = await signIn(fake, env);
    expect(authorize.searchParams.has("device_id")).toBe(false);
    const result = await publish(env);
    expect(result).toMatchObject({ cloudSynced: true, deviceId: "" });
    expect(fake.requests.filter((r) => r.method === "PUT").map((r) => r.path)).toEqual(["/v1/work-dashboard/sessions"]);
  });
});
