import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLOUD_RULES,
  CLOUD_RULES_PATH,
  CloudRulesFake,
  fillTemplate,
  PROCESS_TAG_ENV,
  PROCESS_TAG_HEADER,
  PROCESS_TAG_PRELOAD,
  type CloudRulesFakeOptions,
} from "./support/cloud-rules-fake.js";

// Self-tests of the cloud-rules fake: one block per rule it enforces. Each
// asserts the exact client-facing answer the rules file records.

const CLIENT_ID = CLOUD_RULES.token.client_id;
const DESKTOP_SCOPE = "graph:read graph:write board:read";

const fakes: CloudRulesFake[] = [];

async function startFake(options: CloudRulesFakeOptions = {}): Promise<CloudRulesFake> {
  const fake = await CloudRulesFake.start(options);
  fakes.push(fake);
  return fake;
}

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
});

function expected(name: string, vars: Record<string, unknown> = {}): { status: number; body: unknown } {
  const shape = CLOUD_RULES.rules[name];
  return { status: shape.status, body: fillTemplate(shape.body, vars) };
}

function tokenErrorBody(name: string): { error: string; error_description: string } {
  const { error, error_description } = CLOUD_RULES.token.errors[name];
  return { error, error_description };
}

interface Answer {
  status: number;
  text: string;
  body: unknown;
  headers: Headers;
}

async function answer(res: Response): Promise<Answer> {
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  return { status: res.status, text, body, headers: res.headers };
}

async function call(
  fake: CloudRulesFake,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Answer> {
  return answer(
    await fetch(`${fake.baseUrl}${path}`, {
      method,
      headers: {
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(options.headers ?? {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    }),
  );
}

async function tokenCall(
  fake: CloudRulesFake,
  form: Record<string, string> | string,
  options: { contentType?: string; signal?: AbortSignal } = {},
): Promise<Answer> {
  return answer(
    await fetch(fake.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": options.contentType ?? "application/x-www-form-urlencoded" },
      body: typeof form === "string" ? form : new URLSearchParams(form).toString(),
      ...(options.signal ? { signal: options.signal } : {}),
    }),
  );
}

function refreshForm(refreshToken: string, extra: Record<string, string> = {}): Record<string, string> {
  return { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: refreshToken, ...extra };
}

/** The browser steps of the desktop sign-in (visit with consent, then the
 * dashboard poll), returning the code-redemption form they lead to. */
async function authorize(
  fake: CloudRulesFake,
  options: { scope?: string; deviceId?: string } = {},
): Promise<Record<string, string>> {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(12).toString("base64url");
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    scope: options.scope ?? DESKTOP_SCOPE,
    ...(options.deviceId ? { device_id: options.deviceId } : {}),
  });
  const visit = await fetch(`${fake.baseUrl}/dashboard/connect/device?${params}`);
  expect(visit.status).toBe(200);
  const poll = (await (await fetch(`${fake.baseUrl}/api/connect/device?state=${state}`)).json()) as Record<string, unknown>;
  expect(poll).toMatchObject({ status: "authorized", state });
  return {
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    code: String(poll.code),
    code_verifier: verifier,
    redirect_uri: `${fake.baseUrl}/oauth/device/callback`,
  };
}

/** The whole sign-in: the browser steps, then the code redemption. */
async function signIn(
  fake: CloudRulesFake,
  options: { scope?: string; deviceId?: string } = {},
): Promise<{ answer: Answer; form: Record<string, string> }> {
  const form = await authorize(fake, options);
  return { answer: await tokenCall(fake, form), form };
}

function pair(answer: Answer): { access: string; refresh: string } {
  const body = answer.body as Record<string, string>;
  return { access: body.access_token, refresh: body.refresh_token };
}

function jwtPart(token: string, index: 0 | 1): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[index], "base64url").toString("utf8")) as Record<string, unknown>;
}

