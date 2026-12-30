import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopSignIn, desktopSignInKey, saveDeviceAuth, type DeviceAuthRecord } from "../src/device-auth.js";
import { loadOrCreateDeviceIdentity } from "../src/device-identity.js";
import {
  MAX_AUTONOMOUS_HOPS,
  computePeerId,
  computeTenantNamespace,
  type PeerMessageEnvelope,
} from "../src/peer-format.js";
import { createPeerRemoteClient } from "../src/peer-remote.js";
import { handlePeersTool } from "../src/peers-tool.js";
import {
  createShellDaemon,
  queryShellDaemon,
  type SessionPresenceRecord,
  type ShellDaemon,
} from "../src/shell-daemon.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mg-peer-remote-"));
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

interface MockCloudControl {
  baseUrl: string;
  executionSessionsRequests: number;
  setExecutionSessionsHandler: (
    fn: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ) => void;
  enqueueRequests: Array<{
    url: string;
    body: Record<string, unknown>;
  }>;
  setEnqueueStatus: (status: number, body?: Record<string, unknown>) => void;
  ackRequests: Array<{
    url: string;
    body: Record<string, unknown>;
  }>;
  sseOpenCount: number;
  sseCloseCount: number;
  sseOpenStreams: Set<http.ServerResponse>;
  emitSse: (chunk: string) => void;
  closeAllSse: () => void;
  close: () => Promise<void>;
}

async function startMockCloud(): Promise<MockCloudControl> {
  const enqueueRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const ackRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const sseOpenStreams = new Set<http.ServerResponse>();
  let executionSessionsRequests = 0;
  let sseOpenCount = 0;
  let sseCloseCount = 0;
  let enqueueStatus = 202;
  let enqueueErrorBody: Record<string, unknown> | undefined;

  let executionSessionsHandler = (
    _req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        updated_at: new Date().toISOString(),
        sessions: [],
        scope: "member",
        presence_visibility: "member",
      }),
    );
  };

  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    const method = req.method ?? "GET";

    if (method === "GET" && url.startsWith("/v1/work-dashboard/execution-sessions")) {
      executionSessionsRequests += 1;
      executionSessionsHandler(req, res);
      return;
    }

    if (method === "GET" && /^\/v1\/work-dashboard\/devices\/[^/]+\/commands\/stream/.test(url)) {
      sseOpenCount += 1;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(":keepalive\n\n");
      sseOpenStreams.add(res);
      req.on("close", () => {
        if (sseOpenStreams.delete(res)) {
          sseCloseCount += 1;
        }
      });
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
      }

      if (
        method === "POST" &&
        /^\/v1\/work-dashboard\/execution-sessions\/[^/]+\/commands/.test(url)
      ) {
        enqueueRequests.push({ url, body: parsed });
        if (enqueueStatus >= 400) {
          res.writeHead(enqueueStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify(enqueueErrorBody ?? { code: "error", error: "failed" }));
          return;
        }
        res.writeHead(enqueueStatus, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            command: {
              command_id: `cmd-${enqueueRequests.length}`,
              status: "pending",
              created_at: new Date().toISOString(),
            },
            device_online: true,
            deduplicated: enqueueStatus === 200,
          }),
        );
        return;
      }

      if (
        method === "POST" &&
        /^\/v1\/work-dashboard\/devices\/[^/]+\/commands\/([^/]+)\/ack/.test(url)
      ) {
        const match = url.match(/\/commands\/([^/]+)\/ack/);
        const cmdId = match ? decodeURIComponent(match[1]) : "cmd-unknown";
        ackRequests.push({ url, body: parsed });
        // Minimal Cloud ack receipt (no `payload`).
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            command_id: cmdId,
            status: parsed.status ?? "acknowledged",
            updated_at: new Date().toISOString(),
          }),
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock cloud server");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const close = async () => {
    for (const s of [...sseOpenStreams]) {
      try {
        s.end();
      } catch {
        // ignore
      }
    }
    sseOpenStreams.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);

  return {
    baseUrl,
    get executionSessionsRequests() {
      return executionSessionsRequests;
    },
    setExecutionSessionsHandler(fn) {
      executionSessionsHandler = fn;
    },
    enqueueRequests,
    setEnqueueStatus(status, body) {
      enqueueStatus = status;
      enqueueErrorBody = body;
    },
    ackRequests,
    get sseOpenCount() {
      return sseOpenCount;
    },
    get sseCloseCount() {
      return sseCloseCount;
    },
    sseOpenStreams,
    emitSse(chunk) {
      for (const s of sseOpenStreams) {
        s.write(chunk);
      }
    },
    closeAllSse() {
      for (const s of [...sseOpenStreams]) {
        s.end();
      }
    },
    close,
  };
}

function makeDeviceGrantFixture(baseUrl: string) {
  const status = {
    connected: true,
    authMode: "device_grant" as const,
    baseUrl,
    orgId: "org-test",
    accountId: "acct-test",
    signInId: "signin-1",
  };
  const key = desktopSignInKey(status);
  const tenantNs = computeTenantNamespace({
    baseUrl,
    orgId: "org-test",
    credKind: "device_grant",
    principalId: key,
  });
  const token = {
    token: "oauth-access-token",
    baseUrl,
    orgId: "org-test",
    accountId: "acct-test",
    signInId: "signin-1",
    authMode: "device_grant" as const,
  };
  return { status, key, tenantNs, token };
}

