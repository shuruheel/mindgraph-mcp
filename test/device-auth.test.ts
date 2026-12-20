import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DesktopCredentialError,
  DesktopSignInRequiredError,
  SIGN_IN_AGAIN_TEXT,
  clearDeviceAuth,
  desktopConnectionStatus,
  desktopSignIn,
  desktopSignInKey,
  desktopSignInRequired,
  deviceAuthPath,
  deviceAuthStatePath,
  getValidDesktopToken,
  loadDeviceAuth,
  revokeDeviceAuth,
  saveDeviceAuth,
  type DeviceAuthRecord,
} from "../src/device-auth.js";
import { mindgraphRuntimeDir } from "../src/hook-env.js";
import { classifyShellError } from "../src/shell-daemon.js";
import { tempDir } from "./fixtures/consent.js";

let tmp: string;
let env: NodeJS.ProcessEnv;

function makeRecord(overrides: Partial<DeviceAuthRecord> = {}): DeviceAuthRecord {
  return {
    v: 1,
    baseUrl: "http://127.0.0.1:18900",
    dashboardUrl: "http://127.0.0.1:18901",
    orgId: "org_demo",
    accountId: "usr_123",
    grantId: "grant_abc",
    clientId: "mindgraph-omarchy",
    accessToken: "atk_initial",
    refreshToken: "rtk_initial",
    expiresAt: Date.now() + 3_600_000,
    scopes: ["graph:read", "graph:write", "board:read"],
    tokenEndpoint: "http://127.0.0.1:18900/oauth/token",
    revocationEndpoint: "http://127.0.0.1:18900/oauth/revoke",
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  tmp = tempDir("mg-device-auth-");
  const store = path.join(tmp, "store");
  fs.mkdirSync(store, { mode: 0o700 });
  env = { MINDGRAPH_HOME: store, MINDGRAPH_EVAL: "1" };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("Multi-process device auth store", () => {
  it("writes device-auth.json with 0600 permissions and reports connected status", () => {
    expect(desktopConnectionStatus(env)).toEqual({ connected: false, authMode: "none" });
    const record = makeRecord();
    saveDeviceAuth(record, env);

    const stat = fs.statSync(deviceAuthPath(env));
    expect(stat.mode & 0o777).toBe(0o600);
    expect(loadDeviceAuth(env)).toMatchObject({
      accessToken: "atk_initial",
      orgId: "org_demo",
      accountId: "usr_123",
    });
    expect(desktopConnectionStatus(env)).toMatchObject({
      connected: true,
      authMode: "device_grant",
      orgId: "org_demo",
      accountId: "usr_123",
    });
  });

  it("serializes concurrent token refresh so five callers trigger exactly one rotation", async () => {
    const expired = makeRecord({ expiresAt: Date.now() - 1_000 });
    saveDeviceAuth(expired, env);

    let refreshCalls = 0;
    const refresh = async (current: DeviceAuthRecord) => {
      refreshCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {
        accessToken: `atk_rotated_${refreshCalls}`,
        refreshToken: `rtk_rotated_${refreshCalls}`,
        expiresAt: Date.now() + 3_600_000,
        scopes: current.scopes,
      };
    };

    const results = await Promise.all(
      Array.from({ length: 5 }, () => getValidDesktopToken(env, { refresh })),
    );

    expect(refreshCalls).toBe(1);
    for (const res of results) {
      expect(res?.token).toBe("atk_rotated_1");
      expect(res?.authMode).toBe("device_grant");
    }
    expect(loadDeviceAuth(env)?.refreshToken).toBe("rtk_rotated_1");
  });

  it("recovers from a stale lock file left behind by a crashed process", async () => {
    saveDeviceAuth(makeRecord({ expiresAt: Date.now() - 1_000 }), env);
    const runtimeDir = mindgraphRuntimeDir(env);
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const lockFile = path.join(runtimeDir, "token.lock");
    fs.writeFileSync(lockFile, "999999:crashed\n", { mode: 0o600 });
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(lockFile, oldTime, oldTime);

    const token = await getValidDesktopToken(env, {
      staleLockMs: 5_000,
      refresh: async () => ({
        accessToken: "atk_recovered",
        refreshToken: "rtk_recovered",
        expiresAt: Date.now() + 3_600_000,
      }),
    });

    expect(token?.token).toBe("atk_recovered");
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it("falls back seamlessly to legacy hooks.json apiKey when device-auth.json is absent", async () => {
    fs.writeFileSync(
      path.join(env.MINDGRAPH_HOME!, "hooks.json"),
      JSON.stringify({ baseUrl: "http://127.0.0.1:18900", apiKey: "mg_legacy_key", orgId: "org_legacy" }),
      { mode: 0o600 },
    );
    expect(desktopConnectionStatus(env)).toMatchObject({
      connected: true,
      authMode: "api_key",
      orgId: "org_legacy",
    });
    const res = await getValidDesktopToken(env);
    expect(res).toEqual({
      token: "mg_legacy_key",
      authMode: "api_key",
      baseUrl: "http://127.0.0.1:18900",
      orgId: "org_legacy",
    });
  });

  it("tells browser sign-ins apart by server, organization, account and local id, and API keys by a hash that is not the key", async () => {
    const browser = { authMode: "device_grant" as const, baseUrl: "http://127.0.0.1:18900", orgId: "org_demo", accountId: "usr_123", signInId: "sign-in-one" };
    const key = desktopSignInKey(browser);
    // The same server however its URL is written. Neither the grant nor the
    // token, which is renewed every hour, is part of it.
    expect(desktopSignInKey({ ...browser, baseUrl: "HTTP://127.0.0.1:18900/", credential: "atk_initial" })).toBe(key);
    const renewed = { ...browser, grantId: "grant_def", credential: "atk_next" };
    expect(desktopSignInKey(renewed)).toBe(key);
    for (const other of [
      { baseUrl: "http://127.0.0.1:18901" },
      { orgId: "org_other" },
      { accountId: "usr_456" },
      { signInId: "sign-in-two" },
      { authMode: "api_key" as const },
    ]) {
      expect(desktopSignInKey({ ...browser, ...other }), JSON.stringify(other)).not.toBe(key);
    }
    // Two sign-ins that name no organization, account or grant are still two.
    const bare = { authMode: "device_grant" as const, baseUrl: browser.baseUrl };
    expect(desktopSignInKey({ ...bare, signInId: "sign-in-one" })).not.toBe(desktopSignInKey({ ...bare, signInId: "sign-in-two" }));

    const apiKey = { authMode: "api_key" as const, baseUrl: "http://127.0.0.1:18900", orgId: "org_demo" };
    const first = desktopSignInKey({ ...apiKey, credential: "mg_legacy_key" });
    expect(first).not.toBe(desktopSignInKey({ ...apiKey, credential: "mg_other_key" }));
    expect(first).not.toContain("mg_legacy_key");

    // The stored sign-in and the token a call goes out with give the same key.
    expect(desktopSignIn(env)).toEqual({ status: { connected: false, authMode: "none" }, key: undefined });
    fs.writeFileSync(path.join(env.MINDGRAPH_HOME!, "hooks.json"), JSON.stringify({ ...apiKey, apiKey: "mg_legacy_key" }), { mode: 0o600 });
    const withKey = await getValidDesktopToken(env);
    expect(desktopSignIn(env).key).toBe(first);
    expect(desktopSignInKey({ ...withKey!, credential: withKey!.token })).toBe(first);
    expect(JSON.stringify(desktopConnectionStatus(env))).not.toContain("mg_legacy_key");

    saveDeviceAuth(makeRecord({ signInId: "sign-in-one" }), env);
    const withId = await getValidDesktopToken(env);
    expect(desktopSignIn(env)).toEqual({ status: desktopConnectionStatus(env), key });
    expect(desktopSignInKey({ ...withId!, credential: withId!.token })).toBe(key);
    // The local id is in the key and not in the status, which is printed.
    expect(JSON.stringify(desktopConnectionStatus(env))).not.toContain("sign-in-one");
  });

  it("gives a record written without a local id one, once, and a renewal keeps it", async () => {
    saveDeviceAuth(makeRecord(), env);
    // Neither reading the status nor a read that may not refresh writes anything.
    desktopSignIn(env);
    expect((await getValidDesktopToken(env, { refresh: "never" }))?.signInId).toBeUndefined();
    expect(loadDeviceAuth(env)?.signInId).toBeUndefined();

    const first = await getValidDesktopToken(env);
    const id = loadDeviceAuth(env)?.signInId;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first).toMatchObject({ token: "atk_initial", signInId: id });
    const written = fs.statSync(deviceAuthPath(env));
    expect((await getValidDesktopToken(env))?.signInId).toBe(id);
    expect(fs.statSync(deviceAuthPath(env))).toMatchObject({ ino: written.ino, mtimeMs: written.mtimeMs });

    saveDeviceAuth({ ...loadDeviceAuth(env)!, expiresAt: Date.now() - 1_000 }, env);
    const renewed = await getValidDesktopToken(env, {
      refresh: async () => ({ accessToken: "atk_next", refreshToken: "rtk_next", expiresAt: Date.now() + 3_600_000 }),
    });
    expect(renewed).toMatchObject({ token: "atk_next", signInId: id });
    expect(loadDeviceAuth(env)).toMatchObject({ accessToken: "atk_next", refreshToken: "rtk_next", signInId: id });
  });

  it("gives an expired record without a local id one before it renews it, and keeps a recorded refusal", async () => {
    saveDeviceAuth(makeRecord({ expiresAt: Date.now() - 1_000 }), env);
    const renewed = await getValidDesktopToken(env, {
      refresh: async (current) => {
        expect(current.signInId).toBeTruthy();
        return { accessToken: "atk_next", expiresAt: Date.now() + 3_600_000 };
      },
    });
    expect(renewed?.signInId).toBe(loadDeviceAuth(env)?.signInId);

    // A refusal recorded against the file, as an earlier version leaves it,
    // still holds once writing the id has changed the file.
    saveDeviceAuth(makeRecord(), env);
    const { mtimeMs, size, ino } = fs.statSync(deviceAuthPath(env));
    const refusal = { at: new Date().toISOString(), reason: "invalid_grant", file: { mtimeMs, size, ino } };
    fs.writeFileSync(deviceAuthStatePath(env), JSON.stringify({ needsSignIn: refusal }), { mode: 0o600 });
    expect(desktopSignInRequired(env)).toMatchObject({ reason: "invalid_grant" });
    expect((await getValidDesktopToken(env))?.signInId).toBeTruthy();
    expect(desktopSignInRequired(env)).toMatchObject({ reason: "invalid_grant", at: Date.parse(refusal.at) });
  });

  it.skipIf(process.getuid?.() === 0)("still gives the token of a record without a local id in a store that cannot be written", async () => {
    saveDeviceAuth(makeRecord(), env);
    fs.chmodSync(env.MINDGRAPH_HOME!, 0o500);
    try {
      expect(await getValidDesktopToken(env)).toMatchObject({ token: "atk_initial", signInId: undefined });
    } finally {
      fs.chmodSync(env.MINDGRAPH_HOME!, 0o700);
    }
    expect(loadDeviceAuth(env)?.signInId).toBeUndefined();
  });

  it("revokes remotely via RFC 7009 and clears locally, or clears locally when offline", async () => {
    saveDeviceAuth(makeRecord(), env);
    const seenBodies: string[] = [];
    const okRevoke = await revokeDeviceAuth(env, async (_url, init) => {
      seenBodies.push(String(init?.body));
      return new Response("", { status: 200 });
    });
    expect(okRevoke).toEqual({
      localCleared: true,
      remoteRevoked: true,
      pendingRemoteRevocation: false,
    });
    expect(seenBodies[0]).toContain("token=rtk_initial");
    expect(loadDeviceAuth(env)).toBeUndefined();

    // Offline failure still clears local token immediately.
    saveDeviceAuth(makeRecord(), env);
    const offlineRevoke = await revokeDeviceAuth(env, async () => {
      throw new Error("network offline");
    });
    expect(offlineRevoke.localCleared).toBe(true);
    expect(offlineRevoke.remoteRevoked).toBe(false);
    expect(offlineRevoke.pendingRemoteRevocation).toBe(true);
    expect(loadDeviceAuth(env)).toBeUndefined();
    expect(clearDeviceAuth(env)).toBe(false);
  });

  it("latches needs-sign-in after invalid_grant: no further token call until device-auth.json changes", async () => {
    saveDeviceAuth(makeRecord({ expiresAt: Date.now() - 1_000 }), env);
    let tokenCalls = 0;
    const fetchFn = (async () => {
      tokenCalls += 1;
      return new Response(JSON.stringify({ error: "invalid_grant", error_description: "the refresh token was revoked" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    // Five concurrent callers: one token call, five refusals that name the remedy.
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => getValidDesktopToken(env, { fetchFn })));
    expect(tokenCalls).toBe(1);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      const error = (result as PromiseRejectedResult).reason as DesktopSignInRequiredError;
      expect(error).toBeInstanceOf(DesktopSignInRequiredError);
      expect(error.code).toBe("needs_sign_in");
      expect(error.message).toContain(SIGN_IN_AGAIN_TEXT);
    }
    expect(results.map((r) => ((r as PromiseRejectedResult).reason as Error).message)[0]).toContain("HTTP 400 invalid_grant");
    expect(desktopSignInRequired(env)).toMatchObject({ reason: "invalid_grant" });

    // Later calls make no network call at all.
    await expect(getValidDesktopToken(env, { fetchFn })).rejects.toBeInstanceOf(DesktopSignInRequiredError);
    expect(tokenCalls).toBe(1);

    // A new sign-in rewrites the file, which clears the latch.
    saveDeviceAuth(makeRecord({ accessToken: "atk_new_sign_in", expiresAt: Date.now() + 3_600_000 }), env);
    expect(desktopSignInRequired(env)).toBeUndefined();
    expect((await getValidDesktopToken(env, { fetchFn }))?.token).toBe("atk_new_sign_in");

    // Removing the file (a disconnect) clears it too.
    saveDeviceAuth(makeRecord({ expiresAt: Date.now() - 1_000 }), env);
    await expect(getValidDesktopToken(env, { fetchFn })).rejects.toBeInstanceOf(DesktopSignInRequiredError);
    expect(tokenCalls).toBe(2);
    clearDeviceAuth(env);
    expect(desktopSignInRequired(env)).toBeUndefined();
  });

  it("latches a session with no refresh token, but not a transient refresh failure", async () => {
    saveDeviceAuth(makeRecord({ expiresAt: Date.now() - 1_000, refreshToken: undefined }), env);
    await expect(getValidDesktopToken(env)).rejects.toBeInstanceOf(DesktopSignInRequiredError);
    expect(desktopSignInRequired(env)).toMatchObject({ reason: "no_refresh_token" });

    saveDeviceAuth(makeRecord({ expiresAt: Date.now() - 1_000 }), env);
    let calls = 0;
    const flaky = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503 });
    }) as typeof fetch;
    await expect(getValidDesktopToken(env, { fetchFn: flaky })).rejects.toThrow("HTTP 503");
    await expect(getValidDesktopToken(env, { fetchFn: flaky })).rejects.toThrow("HTTP 503");
    expect(calls).toBe(2);
    expect(desktopSignInRequired(env)).toBeUndefined();
  });

  it("the latched refusal is a needs_sign_in credential error; an unreachable one reads as offline to the daemon", async () => {
    saveDeviceAuth(makeRecord({ expiresAt: Date.now() - 1_000 }), env);
    let calls = 0;
    const refused = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 });
    }) as typeof fetch;
    const error = await getValidDesktopToken(env, { fetchFn: refused }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DesktopSignInRequiredError);
    expect(error).toBeInstanceOf(DesktopCredentialError);
    expect(error).toMatchObject({ code: "needs_sign_in", retriable: false, reason: "invalid_client" });
    await expect(getValidDesktopToken(env, { fetchFn: refused })).rejects.toBeInstanceOf(DesktopSignInRequiredError);
    expect(calls).toBe(1);
    expect(classifyShellError(error)).toBe("needs_sign_in");

    saveDeviceAuth(makeRecord({ expiresAt: Date.now() - 1_000 }), env);
    const offline = await getValidDesktopToken(env, {
      fetchFn: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    }).catch((e: unknown) => e);
    expect(offline).toMatchObject({ code: "unreachable", retriable: true });
    expect(classifyShellError(offline)).toBe("network");
    expect(desktopSignInRequired(env)).toBeUndefined();
  });
});
