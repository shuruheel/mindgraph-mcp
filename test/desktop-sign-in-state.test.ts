// What the desktop does with a sign-in it cannot use: the refresh failure's
// class (sign in again, or try again later), the typed result the menus and
// hooks get instead of a throw, the desktop-agent's per-request credential,
// and the recovery that welcome and setup offer.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { resolveDesktopCredentials } from "../src/desktop-credentials.js";
import { createDesktopSessionAuth } from "../src/desktop-session-auth.js";
import { runDesktop } from "../src/desktop.js";
import type { DesktopIo } from "../src/desktop-setup.js";
import {
  clearDeviceAuth,
  DesktopCredentialError,
  desktopCredentialProblem,
  getValidDesktopToken,
  loadDeviceAuth,
  saveDeviceAuth,
  tokenLockPath,
  type DeviceAuthRecord,
} from "../src/device-auth.js";
import { RESOURCES } from "../src/resources.js";
import { buildMindGraphServer } from "../src/server.js";
import { formatBarStatus } from "../src/shell-widgets.js";
import {
  CONNECTION_CHANGED_TEXT,
  NEEDS_SIGN_IN_TEXT,
  signInRefusal,
  UNREACHABLE_TEXT,
} from "../src/sign-in-refusal.js";
import { toolsForProfile } from "../src/tools.js";
import { CloudRulesFake } from "./support/cloud-rules-fake.js";

const fakes: CloudRulesFake[] = [];
const restore: Array<() => void> = [];

async function startFake(): Promise<CloudRulesFake> {
  const fake = await CloudRulesFake.start();
  fakes.push(fake);
  return fake;
}

/** A fake that has stopped: its port refuses connections. */
async function deadFake(): Promise<CloudRulesFake> {
  const fake = await CloudRulesFake.start();
  await fake.close();
  return fake;
}

function expired(record: DeviceAuthRecord): DeviceAuthRecord {
  return { ...record, expiresAt: Date.now() - 1_000 };
}

async function failure(work: Promise<unknown>): Promise<DesktopCredentialError> {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DesktopCredentialError);
  return error as DesktopCredentialError;
}

function storeDir(): string {
  return process.env.MINDGRAPH_HOME!;
}

beforeEach(() => {
  clearDeviceAuth();
  fs.rmSync(path.join(storeDir(), "hooks.json"), { force: true });
});

afterEach(async () => {
  for (const step of restore.splice(0).reverse()) step();
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
  clearDeviceAuth();
  fs.rmSync(tokenLockPath(), { force: true });
});

