import { afterEach, expect, it, vi } from "vitest";
import { AGENT_FILTER_ROUTES, bindAgentIdentity, installBoundAgentFetch, withBoundAgent } from "../src/agent-identity.js";
import { CLOUD_RULES } from "./support/cloud-rules-fake.js";

const jwt = (claims: object) => `Bearer h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const DEVICE = jwt({ token_use: "api", client_id: "mindgraph-omarchy", sub: "user-1" });
const STAMPED = jwt({ token_use: "api", agent_id: "mcp:127.0.0.1:user-1" });
const PLAN = "https://api.example/agent/plan";
const body = JSON.stringify({ action: "resume_work", agent_id: "u-local", limit: 1 });

afterEach(() => vi.unstubAllGlobals());

it("leaves the agent to the server under a browser sign-in", () => {
  expect(JSON.parse(bindAgentIdentity(body, DEVICE, PLAN))).toEqual({ action: "resume_work", limit: 1 });
});

it("names the identity the token carries when the server stamped one", () => {
  expect(JSON.parse(bindAgentIdentity(body, STAMPED, PLAN)).agent_id).toBe("mcp:127.0.0.1:user-1");
});

it("keeps the client's identity for an API key and for any other token", () => {
  for (const authorization of ["Bearer mg_live_abc", jwt({ token_use: "mcp" }), "Bearer a.b.c", null]) {
    expect(bindAgentIdentity(body, authorization, PLAN)).toBe(body);
  }
});

it("touches only a top-level agent_id in a JSON object", () => {
  const nested = JSON.stringify({ filter: { agent_id: "u-local" } });
  expect(bindAgentIdentity(nested, DEVICE, PLAN)).toBe(nested);
  expect(bindAgentIdentity('not json "agent_id"', DEVICE, PLAN)).toBe('not json "agent_id"');
  expect(bindAgentIdentity('["agent_id"]', DEVICE, PLAN)).toBe('["agent_id"]');
});

// On these routes agent_id filters by creator; the author is the bound
// identity (or `by` on /nodes/delete). Changing this list changes what the
// desktop sends under a browser sign-in, so it is pinned here and against the
// server rules the cloud-rules fake enforces.
it("pins the creator-filter routes, where agent_id is sent as given", () => {
  expect(AGENT_FILTER_ROUTES).toEqual(["/search", "/search/agent", "/nodes/delete"]);
  expect(CLOUD_RULES.identity.creator_filters.map((f) => `${f.method} ${f.path} ${f.field}`)).toEqual(
    AGENT_FILTER_ROUTES.map((route) => `POST ${route} body.agent_id`),
  );
  const filtered = JSON.stringify({ query: "x", agent_id: "mcp:claude.ai:user-2", limit: 5 });
  for (const route of AGENT_FILTER_ROUTES) {
    for (const authorization of [DEVICE, STAMPED]) {
      expect(bindAgentIdentity(filtered, authorization, `https://api.example${route}`)).toBe(filtered);
      expect(bindAgentIdentity(filtered, authorization, `http://127.0.0.1:18790${route}?trace=1`)).toBe(filtered);
    }
  }
});

it("binds every other route, including near misses of the filter routes", () => {
  const authorRoutes = [
    "/agent/plan", "/agent/governance", "/agent/execution", "/reality/entity", "/reality/capture", "/reality/series",
    "/epistemic/argument", "/epistemic/inquiry", "/epistemic/structure", "/intent/commitment", "/intent/deliberation",
    "/action/procedure", "/action/risk", "/action/skill", "/memory/session", "/memory/distill", "/memory/config",
    "/memory/sync", "/memory/remember", "/memory/forget", "/evolve", "/ingest/session", "/node", "/batch",
  ];
  const nearMisses = ["/search/", "/searches", "/search/agents", "/embeddings/search", "/v1/search", "/nodes/delete/x"];
  for (const route of [...authorRoutes, ...nearMisses]) {
    expect(JSON.parse(bindAgentIdentity(body, DEVICE, `https://api.example${route}`)), route).toEqual({ action: "resume_work", limit: 1 });
  }
  expect(JSON.parse(bindAgentIdentity(body, DEVICE, "not a url"))).toEqual({ action: "resume_work", limit: 1 });
});

it("rewrites the request on its way out and passes everything else through", async () => {
  const sent = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}"));
  const bound = withBoundAgent(sent as unknown as typeof fetch);
  await bound(PLAN, { method: "POST", headers: { Authorization: DEVICE, "X-MindGraph-Org": "o" }, body });
  const init = sent.mock.calls[0][1]!;
  expect(JSON.parse(init.body as string)).toEqual({ action: "resume_work", limit: 1 });
  expect(new Headers(init.headers).get("x-mindgraph-org")).toBe("o");

  const get = { headers: { Authorization: DEVICE } };
  await bound("https://api.example/node/1", get);
  expect(sent.mock.calls[1][1]).toBe(get);

  // The route is read from a URL object or a Request as well as a string.
  const search = { method: "POST", headers: { Authorization: DEVICE }, body: JSON.stringify({ query: "x", agent_id: "u-local" }) };
  await bound(new URL("https://api.example/search"), search);
  expect(sent.mock.calls[2][1]).toBe(search);
  await bound(new Request(PLAN, { method: "POST" }), { method: "POST", headers: { Authorization: DEVICE }, body });
  expect(JSON.parse(sent.mock.calls[3][1]!.body as string)).toEqual({ action: "resume_work", limit: 1 });
});

it("installs once on the process fetch", async () => {
  const sent = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", sent);
  installBoundAgentFetch();
  const installed = globalThis.fetch;
  installBoundAgentFetch();
  expect(globalThis.fetch).toBe(installed);
  await fetch("https://api.example/reality/entity", { method: "POST", headers: { Authorization: DEVICE }, body });
  expect(sent.mock.calls[0][1]!.body).not.toContain("agent_id");
});
