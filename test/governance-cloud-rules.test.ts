import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { MindGraph } from "mindgraph";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearGeneratedToolCache } from "../src/generated-tools.js";
import {
  checkMcpGovernance,
  resetGovernanceCapability,
  SIGN_IN_AGAIN_TEXT,
  type CredentialSource,
  type GovernanceConfig,
} from "../src/governance.js";
import { buildMindGraphServer } from "../src/server.js";
import { FORGET_NOT_YET_TEXT } from "../src/tools.js";
import { CLOUD_RULES, CloudRulesFake, type CloudRulesFakeOptions } from "./support/cloud-rules-fake.js";

// The governance checkpoint and the tool layer against the cloud-rules fake:
// each refusal the server gives reaches the model as its own cause and the
// remedy that fits the credential, and the checkpoint's waits are bounded.

const fakes: CloudRulesFake[] = [];

async function startFake(options: CloudRulesFakeOptions = {}): Promise<CloudRulesFake> {
  const fake = await CloudRulesFake.start(options);
  fakes.push(fake);
  return fake;
}

beforeEach(() => {
  resetGovernanceCapability();
  clearGeneratedToolCache();
});

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
});

function configFor(
  fake: CloudRulesFake,
  apiKey: string,
  credential: CredentialSource,
  extra: Partial<GovernanceConfig> = {},
): GovernanceConfig {
  return {
    baseUrl: fake.baseUrl,
    apiKey,
    orgId: fake.account.org,
    agentId: credential === "device_grant" ? fake.boundAgent : "u-0123456789abcdef",
    credential,
    retryDelaysMs: [0, 0],
    ...extra,
  };
}

const governanceCalls = (fake: CloudRulesFake) => fake.count((record) => record.path === "/agent/governance");

function message(result: Awaited<ReturnType<typeof checkMcpGovernance>>): string {
  expect(result.allowed).toBe(false);
  return (result as { message: string }).message;
}

describe("governance refusals from the cloud rules", () => {
  it("asks a desktop sign-in whose token has expired to sign in again, with one request", async () => {
    const fake = await startFake();
    const expired = fake.mintAccessToken({ ttlSeconds: -3_600 });
    const result = await checkMcpGovernance("mindgraph_retrieve", {}, configFor(fake, expired, "device_grant"));
    expect(message(result)).toBe(SIGN_IN_AGAIN_TEXT);
    expect(result).toMatchObject({ code: "needs_sign_in", status: 401, retriable: false });
    expect(governanceCalls(fake)).toBe(1);
  });

  it("tells a desktop client that sent a foreign agent id to update", async () => {
    const fake = await startFake();
    const { accessToken } = fake.issueDeviceSession();
    const result = await checkMcpGovernance(
      "mindgraph_retrieve",
      {},
      configFor(fake, accessToken, "device_grant", { agentId: "u-0123456789abcdef" }),
    );
    expect(message(result)).toBe("This MindGraph client sent an agent id this sign-in does not allow. Update MindGraph.");
    expect(fake.requests.at(-1)).toMatchObject({ status: 403, code: "agent_identity_mismatch", agentId: "foreign" });
  });

  it("tells an agent-bound API key how to fix the identity", async () => {
    const key = "mg_live_bound_key_for_tests";
    const fake = await startFake({ mode: "apikey", apiKeys: [{ key, boundAgent: "agent:managed-1" }] });
    const result = await checkMcpGovernance("mindgraph_retrieve", {}, configFor(fake, key, "api_key"));
    expect(message(result)).toBe(
      "This API key is bound to a managed agent. Use an unbound key, or set MINDGRAPH_AGENT_ID to the bound agent's id.",
    );
  });

  it("tells a read-only API key which permission it lacks", async () => {
    const key = "mg_live_read_only_key_for_tests";
    const fake = await startFake({ mode: "apikey", apiKeys: [{ key, scopes: ["read"] }] });
    const result = await checkMcpGovernance("mindgraph_retrieve", {}, configFor(fake, key, "api_key"));
    expect(message(result)).toBe("This credential lacks the 'write' permission (a read-only key cannot run tools).");
    expect(result).toMatchObject({ code: "missing_scope", scope: "write" });
  });

  it("answers a monthly quota 429 once, with the allowance, and does not retry it", async () => {
    const fake = await startFake({ quota: { plan: "free", limit: 10_000, used: 10_000 } });
    const { accessToken } = fake.issueDeviceSession();
    const result = await checkMcpGovernance("mindgraph_retrieve", {}, configFor(fake, accessToken, "device_grant"));
    expect(message(result)).toBe(
      "This organization has used its free allowance of 10000 API calls this month. Nothing was saved. MindGraph works again when the allowance resets or the plan changes.",
    );
    expect(result).toMatchObject({ code: "quota_exceeded", limit: 10_000, plan: "free", retriable: false });
    expect(governanceCalls(fake)).toBe(1);
    expect(CLOUD_RULES.rules.quota_monthly_calls.status).toBe(429);
  });

  it("reports a malformed policy and asks for an admin", async () => {
    const fake = await startFake();
    const { accessToken } = fake.issueDeviceSession();
    fake.route("POST", "/agent/governance", () => ({
      status: 400,
      body: { error: "validation error: policy props could not be read", code: "invalid_governance_check" },
    }));
    const result = await checkMcpGovernance("mindgraph_retrieve", {}, configFor(fake, accessToken, "device_grant"));
    expect(message(result)).toMatch(
      /^A policy in this organization is malformed, so tool calls cannot be checked\. Ask an admin\./,
    );
    expect(governanceCalls(fake)).toBe(1);
  });

  it("ends a check against a stalled checkpoint within its budget", async () => {
    const fake = await startFake();
    const { accessToken } = fake.issueDeviceSession();
    fake.route("POST", "/agent/governance", () => new Promise(() => {}));
    const started = Date.now();
    const result = await checkMcpGovernance(
      "mindgraph_retrieve",
      {},
      configFor(fake, accessToken, "device_grant", { budgetMs: 300 }),
    );
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(result).toMatchObject({ allowed: false, code: "unreachable", retriable: true });
    expect(message(result)).toContain("no answer within 0.3 s");
  });

  it("asks once for a repeated question, and every time when the answer is a deny", async () => {
    const fake = await startFake();
    const { accessToken } = fake.issueDeviceSession();
    const config = configFor(fake, accessToken, "device_grant");
    const brief = { action: "context", mode: "brief" };
    expect(await checkMcpGovernance("mindgraph_memory", brief, config)).toEqual({ allowed: true });
    expect(await checkMcpGovernance("mindgraph_memory", brief, config)).toEqual({ allowed: true });
    expect(governanceCalls(fake)).toBe(1);

    fake.route("POST", "/agent/governance", () => ({
      status: 200,
      body: { ...CLOUD_RULES.governance_permit, decision: "deny", fired_policies: [{ name: "No captures" }] },
    }));
    for (let i = 0; i < 2; i++) {
      const denied = await checkMcpGovernance("mindgraph_capture", { action: "observation" }, config);
      expect(message(denied)).toBe("Denied by MindGraph governance policy No captures");
    }
    expect(governanceCalls(fake)).toBe(3);
  });
});