describe("a refresh failure says whether only a new sign-in helps", () => {
  it("a refused refresh token (invalid_grant) needs a new sign-in", async () => {
    const fake = await startFake();
    saveDeviceAuth(expired(fake.issueDeviceSession()));
    fake.revokeRefreshFamilies();
    const error = await failure(getValidDesktopToken());
    expect(error).toMatchObject({ code: "needs_sign_in", retriable: false });
    expect(error.message).toMatch(/HTTP 400 invalid_grant/);
    expect(desktopCredentialProblem(error)).toBe("needs_sign_in");
  });

  it("an inactive grant, or a record with no refresh token, needs a new sign-in", async () => {
    const fake = await startFake();
    saveDeviceAuth(expired(fake.issueDeviceSession()));
    fake.deactivateGrant();
    expect((await failure(getValidDesktopToken())).code).toBe("needs_sign_in");

    const { refreshToken: _dropped, ...noRefresh } = expired(fake.issueDeviceSession());
    saveDeviceAuth(noRefresh);
    expect((await failure(getValidDesktopToken())).code).toBe("needs_sign_in");
  });

  it("no connection, a 5xx, a 429 or a garbled answer is unreachable: the record is kept for a retry", async () => {
    const dead = await deadFake();
    const record = expired({ ...dead.issueDeviceSession(), tokenEndpoint: dead.tokenEndpoint });
    saveDeviceAuth(record);
    const offline = await failure(getValidDesktopToken());
    expect(offline).toMatchObject({ code: "unreachable", retriable: true });
    expect(offline.message).toMatch(/^Device token refresh could not reach MindGraph \(/);

    for (const answer of [
      () => new Response("upstream down", { status: 503 }),
      () => new Response(JSON.stringify({ error: "slow_down" }), { status: 429 }),
      () => new Response("<html>", { status: 200 }),
      () => new Response(JSON.stringify({ token_type: "Bearer" }), { status: 200 }),
    ]) {
      const fetchFn = (async () => answer()) as unknown as typeof fetch;
      expect((await failure(getValidDesktopToken(process.env, { fetchFn }))).code).toBe("unreachable");
    }
    expect(loadDeviceAuth()?.refreshToken).toBe(record.refreshToken);
  });

  it("another process still holding the refresh lock is unreachable, not a sign-in problem", async () => {
    const fake = await startFake();
    saveDeviceAuth(expired(fake.issueDeviceSession()));
    fs.mkdirSync(path.dirname(tokenLockPath()), { recursive: true });
    fs.writeFileSync(tokenLockPath(), "another process\n");
    const error = await failure(getValidDesktopToken(process.env, { lockWaitMs: 50 }));
    expect(error).toMatchObject({ code: "unreachable", message: "Timed out waiting for MindGraph token refresh lock." });
    expect(fake.requests).toEqual([]);
  });
});

describe("resolveDesktopCredentials reports a refresh failure instead of throwing", () => {
  it("returns the stored record with the problem, so callers can offer a new sign-in", async () => {
    const fake = await startFake();
    const record = expired(fake.issueDeviceSession());
    saveDeviceAuth(record);
    fake.revokeRefreshFamilies();
    expect(await resolveDesktopCredentials()).toMatchObject({
      source: "device_grant",
      baseUrl: fake.baseUrl,
      apiKey: record.accessToken,
      orgId: record.orgId,
      problem: "needs_sign_in",
      problemDetail: expect.stringContaining("HTTP 400 invalid_grant"),
    });

    const dead = await deadFake();
    saveDeviceAuth(expired({ ...dead.issueDeviceSession(), tokenEndpoint: dead.tokenEndpoint }));
    expect((await resolveDesktopCredentials()).problem).toBe("unreachable");
  });

  it("a usable sign-in has no problem, and an error that is not a credential problem still throws", async () => {
    const fake = await startFake();
    saveDeviceAuth(fake.issueDeviceSession());
    const usable = await resolveDesktopCredentials();
    expect(usable.source).toBe("device_grant");
    expect(usable.problem).toBeUndefined();

    saveDeviceAuth(expired(fake.issueDeviceSession()));
    await expect(
      resolveDesktopCredentials(process.env, {
        refresh: async () => {
          throw new Error("a refresher bug");
        },
      }),
    ).rejects.toThrow("a refresher bug");
  });
});

describe("the desktop-agent's per-request sign-in", () => {
  /** Replace the global fetch with a recorder that answers 200, for the
   * duration of the test; returns what reached it. */
  function recordFetch(): Array<{ url: string; headers: Headers }> {
    const original = globalThis.fetch;
    restore.push(() => {
      globalThis.fetch = original;
    });
    const sent: Array<{ url: string; headers: Headers }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    return sent;
  }

  it("signed out: every check answers the sign-in text, and nothing is sent to the server", async () => {
    const lines: string[] = [];
    const auth = createDesktopSessionAuth({ baseUrl: "http://127.0.0.1:9/", log: (line) => lines.push(line) });
    expect(await auth.check()).toEqual({ error: NEEDS_SIGN_IN_TEXT, code: "needs_sign_in", retriable: false });
    expect(await auth.check()).toEqual(signInRefusal("needs_sign_in"));
    // Logged once per change, not per call.
    expect(lines).toEqual(["[mindgraph-mcp] MindGraph sign-in is not usable (needs_sign_in): MindGraph is signed out on this desktop."]);

    const sent = recordFetch();
    auth.install();
    await expect(fetch("http://127.0.0.1:9/reality/entity", { method: "POST" })).rejects.toThrow(DesktopCredentialError);
    // Other hosts are not this wrapper's business.
    await fetch("http://127.0.0.1:99/elsewhere");
    expect(sent.map((s) => s.url)).toEqual(["http://127.0.0.1:99/elsewhere"]);
  });

  it("adds the current token and its org to every request for the session's server, even one with no header", async () => {
    const fake = await startFake();
    const record = fake.issueDeviceSession();
    saveDeviceAuth(record);
    const auth = createDesktopSessionAuth({ baseUrl: fake.baseUrl, log: () => {} });
    expect(await auth.check()).toBeUndefined();
    const sent = recordFetch();
    auth.install();
    await fetch(`${fake.baseUrl}/agent/governance`, { headers: { authorization: "Bearer ", "x-mindgraph-org": "stale-org" } });
    await fetch(`${fake.baseUrl}/nodes?node_type=Space`);
    // A server whose address merely starts with the session's is not it.
    await fetch(`${fake.baseUrl}0/nodes`);
    expect(sent.map((s) => [s.url, s.headers.get("authorization"), s.headers.get("x-mindgraph-org")])).toEqual([
      [`${fake.baseUrl}/agent/governance`, `Bearer ${record.accessToken}`, record.orgId],
      [`${fake.baseUrl}/nodes?node_type=Space`, `Bearer ${record.accessToken}`, record.orgId],
      [`${fake.baseUrl}0/nodes`, null, null],
    ]);
  });

  it("never sends a token for another server: the session asks to be restarted", async () => {
    const fake = await startFake();
    saveDeviceAuth(fake.issueDeviceSession());
    const auth = createDesktopSessionAuth({ baseUrl: "http://127.0.0.1:9", log: () => {} });
    expect(await auth.check()).toEqual({ error: CONNECTION_CHANGED_TEXT, code: "connection_changed", retriable: false });
    const sent = recordFetch();
    auth.install();
    await expect(fetch("http://127.0.0.1:9/agent/plan", { method: "POST" })).rejects.toThrow(/stored connection/);
    expect(sent).toEqual([]);
  });

  it("answers unreachable when a refresh does not finish within the budget, then recovers when it does", async () => {
    const fake = await startFake();
    saveDeviceAuth(expired(fake.issueDeviceSession()));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The token endpoint answers only once released.
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      await gate;
      return fetch(input, init);
    }) as typeof fetch;
    const lines: string[] = [];
    const auth = createDesktopSessionAuth({ baseUrl: fake.baseUrl, fetchFn, budgetMs: 50, log: (line) => lines.push(line) });
    const started = Date.now();
    expect(await auth.check()).toEqual({ error: UNREACHABLE_TEXT, code: "unreachable", retriable: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    release();
    // The refresh still running finishes in the background and is saved.
    for (let i = 0; i < 200 && loadDeviceAuth()!.expiresAt < Date.now(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await auth.check()).toBeUndefined();
    expect(fake.count((r) => r.path === "/oauth/token" && r.status === 200)).toBe(1);
    expect(lines).toEqual([
      "[mindgraph-mcp] MindGraph sign-in is not usable (unreachable): no usable sign-in within 0.05 s",
      "[mindgraph-mcp] MindGraph sign-in is usable again.",
    ]);
  });

  it("the server answers tools and resources with the refusal before consent, governance or the ontology", async () => {
    const asked: string[] = [];
    let state: "needs_sign_in" | "unreachable" | undefined = "needs_sign_in";
    const server = buildMindGraphServer({
      client: {
        listOntologyTools: async () => {
          asked.push("ontology");
          return { tools: [] };
        },
      } as never,
      serverVersion: "test",
      instructions: "",
      profile: "coding",
      agentId: "agent-1",
      governance: {
        baseUrl: "http://127.0.0.1:9",
        apiKey: "",
        agentId: "agent-1",
        credential: "device_grant",
        fetchImpl: (async () => {
          asked.push("governance");
          throw new Error("offline");
        }) as unknown as typeof fetch,
      },
      memory: { profile: "coding" },
      consent: () => {
        asked.push("consent");
        return { allowed: false, payload: { error: "off", code: "not_opted_in", retriable: false, state: "off", reason: "not_consented", directory: "/repo", command: "on" } };
      },
      signInCheck: async () => (state ? signInRefusal(state) : undefined),
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const mcp = new Client({ name: "sign-in-check", version: "0" });
    await mcp.connect(clientSide);
    restore.push(() => void mcp.close());

    const { tools } = await mcp.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(toolsForProfile("coding").map((tool) => tool.name));
    const call = await mcp.callTool({ name: "mindgraph_memory", arguments: { action: "status" } });
    expect(call.isError).toBe(true);
    expect(call.structuredContent).toEqual(signInRefusal("needs_sign_in"));
    await expect(mcp.readResource({ uri: RESOURCES[0].uri })).rejects.toThrow(/needs_sign_in/);
    state = "unreachable";
    const retry = await mcp.callTool({ name: "mindgraph_memory", arguments: { action: "status" } });
    expect(retry.structuredContent).toEqual({ error: UNREACHABLE_TEXT, code: "unreachable", retriable: true });
    expect(asked).toEqual([]);

    // With a usable sign-in the consent gate decides, as before.
    state = undefined;
    const off = await mcp.callTool({ name: "mindgraph_memory", arguments: { action: "status" } });
    expect(off.structuredContent).toMatchObject({ code: "not_opted_in" });
    expect(asked).toEqual(["consent"]);
  });
});

describe("welcome and setup turn a refresh failure into a new sign-in", () => {
  function terminal(answers: string[]): { io: DesktopIo; shown: string[] } {
    const shown: string[] = [];
    return {
      shown,
      io: {
        env: { PATH: process.env.PATH ?? "", MINDGRAPH_HOME: storeDir() },
        stdin: { isTTY: true },
        stdout: { isTTY: true },
        out: (line) => shown.push(line),
        ask: async () => answers.shift() ?? "",
      },
    };
  }

  it("welcome, Cloud unreachable: says so, offers signing in first and not the saved sign-in, and keeps it when closed", async () => {
    const dead = await deadFake();
    const record = expired({ ...dead.issueDeviceSession(), tokenEndpoint: dead.tokenEndpoint });
    saveDeviceAuth(record);
    const { io, shown } = terminal([""]);
    await runDesktop(["welcome"], io);
    expect(shown).toEqual([
      "MindGraph Cloud did not answer, so your saved sign-in could not be renewed. Choose 1 to sign in again, or close this and try later.",
      "1. Connect to MindGraph Cloud",
      "2. Connect to a custom server",
    ]);
    expect(loadDeviceAuth()).toEqual(record);
  });

  it("setup with a refused sign-in offers a new one instead of stopping with the refresh error", async () => {
    const fake = await startFake();
    saveDeviceAuth(expired(fake.issueDeviceSession()));
    fake.revokeRefreshFamilies();
    const { io, shown } = terminal([""]);
    await runDesktop(["setup"], io);
    expect(shown[0]).toBe("Your MindGraph sign-in has expired or was revoked. Choose 1 to sign in again.");
    expect(shown).toContain("1. Connect to MindGraph Cloud");
    expect(shown.join("\n")).not.toContain("Use saved MindGraph connection");
  });
});

it("the bar tells a signed-out desktop how to sign in again", () => {
  expect(formatBarStatus({ connected: false })).toMatchObject({
    tooltip: "Sign in again: open MindGraph in the app launcher.",
    class: "signed-out",
  });
});