describe("token endpoint: authorization_code and rotating refresh_token", () => {
  it("redeems a browser sign-in code for a production-shaped pair", async () => {
    const fake = await startFake();
    const { answer: res } = await signIn(fake);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body as object).sort()).toEqual([...CLOUD_RULES.token.response_keys].sort());
    expect(res.body).toMatchObject({
      token_type: "Bearer",
      expires_in: CLOUD_RULES.token.access_token_ttl_seconds,
      scope: DESKTOP_SCOPE,
      org_id: fake.account.org,
      account_id: fake.account.sub,
    });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("pragma")).toBe("no-cache");
    const me = await call(fake, "GET", "/v1/work-dashboard/widgets", { token: pair(res).access });
    expect(me.status).toBe(200);
  });

  it("returns the same pair for a code re-presented inside the grace, and revokes the family after it", async () => {
    const fake = await startFake();
    const { answer: first, form } = await signIn(fake);
    const again = await tokenCall(fake, form);
    expect(again.status).toBe(200);
    expect(pair(again)).toEqual(pair(first));

    fake.advanceClock((CLOUD_RULES.token.rotation_grace_seconds + 1) * 1000);
    const late = await tokenCall(fake, form);
    expect(late.status).toBe(400);
    expect(late.body).toEqual(tokenErrorBody("code_used"));
    const refresh = await tokenCall(fake, refreshForm(pair(first).refresh));
    expect(refresh.body).toEqual(tokenErrorBody("refresh_revoked"));
  });

  it("burns a code presented with the wrong verifier", async () => {
    const fake = await startFake();
    const form = await authorize(fake);
    const wrong = await tokenCall(fake, { ...form, code_verifier: crypto.randomBytes(32).toString("base64url") });
    expect(wrong.body).toEqual(tokenErrorBody("verifier_mismatch"));
    const right = await tokenCall(fake, form);
    expect(right.body).toEqual(tokenErrorBody("code_used"));
  });

  it("refuses a code for another redirect, and a code older than its lifetime", async () => {
    const fake = await startFake();
    const form = await authorize(fake);
    const elsewhere = await tokenCall(fake, { ...form, redirect_uri: "http://127.0.0.1/callback" });
    expect(elsewhere.body).toEqual(tokenErrorBody("code_client_mismatch"));
    fake.advanceClock(CLOUD_RULES.token.code_ttl_seconds * 1000);
    expect((await tokenCall(fake, form)).body).toEqual(tokenErrorBody("code_expired"));
  });

  it("grants the default scope when the sign-in names none, and an unknown code is invalid_grant", async () => {
    const fake = await startFake();
    const form = await authorize(fake, { scope: "" });
    const res = await tokenCall(fake, form);
    expect((res.body as { scope: string }).scope).toBe(CLOUD_RULES.token.default_scope);
    expect((await tokenCall(fake, { ...form, code: "not-a-code" })).body).toEqual(tokenErrorBody("unknown_code"));
  });

  it("rotates on refresh, repeats the pair inside the 30 s grace, and revokes the family on reuse after it", async () => {
    const fake = await startFake();
    const record = fake.issueDeviceSession();
    const rotated = await tokenCall(fake, refreshForm(record.refreshToken!));
    expect(rotated.status).toBe(200);
    expect(pair(rotated).refresh).not.toBe(record.refreshToken);
    expect(pair(rotated).access).not.toBe(record.accessToken);

    const repeat = await tokenCall(fake, refreshForm(record.refreshToken!));
    expect(pair(repeat)).toEqual(pair(rotated));

    fake.advanceClock((CLOUD_RULES.token.rotation_grace_seconds + 1) * 1000);
    const reuse = await tokenCall(fake, refreshForm(record.refreshToken!));
    expect(reuse.status).toBe(400);
    expect(reuse.body).toEqual(tokenErrorBody("refresh_revoked"));
    // The whole family is gone, the successor included.
    const successor = await tokenCall(fake, refreshForm(pair(rotated).refresh));
    expect(successor.body).toEqual(tokenErrorBody("refresh_revoked"));
  });

  it("with the grace switched off, any re-presentation is reuse and revokes the family", async () => {
    const fake = await startFake({ rotationGrace: false });
    const record = fake.issueDeviceSession();
    const rotated = await tokenCall(fake, refreshForm(record.refreshToken!));
    expect(rotated.status).toBe(200);
    const repeat = await tokenCall(fake, refreshForm(record.refreshToken!));
    expect(repeat.body).toEqual(tokenErrorBody("refresh_revoked"));
    expect((await tokenCall(fake, refreshForm(pair(rotated).refresh))).body).toEqual(tokenErrorBody("refresh_revoked"));
  });

  it("gives two concurrent refreshes one pair under the grace, and signs both out without it", async () => {
    const withGrace = await startFake();
    const a = withGrace.issueDeviceSession();
    const [one, two] = await Promise.all([
      tokenCall(withGrace, refreshForm(a.refreshToken!)),
      tokenCall(withGrace, refreshForm(a.refreshToken!)),
    ]);
    expect(one.status).toBe(200);
    expect(pair(two)).toEqual(pair(one));

    const noGrace = await startFake({ rotationGrace: false });
    const b = noGrace.issueDeviceSession();
    const results = await Promise.all([
      tokenCall(noGrace, refreshForm(b.refreshToken!)),
      tokenCall(noGrace, refreshForm(b.refreshToken!)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const winner = results.find((r) => r.status === 200)!;
    expect((await tokenCall(noGrace, refreshForm(pair(winner).refresh))).body).toEqual(tokenErrorBody("refresh_revoked"));
  });

  it("models a slow refresh: the rotation happens before the delayed answer", async () => {
    const fake = await startFake({ tokenDelayMs: 300 });
    const record = fake.issueDeviceSession();
    await expect(
      tokenCall(fake, refreshForm(record.refreshToken!), { signal: AbortSignal.timeout(50) }),
    ).rejects.toThrow();
    fake.configure({ tokenDelayMs: 0 });
    fake.advanceClock((CLOUD_RULES.token.rotation_grace_seconds + 1) * 1000);
    const retry = await tokenCall(fake, refreshForm(record.refreshToken!));
    expect(retry.body).toEqual(tokenErrorBody("refresh_revoked"));
    expect(fake.count((r) => r.path === "/oauth/token")).toBe(2);
  });

  it("expires an idle refresh token after 30 days", async () => {
    const fake = await startFake();
    const record = fake.issueDeviceSession();
    fake.advanceClock(CLOUD_RULES.token.refresh_ttl_days * 86_400_000 + 1000);
    expect((await tokenCall(fake, refreshForm(record.refreshToken!))).body).toEqual(tokenErrorBody("refresh_expired"));
  });

  it("answers invalid_grant once the grant or its families are revoked", async () => {
    const fake = await startFake();
    const one = fake.issueDeviceSession({ deviceId: "device-one" });
    fake.deactivateGrant(one.grantId);
    expect((await tokenCall(fake, refreshForm(one.refreshToken!))).body).toEqual(tokenErrorBody("grant_inactive"));

    const two = fake.issueDeviceSession({ deviceId: "device-two" });
    fake.revokeRefreshFamilies(two.grantId);
    expect((await tokenCall(fake, refreshForm(two.refreshToken!))).body).toEqual(tokenErrorBody("refresh_revoked"));
  });

  it("lets a refresh narrow the scope but never widen it", async () => {
    const fake = await startFake();
    const record = fake.issueDeviceSession();
    const narrow = await tokenCall(fake, refreshForm(record.refreshToken!, { scope: "graph:read" }));
    expect(narrow.status).toBe(200);
    expect((narrow.body as { scope: string }).scope).toBe("graph:read");
    const wide = await tokenCall(fake, refreshForm(pair(narrow).refresh, { scope: "graph:read graph:evolve" }));
    expect(wide.body).toEqual(tokenErrorBody("scope_widened"));
  });

  it("answers malformed requests with the RFC 6749 errors", async () => {
    const fake = await startFake();
    const record = fake.issueDeviceSession();
    const json = await tokenCall(fake, JSON.stringify(refreshForm(record.refreshToken!)), { contentType: "application/json" });
    expect(json.body).toEqual(tokenErrorBody("form_required"));
    expect((await tokenCall(fake, "grant_type=refresh_token&grant_type=refresh_token")).body).toEqual(
      tokenErrorBody("repeated_parameter"),
    );
    expect((await tokenCall(fake, { client_id: CLIENT_ID })).body).toEqual({
      error: "invalid_request",
      error_description: "grant_type is required",
    });
    expect((await tokenCall(fake, { grant_type: "password", client_id: CLIENT_ID })).body).toEqual(
      tokenErrorBody("unsupported_grant_type"),
    );
    expect((await tokenCall(fake, { grant_type: "refresh_token", refresh_token: "x" })).body).toEqual({
      error: "invalid_request",
      error_description: "client_id is required",
    });
    const unknownClient = await tokenCall(fake, { ...refreshForm(record.refreshToken!), client_id: "someone-else" });
    expect(unknownClient.status).toBe(401);
    expect(unknownClient.body).toEqual(tokenErrorBody("unknown_client"));
    const secret = await tokenCall(fake, refreshForm(record.refreshToken!, { client_secret: "s" }));
    expect(secret.status).toBe(401);
    expect(secret.body).toEqual(tokenErrorBody("public_client_secret"));
    expect((await tokenCall(fake, refreshForm("not-a-refresh-token"))).body).toEqual(tokenErrorBody("unknown_refresh_token"));
    expect(
      (await tokenCall(fake, { grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", client_id: CLIENT_ID })).body,
    ).toEqual(tokenErrorBody("exchange_not_allowed"));
  });

  it("revokes a refresh family at /oauth/revoke and answers 200 to anything else", async () => {
    const fake = await startFake();
    const record = fake.issueDeviceSession();
    const revoke = (token: string) =>
      fetch(fake.revocationEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token, client_id: CLIENT_ID, token_type_hint: "refresh_token" }),
      });
    expect((await revoke("unknown-token")).status).toBe(200);
    expect((await revoke(record.refreshToken!)).status).toBe(200);
    expect((await tokenCall(fake, refreshForm(record.refreshToken!))).body).toEqual(tokenErrorBody("refresh_revoked"));
    // An access token outlives the revocation: Cloud never re-reads the grant for it.
    expect((await call(fake, "GET", "/v1/work-dashboard/widgets", { token: record.accessToken })).status).toBe(200);
  });

  it("validates the browser step and can deny consent", async () => {
    const fake = await startFake();
    const base = { client_id: CLIENT_ID, code_challenge: "c".repeat(43), code_challenge_method: "S256", state: "s1" };
    const visit = (params: Record<string, string>) =>
      fetch(`${fake.baseUrl}/dashboard/connect/device?${new URLSearchParams(params)}`);
    expect((await visit({ ...base, scope: "graph:read graph:everything" })).status).toBe(400);
    expect((await visit({ ...base, device_id: "has:colon" })).status).toBe(400);
    fake.configure({ consent: "deny" });
    expect((await visit(base)).status).toBe(200);
    const poll = await (await fetch(`${fake.baseUrl}/api/connect/device?state=s1`)).json();
    expect(poll).toEqual({ status: "denied", state: "s1" });
    expect(await (await fetch(`${fake.baseUrl}/api/connect/device?state=other`)).json()).toEqual({ status: "pending" });
  });
});

describe("production-shaped JWTs", () => {
  it("carries iss, sub, org, client_id, grant_id, token_use api and scope, and no agent_id", async () => {
    const fake = await startFake();
    const { answer: res } = await signIn(fake, { deviceId: "laptop-1" });
    const { access } = pair(res);
    const header = jwtPart(access, 0);
    expect(header).toMatchObject(CLOUD_RULES.jwt.header);
    expect(typeof header.kid).toBe("string");
    const claims = jwtPart(access, 1);
    expect(Object.keys(claims).sort()).toEqual([...CLOUD_RULES.jwt.claims].sort());
    expect(claims).not.toHaveProperty("agent_id");
    expect(claims).toMatchObject({
      iss: fake.baseUrl,
      aud: [fake.baseUrl],
      sub: fake.account.sub,
      org: fake.account.org,
      client_id: CLIENT_ID,
      grant_id: (res.body as { grant_id: string }).grant_id,
      token_use: "api",
      scope: DESKTOP_SCOPE,
    });
    expect(Number(claims.exp) - Number(claims.iat)).toBe(CLOUD_RULES.token.access_token_ttl_seconds);
    expect(fake.boundAgent).toBe(`mcp:127.0.0.1:${fake.account.sub}`);
  });

  it("stamps agent_id when switched on, and binds the token to it", async () => {
    const fake = await startFake({ stampAgentId: true });
    const record = fake.issueDeviceSession();
    expect(CloudRulesFake.claimsOf(record.accessToken).agent_id).toBe(`mcp:mindgraph-omarchy:${fake.account.sub}`);
    expect(fake.boundAgent).toBe(`mcp:mindgraph-omarchy:${fake.account.sub}`);
    const stamped = await call(fake, "POST", "/reality/entity", {
      token: record.accessToken,
      body: { action: "resolve_identity", agent_id: fake.boundAgent },
    });
    expect(stamped.status).toBe(200);
    const derived = await call(fake, "POST", "/reality/entity", {
      token: record.accessToken,
      body: { action: "resolve_identity", agent_id: `mcp:127.0.0.1:${fake.account.sub}` },
    });
    expect(derived.status).toBe(403);
  });

  it("applies Cloud's token checks: bearer, signature, kid, typ, token_use, expiry and org", async () => {
    const fake = await startFake();
    const other = await startFake();
    const read = (token?: string, headers?: Record<string, string>) =>
      call(fake, "GET", "/node/space:org", { ...(token ? { token } : {}), ...(headers ? { headers } : {}) });
    const missing = await read();
    expect({ status: missing.status, body: missing.body }).toEqual(expected("auth_missing_bearer"));
    const unsigned = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(
      JSON.stringify(CloudRulesFake.claimsOf(fake.mintAccessToken())),
    ).toString("base64url")}.`;
    // This issuer's own tokens (by kid) fail its token check; any other
    // bearer is checked, and refused, as a dashboard session JWT.
    const cases: [string, string][] = [
      ["garbage", "auth_invalid_jwt"],
      [unsigned, "auth_invalid_jwt"],
      [fake.mintAccessToken({ kid: "another-key" }), "auth_invalid_session_jwt"],
      [other.mintAccessToken(), "auth_invalid_session_jwt"],
      [fake.mintAccessToken({ tokenUse: "mcp" }), "auth_invalid_token"],
      [fake.mintAccessToken({ typ: "JWT" }), "auth_invalid_token"],
      [fake.mintAccessToken({ iss: "http://127.0.0.1:1" }), "auth_invalid_token"],
      [fake.mintAccessToken({ ttlSeconds: -(CLOUD_RULES.jwt.expiry_leeway_seconds + 5) }), "auth_invalid_token"],
    ];
    for (const [token, name] of cases) {
      const res = await read(token);
      expect({ status: res.status, body: res.body }, name).toEqual(expected(name));
    }
    // Inside the 60 s leeway an expired token is still accepted.
    expect((await read(fake.mintAccessToken({ ttlSeconds: -30 }))).status).toBe(200);
    const token = fake.mintAccessToken();
    const wrongOrg = await read(token, { "x-mindgraph-org": crypto.randomUUID() });
    expect({ status: wrongOrg.status, body: wrongOrg.body }).toEqual(expected("auth_org_mismatch"));
    expect((await read(token, { "x-mindgraph-org": fake.account.org })).status).toBe(200);
  });
});

describe("identity: the bound agent wins, another is refused", () => {
  const foreign = "u-0123456789ab";

  it("refuses a foreign body agent_id, ?agent_id, by and mapping.agent_id with agent_identity_mismatch", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    const cases: [string, string, unknown][] = [
      ["POST", "/agent/governance", { action: "check", act: "tool_invoke", agent_id: foreign }],
      ["DELETE", `/node/n1?agent_id=${foreign}`, undefined],
      ["POST", "/nodes/delete", { uids: ["n1"], by: foreign }],
      ["POST", "/tabular/commit", { mapping: { agent_id: foreign } }],
    ];
    for (const [method, path, body] of cases) {
      const res = await call(fake, method, path, { token, ...(body !== undefined ? { body } : {}) });
      expect({ status: res.status, body: res.body }).toEqual(expected("agent_identity_mismatch", { agent_id: foreign }));
    }
    expect(fake.requests.map((r) => r.agentIdSources)).toEqual([
      ["body.agent_id"],
      ["query.agent_id"],
      ["body.by"],
      ["body.mapping.agent_id"],
    ]);
    expect(fake.count((r) => r.agentId === "foreign")).toBe(4);
  });

  it("accepts the bound id, an omitted id, a blank id and the creator filters", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    const ok = async (path: string, body: unknown) => expect((await call(fake, "POST", path, { token, body })).status).toBe(200);
    await ok("/reality/entity", { action: "resolve_identity", agent_id: fake.boundAgent });
    await ok("/reality/entity", { action: "resolve_identity" });
    await ok("/reality/entity", { action: "resolve_identity", agent_id: "  " });
    await ok("/search", { query: "x", agent_id: foreign });
    await ok("/search/agent", { query: "x", agent_id: foreign });
    await ok("/nodes/delete", { agent_id: foreign, by: fake.boundAgent });
    expect(fake.requests.map((r) => r.agentId)).toEqual(["bound", "absent", "absent", "absent", "absent", "bound"]);
    // Cloud's own /v1 routes do not check it.
    expect((await call(fake, "PUT", "/v1/work-dashboard/sessions", { token, body: { sessions: [], agent_id: foreign } })).status).toBe(200);
  });

  it("tolerates the stray id when switched on and names the bound agent in x-mindgraph-agent-id", async () => {
    const fake = await startFake({ tolerant: true });
    const { accessToken: token } = fake.issueDeviceSession();
    const res = await call(fake, "POST", "/agent/governance", { token, body: { action: "check", agent_id: foreign } });
    expect(res.status).toBe(200);
    expect(res.headers.get(CLOUD_RULES.identity.tolerant_header)).toBe(fake.boundAgent);
    expect(res.body).toEqual(CLOUD_RULES.governance_permit);
    expect(fake.requests[0].agentId).toBe("foreign");
  });

  it("honours the body id for an unbound API key, keeps the 403 for a bound one, and binds nothing locally", async () => {
    const bound = "mcp:managed-agent:1";
    const fake = await startFake({
      mode: "apikey",
      tolerant: true,
      apiKeys: [{ key: "mg_live_unbound_key" }, { key: "mg_live_bound_key", boundAgent: bound }],
    });
    const body = { action: "check", agent_id: foreign };
    expect((await call(fake, "POST", "/agent/governance", { token: "mg_live_unbound_key", body })).status).toBe(200);
    const refused = await call(fake, "POST", "/agent/governance", { token: "mg_live_bound_key", body });
    expect({ status: refused.status, body: refused.body }).toEqual(expected("agent_identity_mismatch", { agent_id: foreign }));
    expect((await call(fake, "POST", "/agent/governance", { token: "mg_live_bound_key", body: { ...body, agent_id: bound } })).status).toBe(200);
    expect(fake.requests.map((r) => r.agentId)).toEqual(["unbound", "foreign", "bound"]);

    const local = await startFake({ mode: "local" });
    expect((await call(local, "POST", "/agent/governance", { body })).status).toBe(200);
    expect(local.requests[0].agentId).toBe("unbound");
  });
});

describe("management deny for OAuth tokens under /v1", () => {
  const deny = expected("management_denied");
  const exactBody = JSON.stringify(CLOUD_RULES.rules.management_denied.body);
  const concrete = (path: string) =>
    path.replace("{device_id}", "laptop-1").replace("{session_id}", "session-1").replace("{command_id}", "command-1");
  const deviceOnly = CLOUD_RULES.allowlists["device-sessions"].filter(
    (entry) => !CLOUD_RULES.allowlists.base.some((b) => b.method === entry.method && b.path === entry.path),
  );

  it("lets the base allowlist through and denies everything else with the exact body", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    for (const entry of CLOUD_RULES.allowlists.base) {
      const res = await call(fake, entry.method, concrete(entry.path), {
        token,
        ...(entry.method === "GET" ? {} : { body: { sessions: [], normalized_origin: "github.com/example/repo" } }),
      });
      expect(res.status, `${entry.method} ${entry.path}`).toBe(200);
    }
    const denied = [
      ...deviceOnly.map((entry) => [entry.method, concrete(entry.path)]),
      ["GET", "/v1/usage"],
      ["GET", "/v1/ontology/schemas"],
      ["GET", "/v1/ontology/proposals?status=pending&limit=1"],
      ["POST", "/v1/projects/project-1/board"],
      ["DELETE", "/v1/work-dashboard/sessions"],
    ];
    expect(deviceOnly).toHaveLength(7);
    for (const [method, path] of denied) {
      const res = await call(fake, method, path, { token, ...(method === "GET" ? {} : { body: {} }) });
      expect({ status: res.status, body: res.body }, `${method} ${path}`).toEqual(deny);
      expect(res.text).toBe(exactBody);
    }
  });

  it("lets the device-session routes through under the device-sessions allowlist", async () => {
    const fake = await startFake({ allowlist: "device-sessions" });
    const { accessToken: token } = fake.issueDeviceSession();
    for (const entry of CLOUD_RULES.allowlists["device-sessions"]) {
      const res = await call(fake, entry.method, concrete(entry.path), {
        token,
        ...(entry.method === "GET" ? {} : { body: { sessions: [], normalized_origin: "github.com/example/repo" } }),
      });
      expect(res.status, `${entry.method} ${entry.path}`).toBe(200);
    }
    const usage = await call(fake, "GET", "/v1/usage", { token });
    expect({ status: usage.status, body: usage.body }).toEqual(deny);
  });

  it("does not deny API keys, which instead find the device routes missing before device-sessions", async () => {
    const fake = await startFake({ mode: "apikey" });
    const usage = await call(fake, "GET", "/v1/usage", { token: fake.apiKey });
    expect(usage.status).toBe(404);
    const device = await call(fake, "PUT", "/v1/work-dashboard/devices/laptop-1/sessions", { token: fake.apiKey, body: { sessions: [] } });
    expect(device.status).toBe(404);
    fake.configure({ allowlist: "device-sessions" });
    expect((await call(fake, "PUT", "/v1/work-dashboard/devices/laptop-1/sessions", { token: fake.apiKey, body: { sessions: [] } })).status).toBe(200);
  });

  it("refuses before metering: a denied call does not count against the quota", async () => {
    const fake = await startFake({ quota: { plan: "free", limit: 1, used: 0 } });
    const { accessToken: token } = fake.issueDeviceSession();
    for (let i = 0; i < 3; i++) expect((await call(fake, "GET", "/v1/usage", { token })).status).toBe(403);
    expect((await call(fake, "GET", "/v1/work-dashboard/widgets", { token })).status).toBe(200);
  });
});

describe("scope gate", () => {
  it("refuses evolve and admin routes to the desktop's default scopes", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    for (const path of ["/memory/forget", "/evolve", "/memory/v1/forget", "/curator/undo"]) {
      const res = await call(fake, "POST", path, { token, body: { uid: "n1" } });
      expect({ status: res.status, body: res.body }, path).toEqual(expected("scope_missing", { scope: "evolve" }));
    }
    const clear = await call(fake, "POST", "/clear", { token, body: {} });
    expect({ status: clear.status, body: clear.body }).toEqual(expected("scope_missing", { scope: "admin" }));
    expect((await call(fake, "POST", "/reality/capture", { token, body: { action: "observation", label: "x" } })).status).toBe(200);
    expect((await call(fake, "GET", "/goals", { token })).status).toBe(200);
  });

  it("follows the token's scope claim", async () => {
    const fake = await startFake();
    const evolve = fake.issueDeviceSession({ scopes: ["graph:read", "graph:write", "graph:evolve", "board:read"] });
    expect((await call(fake, "POST", "/memory/forget", { token: evolve.accessToken, body: { uid: "n1" } })).status).toBe(200);

    const readOnly = fake.mintAccessToken({ scope: "graph:read" });
    const write = await call(fake, "POST", "/intent/commitment", { token: readOnly, body: { action: "goal", label: "g" } });
    expect({ status: write.status, body: write.body }).toEqual(expected("scope_missing", { scope: "write" }));
    expect((await call(fake, "POST", "/search", { token: readOnly, body: { query: "x" } })).status).toBe(200);
    expect((await call(fake, "POST", "/v1/checkouts/resolve", { token: readOnly, body: { normalized_origin: "github.com/a/b" } })).status).toBe(200);
    const presence = await call(fake, "PUT", "/v1/work-dashboard/sessions", { token: readOnly, body: { sessions: [] } });
    expect({ status: presence.status, body: presence.body }).toEqual(expected("presence_scope_missing"));

    const boardOnly = fake.mintAccessToken({ scope: "board:read" });
    expect((await call(fake, "GET", "/v1/work-dashboard/widgets", { token: boardOnly })).status).toBe(200);
    expect((await call(fake, "PUT", "/v1/work-dashboard/sessions", { token: boardOnly, body: { sessions: [] } })).status).toBe(200);
    const tools = await call(fake, "GET", "/v1/ontology/tools", { token: boardOnly });
    expect({ status: tools.status, body: tools.body }).toEqual(expected("scope_missing", { scope: "read" }));
  });
});

describe("Space admission", () => {
  const unknown = "space:project:unknown-0123456789ab";
  const writes: [string, Record<string, unknown>][] = [
    ["/reality/capture", { action: "observation", label: "x" }],
    ["/intent/commitment", { action: "goal", label: "x" }],
    ["/intent/deliberation", { action: "open_decision", label: "x" }],
    ["/memory/session", { action: "journal", label: "x" }],
    ["/memory/distill", { output_type: "lesson", label: "x" }],
    ["/agent/plan", { action: "create_task", label: "x" }],
  ];

  it("answers typed writes into an unknown Space with 404 scope_not_found, and admits space:org", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    for (const [path, body] of writes) {
      const missing = await call(fake, "POST", path, { token, body: { ...body, space_uid: unknown } });
      expect({ status: missing.status, body: missing.body }, path).toEqual(expected("scope_not_found"));
      const org = await call(fake, "POST", path, { token, body: { ...body, space_uid: "space:org" } });
      expect(org.status, path).toBe(200);
      expect((org.body as { space_uid: string }).space_uid).toBe("space:org");
    }
    expect(fake.hasSpace(unknown)).toBe(false);
  });

  it("refuses space_uid where the action has no placement, a malformed uid, and checks identity first", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    const cases: [string, Record<string, unknown>, string][] = [
      ["/agent/plan", { action: "resume_work" }, "plan resume_work"],
      ["/memory/session", { action: "open" }, "session open"],
      ["/intent/deliberation", { action: "resolve" }, "deliberation resolve"],
      ["/memory/distill", { output_type: "skill" }, "output_type skill"],
      ["/reality/entity", { action: "resolve_identity" }, "/reality/entity"],
    ];
    for (const [path, body, label] of cases) {
      const res = await call(fake, "POST", path, { token, body: { ...body, space_uid: "space:org" } });
      expect({ status: res.status, body: res.body }, path).toEqual(expected("space_uid_unsupported", { action: label }));
    }
    const padded = await call(fake, "POST", "/reality/capture", { token, body: { action: "observation", space_uid: " space:org" } });
    expect({ status: padded.status, body: padded.body }).toEqual(expected("space_uid_invalid"));
    const both = await call(fake, "POST", "/reality/capture", {
      token,
      body: { action: "observation", space_uid: unknown, agent_id: "u-other" },
    });
    expect(both.status).toBe(403);
    expect((both.body as { code: string }).code).toBe("agent_identity_mismatch");
  });

  it("member-with-roles: ensure_space is 403 unscoped_principal_required, even for a Space that exists", async () => {
    const existing = "space:project:existing-0123456789ab";
    const fake = await startFake({ spaces: [existing] });
    const { accessToken: token } = fake.issueDeviceSession();
    for (const space of [unknown, existing]) {
      const res = await call(fake, "POST", "/memory/config", {
        token,
        body: { action: "ensure_space", space_uid: space, label: "repository x" },
      });
      expect({ status: res.status, body: res.body }, space).toEqual(
        expected("unscoped_principal_required", { operation: "ensure_space" }),
      );
    }
    expect(fake.hasSpace(unknown)).toBe(false);
    // A write into the existing Space needs no ensure_space at all.
    expect((await call(fake, "POST", "/reality/capture", { token, body: { action: "observation", space_uid: existing } })).status).toBe(200);
  });

  it("space-creator: ensure_space creates the Space, after which typed writes land in it", async () => {
    const fake = await startFake({ profile: "space-creator" });
    const { accessToken: token } = fake.issueDeviceSession();
    const ensure = (space_uid: unknown) =>
      call(fake, "POST", "/memory/config", { token, body: { action: "ensure_space", space_uid, label: "repository x" } });
    const created = await ensure(unknown);
    expect(created).toMatchObject({ status: 200, body: { space_uid: unknown, created: true, kind: "project" } });
    expect(fake.spaces().find((s) => s.uid === unknown)).toEqual({ uid: unknown, origin: "ensure_space", label: "repository x" });
    expect((await call(fake, "POST", "/reality/capture", { token, body: { action: "observation", space_uid: unknown } })).status).toBe(200);
    expect(await ensure(unknown)).toMatchObject({ status: 200, body: { space_uid: unknown, created: false } });
    expect((await ensure("space:team:sample")).body).toEqual({ space_uid: "space:team:sample", created: true, kind: "team" });
    for (const reserved of ["space:org", `space:agent:${fake.boundAgent}`]) {
      const res = await ensure(reserved);
      expect({ status: res.status, body: res.body }).toEqual(expected("ensure_space_reserved"));
    }
    const blank = await ensure("");
    expect({ status: blank.status, body: blank.body }).toEqual(expected("ensure_space_invalid_uid"));
  });

  it("admits by credential: unbound key creates, Space-scoped key never does, local always does", async () => {
    const granted = "space:project:granted-0123456789ab";
    const other = "space:project:other-0123456789ab";
    const fake = await startFake({
      mode: "apikey",
      spaces: [granted, other],
      apiKeys: [{ key: "mg_live_org_key" }, { key: "mg_live_space_key", spaces: [granted, unknown] }],
    });
    const ensure = (token: string) =>
      call(fake, "POST", "/memory/config", { token, body: { action: "ensure_space", space_uid: unknown } });
    const scoped = await ensure("mg_live_space_key");
    expect({ status: scoped.status, body: scoped.body }).toEqual(expected("unscoped_principal_required", { operation: "ensure_space" }));
    const write = (token: string, space_uid: string) =>
      call(fake, "POST", "/reality/capture", { token, body: { action: "observation", space_uid } });
    expect((await write("mg_live_space_key", granted)).status).toBe(200);
    expect((await write("mg_live_space_key", other)).status).toBe(404);
    expect((await write("mg_live_space_key", unknown)).status).toBe(404);
    expect((await ensure("mg_live_org_key")).status).toBe(200);
    expect((await write("mg_live_space_key", unknown)).status).toBe(200);

    const local = await startFake({ mode: "local" });
    expect((await call(local, "POST", "/reality/capture", { body: { action: "observation", space_uid: unknown } })).status).toBe(404);
    expect((await call(local, "POST", "/memory/config", { body: { action: "ensure_space", space_uid: unknown } })).status).toBe(200);
  });

  it("answers memory.v1 reads of an unknown Space with 404 and the memory.v1 contract header", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    const list = (space_uid: string) => call(fake, "POST", "/memory/v1/list", { token, body: { scope: { space_uid }, limit: 1 } });
    const missing = await list(unknown);
    expect({ status: missing.status, body: missing.body }).toEqual(expected("scope_not_found"));
    expect(missing.headers.get("x-mindgraph-contract")).toBe("memory.v1");
    const org = await list("space:org");
    expect(org.status).toBe(200);
    expect(org.body).toEqual({ contract: "memory.v1", scope: { space_uid: "space:org" }, items: [], next_cursor: null });
    const padded = await list("space:org ");
    expect({ status: padded.status, body: padded.body }).toEqual(expected("scope_space_uid_invalid"));
    const context = await call(fake, "POST", "/memory/v1/context", { token, body: { scope: { space_uid: unknown }, query: "q" } });
    expect(context.status).toBe(404);
  });

  it("lets a memory.v1 remember tag an unknown Space into being, as the server does", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    const res = await call(fake, "POST", "/memory/v1/remember", { token, body: { scope: { space_uid: unknown }, text: "x" } });
    expect(res.status).toBe(200);
    expect(fake.spaces().find((s) => s.uid === unknown)?.origin).toBe("tagged");
    expect((await call(fake, "POST", "/reality/capture", { token, body: { action: "observation", space_uid: unknown } })).status).toBe(200);
  });

  it("serves GET /node/{space} for a known Space and 404 for an unknown one", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    const org = await call(fake, "GET", "/node/space%3Aorg", { token });
    expect(org).toMatchObject({ status: 200, body: { uid: "space:org", node_type: "Space", tombstone_at: null } });
    const missing = await call(fake, "GET", `/node/${encodeURIComponent(unknown)}`, { token });
    expect({ status: missing.status, body: missing.body }).toEqual(expected("node_not_found", { uid: unknown }));
  });

  it("lets a legacy remember with space_uid tag an unknown Space, which typed writes then admit", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    expect((await call(fake, "POST", "/memory/remember", { token, body: { text: "x", space_uid: "  " } })).status).toBe(200);
    expect(fake.spaces().map((s) => s.uid)).toEqual(["space:org"]);
    const before = await call(fake, "POST", "/reality/capture", { token, body: { action: "observation", space_uid: unknown } });
    expect({ status: before.status, body: before.body }).toEqual(expected("scope_not_found"));
    expect((await call(fake, "POST", "/memory/remember", { token, body: { text: "x", space_uid: unknown } })).status).toBe(200);
    expect(fake.spaces().find((s) => s.uid === unknown)).toEqual({ uid: unknown, origin: "tagged" });
    expect((await call(fake, "POST", "/reality/capture", { token, body: { action: "observation", space_uid: unknown } })).status).toBe(200);
    const list = await call(fake, "POST", "/memory/v1/list", { token, body: { scope: { space_uid: unknown }, limit: 1 } });
    expect(list.status).toBe(200);
    expect(fake.requests.find((r) => r.path === "/memory/remember" && r.spaceUid === unknown)).toBeDefined();
  });

  it("lets an identity anchor tag its identity_space_uid into being, and only a create with identity", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    const identity = { namespace: "external.code", key_version: 1, key: "sample-repository" };
    const resolve = await call(fake, "POST", "/reality/entity", { token, body: { action: "resolve_identity", identity } });
    expect(resolve.status).toBe(200);
    await call(fake, "POST", "/reality/entity", { token, body: { action: "create", label: "x", identity_space_uid: unknown } });
    expect(fake.hasSpace(unknown)).toBe(false);
    const anchor = await call(fake, "POST", "/reality/entity", {
      token,
      body: { action: "create", label: "sample-repository", identity, identity_space_uid: unknown, agent_id: fake.boundAgent },
    });
    expect(anchor.status).toBe(200);
    expect(fake.spaces().find((s) => s.uid === unknown)).toEqual({ uid: unknown, origin: "tagged" });
    expect(fake.requests.at(-1)).toMatchObject({ path: "/reality/entity", action: "create", spaceUid: unknown, agentId: "bound" });
    expect((await call(fake, "POST", "/agent/plan", { token, body: { action: "create_task", label: "x", space_uid: unknown } })).status).toBe(200);
  });

  it("tags from a live curator turn, not from a dry run", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    expect((await call(fake, "POST", "/curator/turn", { token, body: { space_uid: unknown, dry_run: true } })).status).toBe(200);
    expect(fake.hasSpace(unknown)).toBe(false);
    expect((await call(fake, "POST", "/curator/turn", { token, body: { space_uid: unknown, dry_run: false } })).status).toBe(200);
    expect(fake.spaces().find((s) => s.uid === unknown)?.origin).toBe("tagged");
  });

  it("refuses a Space-scoped key's grant-checked writes outside its list, and its identity anchors", async () => {
    const granted = "space:project:granted-0123456789ab";
    const fake = await startFake({ mode: "apikey", spaces: [granted], apiKeys: [{ key: "mg_live_space_key", spaces: [granted] }] });
    const token = "mg_live_space_key";
    const outside = await call(fake, "POST", "/memory/remember", { token, body: { text: "x", space_uid: unknown } });
    expect({ status: outside.status, body: outside.body }).toEqual(expected("space_write_forbidden"));
    expect((await call(fake, "POST", "/memory/remember", { token, body: { text: "x", space_uid: granted } })).status).toBe(200);
    const identity = { namespace: "external.code", key_version: 1, key: "sample-repository" };
    const anchor = (space: string) =>
      call(fake, "POST", "/reality/entity", { token, body: { action: "create", label: "x", identity, identity_space_uid: space } });
    const notWritable = await anchor(unknown);
    expect({ status: notWritable.status, body: notWritable.body }).toEqual(expected("space_write_forbidden"));
    const noCapability = await anchor(granted);
    expect({ status: noCapability.status, body: noCapability.body }).toEqual(
      expected("identity_namespace_forbidden", { namespace: "external.code" }),
    );
    expect(fake.hasSpace(unknown)).toBe(false);
  });

  it("gives a tagged Space no Space node: GET /node is 404 and ensure_space creates the node", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    expect((await call(fake, "POST", "/memory/v1/remember", { token, body: { scope: { space_uid: unknown }, text: "x" } })).status).toBe(200);
    const node = await call(fake, "GET", `/node/${encodeURIComponent(unknown)}`, { token });
    expect({ status: node.status, body: node.body }).toEqual(expected("node_not_found", { uid: unknown }));
    const ensure = () =>
      call(fake, "POST", "/memory/config", { token, body: { action: "ensure_space", space_uid: unknown, label: "repository x" } });
    // The gate still comes first.
    const refused = await ensure();
    expect({ status: refused.status, body: refused.body }).toEqual(expected("unscoped_principal_required", { operation: "ensure_space" }));
    expect(fake.spaces().find((s) => s.uid === unknown)?.origin).toBe("tagged");

    fake.configure({ profile: "space-creator" });
    expect(await ensure()).toMatchObject({ status: 200, body: { space_uid: unknown, created: true, kind: "project" } });
    expect(fake.spaces().find((s) => s.uid === unknown)).toEqual({ uid: unknown, origin: "ensure_space", label: "repository x" });
    expect(await call(fake, "GET", `/node/${encodeURIComponent(unknown)}`, { token })).toMatchObject({
      status: 200,
      body: { uid: unknown, node_type: "Space", label: "repository x" },
    });
    expect(await ensure()).toMatchObject({ status: 200, body: { space_uid: unknown, created: false } });
  });

  it("refuses a memory.v1 body with agent_id, by or any other unknown field, before every other rule", async () => {
    const fake = await startFake();
    // forget needs evolve at Cloud's scope gate, which runs first.
    const { accessToken: token } = fake.issueDeviceSession({ scopes: ["graph:read", "graph:write", "graph:evolve", "board:read"] });
    const v1 = (path: string, body: unknown) => call(fake, "POST", path, { token, body });
    const refused = (field: string) => expected("memory_v1_invalid_request", { field });
    const scope = { space_uid: "space:org" };
    const cases: [string, unknown, string][] = [
      ["/memory/v1/remember", { scope, text: "x", agent_id: fake.boundAgent }, "request"],
      ["/memory/v1/remember", { scope: { space_uid: unknown }, text: "x", agent_id: "u-other" }, "request"],
      ["/memory/v1/forget", { scope, uid: "n1", by: fake.boundAgent }, "request"],
      ["/memory/v1/list", { scope, limit: 1, mapping: { agent_id: "u-other" } }, "request"],
      ["/memory/v1/context", { scope, query: "q", space_uid: "space:org" }, "request"],
      ["/memory/v1/profile", { scope: { space_uid: "space:org", agent_id: fake.boundAgent } }, "scope"],
      ["/memory/v1/list", { scope: "space:org" }, "scope"],
      ["/memory/v1/list", { limit: 1 }, "request"],
      ["/memory/v1/remember", { scope }, "request"],
      ["/memory/v1/remember", { scope, text: null }, "text"],
      ["/memory/v1/context", { scope, query: 3 }, "query"],
      ["/memory/v1/list", [scope], "request"],
    ];
    for (const [path, body, field] of cases) {
      const res = await v1(path, body);
      expect({ status: res.status, body: res.body }, `${path} ${JSON.stringify(body)}`).toEqual(refused(field));
      expect(res.headers.get("x-mindgraph-contract")).toBe("memory.v1");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    // Nothing was tagged, and the recorder still names the stray ids.
    expect(fake.hasSpace(unknown)).toBe(false);
    expect(fake.requests.slice(0, 4).map((r) => [r.agentId, r.agentIdSources])).toEqual([
      ["bound", ["body.agent_id"]],
      ["foreign", ["body.agent_id"]],
      ["bound", ["body.by"]],
      ["foreign", ["body.mapping.agent_id"]],
    ]);
    // A body with only its own fields is served.
    expect((await v1("/memory/v1/remember", { scope, text: "x", custom_id: "c1", props: {} })).status).toBe(200);
    expect((await v1("/memory/v1/context", { scope, query: "q", include_org_space: true, max_tokens: 100 })).status).toBe(200);
    // Outside memory.v1 the generic identity rule still applies.
    const legacy = await v1("/memory/remember", { text: "x", agent_id: "u-other" });
    expect({ status: legacy.status, body: legacy.body }).toEqual(expected("agent_identity_mismatch", { agent_id: "u-other" }));
  });
});

describe("recorder", () => {
  it("records method, path, host, credential kind, agent id and process tag, and never a secret", async () => {
    const fake = await startFake({ mode: "apikey" });
    const { answer: signedIn, form } = await signIn(fake);
    const { access, refresh } = pair(signedIn);
    await call(fake, "POST", "/agent/governance", {
      token: access,
      body: { action: "check", agent_id: "u-0123456789ab" },
      headers: { [PROCESS_TAG_HEADER]: "desktop-agent" },
    });
    await call(fake, "GET", "/goals", { token: fake.apiKey });
    await call(fake, "GET", "/goals", { token: "mg_live_unknown" });
    await tokenCall(fake, refreshForm(refresh));
    const records = fake.requests;
    expect(records.map((r) => [r.method, r.path, r.credential, r.status])).toEqual([
      ["GET", "/dashboard/connect/device", "none", 200],
      ["GET", "/api/connect/device", "none", 200],
      ["POST", "/oauth/token", "none", 200],
      ["POST", "/agent/governance", "device", 403],
      ["GET", "/goals", "apikey", 200],
      ["GET", "/goals", "invalid", 401],
      ["POST", "/oauth/token", "none", 200],
    ]);
    expect(records[2].action).toBe("authorization_code");
    expect(records[6].action).toBe("refresh_token");
    expect(records[3]).toMatchObject({
      host: new URL(fake.baseUrl).host,
      process: "desktop-agent",
      agentId: "foreign",
      agentIdSources: ["body.agent_id"],
      code: "agent_identity_mismatch",
      action: "check",
    });
    expect(records[4].process).toBe("untagged");
    const dump = JSON.stringify(records);
    const secrets = { access, refresh, code: form.code, verifier: form.code_verifier, apiKey: fake.apiKey };
    for (const [name, secret] of Object.entries(secrets)) {
      expect(dump.includes(secret), name).toBe(false);
    }
  });

  it("tags a spawned child's requests through the process-tag preload", async () => {
    const fake = await startFake();
    const script = `fetch(${JSON.stringify(`${fake.baseUrl}/health`)}).then((r) => r.text()).then(() => process.exit(0), () => process.exit(3));`;
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, ["--require", PROCESS_TAG_PRELOAD, "-e", script], {
        env: { PATH: process.env.PATH ?? "", [PROCESS_TAG_ENV]: "hook-runner" },
        stdio: "ignore",
      });
      child.on("exit", resolve);
    });
    expect(code).toBe(0);
    expect(fake.requests.map((r) => [r.path, r.process])).toEqual([["/health", "hook-runner"]]);
  });
});

describe("modes", () => {
  it("local: no auth, no /v1, no token endpoint, and the graph answers", async () => {
    const fake = await startFake({ mode: "local" });
    for (const [method, path] of [
      ["GET", "/v1/work-dashboard/widgets"],
      ["POST", "/v1/checkouts/resolve"],
      ["POST", "/oauth/token"],
      ["GET", "/api/connect/device?state=x"],
    ]) {
      const res = await call(fake, method, path, method === "GET" ? {} : { body: {} });
      expect(res.status, path).toBe(404);
      expect(res.text).toBe("");
    }
    expect(await call(fake, "GET", "/health")).toMatchObject({ status: 200, text: "ok" });
    expect((await call(fake, "POST", "/agent/governance", { body: { action: "check" } })).body).toEqual(CLOUD_RULES.governance_permit);
    expect((await call(fake, "POST", "/memory/forget", { body: { uid: "n1" } })).status).toBe(200);
    expect(fake.requests.every((r) => r.credential === "none")).toBe(true);
  });

  it("apikey: a known key is admitted, an unknown one is 401 invalid API key", async () => {
    const fake = await startFake({ mode: "apikey" });
    expect((await call(fake, "GET", "/goals", { token: fake.apiKey })).status).toBe(200);
    const unknownKey = await call(fake, "GET", "/goals", { token: "mg_live_not_known" });
    expect({ status: unknownKey.status, body: unknownKey.body }).toEqual(expected("auth_invalid_api_key"));
    const readKey = await startFake({ mode: "apikey", apiKeys: [{ key: "mg_live_read_only", scopes: ["read"] }] });
    const write = await call(readKey, "POST", "/reality/capture", { token: "mg_live_read_only", body: { action: "observation" } });
    expect({ status: write.status, body: write.body }).toEqual(expected("scope_missing", { scope: "write" }));
  });

  it("device: Cloud's public paths need no bearer and everything else does", async () => {
    const fake = await startFake();
    expect((await call(fake, "GET", "/health")).body).toMatchObject({ status: "ok", oauth_issuer: true });
    const res = await call(fake, "GET", "/v1/work-dashboard/widgets");
    expect({ status: res.status, body: res.body }).toEqual(expected("auth_missing_bearer"));
  });
});

describe("checkout recognition", () => {
  it("answers new_identity with a personal Space uid that does not exist", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    const origin = "github.com/Example/Sample-Repo";
    const res = await call(fake, "POST", "/v1/checkouts/resolve", { token, body: { normalizedOrigin: origin } });
    const digest = crypto
      .createHash("sha256")
      .update(`${fake.account.org}:${fake.account.sub}:${origin.toLowerCase()}`)
      .digest("hex")
      .slice(0, 16);
    expect(res).toMatchObject({ status: 200, body: { status: "new_identity", spaceUid: `space:personal:${digest}` } });
    const write = await call(fake, "POST", "/reality/capture", {
      token,
      body: { action: "observation", space_uid: `space:personal:${digest}` },
    });
    expect(write.status).toBe(404);
  });

  it("answers matched and ambiguous from the org's connected repositories, and refuses a raw origin", async () => {
    const fake = await startFake({ repositories: [{ id: "repo-1", fullName: "example/one" }] });
    const { accessToken: token } = fake.issueDeviceSession();
    const resolve = (normalized_origin: string) => call(fake, "POST", "/v1/checkouts/resolve", { token, body: { normalized_origin } });
    expect((await resolve("github.com/example/one")).body).toEqual({
      status: "matched",
      orgId: fake.account.org,
      spaceUid: "space:repo:repo-1",
      repoUid: "repo-1",
    });
    fake.connectRepository("Example/One", "repo-2");
    expect((await resolve("github.com/example/one")).body).toEqual({ status: "ambiguous", candidateCount: 2 });
    for (const [raw, message] of [
      ["https://github.com/example/one", "normalized_origin must be a credential-free host/owner/repo identifier"],
      ["github.com/example", "normalized_origin must include host, owner, and repository segments"],
      ["github/example/one", "normalized_origin host must be a valid domain"],
    ]) {
      const res = await resolve(raw);
      expect({ status: res.status, body: res.body }, raw).toEqual(expected("invalid_origin", { message }));
    }
  });
});

describe("work dashboard", () => {
  it("serves /widgets with Cloud's keys and field names", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    const res = await call(fake, "GET", "/v1/work-dashboard/widgets", { token });
    const body = res.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(Object.keys(CLOUD_RULES.work_dashboard.widgets).sort());
    expect(body.memberId).toBe(fake.account.sub);
    expect(Number.isNaN(Date.parse(String(body.syncedAt)))).toBe(false);
    for (const key of ["objectives", "blockers", "decisions", "updates", "tasks", "lanes"]) {
      expect(Array.isArray(body[key]), key).toBe(true);
    }
    const [decision] = body.decisions as Record<string, unknown>[];
    expect(Object.keys(decision).sort()).toEqual(["decision_id", "href", "requested_by", "story_uid", "title"]);
    const [lane] = body.lanes as Record<string, unknown>[];
    expect(lane).toMatchObject({ name: expect.any(String), state: "active", href: expect.any(String) });
    expect(lane).not.toHaveProperty("blocker_count");
  });

  it("serves /feed as {cursor, reset, needs_you_count, events}", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    const res = await call(fake, "GET", "/v1/work-dashboard/feed", { token });
    const body = res.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["cursor", "events", "needs_you_count", "reset"]);
    const [event] = body.events as Record<string, unknown>[];
    expect(event.org_id).toBe(fake.account.org);
  });

  it("accepts presence on the legacy route, and on the device route under device-sessions", async () => {
    const fake = await startFake();
    const { accessToken: token } = fake.issueDeviceSession();
    const sessions = [{ session_id: "s1" }];
    const legacy = await call(fake, "PUT", "/v1/work-dashboard/sessions", { token, body: { sessions } });
    expect(legacy.body).toMatchObject({ accepted: 1, updated_at: expect.any(String) });
    expect((await call(fake, "GET", "/v1/work-dashboard/sessions", { token })).body).toMatchObject({ sessions });

    fake.configure({ allowlist: "device-sessions" });
    const device = await call(fake, "PUT", "/v1/work-dashboard/devices/laptop-1/sessions", { token, body: { sessions } });
    expect(Object.keys(device.body as object).sort()).toEqual(["accepted", "detached", "device_id", "lease_expires_at", "updated_at"]);
    expect(device.body).toMatchObject({ accepted: 1, detached: 0, device_id: "laptop-1" });
    const poll = await call(fake, "GET", "/v1/work-dashboard/devices/laptop-1/commands", { token });
    expect(poll.body).toEqual({ device_id: "laptop-1", commands: [], expired_count: 0 });
    const bad = await call(fake, "GET", `/v1/work-dashboard/devices/${encodeURIComponent("bad id")}/commands`, { token });
    expect({ status: bad.status, body: bad.body }).toEqual(expected("invalid_device_id"));
  });

  it("refuses a viewer's presence only where Cloud carries the viewer role", async () => {
    const fake = await startFake({ viewer: true });
    const { accessToken: token } = fake.issueDeviceSession();
    expect((await call(fake, "PUT", "/v1/work-dashboard/sessions", { token, body: { sessions: [] } })).status).toBe(200);
    fake.configure({ allowlist: "device-sessions" });
    for (const path of ["/v1/work-dashboard/sessions", "/v1/work-dashboard/devices/laptop-1/sessions"]) {
      const res = await call(fake, "PUT", path, { token, body: { sessions: [] } });
      expect({ status: res.status, body: res.body }, path).toEqual(expected("viewer_denied"));
    }
    expect((await call(fake, "GET", "/v1/work-dashboard/widgets", { token })).status).toBe(200);
  });
});

describe("monthly quota", () => {
  it("answers 429 {error, plan, limit} once the allowance is used, before the route", async () => {
    const fake = await startFake({ quota: { plan: "free", limit: 2, used: 0 } });
    const { accessToken: token } = fake.issueDeviceSession();
    expect((await call(fake, "GET", "/v1/work-dashboard/widgets", { token })).status).toBe(200);
    expect((await call(fake, "POST", "/reality/capture", { token, body: { action: "observation" } })).status).toBe(200);
    for (const [method, path] of [
      ["GET", "/v1/work-dashboard/widgets"],
      ["POST", "/agent/governance"],
    ]) {
      const res = await call(fake, method, path, { token, ...(method === "GET" ? {} : { body: { action: "check" } }) });
      expect({ status: res.status, body: res.body }, path).toEqual(expected("quota_monthly_calls", { plan: "free", limit: 2 }));
    }
    expect(CLOUD_RULES.rules.quota_monthly_calls.body).toEqual({ error: "monthly API call limit exceeded", plan: "{plan}", limit: "{limit}" });
    fake.configure({ quota: null });
    expect((await call(fake, "GET", "/v1/work-dashboard/widgets", { token })).status).toBe(200);
  });
});

describe("custom answers", () => {
  it("answers a route from a test handler only after every rule has passed", async () => {
    const known = "space:project:known-0123456789ab";
    const fake = await startFake({ spaces: [known] });
    const { accessToken: token } = fake.issueDeviceSession();
    const seen: unknown[] = [];
    fake.route("POST", "/agent/plan", (request) => {
      seen.push({ space: request.appliedSpace, bound: request.boundAgent, credential: request.credential });
      return { body: { uid: "task-1", status: "pending" } };
    });
    fake.route("GET", /^\/v1\/work-dashboard\/widgets$/, () => ({ status: 503, body: { error: "unavailable" } }));
    const plan = (body: Record<string, unknown>) => call(fake, "POST", "/agent/plan", { token, body });
    expect((await plan({ action: "create_task", agent_id: "u-0123456789ab" })).status).toBe(403);
    expect((await plan({ action: "create_task", space_uid: "space:project:missing-0123456789ab" })).status).toBe(404);
    expect(await plan({ action: "create_task", space_uid: known })).toMatchObject({ status: 200, body: { uid: "task-1" } });
    expect(seen).toEqual([{ space: known, bound: fake.boundAgent, credential: "device" }]);
    expect((await call(fake, "GET", "/v1/work-dashboard/widgets", { token })).status).toBe(503);
    expect((await call(fake, "GET", "/v1/usage", { token })).status).toBe(403);
    expect(fake.count((r) => r.path === "/agent/plan")).toBe(3);
    fake.clearRequests();
    expect(fake.requests).toEqual([]);
  });
});

describe("the rules file", () => {
  it("has a revision and only client-facing content", () => {
    expect(CLOUD_RULES.contract).toBe("mindgraph-desktop-cloud-rules");
    expect(Number.isInteger(CLOUD_RULES.revision)).toBe(true);
    const text = fs.readFileSync(CLOUD_RULES_PATH, "utf8");
    // No server file references, commit-like hashes, private hosts, keys or local paths.
    expect(text).not.toMatch(/\.rs\b|\.rs:\d/);
    expect(text).not.toMatch(/\b[0-9a-f]{7,40}\b/);
    expect(text).not.toMatch(/mindgraph\.cloud|amazonaws|supabase/i);
    expect(text).not.toMatch(/mg_live_[A-Za-z0-9]/);
    expect(text).not.toMatch(/\/home\/|\/Users\/|\/tmp\//);
  });
});