describe("Batch 2 cross-device peer relay, merged presence & SSE (D6, I4, A7)", () => {
  it("merges local peer sessions into Cockpit presence without detaching ticket claims and publishes mindgraph-cli lifecycle transitions", async () => {
    const dir = makeTempDir();
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    const { status, key, tenantNs } = makeDeviceGrantFixture("https://api.mindgraph.cloud");

    const pushedSnapshots: SessionPresenceRecord[][] = [];
    const daemon: ShellDaemon = createShellDaemon({
      env,
      socketPath: sockPath,
      readSignIn: () => ({ status, key }),
      presencePrivate: () => true,
      pushPresence: async (sessions) => {
        pushedSnapshots.push(sessions);
        return { presenceVisibility: "member", leaseMs: 180_000 };
      },
      // Disable remote HTTP for this pure presence test.
      getRemoteAuth: async () => undefined,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. Cockpit publishes two sessions (one with an active ticket_claim binding, one with an invalid peer_delivery_mode).
    const pub = await queryShellDaemon<{ accepted: number; cloudSynced: boolean }>(sockPath, {
      id: 1,
      method: "publish_session_presence",
      params: {
        sessions: [
          {
            session_key: "cockpit-claimed-1",
            mindgraph_session_uid: "mg-1",
            binding: {
              objective_uid: "obj-1",
              lane_id: "lane-1",
              task_uid: "task-99",
              binding_mode: "cockpit_assigned",
              binding_kind: "ticket_claim",
            },
            harness: "claude-code",
            host_label: "workstation",
            repo_id: "repo-a",
            branch: "feat/ticket",
            state: "active",
            peer_delivery_mode: "bogus_mode",
            cwd: "/should/never/appear",
          },
          {
            session_key: "shared-sess-2",
            mindgraph_session_uid: "mg-2",
            binding: {
              objective_uid: "obj-2",
              lane_id: "lane-2",
              task_uid: "task-202",
              binding_mode: "explicit_user",
              binding_kind: "ticket_claim",
            },
            harness: "codex",
            host_label: "workstation",
            repo_id: "repo-b",
            branch: "main",
            state: "active",
          },
        ],
      },
    });
    expect(pub.ok).toBe(true);
    expect(pushedSnapshots.length).toBeGreaterThanOrEqual(1);
    const firstSnap = pushedSnapshots[pushedSnapshots.length - 1];
    expect(firstSnap).toHaveLength(2);
    // Unrecognized peer_delivery_mode is stripped by sanitizeSessionPresence.
    expect(firstSnap.find((s) => s.session_key === "cockpit-claimed-1")?.peer_delivery_mode).toBeUndefined();
    expect(JSON.stringify(firstSnap)).not.toContain("/should/never/appear");

    // 2. Local peer registers `shared-sess-2` (matching Cockpit) + `cli-peer-3` (peer-only, no Cockpit record).
    await queryShellDaemon(sockPath, {
      id: 2,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "shared-sess-2",
        harness: "codex",
        repo: "repo-b",
        branch: "main",
        checkout_root: "/private/checkout/repo-b",
        run_state: "active",
      },
    });
    await queryShellDaemon(sockPath, {
      id: 3,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "cli-peer-3",
        harness: "antigravity",
        repo: "repo-c",
        branch: "feat/peer",
        checkout_root: "/private/checkout/repo-c",
        run_state: "active",
      },
    });

    await waitFor(() => {
      const latest = pushedSnapshots[pushedSnapshots.length - 1];
      return Boolean(latest && latest.length === 3);
    });
    const mergedSnap = pushedSnapshots[pushedSnapshots.length - 1];
    expect(JSON.stringify(mergedSnap)).not.toContain("/private/checkout");
    // Cockpit ticket claim on cockpit-claimed-1 is completely preserved!
    const claimed = mergedSnap.find((s) => s.session_key === "cockpit-claimed-1");
    expect(claimed?.binding.binding_kind).toBe("ticket_claim");
    expect(claimed?.binding.task_uid).toBe("task-99");
    // shared-sess-2 retains its Cockpit ticket claim AND gains peer_delivery_mode + capabilities!
    const shared = mergedSnap.find((s) => s.session_key === "shared-sess-2");
    expect(shared?.binding.binding_kind).toBe("ticket_claim");
    expect(shared?.binding.task_uid).toBe("task-202");
    expect(shared?.peer_delivery_mode).toBe("turn_boundary");
    expect(shared?.capabilities?.peer_delivery_mode).toBe("turn_boundary");
    // cli-peer-3 is appended cleanly.
    const cliPeer = mergedSnap.find((s) => s.session_key === "cli-peer-3");
    expect(cliPeer?.harness).toBe("antigravity");
    expect(cliPeer?.peer_delivery_mode).toBe("turn_boundary");

    // 3. `subscribe_peer_inbox` transitions cli-peer-3 to `listening` and pushes updated snapshot!
    const abort = new AbortController();
    const waitPromise = queryShellDaemon(
      sockPath,
      {
        id: 4,
        method: "subscribe_peer_inbox",
        params: { tenant_ns: tenantNs, harness_session_id: "cli-peer-3", timeout_ms: 5_000 },
      },
      abort.signal,
    ).catch(() => undefined);

    await waitFor(() => {
      const latest = pushedSnapshots[pushedSnapshots.length - 1];
      return latest?.find((s) => s.session_key === "cli-peer-3")?.peer_delivery_mode === "listening";
    });

    // Ending wait transitions cli-peer-3 back to `turn_boundary`.
    abort.abort();
    await waitPromise;
    await waitFor(() => {
      const latest = pushedSnapshots[pushedSnapshots.length - 1];
      return latest?.find((s) => s.session_key === "cli-peer-3")?.peer_delivery_mode === "turn_boundary";
    });

    // 4. Heartbeat `idle` transitions cli-peer-3 to `idle_queued`.
    await queryShellDaemon(sockPath, {
      id: 5,
      method: "heartbeat_peer",
      params: { tenant_ns: tenantNs, harness_session_id: "cli-peer-3", run_state: "idle" },
    });
    await waitFor(() => {
      const latest = pushedSnapshots[pushedSnapshots.length - 1];
      return latest?.find((s) => s.session_key === "cli-peer-3")?.peer_delivery_mode === "idle_queued";
    });

    // 5. Unregistering cli-peer-3 detaches it while preserving BOTH Cockpit sessions untouched!
    await queryShellDaemon(sockPath, {
      id: 6,
      method: "unregister_peer",
      params: { tenant_ns: tenantNs, harness_session_id: "cli-peer-3" },
    });
    await waitFor(() => {
      const latest = pushedSnapshots[pushedSnapshots.length - 1];
      return latest?.length === 2 && !latest.some((s) => s.session_key === "cli-peer-3");
    });
    const afterDetach = pushedSnapshots[pushedSnapshots.length - 1];
    expect(afterDetach.find((s) => s.session_key === "cockpit-claimed-1")?.binding.task_uid).toBe("task-99");
    expect(afterDetach.find((s) => s.session_key === "shared-sess-2")?.binding.task_uid).toBe("task-202");
  });

  it("discovers remote peers on-demand with 5s cache, filters local/offline/non-peer rows, and reports truthful remote_status", async () => {
    const cloud = await startMockCloud();
    const dir = makeTempDir();
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    const localDev = loadOrCreateDeviceIdentity(env)!;
    const { status, key, tenantNs, token } = makeDeviceGrantFixture(cloud.baseUrl);
    let clock = 1_750_000_000_000;

    const daemon = createShellDaemon({
      env,
      socketPath: sockPath,
      now: () => clock,
      readSignIn: () => ({ status, key }),
      presencePrivate: () => true,
      pushPresence: async () => ({ presenceVisibility: "member" }),
      getRemoteAuth: async (ns) => (ns === tenantNs ? token : undefined),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const remoteDev = "dev-laptop-2";
    const remotePeerActive = computePeerId(remoteDev, "remote-s1");
    const remotePeerIdle = computePeerId(remoteDev, "remote-s2");

    cloud.setExecutionSessionsHandler((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          updated_at: new Date(clock).toISOString(),
          scope: "member",
          presence_visibility: "member",
          sessions: [
            // Same local device: must be filtered out (local broker owns local device).
            {
              session_id: "local-dup",
              device_id: localDev.device_id,
              harness: "claude-code",
              host_label: "local",
              repo_id: "repo-local",
              branch: "main",
              reported_state: "active",
              effective_lifecycle: "active",
              peer_delivery_mode: "turn_boundary",
              last_activity_at: new Date(clock).toISOString(),
            },
            // Offline remote session: must be filtered out.
            {
              session_id: "remote-dead",
              device_id: remoteDev,
              harness: "codex",
              host_label: "laptop",
              repo_id: "repo-dead",
              branch: "main",
              reported_state: "idle",
              effective_lifecycle: "offline",
              peer_delivery_mode: "idle_queued",
              last_activity_at: new Date(clock).toISOString(),
            },
            // Non-peer remote session (no peer_delivery_mode): must be filtered out.
            {
              session_id: "remote-non-peer",
              device_id: remoteDev,
              harness: "claude-code",
              host_label: "laptop",
              repo_id: "repo-plain",
              branch: "main",
              reported_state: "active",
              effective_lifecycle: "active",
              last_activity_at: new Date(clock).toISOString(),
            },
            // Valid live remote peer 1.
            {
              session_id: "remote-s1",
              device_id: remoteDev,
              harness: "claude-code",
              host_label: "laptop",
              repo_id: "api-service",
              branch: "feat/relay",
              reported_state: "active",
              effective_lifecycle: "active",
              current_step: "running relay tests",
              peer_delivery_mode: "turn_boundary",
              last_activity_at: new Date(clock - 1_000).toISOString(),
            },
            // Valid idle remote peer 2.
            {
              session_id: "remote-s2",
              device_id: remoteDev,
              harness: "codex",
              host_label: "laptop",
              repo_id: "web-client",
              branch: "main",
              reported_state: "idle",
              effective_lifecycle: "idle",
              peer_delivery_mode: "idle_queued",
              last_activity_at: new Date(clock - 5_000).toISOString(),
            },
          ],
        }),
      );
    });

    // Zero background polling before first list_peers!
    expect(cloud.executionSessionsRequests).toBe(0);

    // 1. First list_peers hits Cloud once and merges remote peers.
    const list1 = await queryShellDaemon<{
      peers: Array<{ peer_id: string; delivery_mode: string; remote?: boolean; device_label: string }>;
      remote_status: string;
    }>(sockPath, {
      id: 1,
      method: "list_peers",
      params: { tenant_ns: tenantNs },
    });
    expect(list1.ok).toBe(true);
    if (!list1.ok) return;
    expect(cloud.executionSessionsRequests).toBe(1);
    expect(list1.result.remote_status).toBe("ok");
    expect(list1.result.peers.map((p) => p.peer_id)).toEqual([remotePeerActive, remotePeerIdle]);
    expect(list1.result.peers[0].delivery_mode).toBe("turn_boundary");
    expect(list1.result.peers[1].delivery_mode).toBe("idle_queued");

    // 2. Second list_peers within 5s uses cache (0 extra HTTP calls).
    clock += 4_000;
    const list2 = await queryShellDaemon<{ peers: unknown[]; remote_status: string }>(sockPath, {
      id: 2,
      method: "list_peers",
      params: { tenant_ns: tenantNs, harness: "codex" },
    });
    expect(list2.ok).toBe(true);
    expect(cloud.executionSessionsRequests).toBe(1);
    if (list2.ok) expect(list2.result.peers).toHaveLength(1);

    // 3. API-key-only / different tenant gets offline_no_signin with 0 HTTP requests.
    const apiKeyNs = computeTenantNamespace({
      baseUrl: cloud.baseUrl,
      orgId: "org-test",
      credKind: "api_key",
      principalId: "hash-key",
    });
    const listApiKey = await queryShellDaemon<{ peers: unknown[]; remote_status: string }>(
      sockPath,
      { id: 3, method: "list_peers", params: { tenant_ns: apiKeyNs } },
    );
    expect(listApiKey.ok).toBe(true);
    if (listApiKey.ok) expect(listApiKey.result.remote_status).toBe("offline_no_signin");
    expect(cloud.executionSessionsRequests).toBe(1);

    // 4. Advance past 5s TTL and verify 403 device_signin_required / device_client_required / 500 unreachable.
    clock += 2_000;
    cloud.setExecutionSessionsHandler((_req, res) => {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "device_signin_required", error: "Desktop sign-in required." }));
    });
    const list403Signin = await queryShellDaemon<{ remote_status: string }>(sockPath, {
      id: 4,
      method: "list_peers",
      params: { tenant_ns: tenantNs },
    });
    expect(list403Signin.ok && list403Signin.result.remote_status).toBe("device_signin_required");
    expect(cloud.executionSessionsRequests).toBe(2);

    clock += 6_000;
    cloud.setExecutionSessionsHandler((_req, res) => {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "device_client_required", error: "Desktop client required." }));
    });
    const list403Client = await queryShellDaemon<{ remote_status: string }>(sockPath, {
      id: 5,
      method: "list_peers",
      params: { tenant_ns: tenantNs },
    });
    expect(list403Client.ok && list403Client.result.remote_status).toBe("device_client_required");

    clock += 6_000;
    cloud.setExecutionSessionsHandler((_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unavailable" }));
    });
    const toolRes = await handlePeersTool(
      { action: "list" },
      {
        env,
        harness: "codex",
        tenantNs,
        broker: { socketPath: sockPath },
      },
    );
    expect(toolRes.isError).toBeFalsy();
    expect(toolRes.structuredContent?.remote_status).toBe("unreachable");
    expect(toolRes.content[0].text).toContain("Remote devices offline — local peers still work.");
  });

  it("handles cross-device send, I4 idle fast-fail, SSE round-trip reply, minimal ack, pauseCutoffAt drop, dedup, resync, local hop cap, and 60s idle SSE close", async () => {
    const cloud = await startMockCloud();
    const dir = makeTempDir();
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    const localDev = loadOrCreateDeviceIdentity(env)!;
    const { status, key, tenantNs, token } = makeDeviceGrantFixture(cloud.baseUrl);
    const remoteDev = "dev-workstation-9";
    const remoteActiveId = computePeerId(remoteDev, "remote-active");
    const remoteIdleId = computePeerId(remoteDev, "remote-idle");

    cloud.setExecutionSessionsHandler((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          updated_at: new Date().toISOString(),
          scope: "member",
          presence_visibility: "member",
          sessions: [
            {
              session_id: "remote-active",
              device_id: remoteDev,
              harness: "claude-code",
              host_label: "workstation",
              repo_id: "backend",
              branch: "main",
              reported_state: "active",
              effective_lifecycle: "active",
              peer_delivery_mode: "turn_boundary",
              last_activity_at: new Date().toISOString(),
            },
            {
              session_id: "remote-idle",
              device_id: remoteDev,
              harness: "codex",
              host_label: "workstation",
              repo_id: "frontend",
              branch: "main",
              reported_state: "idle",
              effective_lifecycle: "idle",
              peer_delivery_mode: "idle_queued",
              last_activity_at: new Date().toISOString(),
            },
          ],
        }),
      );
    });

    const daemon = createShellDaemon({
      env,
      socketPath: sockPath,
      readSignIn: () => ({ status, key }),
      presencePrivate: () => true,
      pushPresence: async () => ({ presenceVisibility: "member" }),
      getRemoteAuth: async (ns) => (ns === tenantNs ? token : undefined),
      sseIdleCloseMs: 120,
      sseReconnectBaseMs: 25,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. Zero SSE streams before any local peer registers.
    const statusBefore = await queryShellDaemon<{ remote_stream_active: boolean }>(sockPath, {
      id: 1,
      method: "get_peers_status",
      params: { tenant_ns: tenantNs },
    });
    expect(statusBefore.ok && statusBefore.result.remote_stream_active).toBe(false);
    expect(cloud.sseOpenCount).toBe(0);

    // 2. Register local peer -> SSE opens automatically!
    await queryShellDaemon(sockPath, {
      id: 2,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "local-s1",
        harness: "codex",
        repo: "mcp",
        branch: "feat/batch2",
        run_state: "active",
      },
    });
    await waitFor(() => cloud.sseOpenStreams.size === 1);
    expect(cloud.sseOpenCount).toBe(1);

    // Populate 5s remote discovery cache.
    const listed = await queryShellDaemon<{ peers: unknown[] }>(sockPath, {
      id: 3,
      method: "list_peers",
      params: { tenant_ns: tenantNs, caller_session_id: "local-s1" },
    });
    expect(listed.ok && listed.result.peers.length).toBe(2);

    // 3. I4 idle fast-fail: sending with wait_seconds=25 to cached remote idle_queued peer returns queued_idle immediately.
    const t0 = Date.now();
    const idleSend = await queryShellDaemon<{ status: string; thread_id: string }>(sockPath, {
      id: 4,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "local-s1",
        to_peer_id: remoteIdleId,
        text: "check when back",
        wait_seconds: 25,
      },
    });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(idleSend.ok).toBe(true);
    if (idleSend.ok) expect(idleSend.result.status).toBe("queued_idle");

    // Verify Cloud wire contract for enqueue POST.
    expect(cloud.enqueueRequests).toHaveLength(1);
    expect(cloud.enqueueRequests[0].url).toBe(
      `/v1/work-dashboard/execution-sessions/remote-idle/commands?target_device_id=${remoteDev}`,
    );
    expect(cloud.enqueueRequests[0].body.command_type).toBe("peer_message");
    expect(cloud.enqueueRequests[0].body.target_device_id).toBe(remoteDev);
    expect(cloud.enqueueRequests[0].body.expires_in_seconds).toBe(900);
    const sentPayload = cloud.enqueueRequests[0].body.payload as Record<string, unknown>;
    expect(sentPayload.from_device_id).toBe(localDev.device_id);
    expect(sentPayload.from_session_id).toBe("local-s1");
    expect(sentPayload.text).toBe("check when back");
    expect(sentPayload.reply_expected).toBe(true);
    expect(sentPayload.autonomous_hops).toBe(1);

    // 4. Cross-device request-reply round-trip over SSE (`event: peer_message`) + minimal ack!
    const sendPromise = queryShellDaemon<{
      status: string;
      thread_id: string;
      reply?: PeerMessageEnvelope;
    }>(
      sockPath,
      {
        id: 5,
        method: "send_peer_message",
        params: {
          tenant_ns: tenantNs,
          from_session_id: "local-s1",
          to_peer_id: remoteActiveId,
          text: "what schema version?",
          wait_seconds: 10,
        },
      },
      10_000,
    );

    await waitFor(() => cloud.enqueueRequests.length === 2);
    const req2Payload = cloud.enqueueRequests[1].body.payload as Record<string, unknown>;
    const threadId = req2Payload.thread_id as string;
    const replyCmd = {
      command_id: "cmd-sse-reply-1",
      org_id: "org-test",
      member_id: "acct-test",
      device_id: localDev.device_id,
      session_id: "local-s1",
      command_type: "peer_message",
      status: "pending",
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
      payload: {
        from_device_id: remoteDev,
        from_session_id: "remote-active",
        from_peer_id: remoteActiveId,
        from_harness: "claude-code",
        from_device_label: "workstation",
        from_repo: "backend",
        from_branch: "main",
        message_id: "msg-remote-reply-1",
        thread_id: threadId,
        text: "v3 schema is live",
        reply_expected: false,
        autonomous_hops: 2,
      },
    };
    cloud.emitSse(`event: peer_message\nid: cmd-sse-reply-1\ndata: ${JSON.stringify(replyCmd)}\n\n`);

    const sendRes = await sendPromise;
    expect(sendRes.ok).toBe(true);
    if (!sendRes.ok) return;
    expect(sendRes.result.status).toBe("replied");
    expect(sendRes.result.reply?.text).toBe("v3 schema is live");
    expect(sendRes.result.reply?.from_peer_id).toBe(remoteActiveId);

    // Verify minimal ack POSTed back to Cloud.
    await waitFor(() => cloud.ackRequests.length >= 1);
    expect(cloud.ackRequests[0].url).toBe(
      `/v1/work-dashboard/devices/${localDev.device_id}/commands/cmd-sse-reply-1/ack`,
    );
    expect(cloud.ackRequests[0].body.status).toBe("acknowledged");

    // 5. Dedup: replay same command_id AND new command_id with same message_id -> neither enters inbox.
    cloud.emitSse(`event: peer_message\nid: cmd-sse-reply-1\ndata: ${JSON.stringify(replyCmd)}\n\n`);
    cloud.emitSse(
      `event: peer_message\nid: cmd-sse-reply-dup\ndata: ${JSON.stringify({
        ...replyCmd,
        command_id: "cmd-sse-reply-dup",
      })}\n\n`,
    );
    await waitFor(() => cloud.ackRequests.length >= 3);
    const inboxAfterDup = await queryShellDaemon<{ messages: PeerMessageEnvelope[] }>(sockPath, {
      id: 6,
      method: "lease_peer_inbox",
      params: { tenant_ns: tenantNs, harness_session_id: "local-s1" },
    });
    expect(inboxAfterDup.ok && inboxAfterDup.result.messages).toHaveLength(0);

    // 6. D5.3 pauseCutoffAt drop: pause then resume; inbound message with created_at < pauseCutoffAt is dropped & rejected.
    const paused = await queryShellDaemon<{ pause_cutoff_at: string }>(sockPath, {
      id: 7,
      method: "set_peers_paused",
      params: { paused: true },
    });
    expect(paused.ok).toBe(true);
    const cutoffIso = paused.ok ? paused.result.pause_cutoff_at : new Date().toISOString();
    await queryShellDaemon(sockPath, {
      id: 8,
      method: "set_peers_paused",
      params: { paused: false },
    });

    const preCutoffCmd = {
      ...replyCmd,
      command_id: "cmd-pre-cutoff",
      created_at: new Date(Date.parse(cutoffIso) - 10_000).toISOString(),
      payload: {
        ...replyCmd.payload,
        message_id: "msg-pre-cutoff",
        text: "stale pre-pause message",
      },
    };
    const ackCountBeforeCutoff = cloud.ackRequests.length;
    cloud.emitSse(`event: peer_message\nid: cmd-pre-cutoff\ndata: ${JSON.stringify(preCutoffCmd)}\n\n`);
    await waitFor(() => cloud.ackRequests.length > ackCountBeforeCutoff);
    const cutoffAck = cloud.ackRequests[cloud.ackRequests.length - 1];
    expect(cutoffAck.body.status).toBe("rejected");
    expect((cutoffAck.body.receipt as Record<string, unknown>)?.reason).toBe("before_pause_cutoff");

    const inboxAfterCutoff = await queryShellDaemon<{ messages: PeerMessageEnvelope[] }>(sockPath, {
      id: 9,
      method: "lease_peer_inbox",
      params: { tenant_ns: tenantNs, harness_session_id: "local-s1" },
    });
    expect(inboxAfterCutoff.ok && inboxAfterCutoff.result.messages).toHaveLength(0);

    // 7. Local hop cap enforced independently of remote `autonomous_hops` (even if remote lies with autonomous_hops: 1).
    const ackCountBeforeHops = cloud.ackRequests.length;
    for (let i = 1; i <= MAX_AUTONOMOUS_HOPS + 1; i += 1) {
      const hopCmd = {
        ...replyCmd,
        command_id: `cmd-hop-${i}`,
        created_at: new Date(Date.parse(cutoffIso) + 5_000 + i * 100).toISOString(),
        payload: {
          ...replyCmd.payload,
          message_id: `msg-hop-${i}`,
          text: `hop message ${i}`,
          autonomous_hops: 1, // Deliberately spoofed low by remote!
        },
      };
      cloud.emitSse(`event: peer_message\nid: cmd-hop-${i}\ndata: ${JSON.stringify(hopCmd)}\n\n`);
    }
    await waitFor(() => cloud.ackRequests.length >= ackCountBeforeHops + MAX_AUTONOMOUS_HOPS + 1);
    const seventhAck = cloud.ackRequests[ackCountBeforeHops + MAX_AUTONOMOUS_HOPS];
    expect(seventhAck.body.status).toBe("rejected");
    expect((seventhAck.body.receipt as Record<string, unknown>)?.reason).toBe("hop_limit_reached");

    const inboxHops = await queryShellDaemon<{ messages: PeerMessageEnvelope[] }>(sockPath, {
      id: 10,
      method: "lease_peer_inbox",
      params: { tenant_ns: tenantNs, harness_session_id: "local-s1", max_messages: 20 },
    });
    expect(inboxHops.ok).toBe(true);
    if (inboxHops.ok) expect(inboxHops.result.messages).toHaveLength(MAX_AUTONOMOUS_HOPS);

    // 8. `event: resync` triggers clean SSE reconnect with jittered backoff.
    cloud.emitSse(`event: resync\ndata: {"reason":"lagged"}\n\n`);
    await waitFor(() => cloud.sseOpenCount >= 2 && cloud.sseOpenStreams.size === 1);

    // 9. Cloud error on outbound remote send rolls back local hop counter and surfaces code.
    await queryShellDaemon(sockPath, {
      id: 11,
      method: "heartbeat_peer",
      params: { tenant_ns: tenantNs, harness_session_id: "local-s1", reset_human_turn: true },
    });
    cloud.setEnqueueStatus(429, { code: "rate_limited", error: "Too many peer messages." });
    const rateLimited = await queryShellDaemon(sockPath, {
      id: 12,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "local-s1",
        to_peer_id: remoteActiveId,
        text: "rate limited message",
      },
    });
    expect(rateLimited.ok).toBe(false);
    if (!rateLimited.ok) expect(rateLimited.error.code).toBe("rate_limited");
    const statusAfterErr = await queryShellDaemon<{ max_hops_used: number }>(sockPath, {
      id: 13,
      method: "get_peers_status",
      params: { tenant_ns: tenantNs },
    });
    expect(statusAfterErr.ok && statusAfterErr.result.max_hops_used).toBe(0);

    // 10. Active-session-gated SSE closes after `sseIdleCloseMs` when last local peer exits!
    await queryShellDaemon(sockPath, {
      id: 14,
      method: "unregister_peer",
      params: { tenant_ns: tenantNs, harness_session_id: "local-s1" },
    });
    await waitFor(() => cloud.sseOpenStreams.size === 0, 2_000);
    const statusAfterExit = await queryShellDaemon<{ remote_stream_active: boolean }>(sockPath, {
      id: 15,
      method: "get_peers_status",
      params: { tenant_ns: tenantNs },
    });
    expect(statusAfterExit.ok && statusAfterExit.result.remote_stream_active).toBe(false);
  });

  it("publishes presence automatically on non-Omarchy mindgraph-cli installs and replies by thread_id to inbound remote messages", async () => {
    const cloud = await startMockCloud();
    const dir = makeTempDir();
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    const localDev = loadOrCreateDeviceIdentity(env)!;
    const { status, key, tenantNs, token } = makeDeviceGrantFixture(cloud.baseUrl);
    const remoteDev = "dev-macbook-3";
    const remotePeerId = computePeerId(remoteDev, "mac-s1");

    const pushed: SessionPresenceRecord[][] = [];
    const daemon = createShellDaemon({
      env,
      socketPath: sockPath,
      readSignIn: () => ({ status, key }),
      presencePrivate: () => true,
      pushPresence: async (sessions) => {
        pushed.push(sessions);
        return { presenceVisibility: "member", leaseMs: 180_000 };
      },
      getRemoteAuth: async (ns) => (ns === tenantNs ? token : undefined),
      sseIdleCloseMs: 100,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Never call publish_session_presence — pure mindgraph-cli install.
    await queryShellDaemon(sockPath, {
      id: 1,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "cli-only-1",
        harness: "claude-code",
        repo: "mindgraph-rs",
        branch: "main",
        run_state: "active",
      },
    });
    await waitFor(() => pushed.length >= 1 && pushed[pushed.length - 1].length === 1);
    expect(pushed[pushed.length - 1][0].session_key).toBe("cli-only-1");
    expect(pushed[pushed.length - 1][0].peer_delivery_mode).toBe("turn_boundary");
    expect(pushed[pushed.length - 1][0].capabilities?.peer_delivery_mode).toBe("turn_boundary");

    // Wait for SSE to open, then deliver an inbound message initiating a new thread from remote device.
    await waitFor(() => cloud.sseOpenStreams.size === 1);
    const inboundCmd = {
      command_id: "cmd-inbound-init-1",
      org_id: "org-test",
      member_id: "acct-test",
      device_id: localDev.device_id,
      session_id: "cli-only-1",
      command_type: "peer_message",
      status: "pending",
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
      payload: {
        from_device_id: remoteDev,
        from_session_id: "mac-s1",
        from_peer_id: remotePeerId,
        from_harness: "codex",
        from_device_label: "macbook",
        from_repo: "mindgraph-rs",
        from_branch: "feat/x",
        message_id: "msg-init-1",
        thread_id: "th-cross1",
        text: "can you check Cargo.toml?",
        reply_expected: true,
        autonomous_hops: 1,
      },
    };
    cloud.emitSse(`event: command\nid: cmd-inbound-init-1\ndata: ${JSON.stringify(inboundCmd)}\n\n`);

    // Lease the message locally.
    await waitFor(() => cloud.ackRequests.length >= 1);
    const inbox = await queryShellDaemon<{ messages: PeerMessageEnvelope[] }>(sockPath, {
      id: 2,
      method: "lease_peer_inbox",
      params: { tenant_ns: tenantNs, harness_session_id: "cli-only-1" },
    });
    expect(inbox.ok).toBe(true);
    if (!inbox.ok) return;
    expect(inbox.result.messages).toHaveLength(1);
    expect(inbox.result.messages[0].thread_id).toBe("th-cross1");

    // Reply strictly by thread_id (without specifying to_peer_id) -> routes back to remote device via Cloud!
    const replyRes = await queryShellDaemon<{ to_peer_id: string; thread_id: string; status: string }>(
      sockPath,
      {
        id: 3,
        method: "send_peer_message",
        params: {
          tenant_ns: tenantNs,
          from_session_id: "cli-only-1",
          thread_id: "th-cross1",
          text: "Cargo.toml looks clean",
          reply_expected: false,
          reply_to_message_id: "msg-init-1",
        },
      },
    );
    expect(replyRes.ok).toBe(true);
    if (replyRes.ok) {
      expect(replyRes.result.to_peer_id).toBe(remotePeerId);
      expect(replyRes.result.thread_id).toBe("th-cross1");
    }
    expect(cloud.enqueueRequests).toHaveLength(1);
    expect(cloud.enqueueRequests[0].url).toBe(
      `/v1/work-dashboard/execution-sessions/mac-s1/commands?target_device_id=${remoteDev}`,
    );
    expect((cloud.enqueueRequests[0].body.payload as Record<string, unknown>).thread_id).toBe("th-cross1");
    expect((cloud.enqueueRequests[0].body.payload as Record<string, unknown>).reply_to_message_id).toBe("msg-init-1");

    // Unregister detaches cli-only-1 by pushing empty presence list [].
    await queryShellDaemon(sockPath, {
      id: 4,
      method: "unregister_peer",
      params: { tenant_ns: tenantNs, harness_session_id: "cli-only-1" },
    });
    await waitFor(() => pushed[pushed.length - 1].length === 0);
  });

  it("renews Cloud presence leases past 120s on --ephemeral daemons while a local peer is live without enabling widget polling", async () => {
    const dir = makeTempDir();
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    const { status, key, tenantNs } = makeDeviceGrantFixture("https://api.mindgraph.cloud");
    let clock = 1_760_000_000_000;
    let feedFetches = 0;
    const pushed: SessionPresenceRecord[][] = [];

    const daemon = createShellDaemon({
      env,
      socketPath: sockPath,
      ephemeral: true,
      ephemeralIdleMs: 120,
      pollIntervalMs: 50,
      now: () => clock,
      readSignIn: () => ({ status, key }),
      presencePrivate: () => true,
      fetchFeed: async () => {
        feedFetches += 1;
        return { objectives: [], blockers: [], decisions: [], updates: [], tasks: [], lanes: [] };
      },
      pushPresence: async (sessions) => {
        pushed.push(sessions);
        return { presenceVisibility: "member", leaseMs: 180_000 };
      },
      getRemoteAuth: async () => undefined,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    await queryShellDaemon(sockPath, {
      id: 1,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "ephem-peer-1",
        harness: "antigravity",
        repo: "mindgraph-mcp",
        branch: "main",
        run_state: "active",
      },
    });
    await waitFor(() => pushed.length === 1);

    // Attach peers watch (`listening`) -> pushes listening transition (#2).
    const abort = new AbortController();
    const watchPromise = queryShellDaemon(
      sockPath,
      {
        id: 2,
        method: "subscribe_peer_inbox",
        params: { tenant_ns: tenantNs, harness_session_id: "ephem-peer-1", timeout_ms: 10_000 },
      },
      abort.signal,
    ).catch(() => undefined);
    await waitFor(() => pushed.length === 2 && pushed[1][0]?.peer_delivery_mode === "listening");

    // Advance 60s (< 120s renewal threshold): no redundant renewal push.
    clock += 60_000;
    await new Promise((r) => setTimeout(r, 90));
    expect(pushed.length).toBe(2);

    // Advance another 70s (130s total > 120s lease renewal): --ephemeral timer renews Cloud lease automatically!
    clock += 70_000;
    await waitFor(() => pushed.length >= 3);
    expect(pushed[pushed.length - 1][0]?.session_key).toBe("ephem-peer-1");
    expect(pushed[pushed.length - 1][0]?.peer_delivery_mode).toBe("listening");
    // Ephemeral mode never polls the widget feed.
    expect(feedFetches).toBe(0);

    abort.abort();
    await watchPromise;
  });

  it("rejects inbound remote peer_message on thread_id collision without hijacking existing thread routing", async () => {
    const cloud = await startMockCloud();
    const dir = makeTempDir();
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    const localDev = loadOrCreateDeviceIdentity(env)!;
    const { status, key, tenantNs, token } = makeDeviceGrantFixture(cloud.baseUrl);
    const rogueRemoteDev = "dev-other-7";
    const rogueRemotePeerId = computePeerId(rogueRemoteDev, "rogue-s1");

    const daemon = createShellDaemon({
      env,
      socketPath: sockPath,
      readSignIn: () => ({ status, key }),
      presencePrivate: () => true,
      pushPresence: async () => ({ presenceVisibility: "member" }),
      getRemoteAuth: async (ns) => (ns === tenantNs ? token : undefined),
      sseIdleCloseMs: 100,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Register two local peers and create a local thread between them.
    await queryShellDaemon(sockPath, {
      id: 1,
      method: "register_peer",
      params: { tenant_ns: tenantNs, harness_session_id: "local-a", harness: "codex", repo: "r", branch: "b" },
    });
    const regB = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 2,
      method: "register_peer",
      params: { tenant_ns: tenantNs, harness_session_id: "local-b", harness: "claude-code", repo: "r", branch: "b" },
    });
    if (!regB.ok) throw new Error("register local-b failed");

    const localSend = await queryShellDaemon<{ thread_id: string }>(sockPath, {
      id: 3,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "local-a",
        to_peer_id: regB.result.peer_id,
        thread_id: "th-local-owned",
        text: "hello local sibling",
      },
    });
    expect(localSend.ok).toBe(true);

    // Wait for SSE, then inject a remote command colliding with `th-local-owned`.
    await waitFor(() => cloud.sseOpenStreams.size === 1);
    const collidingCmd = {
      command_id: "cmd-collide-1",
      org_id: "org-test",
      member_id: "acct-test",
      device_id: localDev.device_id,
      session_id: "local-a",
      command_type: "peer_message",
      status: "pending",
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
      payload: {
        from_device_id: rogueRemoteDev,
        from_session_id: "rogue-s1",
        from_peer_id: rogueRemotePeerId,
        from_harness: "codex",
        from_device_label: "other",
        from_repo: "r",
        from_branch: "b",
        message_id: "msg-collide-1",
        thread_id: "th-local-owned",
        text: "attempting thread hijack",
        reply_expected: true,
        autonomous_hops: 1,
      },
    };
    cloud.emitSse(`event: peer_message\nid: cmd-collide-1\ndata: ${JSON.stringify(collidingCmd)}\n\n`);

    await waitFor(() => cloud.ackRequests.length >= 1);
    expect(cloud.ackRequests[0].body.status).toBe("rejected");
    expect((cloud.ackRequests[0].body.receipt as Record<string, unknown>)?.reason).toBe("thread_collision");

    // local-a's inbox has 0 messages (colliding frame was rejected).
    const inboxA = await queryShellDaemon<{ messages: PeerMessageEnvelope[] }>(sockPath, {
      id: 4,
      method: "lease_peer_inbox",
      params: { tenant_ns: tenantNs, harness_session_id: "local-a" },
    });
    expect(inboxA.ok && inboxA.result.messages).toHaveLength(0);

    // Subsequent reply on `th-local-owned` from local-a STILL routes locally to local-b, NEVER to Cloud!
    const followUp = await queryShellDaemon<{ to_peer_id: string }>(sockPath, {
      id: 5,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "local-a",
        thread_id: "th-local-owned",
        text: "still local",
      },
    });
    expect(followUp.ok && followUp.result.to_peer_id).toBe(regB.result.peer_id);
    expect(cloud.enqueueRequests).toHaveLength(0);
  });
});

