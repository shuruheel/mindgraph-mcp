// The refresh lock, exit during a refresh, the persisted needs-sign-in
// marker, and the token's other readers, against the loopback fake of
// MindGraph Cloud's token rules (rotation, the 30 s grace, reuse revoking the
// family, a slow token endpoint). Holders that must be another process (a
// race, a kill, a signal) are small bundles of src/device-auth.ts run with
// node.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildSync } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { advertisedScopes, browserDeviceSignIn, DEFAULT_DEVICE_SCOPES, FORGET_SCOPE } from "../src/browser-connect.js";
import { createDesktopSessionAuth } from "../src/desktop-session-auth.js";
import { resolveDesktopCredentials, resolveDesktopCredentialsSync } from "../src/desktop-credentials.js";
import { checkConnection, connectionFrom, connectionMoved, graphClient, withLiveToken, type DesktopIo } from "../src/desktop-setup.js";
import {
  DesktopSignInRequiredError,
  LOCK_STALE_AGE_MS,
  LOCK_WAIT_MS,
  REFRESH_TIMEOUT_MS,
  REVOKE_LOCK_WAIT_MS,
  changeStoredSignIn,
  clearDeviceAuth,
  currentLockPlace,
  desktopConnectionStatus,
  desktopSignInRequired,
  deviceAuthStatePath,
  getValidDesktopToken,
  loadDeviceAuth,
  processStartTime,
  revokeDeviceAuth,
  saveDeviceAuth,
  staleTokenLockReason,
  tokenLockPath,
  type DeviceAuthRecord,
  type TokenLockRecord,
} from "../src/device-auth.js";
import { clearRuntimeConsentCache, resolveRuntimeConsent } from "../src/checkout-recognition.js";
import { writeConsent } from "../src/consent.js";
import { startShellSync } from "../src/desktop.js";
import { createShellDaemon, TOKEN_REFRESH_AHEAD_MS } from "../src/shell-daemon.js";
import { git, makeRepo, tempDir } from "./fixtures/consent.js";
import { childEnv } from "./support/child-env.js";
import { CloudRulesFake } from "./support/cloud-rules-fake.js";

const MS = 1_000_000n;
let bundleDir: string;
let HOLDER: string;
let tmp: string;
let store: string;
let env: NodeJS.ProcessEnv;
let fake: CloudRulesFake;

beforeAll(() => {
  bundleDir = tempDir("mg-refresh-holder-");
  const entry = path.join(bundleDir, "holder.ts");
  const source = path.resolve(__dirname, "..", "src", "device-auth.ts");
  fs.writeFileSync(
    entry,
    `import { getValidDesktopToken } from ${JSON.stringify(source)};
void (async () => {
  try {
    const result = await getValidDesktopToken(process.env);
    process.stdout.write(JSON.stringify({ ok: true, token: result?.token ?? null, signInId: result?.signInId ?? null }) + "\\n");
  } catch (error) {
    const e = error as { code?: string; message?: string };
    process.stdout.write(JSON.stringify({ ok: false, code: e?.code ?? null, message: String(e?.message) }) + "\\n");
  }
})();
`,
  );
  HOLDER = path.join(bundleDir, "holder.cjs");
  buildSync({ entryPoints: [entry], bundle: true, platform: "node", format: "cjs", target: "node20", outfile: HOLDER, logLevel: "silent" });
});

afterAll(() => {
  fs.rmSync(bundleDir, { recursive: true, force: true });
});

beforeEach(async () => {
  tmp = tempDir("mg-refresh-safety-");
  store = path.join(tmp, "store");
  fs.mkdirSync(store, { mode: 0o700 });
  env = { MINDGRAPH_HOME: store, MINDGRAPH_EVAL: "1" };
  fake = await CloudRulesFake.start();
});

afterEach(async () => {
  await fake.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: { ok: boolean; token?: string | null; signInId?: string | null; code?: string | null } | undefined;
}

function startHolder(): { child: ChildProcess; done: Promise<ChildResult> } {
  const child = spawn(process.execPath, [HOLDER], {
    env: childEnv({ ...process.env, ...env }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout!.on("data", (chunk) => (stdout += chunk.toString()));
  const done = new Promise<ChildResult>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const line = stdout.trim().split("\n").filter(Boolean).at(-1);
      resolve({ code, signal, out: line ? (JSON.parse(line) as ChildResult["out"]) : undefined });
    });
  });
  return { child, done };
}