// ── Through the MCP server ─────────────────────────────────────────────

async function callTool(
  fake: CloudRulesFake,
  apiKey: string,
  credential: CredentialSource,
  name: string,
  args: Record<string, unknown>,
) {
  const config = configFor(fake, apiKey, credential);
  const server = buildMindGraphServer({
    client: new MindGraph({ baseUrl: fake.baseUrl, apiKey, orgId: fake.account.org, maxRetries: 0 }),
    serverVersion: "test",
    instructions: "",
    profile: "general",
    agentId: config.agentId,
    governance: config,
    memory: { profile: "general" },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const mcp = new Client({ name: "governance-test", version: "0" });
  await mcp.connect(clientSide);
  try {
    const result = await mcp.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0].text;
    return { result, body: JSON.parse(text) as Record<string, unknown> };
  } finally {
    await mcp.close();
  }
}

describe("tool refusals from the cloud rules", () => {
  it("tells a desktop sign-in it cannot forget yet, for the preview too", async () => {
    const fake = await startFake();
    const { accessToken } = fake.issueDeviceSession();
    for (const args of [
      { action: "forget", uid: "node-1" },
      { action: "forget", uid: "node-1", confirm: true },
    ]) {
      const { result, body } = await callTool(fake, accessToken, "device_grant", "mindgraph_remember", args);
      expect(result.isError).toBe(true);
      expect(body).toMatchObject({ error: FORGET_NOT_YET_TEXT, code: "missing_scope", scope: "evolve", retriable: false });
    }
    expect(FORGET_NOT_YET_TEXT).toBe(
      "This sign-in cannot forget yet; a MindGraph Cloud update will allow it, after which you sign in again once.",
    );
    expect(fake.count((record) => record.path === "/memory/forget" && record.status === 403)).toBe(2);
  });

  it("tells an API key without evolve which scope forget needs", async () => {
    const key = "mg_live_no_evolve_key_for_tests";
    const fake = await startFake({ mode: "apikey", apiKeys: [{ key, scopes: ["read", "write"] }] });
    const { body } = await callTool(fake, key, "api_key", "mindgraph_remember", { action: "forget", uid: "node-1" });
    expect(body).toMatchObject({ code: "missing_scope", scope: "evolve" });
    expect(body.error).toBe(
      "This credential lacks the 'evolve' permission, which mindgraph_remember forget needs. Nothing was changed. Use an API key that has the 'evolve' scope.",
    );
  });

  it("checks a generated ontology tool as a read, from its manifest descriptor", async () => {
    const fake = await startFake();
    const { accessToken } = fake.issueDeviceSession();
    const name = "s_requirements_1a2b3c4d__requirement_search_9f8e7d6c";
    fake.route("GET", "/v1/ontology/tools", () => ({
      status: 200,
      body: {
        tools: [
          {
            name,
            description: "Search requirements",
            schema_id: "schema-requirements",
            object_type: "Requirement",
            maps_to: "search",
            input_schema: { type: "object", properties: { query: { type: "string" } } },
          },
        ],
      },
    }));
    const checks: Array<Record<string, unknown>> = [];
    fake.route("POST", "/agent/governance", (request) => {
      checks.push(request.body as Record<string, unknown>);
      return { status: 200, body: CLOUD_RULES.governance_permit };
    });
    await callTool(fake, accessToken, "device_grant", name, { query: "dispatch" });
    expect(checks).toHaveLength(1);
    expect(checks[0].target).toMatchObject({ tool_name: name, mutability: "read" });
  });
});