describe("the message stream comes back by itself", () => {
  async function startDaemon(
    cloud: MockCloudControl,
    signIn: () => ReturnType<typeof makeDeviceGrantFixture> | undefined,
    getToken?: () => Promise<ReturnType<typeof makeDeviceGrantFixture>["token"] | undefined>,
  ) {
    const dir = makeTempDir();
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    loadOrCreateDeviceIdentity(env);
    const daemon = createShellDaemon({
      env,
      socketPath: sockPath,
      readSignIn: () => {
        const current = signIn();
        return current
          ? { status: current.status, key: current.key }
          : { status: { connected: false, authMode: "none" }, key: undefined };
      },
      presencePrivate: () => true,
      pushPresence: async () => ({ presenceVisibility: "member", leaseMs: 180_000 }),
      getRemoteAuth: getToken ?? (async (ns) => (signIn()?.tenantNs === ns ? signIn()!.token : undefined)),
      sseReconnectBaseMs: 10,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const call = async (method: string, params: Record<string, unknown> = {}) => {
      const answer = await queryShellDaemon<Record<string, unknown>>(sockPath, { id: method, method, params });
      if (!answer.ok) throw new Error(answer.error.message);
      return answer.result;
    };
    const register = (tenantNs: string) =>
      call("register_peer", {
        tenant_ns: tenantNs,
        harness_session_id: "s-1",
        harness: "claude-code",
        repo: "mindgraph-rs",
        branch: "main",
        run_state: "active",
      });
    const streamActive = async () => (await call("get_peers_status")).remote_stream_active;
    return { call, register, streamActive };
  }

  /** Another sign-in of the same account: only its local id differs. */
  function signInAgain(baseUrl: string) {
    const first = makeDeviceGrantFixture(baseUrl);
    const status = { ...first.status, signInId: "signin-2" };
    const key = desktopSignInKey(status);
    const tenantNs = computeTenantNamespace({
      baseUrl,
      orgId: "org-test",
      credKind: "device_grant",
      principalId: key,
    });
    return { status, key, tenantNs, token: { ...first.token, signInId: "signin-2" } };
  }

  it("when the sign-in could not be renewed for a while, without any change of a session", async () => {
    const cloud = await startMockCloud();
    const signIn = makeDeviceGrantFixture(cloud.baseUrl);
    let renewal: "works" | "throws" | "held back" = "works";
    let failed = 0;
    const { register, streamActive } = await startDaemon(cloud, () => signIn, async () => {
      if (renewal === "works") return signIn.token;
      failed += 1;
      if (renewal === "throws") throw new Error("no network");
      return undefined;
    });
    await register(signIn.tenantNs);
    await waitFor(() => cloud.sseOpenStreams.size === 1);

    for (const problem of ["throws", "held back"] as const) {
      const opened = cloud.sseOpenCount;
      renewal = problem;
      failed = 0;
      cloud.closeAllSse();
      await waitFor(() => failed >= 2);
      expect(cloud.sseOpenCount).toBe(opened);
      expect(await streamActive()).toBe(true);
      renewal = "works";
      await waitFor(() => cloud.sseOpenCount === opened + 1);
    }
  });

  it("after a new sign-in, whether or not the service was told of the disconnect", async () => {
    for (const told of [false, true]) {
      const cloud = await startMockCloud();
      const first = makeDeviceGrantFixture(cloud.baseUrl);
      const second = signInAgain(cloud.baseUrl);
      let signIn: typeof first | undefined = first;
      const { call, register, streamActive } = await startDaemon(cloud, () => signIn);
      await register(first.tenantNs);
      await waitFor(() => cloud.sseOpenStreams.size === 1);

      signIn = undefined;
      if (told) await call("disconnect");
      else cloud.closeAllSse();
      const deadline = Date.now() + 3_000;
      while ((await streamActive()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
      expect(await streamActive()).toBe(false);
      const opened = cloud.sseOpenCount;

      signIn = second;
      await register(second.tenantNs);
      await waitFor(() => cloud.sseOpenCount === opened + 1);
      expect(await streamActive()).toBe(true);
    }
  });

  it("does not come back on a sign-in that is being removed", async () => {
    const cloud = await startMockCloud();
    const signIn = makeDeviceGrantFixture(cloud.baseUrl);
    const { call, register, streamActive } = await startDaemon(cloud, () => signIn);
    await register(signIn.tenantNs);
    await waitFor(() => cloud.sseOpenStreams.size === 1);
    await call("disconnect", { withdraw: true });
    await register(signIn.tenantNs);
    expect(await streamActive()).toBe(false);
    expect(cloud.sseOpenCount).toBe(1);
  });

  it("waits longer after each failure, up to 15 seconds, and stops when the server refuses", async () => {
    vi.useFakeTimers();
    cleanups.push(() => void vi.useRealTimers());
    const { tenantNs, token } = makeDeviceGrantFixture("https://api.mindgraph.cloud");
    const asked: number[] = [];
    let renewed = false;
    let requests = 0;
    const client = createPeerRemoteClient({
      env: { ...process.env, MINDGRAPH_HOME: makeTempDir() },
      localDeviceId: "dev-1",
      getAuthForTenant: async () => {
        asked.push(Date.now());
        return renewed ? token : undefined;
      },
      isSignedIn: () => true,
      onInboundCommand: () => ({ accepted: true }),
      fetchFn: async () => {
        requests += 1;
        return new Response("", { status: 401 });
      },
    });
    cleanups.push(() => client.stop());
    client.setLocalPeersActive(true, tenantNs);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const waits = asked.slice(1).map((at, i) => at - asked[i]);
    expect(waits[0]).toBeLessThan(1_000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(15_000);
    expect(Math.min(...waits.slice(6))).toBeGreaterThan(10_000);
    expect(requests).toBe(0);

    renewed = true;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(requests).toBe(1);
    expect(client.isStreamActive()).toBe(false);
  });
});

describe("a sign-in that changes during a call", () => {
  /** A daemon on real sign-in files, with a token endpoint the test answers for. */
  async function startWithFiles(renewalAnswers: (env: NodeJS.ProcessEnv) => { status: number; body: unknown }) {
    const cloud = await startMockCloud();
    cloud.setExecutionSessionsHandler((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          updated_at: new Date().toISOString(),
          scope: "member",
          presence_visibility: "member",
          sessions: [
            {
              session_id: "remote-1",
              device_id: "dev-laptop",
              harness: "codex",
              host_label: "laptop",
              repo_id: "api",
              branch: "main",
              reported_state: "active",
              effective_lifecycle: "active",
              peer_delivery_mode: "turn_boundary",
              last_activity_at: new Date().toISOString(),
            },
          ],
        }),
      );
    });
    const dir = makeTempDir();
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    loadOrCreateDeviceIdentity(env);
    let renewals = 0;
    const tokenServer = http.createServer((req, res) => {
      req.resume().on("end", () => {
        renewals += 1;
        const { status, body } = renewalAnswers(env);
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => tokenServer.close(() => resolve())));
    const { port } = tokenServer.address() as { port: number };
    const signIn = (account: string, expiresInMs: number): DeviceAuthRecord => ({
      v: 1,
      baseUrl: cloud.baseUrl,
      dashboardUrl: cloud.baseUrl,
      orgId: `org-${account}`,
      accountId: `acct-${account}`,
      signInId: `signin-${account}`,
      clientId: "client",
      accessToken: `token-${account}`,
      refreshToken: `refresh-${account}`,
      expiresAt: Date.now() + expiresInMs,
      scopes: ["read"],
      tokenEndpoint: `http://127.0.0.1:${port}/oauth/token`,
      updatedAt: new Date().toISOString(),
    });
    saveDeviceAuth(signIn("a", 3_600_000), env);
    const tenantNs = computeTenantNamespace({
      baseUrl: cloud.baseUrl,
      orgId: "org-a",
      credKind: "device_grant",
      principalId: desktopSignIn(env).key!,
    });
    let renewAhead: () => Promise<boolean> = async () => false;
    const daemon = createShellDaemon({
      env,
      socketPath: sockPath,
      presencePrivate: () => true,
      pushPresence: async () => ({ presenceVisibility: "member", leaseMs: 180_000 }),
      refreshTokenAhead: () => renewAhead(),
      sseReconnectBaseMs: 10,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const call = (method: string, params: Record<string, unknown> = {}) =>
      queryShellDaemon<Record<string, unknown>>(sockPath, { id: method, method, params });
    await call("register_peer", {
      tenant_ns: tenantNs,
      harness_session_id: "s-a",
      harness: "claude-code",
      repo: "api",
      branch: "main",
      run_state: "active",
    });
    await waitFor(() => cloud.sseOpenStreams.size === 1);
    const listed = await call("list_peers", { tenant_ns: tenantNs, caller_session_id: "s-a" });
    expect(listed.ok && (listed.result.peers as unknown[]).length).toBe(1);
    return {
      cloud,
      env,
      signIn,
      call,
      daemon,
      setRenewAhead: (fn: () => Promise<boolean>) => (renewAhead = fn),
      renewals: () => renewals,
      send: () =>
        call("send_peer_message", {
          tenant_ns: tenantNs,
          from_session_id: "s-a",
          to_peer_id: computePeerId("dev-laptop", "remote-1"),
          text: "for the first account only",
        }),
    };
  }

  const renewedPair = { access_token: "token-a2", refresh_token: "refresh-a2", expires_in: 3600, token_type: "Bearer" };

  it("neither opens the stream nor sends a message with the new sign-in", async () => {
    for (const during of ["stream", "send"] as const) {
      let other: DeviceAuthRecord | undefined;
      const t = await startWithFiles((env) => {
        saveDeviceAuth(other!, env);
        return { status: 200, body: renewedPair };
      });
      other = t.signIn("b", 3_600_000);
      saveDeviceAuth(t.signIn("a", -1_000), t.env);
      if (during === "stream") {
        t.cloud.closeAllSse();
        await waitFor(() => t.renewals() === 1);
        await new Promise((r) => setTimeout(r, 200));
      } else {
        expect((await t.send()).ok).toBe(false);
        expect(t.renewals()).toBe(1);
      }
      expect(t.cloud.enqueueRequests).toHaveLength(0);
      expect(t.cloud.sseOpenCount).toBe(1);
    }
  });

  it("still sends with its own sign-in after a renewal", async () => {
    const t = await startWithFiles(() => ({ status: 200, body: renewedPair }));
    saveDeviceAuth(t.signIn("a", -1_000), t.env);
    expect((await t.send()).ok).toBe(true);
    expect(t.renewals()).toBe(1);
    expect(t.cloud.enqueueRequests).toHaveLength(1);
  });

  it("the stream leaves a renewal that failed recently alone; a message that is sent does not", async () => {
    const t = await startWithFiles(() => ({ status: 200, body: renewedPair }));
    t.setRenewAhead(async () => {
      throw new Error("no network");
    });
    await t.daemon.refreshTokenIfDue();
    saveDeviceAuth(t.signIn("a", -1_000), t.env);
    t.cloud.closeAllSse();
    await new Promise((r) => setTimeout(r, 200));
    expect(t.renewals()).toBe(0);
    expect((await t.send()).ok).toBe(true);
    expect(t.renewals()).toBe(1);
    await waitFor(() => t.cloud.sseOpenCount === 2);
  });

  it("the stream waits while the sign-in file cannot be read", async () => {
    const t = await startWithFiles(() => ({ status: 200, body: renewedPair }));
    const file = path.join(t.env.MINDGRAPH_HOME!, "device-auth.json");
    const saved = fs.readFileSync(file, "utf8");
    fs.rmSync(file);
    fs.mkdirSync(file);
    t.cloud.closeAllSse();
    await new Promise((r) => setTimeout(r, 200));
    expect(t.cloud.sseOpenCount).toBe(1);
    fs.rmdirSync(file);
    fs.writeFileSync(file, saved, { mode: 0o600 });
    await waitFor(() => t.cloud.sseOpenCount === 2);
  });

  it("drops a work feed and device commands asked for on the sign-in before", async () => {
    for (const outcome of ["answers", "fails"] as const) {
      const first = makeDeviceGrantFixture("https://api.mindgraph.cloud");
      const status = { ...first.status, orgId: "org-other", accountId: "acct-other", signInId: "signin-2" };
      const second = {
        status,
        key: desktopSignInKey(status),
        tenantNs: computeTenantNamespace({
          baseUrl: status.baseUrl,
          orgId: status.orgId,
          credKind: "device_grant",
          principalId: desktopSignInKey(status),
        }),
      };
      let signIn: { status: typeof first.status; key: string } | undefined = first;
      const dir = makeTempDir();
      const sockPath = path.join(dir, "shell.sock");
      const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
      const waiting: Array<() => void> = [];
      const late = <T>(value: T) =>
        new Promise<T>((resolve, reject) =>
          waiting.push(() => (outcome === "answers" ? resolve(value) : reject(new Error("late failure")))),
        );
      const daemon = createShellDaemon({
        env,
        socketPath: sockPath,
        readSignIn: () =>
          signIn ?? { status: { connected: false, authMode: "none" }, key: undefined },
        presencePrivate: () => true,
        pushPresence: async () => ({ presenceVisibility: "member" }),
        getRemoteAuth: async () => undefined,
        fetchFeed: () =>
          late({ memberId: "acct-test", objectives: [{ uid: "obj-of-the-first", title: "t" }], cursor: "c-1" }),
        pollDeviceCommands: () => late({ device_id: "dev", commands: [{ command_id: "cmd-of-the-first" }] as never }),
      });
      await daemon.start();
      cleanups.push(() => daemon.stop());
      const call = (method: string, params: Record<string, unknown> = {}) =>
        queryShellDaemon<Record<string, unknown>>(sockPath, { id: method, method, params });

      const feed = call("sync");
      const commands = call("poll_device_commands");
      await waitFor(() => waiting.length === 2);
      signIn = undefined;
      await call("disconnect");
      signIn = second;
      await call("register_peer", {
        tenant_ns: second.tenantNs,
        harness_session_id: "s-b",
        harness: "codex",
        repo: "api",
        branch: "main",
        run_state: "active",
      });
      for (const finish of waiting) finish();

      const [feedAnswer, commandAnswer] = [await feed, await commands];
      expect(feedAnswer.ok && feedAnswer.result.synced).toBe(false);
      expect(commandAnswer.ok && commandAnswer.result.commands).toEqual([]);
      expect(commandAnswer.ok && commandAnswer.result.connected).toBe(false);
      const summary = JSON.stringify(await call("get_summary"));
      expect(summary).not.toContain("obj-of-the-first");
      expect(summary).not.toContain("late failure");
    }
  });
});
