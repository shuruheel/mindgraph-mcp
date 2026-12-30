import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { MindGraph } from "mindgraph";
import {
  ClaudeLegacyShimTransport,
  claudeChannelEnabled,
  isClaudeCodeServerDiscover,
} from "../src/claude-channel.js";
import type { ConsentDecision, OnDecision } from "../src/consent.js";
import { drainLocalPeerPrompt, isChannelWakeupPrompt } from "../src/hook-core.js";
import {
  CHANNEL_WAKEUP_WINDOW_MS,
} from "../src/peer-broker.js";
import {
  MAX_AUTONOMOUS_HOPS,
  computeTenantNamespace,
  type PeerMessageEnvelope,
} from "../src/peer-format.js";
import { buildMindGraphServer } from "../src/server.js";
import {
  createShellDaemon,
  queryShellDaemon,
  type ShellDaemon,
} from "../src/shell-daemon.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mg-claude-ch-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function waitFor(
  check: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  expect(check()).toBe(true);
}

function createJsonRpcHarness() {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const received: Array<Record<string, unknown>> = [];
  let buf = "";
  serverToClient.setEncoding("utf8");
  serverToClient.on("data", (chunk: string) => {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        try {
          received.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // ignore
        }
      }
      nl = buf.indexOf("\n");
    }
  });
  const send = (msg: Record<string, unknown>) => {
    clientToServer.write(`${JSON.stringify(msg)}\n`);
  };
  return { clientToServer, serverToClient, received, send };
}

function makeFakeClient(): MindGraph {
  return {} as unknown as MindGraph;
}

function makeOnDecision(root: string): OnDecision {
  return {
    state: "on",
    reason: "consented_worktree",
    directory: root,
    root,
    space_uid: "space-test",
    repo: { root, origin: "git@example.test:org/repo.git", repo_id: "repo-1" },
  } as unknown as OnDecision;
}

