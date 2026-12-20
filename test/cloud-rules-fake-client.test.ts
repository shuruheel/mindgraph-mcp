import { MindGraph, MindGraphError } from "mindgraph";
import { afterEach, describe, expect, it } from "vitest";
import { browserDeviceSignIn } from "../src/browser-connect.js";
import type { OnDecision } from "../src/consent.js";
import { getValidDesktopToken, loadDeviceAuth, revokeDeviceAuth, saveDeviceAuth } from "../src/device-auth.js";
import { clearRepositorySpaceCache, RepositorySpaceUnavailable, withRepositorySpace } from "../src/repository-space.js";
import { CloudRulesFake, type CloudRulesFakeOptions } from "./support/cloud-rules-fake.js";

// The client's own sign-in, refresh, revocation and repository-Space code,
// run against the cloud-rules fake: the fake and the client agree on the
// wire, and the fake reproduces what production does to today's client.

const fakes: CloudRulesFake[] = [];

async function startFake(options: CloudRulesFakeOptions = {}): Promise<CloudRulesFake> {
  const fake = await CloudRulesFake.start(options);
  fakes.push(fake);
  return fake;
}

afterEach(async () => {
  clearRepositorySpaceCache();
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
});

function consentFor(space: string): OnDecision {
  return {
    state: "on",
    reason: "consented",
    directory: "/nonexistent/sample-repo",
    root: "/nonexistent/sample-repo",
    kind: "repo",
    space_uid: space,
    repositories: [],
    storeAcknowledged: true,
  };
}