async function until(predicate: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const refreshes = () => fake.count((r) => r.path === "/oauth/token" && r.action === "refresh_token");
const revoked = () => fake.count((r) => r.code === "invalid_grant" || r.code === "refresh_revoked");

/** A signed-in desktop whose access token is past the refresh skew. */
function expiredSession(): DeviceAuthRecord {
  const record = { ...fake.issueDeviceSession(), expiresAt: Date.now() - 1_000 };
  saveDeviceAuth(record, env);
  return record;
}

/** A lock record for `pid`, here, taken `ageMs` ago by the monotonic clock. */
function lockFor(pid: number, overrides: Partial<TokenLockRecord> = {}, ageMs = 0): TokenLockRecord {
  const here = currentLockPlace();
  const start = processStartTime(pid);
  return {
    v: 2,
    owner: `${pid}:test`,
    pid,
    ...(start ? { start } : {}),
    ...(here.pidns ? { pidns: here.pidns } : {}),
    ...(here.boot ? { boot: here.boot } : {}),
    host: here.host,
    created_mono_ns: (process.hrtime.bigint() - BigInt(ageMs) * MS).toString(),
    created_wall: new Date().toISOString(),
    ...overrides,
  };
}

function writeLock(record: TokenLockRecord | string): string {
  const file = tokenLockPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, typeof record === "string" ? record : `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return file;
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { env: childEnv({ ...process.env }), stdio: "ignore" });
  const pid = child.pid!;
  await new Promise((resolve) => child.on("close", resolve));
  return pid;
}

const rotated = async () => ({ accessToken: "atk_rotated", refreshToken: "rtk_rotated", expiresAt: Date.now() + 3_600_000 });

describe("the refresh lock's timings", () => {
  it("waits 25 s for a holder, stays below the 30 s grace, and lets a 15 s refresh finish", () => {
    expect(REFRESH_TIMEOUT_MS).toBe(15_000);
    expect(LOCK_STALE_AGE_MS).toBe(20_000);
    expect(LOCK_WAIT_MS).toBe(25_000);
  });
});

describe("when a lock is stale", () => {
  const now = () => process.hrtime.bigint();

  it("a live holder in this pid namespace is not stale until its monotonic age passes 20 s", () => {
    const fresh = JSON.stringify(lockFor(process.pid));
    expect(staleTokenLockReason(fresh, { now: now(), firstSeen: now() })).toBeUndefined();
    expect(staleTokenLockReason(fresh, { now: now() + 13_000n * MS, firstSeen: now() })).toBeUndefined();
    expect(staleTokenLockReason(fresh, { now: now() + 19_000n * MS, firstSeen: now() })).toBeUndefined();
    expect(staleTokenLockReason(fresh, { now: now() + 21_000n * MS, firstSeen: now() })).toBe("too_old");
  });

  it("a gone pid, a reused pid and another boot are stale at once", async () => {
    expect(staleTokenLockReason(JSON.stringify(lockFor(await deadPid())), { now: now(), firstSeen: now() })).toBe("holder_gone");
    if (processStartTime(process.pid)) {
      expect(staleTokenLockReason(JSON.stringify(lockFor(process.pid, { start: "1" })), { now: now(), firstSeen: now() })).toBe("pid_reused");
    }
    const otherBoot = lockFor(process.pid, { boot: "00000000-0000-4000-8000-000000000000" });
    expect(staleTokenLockReason(JSON.stringify(otherBoot), { now: now(), firstSeen: now(), here: { ...currentLockPlace(), boot: "11111111-1111-4111-8111-111111111111" } })).toBe("other_boot");
  });

  it("a lock from another pid namespace is judged only by its age", async () => {
    const pid = await deadPid();
    const sandboxed = lockFor(pid, { pidns: "4026530000" });
    expect(staleTokenLockReason(JSON.stringify(sandboxed), { now: now(), firstSeen: now() })).toBeUndefined();
    const old = lockFor(pid, { pidns: "4026530000" }, 21_000);
    expect(staleTokenLockReason(JSON.stringify(old), { now: now(), firstSeen: now() })).toBe("too_old");
  });

  it("a lock an earlier version wrote is stale when its pid is gone, or after 20 s seen unchanged", async () => {
    expect(staleTokenLockReason(`${await deadPid()}:legacy\n`, { now: now(), firstSeen: now() })).toBe("holder_gone");
    const live = `${process.pid}:legacy\n`;
    expect(staleTokenLockReason(live, { now: now(), firstSeen: now() - 19_000n * MS })).toBeUndefined();
    expect(staleTokenLockReason(live, { now: now(), firstSeen: now() - 21_000n * MS })).toBe("too_old");
  });

  it("the pid rule needs both namespaces known, and the boot rule the same host", async () => {
    const pid = await deadPid();
    const noNamespace = { ...lockFor(pid), pidns: undefined };
    const here = { ...currentLockPlace(), pidns: undefined };
    expect(staleTokenLockReason(JSON.stringify(noNamespace), { now: now(), firstSeen: now(), here })).toBeUndefined();
    const elsewhere = lockFor(process.pid, { host: "another-host", boot: "00000000-0000-4000-8000-000000000000" });
    expect(staleTokenLockReason(JSON.stringify(elsewhere), {
      now: now(),
      firstSeen: now(),
      here: { ...currentLockPlace(), boot: "11111111-1111-4111-8111-111111111111" },
    })).toBeUndefined();
  });

  it("a killed holder's lock is taken over at once", async () => {
    expiredSession();
    const file = writeLock(lockFor(await deadPid()));
    const started = Date.now();
    const result = await getValidDesktopToken(env, { refresh: rotated });
    expect(result?.token).toBe("atk_rotated");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fs.existsSync(file)).toBe(false);
  });

  it.runIf(Boolean(currentLockPlace().boot))("a lock from another boot is taken over at once", async () => {
    expiredSession();
    writeLock(lockFor(process.pid, { boot: "00000000-0000-4000-8000-000000000000" }));
    const result = await getValidDesktopToken(env, { refresh: rotated, lockWaitMs: 500 });
    expect(result?.token).toBe("atk_rotated");
  });

  it("a simulated suspend (the wall clock and the file's mtime jump, the monotonic clock does not) causes no takeover", async () => {
    expiredSession();
    const file = writeLock(lockFor(process.pid, { created_wall: new Date(Date.now() - 3_600_000).toISOString() }));
    const hourAgo = new Date(Date.now() - 3_600_000);
    fs.utimesSync(file, hourAgo, hourAgo);
    let calls = 0;
    const error = await getValidDesktopToken(env, {
      lockWaitMs: 300,
      refresh: async () => {
        calls += 1;
        return rotated();
      },
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "unreachable" });
    expect(calls).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe("refreshing across processes against the token rules", () => {
  it("two processes race for the lock: one rotation, and both get the rotated pair", async () => {
    const before = expiredSession();
    fake.configure({ tokenDelayMs: 300 });
    const [a, b] = [startHolder(), startHolder()];
    const [ra, rb] = await Promise.all([a.done, b.done]);
    expect(ra.out).toMatchObject({ ok: true });
    expect(rb.out).toMatchObject({ ok: true });
    expect(ra.out?.token).toBe(rb.out?.token);
    expect(ra.out?.token).not.toBe(before.accessToken);
    expect(refreshes()).toBe(1);
    expect(revoked()).toBe(0);
    expect(loadDeviceAuth(env)?.accessToken).toBe(ra.out?.token);
  }, 30_000);

  for (const ageMs of [13_000, 19_000]) {
    it(`a live holder at ${ageMs / 1000} s, with its fetch pending, is not overtaken`, async () => {
      expiredSession();
      // The holder answers within the second left before 20 s.
      fake.configure({ tokenDelayMs: 600 });
      const holder = startHolder();
      await until(() => refreshes() === 1);
      // The waiter's clock reads the holder's lock as `ageMs` old now.
      const heldLock = JSON.parse(fs.readFileSync(tokenLockPath(env), "utf8")) as TokenLockRecord;
      const offset = BigInt(ageMs) * MS - (process.hrtime.bigint() - BigInt(heldLock.created_mono_ns));
      const waiter = await getValidDesktopToken(env, {
        monotonic: () => process.hrtime.bigint() + offset,
      });
      const held = await holder.done;
      expect(held.out).toMatchObject({ ok: true });
      expect(waiter?.token).toBe(held.out?.token);
      expect(refreshes()).toBe(1);
      expect(revoked()).toBe(0);
    }, 30_000);
  }

  it("past 20 s the lock is taken over, and resending the same refresh token inside the grace gets the same pair", async () => {
    expiredSession();
    fake.configure({ tokenDelayMs: 1_500 });
    const holder = startHolder();
    await until(() => refreshes() === 1);
    const waiter = await getValidDesktopToken(env, {
      monotonic: () => process.hrtime.bigint() + 21_000n * MS,
    });
    const held = await holder.done;
    expect(refreshes()).toBe(2);
    expect(waiter?.token).toBe(held.out?.token);
    expect(revoked()).toBe(0);
  }, 30_000);

  it("a SIGTERM during a refresh waits for it and saves the rotated pair", async () => {
    const before = expiredSession();
    fake.configure({ tokenDelayMs: 800 });
    const holder = startHolder();
    await until(() => refreshes() === 1);
    holder.child.kill("SIGTERM");
    const result = await holder.done;
    expect(result.signal).toBe("SIGTERM");
    const saved = loadDeviceAuth(env)!;
    expect(saved.refreshToken).not.toBe(before.refreshToken);
    expect(saved.accessToken).not.toBe(before.accessToken);
    expect(fs.existsSync(tokenLockPath(env))).toBe(false);

    // The saved pair is the live one: the next rotation is accepted.
    fake.configure({ tokenDelayMs: 0 });
    saveDeviceAuth({ ...saved, expiresAt: Date.now() - 1_000 }, env);
    expect((await getValidDesktopToken(env))?.token).toBeTruthy();
    expect(refreshes()).toBe(2);
    expect(revoked()).toBe(0);
  }, 30_000);

  it("a holder killed after the server rotated: the next process resends inside the grace, gets the same pair, and nothing is revoked", async () => {
    expiredSession();
    fake.configure({ tokenDelayMs: 1_000 });
    const holder = startHolder();
    await until(() => refreshes() === 1);
    holder.child.kill("SIGKILL");
    await holder.done;
    expect(fs.existsSync(tokenLockPath(env))).toBe(true);

    fake.configure({ tokenDelayMs: 0 });
    const started = Date.now();
    const next = await getValidDesktopToken(env);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(next?.token).toBeTruthy();
    expect(refreshes()).toBe(2);
    expect(revoked()).toBe(0);

    // The pair from the grace is live: it rotates again.
    saveDeviceAuth({ ...loadDeviceAuth(env)!, expiresAt: Date.now() - 1_000 }, env);
    await getValidDesktopToken(env);
    expect(refreshes()).toBe(3);
    expect(revoked()).toBe(0);
  }, 30_000);

  it("a refresh whose answer was lost is sent once more at once with the same refresh token", async () => {
    const before = expiredSession();
    fake.configure({ tokenDelayMs: 300 });
    const sent: string[] = [];
    let first = true;
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new URLSearchParams(String(init?.body)).get("refresh_token") ?? "");
      if (first) {
        first = false;
        // The request reaches the server, which rotates; the answer is lost.
        fetch(input, init).catch(() => undefined);
        await until(() => refreshes() === 1);
        fake.configure({ tokenDelayMs: 0 });
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return fetch(input, init);
    }) as typeof fetch;
    const result = await getValidDesktopToken(env, { fetchFn });
    expect(sent).toEqual([before.refreshToken, before.refreshToken]);
    expect(result?.token).toBeTruthy();
    expect(refreshes()).toBe(2);
    expect(revoked()).toBe(0);
  }, 30_000);
});

describe("a refresh whose answer is lost while its body is read", () => {
  it("is sent once more at once with the same refresh token", async () => {
    const before = expiredSession();
    const sent: string[] = [];
    let first = true;
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new URLSearchParams(String(init?.body)).get("refresh_token") ?? "");
      const response = await fetch(input, init);
      if (!first) return response;
      first = false;
      // The server rotated and answered; the timeout fires while the body is read.
      return {
        ok: response.ok,
        status: response.status,
        json: async () => {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        },
      } as unknown as Response;
    }) as typeof fetch;
    const result = await getValidDesktopToken(env, { fetchFn });
    expect(sent).toEqual([before.refreshToken, before.refreshToken]);
    expect(result?.token).toBeTruthy();
    expect(refreshes()).toBe(2);
    expect(revoked()).toBe(0);
  }, 30_000);
});

describe("exit signals after a refresh", () => {
  it("a once listener stays once", async () => {
    expiredSession();
    const listener = () => undefined;
    process.once("SIGHUP", listener);
    try {
      await getValidDesktopToken(env, { refresh: rotated });
      const raw = process.rawListeners("SIGHUP") as Array<{ listener?: unknown }>;
      // The `once` wrapper came back, not the bare listener.
      expect(raw.some((l) => l.listener === listener)).toBe(true);
      expect(raw.includes(listener as never)).toBe(false);
    } finally {
      process.removeListener("SIGHUP", listener);
    }
  });
});

describe("only a refusal that proves the grant gone is recorded for every process", () => {
  const answer = (status: number, body: string, type = "application/json") =>
    (async () => new Response(body, { status, headers: { "content-type": type } })) as typeof fetch;

  it("a 4xx without an OAuth answer is unreachable and records nothing", async () => {
    expiredSession();
    const error = await getValidDesktopToken(env, { fetchFn: answer(403, "<html>Forbidden</html>", "text/html") }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "unreachable", retriable: true });
    expect(error).not.toBeInstanceOf(DesktopSignInRequiredError);
    expect(desktopSignInRequired(env)).toBeUndefined();
    expect(fs.existsSync(deviceAuthStatePath(env))).toBe(false);
  });

  it("another OAuth refusal holds for this process only", async () => {
    expiredSession();
    const error = await getValidDesktopToken(env, { fetchFn: answer(400, JSON.stringify({ error: "invalid_scope" })) }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DesktopSignInRequiredError);
    expect(desktopSignInRequired(env)).toMatchObject({ reason: "invalid_scope" });
    expect(fs.existsSync(deviceAuthStatePath(env))).toBe(false);
  });
});

describe("a refused sign-in stops refreshes in every process", () => {
  it("records needsSignIn in device-auth.state.json (0600); another process makes no token call; a new sign-in clears it", async () => {
    expiredSession();
    fake.revokeRefreshFamilies();
    await expect(getValidDesktopToken(env)).rejects.toBeInstanceOf(DesktopSignInRequiredError);
    expect(refreshes()).toBe(1);

    const stateFile = deviceAuthStatePath(env);
    expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { needsSignIn?: { reason: string; at: string } };
    expect(state.needsSignIn).toMatchObject({ reason: "invalid_grant" });
    expect(desktopConnectionStatus(env).needsSignIn).toMatchObject({ reason: "invalid_grant" });

    const other = await startHolder().done;
    expect(other.out).toMatchObject({ ok: false, code: "needs_sign_in" });
    expect(refreshes()).toBe(1);

    saveDeviceAuth(fake.issueDeviceSession(), env);
    expect(desktopSignInRequired(env)).toBeUndefined();
    expect(desktopConnectionStatus(env).needsSignIn).toBeUndefined();
  }, 30_000);

  it("re-reads the file under the lock: a pair another process saved meanwhile is used, and nothing is recorded", async () => {
    expiredSession();
    const fresh = fake.issueDeviceSession();
    const result = await getValidDesktopToken(env, {
      refresh: async () => {
        saveDeviceAuth(fresh, env);
        throw new DesktopSignInRequiredError("invalid_grant");
      },
    });
    expect(result?.token).toBe(fresh.accessToken);
    expect(desktopSignInRequired(env)).toBeUndefined();
    expect(fs.existsSync(deviceAuthStatePath(env))).toBe(false);
  });
});

describe("a stored sign-in that has no local id", () => {
  /** A signed-in desktop as an earlier version stored it. */
  function olderSession(): DeviceAuthRecord {
    const { signInId: _signInId, ...record } = fake.issueDeviceSession();
    saveDeviceAuth(record, env);
    return record;
  }

  it("two readers that waited for the lock give it one id between them", async () => {
    olderSession();
    // Both have read the record without an id by the time either can take the lock.
    const lock = writeLock(lockFor(process.pid));
    const readers = [getValidDesktopToken(env), getValidDesktopToken(env)];
    expect(loadDeviceAuth(env)?.signInId).toBeUndefined();
    fs.rmSync(lock);
    const [a, b] = await Promise.all(readers);
    const id = loadDeviceAuth(env)?.signInId;
    expect(id).toBeTruthy();
    expect([a?.signInId, b?.signInId]).toEqual([id, id]);
    expect(refreshes()).toBe(0);
  });

  it("two processes give it one id between them", async () => {
    const before = olderSession();
    const [a, b] = await Promise.all([startHolder().done, startHolder().done]);
    const id = loadDeviceAuth(env)?.signInId;
    expect(id).toBeTruthy();
    expect(a.out).toEqual({ ok: true, token: before.accessToken, signInId: id });
    expect(b.out).toEqual(a.out);
  }, 30_000);
});

describe("a renewal while the sign-in is removed or replaced", () => {
  /** A renewal whose answer from the token endpoint arrives when the test says. */
  function renewalInFlight(monotonic?: () => bigint) {
    let answer!: () => void;
    let sent!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const out = new Promise<void>((resolve) => (sent = resolve));
    const renewal = getValidDesktopToken(env, {
      monotonic,
      refresh: async () => {
        sent();
        await answered;
        return { accessToken: "atk_renewed", refreshToken: "rtk_renewed", expiresAt: Date.now() + 3_600_000 };
      },
    });
    return { renewal, out, answer };
  }

  function revoking() {
    const tokens: Array<string | null> = [];
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      tokens.push(new URLSearchParams(String(init?.body)).get("token"));
      return new Response("", { status: 200 });
    }) as typeof fetch;
    return { tokens, fetchFn };
  }

  it("a disconnect waits for a renewal in flight, revokes the pair it saved, and the sign-in stays removed", async () => {
    expiredSession();
    const { renewal, out, answer } = renewalInFlight();
    await out;
    const { tokens, fetchFn } = revoking();
    const revoke = revokeDeviceAuth(env, fetchFn);
    answer();
    expect((await renewal)?.token).toBe("atk_renewed");
    expect(await revoke).toMatchObject({ localCleared: true, remoteRevoked: true });
    expect(tokens).toEqual(["rtk_renewed"]);
    expect(loadDeviceAuth(env)).toBeUndefined();
    expect(fs.existsSync(tokenLockPath(env))).toBe(false);
  });

  it("a disconnect waits ten seconds for a renewal in flight, then removes the sign-in all the same, and the renewal does not write it back", async () => {
    const before = expiredSession();
    // One clock for the renewal's lock and for the disconnect, which finds it five seconds later at every look.
    let at = 0n;
    const { renewal, out, answer } = renewalInFlight(() => at);
    await out;
    const { tokens, fetchFn } = revoking();
    const looked: bigint[] = [];
    const waiting = () => {
      looked.push(at);
      at += 5_000n * MS;
      return looked.at(-1)!;
    };
    expect(await revokeDeviceAuth(env, fetchFn, { monotonic: waiting })).toMatchObject({ localCleared: true, remoteRevoked: true });
    // It waited its ten seconds and no longer: not until the lock was old enough to take over.
    expect(looked.map((ns) => Number(ns / MS))).toEqual([0, 5_000, REVOKE_LOCK_WAIT_MS]);
    expect(tokens).toEqual([before.refreshToken]);
    expect(loadDeviceAuth(env)).toBeUndefined();

    answer();
    await expect(renewal).rejects.toMatchObject({ code: "needs_sign_in" });
    expect(loadDeviceAuth(env)).toBeUndefined();
  });

  it("a renewal that starts while a disconnect is revoking waits for it, then makes no token call", async () => {
    const before = expiredSession();
    let answer!: (response: Response) => void;
    let sent!: () => void;
    const out = new Promise<void>((resolve) => (sent = resolve));
    const tokens: Array<string | null> = [];
    const revoke = revokeDeviceAuth(env, ((_url: unknown, init?: RequestInit) => {
      tokens.push(new URLSearchParams(String(init?.body)).get("token"));
      sent();
      return new Promise<Response>((resolve) => (answer = resolve));
    }) as typeof fetch);
    await out;
    let renewals = 0;
    const renewal = getValidDesktopToken(env, {
      refresh: async () => {
        renewals += 1;
        return { accessToken: "atk_renewed", refreshToken: "rtk_renewed", expiresAt: Date.now() + 3_600_000 };
      },
    });
    answer(new Response("", { status: 200 }));
    expect(await revoke).toMatchObject({ localCleared: true, remoteRevoked: true });
    await expect(renewal).rejects.toMatchObject({ code: "needs_sign_in" });
    // No pair was made that the disconnect did not revoke.
    expect(renewals).toBe(0);
    expect(tokens).toEqual([before.refreshToken]);
    expect(loadDeviceAuth(env)).toBeUndefined();
  });

  it("a new sign-in stored while a renewal is in flight waits for it, and the renewal does not put the old one back", async () => {
    const before = expiredSession();
    const { renewal, out, answer } = renewalInFlight();
    await out;
    const next = fake.issueDeviceSession();
    const stored = changeStoredSignIn(env, () => void saveDeviceAuth(next, env));
    // The renewal holds the lock: the new sign-in is not written beneath it.
    expect(loadDeviceAuth(env)?.signInId).toBe(before.signInId);
    answer();
    // The renewal ends as the old sign-in's, and what is stored in the end is the new one.
    expect(await renewal).toMatchObject({ token: "atk_renewed", signInId: before.signInId });
    await stored;
    expect(loadDeviceAuth(env)).toMatchObject({ accessToken: next.accessToken, refreshToken: next.refreshToken, signInId: next.signInId });
    expect(fs.existsSync(tokenLockPath(env))).toBe(false);
  });

  it("a sign-in removed without a disconnect while a renewal is in flight waits for it, and stays removed", async () => {
    expiredSession();
    const { renewal, out, answer } = renewalInFlight();
    await out;
    const removed = changeStoredSignIn(env, () => void clearDeviceAuth(env));
    expect(loadDeviceAuth(env)).toBeDefined();
    answer();
    expect((await renewal)?.token).toBe("atk_renewed");
    await removed;
    expect(loadDeviceAuth(env)).toBeUndefined();
    expect(fs.existsSync(tokenLockPath(env))).toBe(false);
  });

  it("a new sign-in is stored all the same when the lock cannot be had: the renewal drops its pair and gives that sign-in's token", async () => {
    expiredSession();
    const { renewal, out, answer } = renewalInFlight();
    await out;
    const next = fake.issueDeviceSession();
    await changeStoredSignIn(env, () => void saveDeviceAuth(next, env), { waitMs: 0 });
    expect(loadDeviceAuth(env)?.signInId).toBe(next.signInId);
    answer();
    expect(await renewal).toMatchObject({ token: next.accessToken, signInId: next.signInId });
    expect(loadDeviceAuth(env)).toMatchObject({ accessToken: next.accessToken, refreshToken: next.refreshToken, signInId: next.signInId });
  });
});

describe("refresh: never (hooks and short commands)", () => {
  it("returns a token that has not expired, even inside the refresh skew, and otherwise nothing, with no network call", async () => {
    const record = fake.issueDeviceSession();
    saveDeviceAuth({ ...record, expiresAt: Date.now() + 30_000 }, env);
    expect((await getValidDesktopToken(env, { refresh: "never" }))?.token).toBe(record.accessToken);
    saveDeviceAuth({ ...record, expiresAt: Date.now() - 1_000 }, env);
    expect(await getValidDesktopToken(env, { refresh: "never" })).toBeUndefined();
    const creds = await resolveDesktopCredentials(env, { refresh: "never" });
    expect(creds).toMatchObject({ source: "device_grant", problem: "unreachable" });
    expect(creds.problemDetail).toMatch(/^token-expired/);
    expect(fake.requests).toEqual([]);
    expect(fs.existsSync(tokenLockPath(env))).toBe(false);
  });
});

describe("hook recognition never refreshes", () => {
  afterEach(() => clearRuntimeConsentCache());

  it("an expired token reads could_not_check, with no lookup and no token call", async () => {
    const repo = makeRepo(path.join(tmp, "repo"));
    git(["remote", "add", "origin", "git@github.com:acme/demo.git"], repo);
    writeConsent((store) => {
      store.autoRecognize = true;
    }, { env });
    expiredSession();
    let lookups = 0;
    const fetchImpl = (async () => {
      lookups += 1;
      return Response.json({ status: "matched", spaceUid: "space:project:demo" });
    }) as typeof fetch;
    const decision = await resolveRuntimeConsent(repo, { env, fetchImpl, refresh: "never" });
    expect(decision).toMatchObject({ state: "off", reason: "could_not_check" });
    expect(lookups).toBe(0);
    expect(fake.requests).toEqual([]);
  });
});

describe("the shell daemon renews the sign-in ahead of expiry", () => {
  it("renews once the token expires within 10 minutes, and not before", async () => {
    const record = fake.issueDeviceSession();
    saveDeviceAuth({ ...record, expiresAt: Date.now() + TOKEN_REFRESH_AHEAD_MS + 60_000 }, env);
    const daemon = createShellDaemon({ env, socketPath: path.join(tmp, "shell.sock"), log: () => undefined });
    expect(await daemon.refreshTokenIfDue()).toBe(false);
    expect(refreshes()).toBe(0);

    // As after a resume: the wall clock passed the renewal point while asleep.
    saveDeviceAuth({ ...record, expiresAt: Date.now() + 5 * 60_000 }, env);
    expect(await daemon.refreshTokenIfDue()).toBe(true);
    expect(refreshes()).toBe(1);
    const renewed = loadDeviceAuth(env)!;
    expect(renewed.accessToken).not.toBe(record.accessToken);
    expect(renewed.expiresAt - Date.now()).toBeGreaterThan(TOKEN_REFRESH_AHEAD_MS);
    // A hook now finds a token, without refreshing.
    expect((await getValidDesktopToken(env, { refresh: "never" }))?.token).toBe(renewed.accessToken);
    expect(revoked()).toBe(0);
  }, 30_000);

  it("backs off after a failure, at most 2 minutes, and asks on every shell-service tick", async () => {
    let t = 1_000_000;
    let calls = 0;
    let fail = true;
    const lines: string[] = [];
    const daemon = createShellDaemon({
      env,
      socketPath: path.join(tmp, "shell.sock"),
      now: () => t,
      log: (line) => lines.push(line),
      refreshTokenAhead: async () => {
        calls += 1;
        if (fail) throw new Error("offline");
        return true;
      },
    });
    expect(await daemon.refreshTokenIfDue()).toBe(false);
    expect(lines.join("\n")).toMatch(/renew the sign-in ahead of expiry: offline/);
    t += 30_000;
    expect(await daemon.refreshTokenIfDue()).toBe(false);
    expect(calls).toBe(1);
    t += 2 * 60_000;
    fail = false;
    expect(await daemon.refreshTokenIfDue()).toBe(true);
    expect(calls).toBe(2);

    let asked = 0;
    const stop = startShellSync({ syncIfDue: async () => undefined, refreshTokenIfDue: async () => { asked += 1; return false; } }, 60_000);
    stop();
    expect(asked).toBe(1);
  });
});

describe("the desktop-agent's request wrapper", () => {
  it("never puts a hooks.json API key on the session's requests", async () => {
    fs.writeFileSync(path.join(store, "hooks.json"), JSON.stringify({ baseUrl: fake.baseUrl, apiKey: fake.apiKey }), { mode: 0o600 });
    const auth = createDesktopSessionAuth({ baseUrl: fake.baseUrl, env, log: () => {} });
    expect(await auth.check()).toMatchObject({ code: "needs_sign_in" });
    await expect(auth.credential()).rejects.toMatchObject({ code: "needs_sign_in" });
  });

  it("substitutes the browser sign-in for the same server, compared after normalising the URL", async () => {
    const record = fake.issueDeviceSession();
    saveDeviceAuth(record, env);
    const auth = createDesktopSessionAuth({ baseUrl: `${fake.baseUrl}/`, env, log: () => {} });
    expect((await auth.credential()).token).toBe(record.accessToken);
    const other = createDesktopSessionAuth({ baseUrl: "http://127.0.0.2:9", env, log: () => {} });
    await expect(other.credential()).rejects.toMatchObject({ code: "connection_changed" });
  });
});

describe("desktop dialogs", () => {
  const io = () => ({ env }) as unknown as DesktopIo;

  it("a rotated token is not a connection change; another grant, account, org or server is", () => {
    const record = fake.issueDeviceSession();
    saveDeviceAuth(record, env);
    const expected = connectionFrom(resolveDesktopCredentialsSync(env));
    expect(expected).toMatchObject({ source: "device_grant", grantId: record.grantId, accountId: record.accountId });

    saveDeviceAuth({ ...record, accessToken: "atk_rotated", refreshToken: "rtk_rotated" }, env);
    expect(() => checkConnection(io(), expected)).not.toThrow();
    for (const change of [{ grantId: "grant_other" }, { accountId: "acct_other" }, { orgId: "org_other" }, { baseUrl: "http://127.0.0.2:9" }]) {
      saveDeviceAuth({ ...record, ...change }, env);
      expect(() => checkConnection(io(), expected)).toThrow(/Connection settings changed/);
    }
  });

  it("only another server, org or account counts as a move for the enabled checkouts", () => {
    const base = { baseUrl: fake.baseUrl, agentId: "a", orgId: "o", source: "device_grant" as const, accountId: "acct", apiKey: "atk_1" };
    expect(connectionMoved(base, { ...base, apiKey: "atk_2" })).toBe(false);
    expect(connectionMoved(base, { ...base, accountId: "acct_2" })).toBe(true);
    expect(connectionMoved(base, { ...base, orgId: "o2" })).toBe(true);
    expect(connectionMoved(base, { ...base, baseUrl: "http://127.0.0.2:9" })).toBe(true);
    const key = { baseUrl: fake.baseUrl, agentId: "a", source: "api_key" as const, apiKey: "mg_live_a" };
    expect(connectionMoved(key, { ...key, apiKey: "mg_live_b" })).toBe(true);
  });

  it("a dialog open past the token's expiry keeps working: each request reads the current token", async () => {
    const record = fake.issueDeviceSession();
    saveDeviceAuth(record, env);
    const live = withLiveToken(connectionFrom(resolveDesktopCredentialsSync(env)), env);
    const captured = graphClient(connectionFrom(resolveDesktopCredentialsSync(env)), env);
    const client = graphClient(live, env);
    await client.getNode("space:org");

    // An hour passes: the token the dialog started with has expired.
    fake.advanceClock(2 * 3_600_000);
    saveDeviceAuth({ ...loadDeviceAuth(env)!, expiresAt: Date.now() - 1_000 }, env);
    await expect(captured.getNode("space:org")).rejects.toThrow();
    fake.clearRequests();
    await client.getNode("space:org");
    expect(fake.requests.map((r) => [decodeURIComponent(r.path), r.status])).toEqual([
      ["/oauth/token", 200],
      ["/node/space:org", 200],
    ]);
    expect(fake.requests[1].credential).toBe("device");
  });
});

describe("the forget scope", () => {
  async function requestedScopes(supported: string[] | undefined): Promise<string[]> {
    const opened: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return supported ? Response.json({ scopes_supported: supported }) : new Response("", { status: 404 });
      }
      return Response.json({ status: "denied" });
    }) as typeof fetch;
    await browserDeviceSignIn({
      dashboard: fake.baseUrl,
      apiBaseUrl: fake.baseUrl,
      env,
      fetchFn,
      deviceId: "test-device",
      openUrl: (url) => opened.push(url),
      pollIntervalMs: 1,
      timeoutMs: 2_000,
    }).catch(() => undefined);
    return (new URL(opened[0]).searchParams.get("scope") ?? "").split(" ");
  }

  it("is requested only when the authorization server's metadata advertises it", async () => {
    expect(await requestedScopes(["graph:read", "graph:write", "graph:evolve", FORGET_SCOPE, "board:read"])).toEqual([...DEFAULT_DEVICE_SCOPES, FORGET_SCOPE]);
    expect(await requestedScopes(["graph:read", "graph:write", "graph:evolve", "board:read"])).toEqual([...DEFAULT_DEVICE_SCOPES]);
    expect(await requestedScopes(undefined)).toEqual([...DEFAULT_DEVICE_SCOPES]);
  });

  it("an unreadable metadata document means not advertised", async () => {
    const failing = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    expect(await advertisedScopes(fake.baseUrl, env, failing)).toBeUndefined();
  });
});