describe("Batch 1b opt-in Claude Code live channel push (D4.2)", () => {
  it("keeps MINDGRAPH_CLAUDE_CHANNEL opt-in OFF by default and only enables for local coding claude-code", () => {
    expect(claudeChannelEnabled({ profile: "coding", harness: "claude-code", env: {} })).toBe(false);
    expect(
      claudeChannelEnabled({
        profile: "coding",
        harness: "claude-code",
        env: { MINDGRAPH_CLAUDE_CHANNEL: "0" },
      }),
    ).toBe(false);
    expect(
      claudeChannelEnabled({
        profile: "general",
        harness: "claude-code",
        env: { MINDGRAPH_CLAUDE_CHANNEL: "1" },
      }),
    ).toBe(false);
    expect(
      claudeChannelEnabled({
        profile: "coding",
        hosted: true,
        harness: "claude-code",
        env: { MINDGRAPH_CLAUDE_CHANNEL: "1" },
      }),
    ).toBe(false);
    expect(
      claudeChannelEnabled({
        profile: "coding",
        harness: "codex",
        env: { MINDGRAPH_CLAUDE_CHANNEL: "1" },
      }),
    ).toBe(false);
    expect(
      claudeChannelEnabled({
        profile: "coding",
        harness: "claude-code",
        env: { MINDGRAPH_CLAUDE_CHANNEL: "1" },
      }),
    ).toBe(true);
  });

  it("intercepts server/discover with -32601 ONLY for claude-code and passes through for non-Claude clients and when disabled", async () => {
    const claudeDiscover = {
      jsonrpc: "2.0",
      id: "disc-1",
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2.1.358" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    const codexDiscover = {
      jsonrpc: "2.0",
      id: "disc-2",
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "codex", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    expect(isClaudeCodeServerDiscover(claudeDiscover)).toBe(true);
    expect(isClaudeCodeServerDiscover(codexDiscover)).toBe(false);

    // 1. Non-Claude client on ClaudeLegacyShimTransport passes through to 2026-07-28 server/discover!
    const hCodex = createJsonRpcHarness();
    const root = makeTempDir();
    const decision = makeOnDecision(root);
    const buildWithChannel = () =>
      buildMindGraphServer({
        client: makeFakeClient(),
        serverVersion: "0.42.0",
        instructions: "test",
        profile: "coding",
        agentId: "agent-1",
        governance: {
          baseUrl: "https://api.mindgraph.cloud",
          apiKey: "mg_test",
          agentId: "agent-1",
          credential: "api_key",
        },
        memory: {
          serverVersion: "0.42.0",
          baseUrl: "https://api.mindgraph.cloud",
          profile: "coding",
          harness: "claude-code",
          agentId: "agent-1",
        },
        consent: () => ({ allowed: true, decision }),
        claudeChannel: {
          cwd: root,
          checkConsent: async () => decision,
        },
      });
    const handleCodex = serveStdio(buildWithChannel, {
      transport: new ClaudeLegacyShimTransport(hCodex.clientToServer, hCodex.serverToClient),
    });
    cleanups.push(() => handleCodex.close());

    hCodex.send(codexDiscover);
    await waitFor(() => hCodex.received.some((m) => m.id === "disc-2"));
    const codexReply = hCodex.received.find((m) => m.id === "disc-2")!;
    expect(codexReply.error).toBeUndefined();
    expect(codexReply.result).toBeDefined();

    // 2. Disabled (default OFF): server does NOT advertise experimental["claude/channel"] on 2025-11-25 initialize.
    const hDisabled = createJsonRpcHarness();
    const buildDisabled = () =>
      buildMindGraphServer({
        client: makeFakeClient(),
        serverVersion: "0.42.0",
        instructions: "test",
        profile: "coding",
        agentId: "agent-1",
        governance: {
          baseUrl: "https://api.mindgraph.cloud",
          apiKey: "mg_test",
          agentId: "agent-1",
          credential: "api_key",
        },
        memory: {
          serverVersion: "0.42.0",
          baseUrl: "https://api.mindgraph.cloud",
          profile: "coding",
          harness: "claude-code",
          agentId: "agent-1",
        },
        consent: () => ({ allowed: true, decision }),
      });
    const handleDisabled = serveStdio(buildDisabled, {
      transport: new ClaudeLegacyShimTransport(hDisabled.clientToServer, hDisabled.serverToClient),
    });
    cleanups.push(() => handleDisabled.close());

    hDisabled.send({
      jsonrpc: "2.0",
      id: "init-off",
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { roots: { listChanged: true } },
        clientInfo: { name: "claude-code", version: "2.1.358" },
      },
    });
    await waitFor(() => hDisabled.received.some((m) => m.id === "init-off"));
    const initOffReply = hDisabled.received.find((m) => m.id === "init-off")!;
    const capsOff = (initOffReply.result as Record<string, unknown>).capabilities as Record<string, unknown>;
    expect(capsOff.experimental).toBeUndefined();
  });

  it("pushes live notifications/claude/channel after oninitialized, returns status='pushed', acks exact message_id, and tears down on mid-session consent off", async () => {
    const dir = makeTempDir();
    const checkoutRoot = path.join(dir, "repo-proj");
    fs.mkdirSync(checkoutRoot, { recursive: true });
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    const tenantNs = computeTenantNamespace({
      baseUrl: "https://api.mindgraph.cloud",
      orgId: "org-ch",
      credKind: "api_key",
      principalId: "hash-ch",
    });

    const daemon: ShellDaemon = createShellDaemon({
      env,
      socketPath: sockPath,
      getConnectionStatus: () => ({ connected: false, authMode: "none" }),
      pidAlive: () => true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Register Claude peer (PID 55555) and sibling Codex peer.
    const regClaude = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 1,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "claude-live-1",
        harness: "claude-code",
        repo: "repo-proj",
        branch: "main",
        checkout_root: checkoutRoot,
        pid: 55_555,
        run_state: "idle",
      },
    });
    const regCodex = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 2,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "codex-sender-1",
        harness: "codex",
        repo: "repo-proj",
        branch: "main",
        checkout_root: checkoutRoot,
        pid: 55_556,
        run_state: "active",
      },
    });
    expect(regClaude.ok && regCodex.ok).toBe(true);
    if (!regClaude.ok || !regCodex.ok) return;

    let currentConsent: ConsentDecision = makeOnDecision(checkoutRoot);
    const harness = createJsonRpcHarness();
    const handle = serveStdio(
      () =>
        buildMindGraphServer({
          client: makeFakeClient(),
          serverVersion: "0.42.0",
          instructions: "test",
          profile: "coding",
          agentId: "agent-1",
          governance: {
            baseUrl: "https://api.mindgraph.cloud",
            apiKey: "mg_test",
            agentId: "agent-1",
            credential: "api_key",
          },
          memory: {
            serverVersion: "0.42.0",
            baseUrl: "https://api.mindgraph.cloud",
            profile: "coding",
            harness: "claude-code",
            agentId: "agent-1",
          },
          consent: () =>
            currentConsent.state === "on"
              ? { allowed: true, decision: currentConsent }
              : { allowed: false, payload: { error: "off", code: "mindgraph_off" } },
          claudeChannel: {
            env,
            cwd: checkoutRoot,
            harnessPid: 55_555,
            harnessPidAuthoritative: true,
            tenantNs,
            broker: { socketPath: sockPath },
            checkConsent: async () => currentConsent,
            reconnectBaseMs: 25,
            subscribeTimeoutMs: 5_000,
          },
        }),
      {
        transport: new ClaudeLegacyShimTransport(harness.clientToServer, harness.serverToClient),
      },
    );
    cleanups.push(() => handle.close());

    // 1. Claude Code sends 2026-07-28 server/discover -> shim answers -32601!
    harness.send({
      jsonrpc: "2.0",
      id: "probe-1",
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2.1.358" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });
    await waitFor(() => harness.received.some((m) => m.id === "probe-1"));
    const probeReply = harness.received.find((m) => m.id === "probe-1")!;
    expect((probeReply.error as Record<string, unknown>).code).toBe(-32601);

    // 2. Claude Code falls back to 2025-11-25 initialize WITHOUT experimental["claude/channel"] echo!
    harness.send({
      jsonrpc: "2.0",
      id: "init-1",
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { roots: { listChanged: true }, elicitation: { form: {}, url: {} } },
        clientInfo: { name: "claude-code", version: "2.1.358" },
      },
    });
    await waitFor(() => harness.received.some((m) => m.id === "init-1"));
    const initReply = harness.received.find((m) => m.id === "init-1")!;
    const serverCaps = (initReply.result as Record<string, unknown>).capabilities as Record<string, unknown>;
    expect(serverCaps.experimental).toEqual({ "claude/channel": {} });

    // Before notifications/initialized, peer must NOT yet be live_push!
    const beforeInit = await queryShellDaemon<{ peers: Array<{ peer_id: string; delivery_mode: string }> }>(
      sockPath,
      { id: 3, method: "list_peers", params: { tenant_ns: tenantNs, include_self: true } },
    );
    expect(
      beforeInit.ok &&
        beforeInit.result.peers.find((p) => p.peer_id === regClaude.result.peer_id)?.delivery_mode,
    ).toBe("idle_queued");

    // 3. notifications/initialized fires server.oninitialized -> attaches live_push channel!
    harness.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await waitFor(() => false, 1).catch(() => {});
    let isLivePush = false;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const listed = await queryShellDaemon<{ peers: Array<{ peer_id: string; delivery_mode: string }> }>(
        sockPath,
        { id: 4, method: "list_peers", params: { tenant_ns: tenantNs, include_self: true } },
      );
      if (
        listed.ok &&
        listed.result.peers.find((p) => p.peer_id === regClaude.result.peer_id)?.delivery_mode ===
          "live_push"
      ) {
        isLivePush = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(isLivePush).toBe(true);

    // 4. Codex sends a message -> receives status='pushed', Claude receives notifications/claude/channel, and broker acks!
    const sent = await queryShellDaemon<{
      message_id: string;
      thread_id: string;
      status: string;
    }>(sockPath, {
      id: 5,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "codex-sender-1",
        to_peer_id: regClaude.result.peer_id,
        text: "please review schema v3",
      },
    });
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    expect(sent.result.status).toBe("pushed");

    await waitFor(() =>
      harness.received.some((m) => m.method === "notifications/claude/channel"),
    );
    const notif = harness.received.find((m) => m.method === "notifications/claude/channel")!;
    const notifParams = notif.params as {
      content: string;
      meta: Record<string, unknown>;
    };
    expect(notifParams.content).toContain("<peer_message ");
    expect(notifParams.content).toContain("please review schema v3");
    expect(notifParams.meta).toEqual({
      source: "mindgraph-peer",
      message_id: sent.result.message_id,
      thread_id: sent.result.thread_id,
      from: regCodex.result.peer_id,
    });

    // Verify exact message_id was acknowledged (inbox is empty).
    await new Promise((r) => setTimeout(r, 40));
    const inboxAfterPush = await queryShellDaemon<{ messages: PeerMessageEnvelope[] }>(sockPath, {
      id: 6,
      method: "lease_peer_inbox",
      params: { tenant_ns: tenantNs, harness_session_id: "claude-live-1" },
    });
    expect(inboxAfterPush.ok && inboxAfterPush.result.messages).toHaveLength(0);

    // 5. Mid-session consent turned OFF -> next message is NOT pushed and checkout is unregistered!
    // Wait briefly so the loop re-subscribes.
    await new Promise((r) => setTimeout(r, 40));
    currentConsent = {
      state: "off",
      reason: "opted_out",
      directory: checkoutRoot,
      root: checkoutRoot,
    } as unknown as ConsentDecision;

    await queryShellDaemon(sockPath, {
      id: 7,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "codex-sender-1",
        to_peer_id: regClaude.result.peer_id,
        text: "must never be pushed after off",
      },
    });

    // Wait for unregister_checkout triggered by fresh consent check failing.
    let unregistered = false;
    const offDeadline = Date.now() + 2_000;
    while (Date.now() < offDeadline) {
      const listed = await queryShellDaemon<{ peers: Array<{ peer_id: string }> }>(sockPath, {
        id: 8,
        method: "list_peers",
        params: { tenant_ns: tenantNs, include_self: true },
      });
      if (listed.ok && listed.result.peers.length === 0) {
        unregistered = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(unregistered).toBe(true);
    const channelNotifs = harness.received.filter(
      (m) => m.method === "notifications/claude/channel",
    );
    expect(channelNotifs).toHaveLength(1);
  });

  it("suppresses UserPromptSubmit hop-counter reset and double-injection on channel wake-ups (within 5s OR tagged prompt)", async () => {
    const dir = makeTempDir();
    const checkoutRoot = path.join(dir, "repo-guard");
    fs.mkdirSync(checkoutRoot, { recursive: true });
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    const tenantNs = computeTenantNamespace({
      baseUrl: "https://api.mindgraph.cloud",
      orgId: "org-guard",
      credKind: "api_key",
      principalId: "hash-guard",
    });
    let clock = 1_770_000_000_000;

    expect(isChannelWakeupPrompt('<channel source="mindgraph-peer">hi</channel>')).toBe(true);
    expect(isChannelWakeupPrompt('<peer_message id="m1">hi</peer_message>')).toBe(true);
    expect(isChannelWakeupPrompt("please run tests")).toBe(false);

    const daemon = createShellDaemon({
      env,
      socketPath: sockPath,
      now: () => clock,
      getConnectionStatus: () => ({ connected: false, authMode: "none" }),
      pidAlive: () => true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const regClaude = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 1,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "claude-guard",
        harness: "claude-code",
        repo: "repo-guard",
        branch: "main",
        checkout_root: checkoutRoot,
        run_state: "active",
      },
    });
    const regCodex = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 2,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "codex-guard",
        harness: "codex",
        repo: "repo-guard",
        branch: "main",
        checkout_root: checkoutRoot,
        run_state: "active",
      },
    });
    if (!regClaude.ok || !regCodex.ok) throw new Error("register failed");

    // Exhaust MAX_AUTONOMOUS_HOPS - 1 (5) sends from claude-guard -> codex-guard.
    for (let i = 0; i < MAX_AUTONOMOUS_HOPS - 1; i += 1) {
      const s = await queryShellDaemon(sockPath, {
        id: 10 + i,
        method: "send_peer_message",
        params: {
          tenant_ns: tenantNs,
          from_session_id: "claude-guard",
          to_peer_id: regCodex.result.peer_id,
          text: `msg ${i}`,
        },
      });
      expect(s.ok).toBe(true);
    }

    // Attach a channel subscriber on claude-guard, then push 1 message from codex-guard (hop 6/6!).
    const subPromise = queryShellDaemon<{ delivery_id: string; messages: PeerMessageEnvelope[] }>(
      sockPath,
      {
        id: 20,
        method: "subscribe_peer_inbox",
        params: {
          tenant_ns: tenantNs,
          harness_session_id: "claude-guard",
          mode: "channel",
          timeout_ms: 5_000,
        },
      },
      5_000,
    );
    await new Promise((r) => setTimeout(r, 30));

    const pushFromCodex = await queryShellDaemon<{ status: string }>(sockPath, {
      id: 21,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "codex-guard",
        to_peer_id: regClaude.result.peer_id,
        text: "channel wake message",
      },
    });
    expect(pushFromCodex.ok && pushFromCodex.result.status).toBe("pushed");
    const subRes = await subPromise;
    expect(subRes.ok && subRes.result.messages).toHaveLength(1);

    // Ack as channel does.
    if (subRes.ok) {
      await queryShellDaemon(sockPath, {
        id: 22,
        method: "ack_peer_message",
        params: {
          tenant_ns: tenantNs,
          harness_session_id: "claude-guard",
          delivery_id: subRes.result.delivery_id,
          message_ids: subRes.result.messages.map((m) => m.message_id),
        },
      });
    }

    const decision = makeOnDecision(checkoutRoot);

    // 1. UserPromptSubmit fires 1s after channel push (even with plain prompt):
    //    MUST NOT reset hop counters and MUST NOT double-inject!
    clock += 1_000;
    const drainedWithin5s = await drainLocalPeerPrompt(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "claude-guard",
        cwd: checkoutRoot,
        prompt: "plain wake prompt",
      },
      decision,
      { harness: "claude-code", peerSocketPath: sockPath, peerTenantNs: tenantNs, peerEnv: env },
    );
    expect(drainedWithin5s?.messages).toHaveLength(0);

    // Hop limit (6/6) must STILL be enforced!
    const blocked1 = await queryShellDaemon(sockPath, {
      id: 23,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "claude-guard",
        to_peer_id: regCodex.result.peer_id,
        text: "7th send must be blocked",
      },
    });
    expect(blocked1.ok).toBe(false);
    if (!blocked1.ok) expect(blocked1.error.code).toBe("hop_limit_reached");

    // 2. Advance past 5s window, fire UserPromptSubmit with <channel> / <peer_message> tag:
    //    isChannelWakeupPrompt MUST STILL suppress hop reset!
    clock += CHANNEL_WAKEUP_WINDOW_MS + 1_000;
    const drainedTagged = await drainLocalPeerPrompt(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "claude-guard",
        cwd: checkoutRoot,
        prompt: '<channel source="mindgraph-peer"><peer_message id="m1">hi</peer_message></channel>',
      },
      decision,
      { harness: "claude-code", peerSocketPath: sockPath, peerTenantNs: tenantNs, peerEnv: env },
    );
    expect(drainedTagged?.messages).toHaveLength(0);

    const blocked2 = await queryShellDaemon(sockPath, {
      id: 24,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "claude-guard",
        to_peer_id: regCodex.result.peer_id,
        text: "still blocked after tagged wakeup",
      },
    });
    expect(blocked2.ok).toBe(false);
    if (!blocked2.ok) expect(blocked2.error.code).toBe("hop_limit_reached");

    // 3. Genuine human UserPromptSubmit (> 5s after channel push, no channel/peer tags) resets hop counter!
    await drainLocalPeerPrompt(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "claude-guard",
        cwd: checkoutRoot,
        prompt: "human follow-up prompt",
      },
      decision,
      { harness: "claude-code", peerSocketPath: sockPath, peerTenantNs: tenantNs, peerEnv: env },
    );

    const allowedAfterHuman = await queryShellDaemon(sockPath, {
      id: 25,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "claude-guard",
        to_peer_id: regCodex.result.peer_id,
        text: "allowed after real human prompt",
      },
    });
    expect(allowedAfterHuman.ok).toBe(true);
  });

  it("cleans up live_push channel subscription on server.onclose and supports send wait_seconds returning status='replied'", async () => {
    const dir = makeTempDir();
    const checkoutRoot = path.join(dir, "repo-close");
    fs.mkdirSync(checkoutRoot, { recursive: true });
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    const tenantNs = computeTenantNamespace({
      baseUrl: "https://api.mindgraph.cloud",
      orgId: "org-close",
      credKind: "api_key",
      principalId: "hash-close",
    });

    const daemon = createShellDaemon({
      env,
      socketPath: sockPath,
      getConnectionStatus: () => ({ connected: false, authMode: "none" }),
      pidAlive: () => true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const regClaude = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 1,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "claude-close-1",
        harness: "claude-code",
        repo: "repo-close",
        branch: "main",
        checkout_root: checkoutRoot,
        pid: 66_666,
        run_state: "idle",
      },
    });
    await queryShellDaemon(sockPath, {
      id: 2,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "codex-close-1",
        harness: "codex",
        repo: "repo-close",
        branch: "main",
        checkout_root: checkoutRoot,
        pid: 66_667,
        run_state: "active",
      },
    });
    if (!regClaude.ok) throw new Error("register failed");

    const decision = makeOnDecision(checkoutRoot);
    const harness = createJsonRpcHarness();
    const handle = serveStdio(
      () =>
        buildMindGraphServer({
          client: makeFakeClient(),
          serverVersion: "0.42.0",
          instructions: "test",
          profile: "coding",
          agentId: "agent-1",
          governance: {
            baseUrl: "https://api.mindgraph.cloud",
            apiKey: "mg_test",
            agentId: "agent-1",
            credential: "api_key",
          },
          memory: {
            serverVersion: "0.42.0",
            baseUrl: "https://api.mindgraph.cloud",
            profile: "coding",
            harness: "claude-code",
            agentId: "agent-1",
          },
          consent: () => ({ allowed: true, decision }),
          claudeChannel: {
            env,
            cwd: checkoutRoot,
            harnessPid: 66_666,
            harnessPidAuthoritative: true,
            tenantNs,
            broker: { socketPath: sockPath },
            checkConsent: async () => decision,
            reconnectBaseMs: 25,
            subscribeTimeoutMs: 5_000,
          },
        }),
      {
        transport: new ClaudeLegacyShimTransport(harness.clientToServer, harness.serverToClient),
      },
    );
    cleanups.push(() => handle.close());

    harness.send({
      jsonrpc: "2.0",
      id: "init-c",
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "claude-code", version: "2.1.358" },
      },
    });
    await waitFor(() => harness.received.some((m) => m.id === "init-c"));
    harness.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    // Wait until live_push is attached.
    let liveAttached = false;
    const attachDeadline = Date.now() + 2_000;
    while (Date.now() < attachDeadline) {
      const listed = await queryShellDaemon<{ peers: Array<{ peer_id: string; delivery_mode: string }> }>(
        sockPath,
        { id: 3, method: "list_peers", params: { tenant_ns: tenantNs, include_self: true } },
      );
      if (
        listed.ok &&
        listed.result.peers.find((p) => p.peer_id === regClaude.result.peer_id)?.delivery_mode ===
          "live_push"
      ) {
        liveAttached = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(liveAttached).toBe(true);

    // Codex sends with wait_seconds=5 -> Claude gets channel notification and replies -> Codex gets status='replied'!
    const sendWait = queryShellDaemon<{ status: string; thread_id: string; reply?: PeerMessageEnvelope }>(
      sockPath,
      {
        id: 4,
        method: "send_peer_message",
        params: {
          tenant_ns: tenantNs,
          from_session_id: "codex-close-1",
          to_peer_id: regClaude.result.peer_id,
          text: "need quick reply",
          wait_seconds: 5,
        },
      },
      6_000,
    );
    await waitFor(() => harness.received.some((m) => m.method === "notifications/claude/channel"));
    const notif = harness.received.find((m) => m.method === "notifications/claude/channel")!;
    const threadId = ((notif.params as Record<string, unknown>).meta as Record<string, unknown>).thread_id as string;

    await queryShellDaemon(sockPath, {
      id: 5,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "claude-close-1",
        thread_id: threadId,
        text: "CHANNEL_ACK_9182",
        reply_expected: false,
      },
    });
    const sendRes = await sendWait;
    expect(sendRes.ok).toBe(true);
    if (sendRes.ok) {
      expect(sendRes.result.status).toBe("replied");
      expect(sendRes.result.reply?.text).toBe("CHANNEL_ACK_9182");
    }

    // Wait briefly for channel loop to re-subscribe, then close client stream (`onclose`) -> drops off live_push!
    await new Promise((r) => setTimeout(r, 40));
    harness.clientToServer.end();

    let detached = false;
    const closeDeadline = Date.now() + 2_000;
    while (Date.now() < closeDeadline) {
      const listed = await queryShellDaemon<{ peers: Array<{ peer_id: string; delivery_mode: string }> }>(
        sockPath,
        { id: 6, method: "list_peers", params: { tenant_ns: tenantNs, include_self: true } },
      );
      if (
        listed.ok &&
        listed.result.peers.find((p) => p.peer_id === regClaude.result.peer_id)?.delivery_mode ===
          "idle_queued"
      ) {
        detached = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(detached).toBe(true);
  });
});