describe("the desktop client against the cloud-rules fake", () => {
  it("completes browserDeviceSignIn and calls an allowed route with the result", async () => {
    const fake = await startFake();
    const record = await browserDeviceSignIn({
      dashboard: fake.baseUrl,
      env: {},
      deviceId: "test-device-1",
      deviceLabel: "test machine",
      openUrl: (url) => {
        void fetch(url);
      },
      pollIntervalMs: 5,
      timeoutMs: 5_000,
    });
    expect(record).toMatchObject({
      baseUrl: fake.baseUrl,
      orgId: fake.account.org,
      accountId: fake.account.sub,
      clientId: "mindgraph-omarchy",
      scopes: ["graph:read", "graph:write", "board:read"],
      tokenEndpoint: fake.tokenEndpoint,
    });
    expect(CloudRulesFake.claimsOf(record.accessToken)).toMatchObject({ token_use: "api", grant_id: record.grantId });
    const widgets = await fetch(`${fake.baseUrl}/v1/work-dashboard/widgets`, {
      headers: { authorization: `Bearer ${record.accessToken}`, "x-mindgraph-org": record.orgId! },
    });
    expect(widgets.status).toBe(200);
    expect(fake.requests.filter((r) => r.path === "/oauth/token").map((r) => r.action)).toEqual(["authorization_code"]);
  });

  it("gives every browser sign-in its own local id, also one of the same account on the same grant", async () => {
    const fake = await startFake();
    const signIn = () =>
      browserDeviceSignIn({
        dashboard: fake.baseUrl,
        env: {},
        deviceId: "test-device-1",
        deviceLabel: "test machine",
        openUrl: (url) => {
          void fetch(url);
        },
        pollIntervalMs: 5,
        timeoutMs: 5_000,
      });
    const first = await signIn();
    const second = await signIn();
    expect(second).toMatchObject({ baseUrl: first.baseUrl, orgId: first.orgId, accountId: first.accountId, grantId: first.grantId });
    expect(first.signInId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.signInId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.signInId).not.toBe(first.signInId);
  });

  it("refreshes an expiring record through getValidDesktopToken with one token call", async () => {
    const fake = await startFake();
    const record = fake.issueDeviceSession();
    saveDeviceAuth({ ...record, expiresAt: Date.now() - 1_000 });
    const valid = await getValidDesktopToken(process.env);
    expect(valid?.authMode).toBe("device_grant");
    expect(valid?.token).not.toBe(record.accessToken);
    expect(loadDeviceAuth()?.refreshToken).not.toBe(record.refreshToken);
    expect(fake.count((r) => r.path === "/oauth/token" && r.action === "refresh_token" && r.status === 200)).toBe(1);
    // The rotated-out refresh token is still inside its grace: the same pair comes back.
    const again = await fetch(fake.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: "mindgraph-omarchy", refresh_token: record.refreshToken! }),
    });
    expect(((await again.json()) as { access_token: string }).access_token).toBe(valid?.token);
  });

  it("surfaces a forced invalid_grant as a refresh failure", async () => {
    const fake = await startFake();
    const record = fake.issueDeviceSession();
    saveDeviceAuth({ ...record, expiresAt: Date.now() - 1_000 });
    fake.revokeRefreshFamilies();
    await expect(getValidDesktopToken(process.env)).rejects.toThrow(/HTTP 400/);
    expect(fake.requests.filter((r) => r.path === "/oauth/token").map((r) => r.code)).toEqual(["invalid_grant"]);
  });

  it("revokes the refresh family on disconnect", async () => {
    const fake = await startFake();
    const record = fake.issueDeviceSession();
    saveDeviceAuth(record);
    const result = await revokeDeviceAuth(process.env);
    expect(result).toMatchObject({ localCleared: true, remoteRevoked: true });
    const refresh = await fetch(fake.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: "mindgraph-omarchy", refresh_token: record.refreshToken! }),
    });
    expect(await refresh.json()).toMatchObject({ error: "invalid_grant", error_description: "the refresh token was revoked" });
  });

  it("member-with-roles: a repository write gets 404, one refused ensure_space, and an honest refusal", async () => {
    const fake = await startFake();
    const record = fake.issueDeviceSession();
    const client = new MindGraph({ baseUrl: fake.baseUrl, apiKey: record.accessToken, orgId: record.orgId, maxRetries: 0 });
    const space = "space:project:sample-repo-0123456789ab";
    const error = await withRepositorySpace(client, { consent: consentFor(space) }, (scoped) =>
      scoped.capture({ action: "observation", label: "x", description: "y" } as never),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RepositorySpaceUnavailable);
    expect(error).toMatchObject({ spaceUid: space, refusal: "unscoped_principal_required" });
    expect(fake.requests.map((r) => [r.path, r.action, r.status, r.code])).toEqual([
      ["/reality/capture", "observation", 404, "scope_not_found"],
      ["/memory/config", "ensure_space", 403, "unscoped_principal_required"],
    ]);
    expect(fake.hasSpace(space)).toBe(false);
  });

  it("space-creator: the write lands in the repository Space after one ensure_space", async () => {
    const fake = await startFake({ profile: "space-creator" });
    const record = fake.issueDeviceSession();
    const client = new MindGraph({ baseUrl: fake.baseUrl, apiKey: record.accessToken, orgId: record.orgId, maxRetries: 0 });
    const space = "space:project:creator-repo-0123456789ab";
    const result = await withRepositorySpace(client, { consent: consentFor(space) }, (scoped) =>
      scoped.capture({ action: "observation", label: "x", description: "y" } as never),
    );
    expect(result).toMatchObject({ space_uid: space });
    expect(fake.requests.map((r) => [r.path, r.status, r.spaceUid])).toEqual([
      ["/reality/capture", 404, space],
      ["/memory/config", 200, space],
      ["/reality/capture", 200, space],
    ]);
    expect(fake.spaces().find((s) => s.uid === space)).toMatchObject({ origin: "ensure_space", label: "repository sample-repo" });
  });

  it("shows today's client sending its local agent id, which a device token refuses", async () => {
    const fake = await startFake();
    const record = fake.issueDeviceSession();
    const client = new MindGraph({ baseUrl: fake.baseUrl, apiKey: record.accessToken, orgId: record.orgId, maxRetries: 0 });
    const error = await client
      .entity({ action: "resolve_identity", agent_id: "u-0123456789ab", identity: { namespace: "n", key_version: 1, key: {} } } as never)
      .catch((e: unknown) => e);
    expect((error as MindGraphError).status).toBe(403);
    expect((error as MindGraphError).code).toBe("agent_identity_mismatch");
    expect(fake.count((r) => r.agentId === "foreign")).toBe(1);
  });
});
