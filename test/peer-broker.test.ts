import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTIVE_TURN_DECAY_MS,
  MAX_AUTONOMOUS_HOPS,
  MAX_MAILBOX_PER_SESSION,
  MAX_MESSAGE_CHARS,
  MESSAGE_TTL_MS,
  computeTenantNamespace,
  type PeerMessageEnvelope,
} from "../src/peer-format.js";
import { peersStatePath } from "../src/peer-broker.js";
import {
  ensurePeerBroker,
  isUnlinkableSocketError,
} from "../src/peer-client.js";
import {
  createShellDaemon,
  queryShellDaemon,
  type ShellDaemon,
} from "../src/shell-daemon.js";
import { desktopSignInKey } from "../src/device-auth.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mg-peer-broker-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startTestDaemon(opts: {
  now?: () => number;
  pidAlive?: (pid: number) => boolean;
  ephemeral?: boolean;
  ephemeralIdleMs?: number;
  onEphemeralExit?: () => void;
} = {}) {
  const dir = makeTempDir();
  const sockPath = path.join(dir, "shell.sock");
  const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
  const daemon: ShellDaemon = createShellDaemon({
    env,
    socketPath: sockPath,
    // Deliberately disconnected from Cloud to verify offline local peer RPCs bypass currentConnection().connected!
    getConnectionStatus: () => ({ connected: false, authMode: "none" }),
    now: opts.now,
    pidAlive: opts.pidAlive,
    ephemeral: opts.ephemeral,
    ephemeralIdleMs: opts.ephemeralIdleMs,
    onEphemeralExit: opts.onEphemeralExit,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  return { dir, sockPath, env, daemon };
}

describe("local peer broker on shell.sock (D1, D2, D3, D5, A4, A5)", () => {
  const ns1 = computeTenantNamespace({
    baseUrl: "https://api.mindgraph.cloud",
    orgId: "org-1",
    credKind: "api_key",
    principalId: "key-hash-1",
  });
  const ns2 = computeTenantNamespace({
    baseUrl: "https://api.mindgraph.cloud",
    orgId: "org-1",
    credKind: "api_key",
    principalId: "key-hash-2",
  });

  it("bypasses currentConnection().connected, partitions strictly by tenant_ns, and never exposes cwd", async () => {
    const { sockPath } = await startTestDaemon();

    const regA = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 1,
      method: "register_peer",
      params: {
        tenant_ns: ns1,
        harness_session_id: "sess-a",
        harness: "claude-code",
        repo: "mindgraph-cloud",
        branch: "main",
        checkout_root: "/secret/home/user/mindgraph-cloud",
        pid: process.pid,
        run_state: "active",
      },
    });
    expect(regA.ok).toBe(true);
    const peerA = regA.ok ? regA.result.peer_id : "";

    const regB = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 2,
      method: "register_peer",
      params: {
        tenant_ns: ns2,
        harness_session_id: "sess-b",
        harness: "codex",
        repo: "mindgraph-cloud",
        branch: "main",
        checkout_root: "/secret/home/user/mindgraph-cloud",
        pid: process.pid,
        run_state: "active",
      },
    });
    expect(regB.ok).toBe(true);

    // ns1 sees only sess-a, never sess-b, and never leaks checkout_root or cwd.
    const listNs1 = await queryShellDaemon<{ peers: Array<Record<string, unknown>> }>(sockPath, {
      id: 3,
      method: "list_peers",
      params: { tenant_ns: ns1, include_self: true, verbose: true },
    });
    expect(listNs1.ok).toBe(true);
    if (!listNs1.ok) return;
    expect(listNs1.result.peers).toHaveLength(1);
    expect(listNs1.result.peers[0].peer_id).toBe(peerA);
    expect(JSON.stringify(listNs1.result)).not.toContain("/secret/home");
    expect(listNs1.result.peers[0]).not.toHaveProperty("cwd");
    expect(listNs1.result.peers[0]).not.toHaveProperty("checkout_root");

    // Cross-namespace send fails with peer_not_found.
    const crossSend = await queryShellDaemon(sockPath, {
      id: 4,
      method: "send_peer_message",
      params: {
        tenant_ns: ns2,
        from_session_id: "sess-b",
        to_peer_id: peerA,
        text: "hello across namespaces",
      },
    });
    expect(crossSend.ok).toBe(false);
    if (!crossSend.ok) expect(crossSend.error.code).toBe("peer_not_found");
  });

  it("runs PID liveness GC, 90s active-turn decay, and idle fast-fail (I4, A4)", async () => {
    let clock = 1_700_000_000_000;
    const alive = new Set<number>([10_001, 10_002]);
    const { sockPath } = await startTestDaemon({
      now: () => clock,
      pidAlive: (pid) => alive.has(pid),
    });

    const regA = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 1,
      method: "register_peer",
      params: {
        tenant_ns: ns1,
        harness_session_id: "s-a",
        harness: "codex",
        repo: "mcp",
        branch: "main",
        pid: 10_001,
        run_state: "active",
      },
    });
    const regB = await queryShellDaemon<{ peer_id: string; delivery_mode: string }>(sockPath, {
      id: 2,
      method: "register_peer",
      params: {
        tenant_ns: ns1,
        harness_session_id: "s-b",
        harness: "claude-code",
        repo: "cloud",
        branch: "main",
        pid: 10_002,
        run_state: "active",
      },
    });
    expect(regA.ok && regB.ok).toBe(true);
    if (!regB.ok) return;
    expect(regB.result.delivery_mode).toBe("turn_boundary");

    // Advance 90s with no hook heartbeat -> decays to idle_queued.
    clock += ACTIVE_TURN_DECAY_MS;
    const listDecayed = await queryShellDaemon<{ peers: Array<{ peer_id: string; delivery_mode: string; run_state: string }> }>(
      sockPath,
      { id: 3, method: "list_peers", params: { tenant_ns: ns1, caller_session_id: "s-a" } },
    );
    expect(listDecayed.ok).toBe(true);
    if (!listDecayed.ok) return;
    expect(listDecayed.result.peers[0].delivery_mode).toBe("idle_queued");
    expect(listDecayed.result.peers[0].run_state).toBe("idle");

    // I4: Sending with wait_seconds=25 to idle_queued target returns queued_idle immediately without blocking!
    const t0 = Date.now();
    const sentIdle = await queryShellDaemon<{ status: string }>(sockPath, {
      id: 4,
      method: "send_peer_message",
      params: {
        tenant_ns: ns1,
        from_session_id: "s-a",
        to_peer_id: regB.result.peer_id,
        text: "ping while idle",
        wait_seconds: 25,
      },
    });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(sentIdle.ok).toBe(true);
    if (sentIdle.ok) expect(sentIdle.result.status).toBe("queued_idle");

    // Simulate kill -9 on s-b's PID -> GC removes it immediately on list_peers.
    alive.delete(10_002);
    const listAfterKill = await queryShellDaemon<{ peers: unknown[] }>(sockPath, {
      id: 5,
      method: "list_peers",
      params: { tenant_ns: ns1, caller_session_id: "s-a" },
    });
    expect(listAfterKill.ok).toBe(true);
    if (listAfterKill.ok) expect(listAfterKill.result.peers).toHaveLength(0);
  });

  it("enforces 10s visibility leases, max_delivery_attempts=3, max_chars without truncation, and reply_to_message_id exact ack", async () => {
    let clock = 1_700_000_000_000;
    const { sockPath } = await startTestDaemon({ now: () => clock });

    await queryShellDaemon(sockPath, {
      id: 1,
      method: "register_peer",
      params: { tenant_ns: ns1, harness_session_id: "sender", harness: "codex", repo: "r", branch: "b" },
    });
    const regRecv = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 2,
      method: "register_peer",
      params: { tenant_ns: ns1, harness_session_id: "recv", harness: "claude-code", repo: "r", branch: "b" },
    });
    if (!regRecv.ok) throw new Error("register failed");

    // Send two 1,500-char messages.
    const body1 = "A".repeat(1_500);
    const body2 = "B".repeat(1_500);
    const m1 = await queryShellDaemon<{ message_id: string; thread_id: string }>(sockPath, {
      id: 3,
      method: "send_peer_message",
      params: { tenant_ns: ns1, from_session_id: "sender", to_peer_id: regRecv.result.peer_id, text: body1 },
    });
    const m2 = await queryShellDaemon<{ message_id: string }>(sockPath, {
      id: 4,
      method: "send_peer_message",
      params: {
        tenant_ns: ns1,
        from_session_id: "sender",
        to_peer_id: regRecv.result.peer_id,
        thread_id: m1.ok ? m1.result.thread_id : undefined,
        text: body2,
      },
    });
    expect(m1.ok && m2.ok).toBe(true);

    // Lease with max_chars: 2000 -> leases ONLY m1 (never truncates m2), leaving remaining_count: 1.
    const lease1 = await queryShellDaemon<{
      delivery_id: string;
      messages: PeerMessageEnvelope[];
      remaining_count: number;
    }>(sockPath, {
      id: 5,
      method: "lease_peer_inbox",
      params: { tenant_ns: ns1, harness_session_id: "recv", max_chars: 2_000, lease_ms: 10_000 },
    });
    expect(lease1.ok).toBe(true);
    if (!lease1.ok) return;
    expect(lease1.result.messages).toHaveLength(1);
    expect(lease1.result.messages[0].text).toBe(body1);
    expect(lease1.result.remaining_count).toBe(1);

    // While m1 is leased, a concurrent lease sees only m2 (not m1).
    const leaseConcurrent = await queryShellDaemon<{ messages: PeerMessageEnvelope[] }>(sockPath, {
      id: 6,
      method: "lease_peer_inbox",
      params: { tenant_ns: ns1, harness_session_id: "recv", max_chars: 2_000, lease_ms: 10_000 },
    });
    expect(leaseConcurrent.ok).toBe(true);
    if (leaseConcurrent.ok) {
      expect(leaseConcurrent.result.messages).toHaveLength(1);
      expect(leaseConcurrent.result.messages[0].text).toBe(body2);
    }

    // Replying with reply_to_message_id=m1 acks ONLY m1, leaving m2 unacked after its lease expires.
    await queryShellDaemon(sockPath, {
      id: 7,
      method: "send_peer_message",
      params: {
        tenant_ns: ns1,
        from_session_id: "recv",
        thread_id: m1.ok ? m1.result.thread_id : "",
        text: "got first",
        reply_to_message_id: m1.ok ? m1.result.message_id : "",
      },
    });

    // Expire m2's lease (attempt 1 -> 2 -> 3 -> failed_deliveries).
    clock += 10_001;
    const redeliv2 = await queryShellDaemon<{ messages: PeerMessageEnvelope[] }>(sockPath, {
      id: 8,
      method: "lease_peer_inbox",
      params: { tenant_ns: ns1, harness_session_id: "recv", lease_ms: 10_000 },
    });
    expect(redeliv2.ok && redeliv2.result.messages.map((m) => m.message_id)).toEqual([
      m2.ok ? m2.result.message_id : "",
    ]);

    clock += 10_001;
    const redeliv3 = await queryShellDaemon<{ messages: PeerMessageEnvelope[] }>(sockPath, {
      id: 9,
      method: "lease_peer_inbox",
      params: { tenant_ns: ns1, harness_session_id: "recv", lease_ms: 10_000 },
    });
    expect(redeliv3.ok && redeliv3.result.messages).toHaveLength(1);

    // After 3rd lease expires without ack, m2 moves to failed_deliveries and is not redelivered again.
    clock += 10_001;
    const redeliv4 = await queryShellDaemon<{ messages: PeerMessageEnvelope[] }>(sockPath, {
      id: 10,
      method: "lease_peer_inbox",
      params: { tenant_ns: ns1, harness_session_id: "recv", lease_ms: 10_000 },
    });
    expect(redeliv4.ok && redeliv4.result.messages).toHaveLength(0);

    const status = await queryShellDaemon<{ failed_deliveries: number }>(sockPath, {
      id: 11,
      method: "get_peers_status",
      params: { tenant_ns: ns1 },
    });
    expect(status.ok && status.result.failed_deliveries).toBe(1);
  });

  it("enforces session + unordered-pair <= 6 autonomous send cap across threads, bounds, and pause holding to TTL (A5)", async () => {
    let clock = 1_700_000_000_000;
    const { sockPath, env } = await startTestDaemon({ now: () => clock });

    const regA = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 1,
      method: "register_peer",
      params: { tenant_ns: ns1, harness_session_id: "a", harness: "claude-code", repo: "r", branch: "b" },
    });
    const regB = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 2,
      method: "register_peer",
      params: { tenant_ns: ns1, harness_session_id: "b", harness: "codex", repo: "r", branch: "b" },
    });
    if (!regA.ok || !regB.ok) throw new Error("register failed");

    // Over-length message rejected cleanly without truncation.
    const tooLong = await queryShellDaemon(sockPath, {
      id: 3,
      method: "send_peer_message",
      params: {
        tenant_ns: ns1,
        from_session_id: "a",
        to_peer_id: regB.result.peer_id,
        text: "x".repeat(MAX_MESSAGE_CHARS + 1),
      },
    });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error.code).toBe("message_too_long");

    // Exchange 6 autonomous sends alternating A->B and B->A across fresh threads.
    for (let i = 0; i < MAX_AUTONOMOUS_HOPS; i += 1) {
      const fromA = i % 2 === 0;
      const res = await queryShellDaemon<{ hop: number }>(sockPath, {
        id: 10 + i,
        method: "send_peer_message",
        params: {
          tenant_ns: ns1,
          from_session_id: fromA ? "a" : "b",
          to_peer_id: fromA ? regB.result.peer_id : regA.result.peer_id,
          thread_id: `th-hop-${i}`,
          text: `msg ${i + 1}`,
        },
      });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.result.hop).toBe(i + 1);
    }

    // 7th send on a brand-new thread_id is blocked by unordered-pair cap!
    const seventh = await queryShellDaemon(sockPath, {
      id: 20,
      method: "send_peer_message",
      params: {
        tenant_ns: ns1,
        from_session_id: "a",
        to_peer_id: regB.result.peer_id,
        thread_id: "th-brand-new",
        text: "hop 7",
      },
    });
    expect(seventh.ok).toBe(false);
    if (!seventh.ok) expect(seventh.error.code).toBe("hop_limit_reached");

    // Pause holds already-queued messages until TTL and writes 0600 peers-state.json.
    const paused = await queryShellDaemon<{ paused: boolean; queued_count: number; pause_cutoff_at: string }>(
      sockPath,
      { id: 21, method: "set_peers_paused", params: { paused: true } },
    );
    expect(paused.ok).toBe(true);
    if (!paused.ok) return;
    expect(paused.result.paused).toBe(true);
    expect(paused.result.queued_count).toBe(MAX_AUTONOMOUS_HOPS);
    expect(paused.result.pause_cutoff_at).toBeTruthy();

    const stateFile = peersStatePath(env);
    expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);

    // While paused, leasing returns empty without destroying queued messages.
    const whilePaused = await queryShellDaemon<{ messages: unknown[]; paused: boolean }>(sockPath, {
      id: 22,
      method: "lease_peer_inbox",
      params: { tenant_ns: ns1, harness_session_id: "b" },
    });
    expect(whilePaused.ok && whilePaused.result.paused).toBe(true);
    expect(whilePaused.ok && whilePaused.result.messages).toHaveLength(0);

    // Resume releases held messages (within 15m TTL) AND resets autonomous hop caps!
    await queryShellDaemon(sockPath, {
      id: 23,
      method: "set_peers_paused",
      params: { paused: false },
    });
    const afterResume = await queryShellDaemon<{ messages: PeerMessageEnvelope[] }>(sockPath, {
      id: 24,
      method: "lease_peer_inbox",
      params: { tenant_ns: ns1, harness_session_id: "b" },
    });
    expect(afterResume.ok && afterResume.result.messages).toHaveLength(3);

    // Hop cap reset -> sending succeeds again.
    const afterReset = await queryShellDaemon(sockPath, {
      id: 25,
      method: "send_peer_message",
      params: {
        tenant_ns: ns1,
        from_session_id: "a",
        to_peer_id: regB.result.peer_id,
        text: "after resume",
      },
    });
    expect(afterReset.ok).toBe(true);

    // Advance > 15m TTL -> queued messages expire.
    clock += MESSAGE_TTL_MS + 1;
    const afterTtl = await queryShellDaemon<{ messages: unknown[] }>(sockPath, {
      id: 26,
      method: "lease_peer_inbox",
      params: { tenant_ns: ns1, harness_session_id: "b" },
    });
    expect(afterTtl.ok && afterTtl.result.messages).toHaveLength(0);
  });

  it("enforces MAX_MAILBOX_PER_SESSION=32 without dropping older unread messages", async () => {
    const { sockPath } = await startTestDaemon();
    const regTarget = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 1,
      method: "register_peer",
      params: { tenant_ns: ns1, harness_session_id: "target", harness: "codex", repo: "r", branch: "b" },
    });
    if (!regTarget.ok) throw new Error("register failed");

    // Use multiple senders so per-sender 6-hop cap isn't hit before 32 unread messages.
    for (let i = 0; i < MAX_MAILBOX_PER_SESSION; i += 1) {
      const senderId = `sender-${Math.floor(i / 4)}`;
      await queryShellDaemon(sockPath, {
        id: 100 + i,
        method: "register_peer",
        params: { tenant_ns: ns1, harness_session_id: senderId, harness: "claude-code", repo: "r", branch: "b" },
      });
      const res = await queryShellDaemon(sockPath, {
        id: 200 + i,
        method: "send_peer_message",
        params: {
          tenant_ns: ns1,
          from_session_id: senderId,
          to_peer_id: regTarget.result.peer_id,
          text: `m-${i}`,
        },
      });
      expect(res.ok).toBe(true);
    }

    await queryShellDaemon(sockPath, {
      id: 300,
      method: "register_peer",
      params: { tenant_ns: ns1, harness_session_id: "sender-extra", harness: "claude-code", repo: "r", branch: "b" },
    });
    const overflow = await queryShellDaemon(sockPath, {
      id: 301,
      method: "send_peer_message",
      params: {
        tenant_ns: ns1,
        from_session_id: "sender-extra",
        to_peer_id: regTarget.result.peer_id,
        text: "overflow",
      },
    });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.error.code).toBe("recipient_mailbox_full");
  });

  it("serializes 4 concurrent lazy spawns into 1 --ephemeral broker, fences idle exit by inode, and never unlinks live slow sockets (A4)", async () => {
    const dir = makeTempDir();
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };
    let spawnCount = 0;
    let exited = false;
    let liveDaemon: ShellDaemon | undefined;

    const spawnBroker = async (sp: string) => {
      spawnCount += 1;
      liveDaemon = createShellDaemon({
        env,
        socketPath: sp,
        getConnectionStatus: () => ({ connected: false, authMode: "none" }),
        ephemeral: true,
        ephemeralIdleMs: 120,
        onEphemeralExit: () => {
          exited = true;
        },
      });
      await liveDaemon.start();
      cleanups.push(() => liveDaemon?.stop());
    };

    const results = await Promise.all([
      ensurePeerBroker(env, { socketPath: sockPath, spawnBroker }),
      ensurePeerBroker(env, { socketPath: sockPath, spawnBroker }),
      ensurePeerBroker(env, { socketPath: sockPath, spawnBroker }),
      ensurePeerBroker(env, { socketPath: sockPath, spawnBroker }),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(spawnCount).toBe(1);
    expect(fs.existsSync(sockPath)).toBe(true);
    expect(fs.statSync(sockPath).mode & 0o777).toBe(0o600);

    // Wait for ephemeral idle exit -> socket unlinked cleanly.
    await new Promise((r) => setTimeout(r, 350));
    expect(exited).toBe(true);
    expect(fs.existsSync(sockPath)).toBe(false);

    // Inode-fenced exit: if another daemon replaces shell.sock before daemon A stops, daemon A MUST NOT unlink daemon B's socket!
    const daemonA = createShellDaemon({
      env,
      socketPath: sockPath,
      getConnectionStatus: () => ({ connected: false, authMode: "none" }),
      ephemeral: true,
      ephemeralIdleMs: 60_000,
    });
    await daemonA.start();
    const inoA = fs.statSync(sockPath).ino;
    // Simulate a replacement socket bound at the same path with a new inode.
    fs.unlinkSync(sockPath);
    const replacementSockets = new Set<net.Socket>();
    const replacement = net.createServer((s) => {
      replacementSockets.add(s);
      s.once("close", () => replacementSockets.delete(s));
    });
    await new Promise<void>((resolve) => replacement.listen(sockPath, resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of replacementSockets) s.destroy();
          replacement.close(() => resolve());
        }),
    );
    const inoB = fs.statSync(sockPath).ino;
    expect(inoB).not.toBe(inoA);

    await daemonA.stop();
    expect(fs.existsSync(sockPath)).toBe(true);
    expect(fs.statSync(sockPath).ino).toBe(inoB);

    // Slow/hanging live socket (timeout) MUST NEVER be unlinked by ensurePeerBroker!
    expect(isUnlinkableSocketError(Object.assign(new Error("no"), { code: "ENOENT" }))).toBe(true);
    expect(isUnlinkableSocketError(Object.assign(new Error("ref"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(isUnlinkableSocketError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(false);
    expect(isUnlinkableSocketError(new Error("Timed out waiting for shell daemon response"))).toBe(false);

    const slowResult = await ensurePeerBroker(env, {
      socketPath: sockPath,
      spawnBroker: () => {
        throw new Error("must not spawn over slow live socket");
      },
    });
    expect(slowResult.ok).toBe(false);
    expect(fs.existsSync(sockPath)).toBe(true);
    expect(fs.statSync(sockPath).ino).toBe(inoB);

    // D2.2: --ephemeral daemon.start() also refuses to unlink/replace a live socket.
    const competing = createShellDaemon({
      env,
      socketPath: sockPath,
      getConnectionStatus: () => ({ connected: false, authMode: "none" }),
      ephemeral: true,
    });
    await expect(competing.start()).rejects.toThrow(/already listening|refusing to replace/i);
    expect(fs.existsSync(sockPath)).toBe(true);
    expect(fs.statSync(sockPath).ino).toBe(inoB);
  });

  it("rejects a 3rd peer injecting into another pair's thread_id even when to_peer_id is supplied (D3)", async () => {
    const { sockPath } = await startTestDaemon();
    const rA = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 1,
      method: "register_peer",
      params: { tenant_ns: ns1, harness_session_id: "p-a", harness: "claude-code", repo: "r", branch: "b" },
    });
    const rB = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 2,
      method: "register_peer",
      params: { tenant_ns: ns1, harness_session_id: "p-b", harness: "codex", repo: "r", branch: "b" },
    });
    await queryShellDaemon(sockPath, {
      id: 3,
      method: "register_peer",
      params: { tenant_ns: ns1, harness_session_id: "p-c", harness: "codex", repo: "r", branch: "b" },
    });
    if (!rA.ok || !rB.ok) throw new Error("register failed");

    const init = await queryShellDaemon<{ thread_id: string }>(sockPath, {
      id: 4,
      method: "send_peer_message",
      params: {
        tenant_ns: ns1,
        from_session_id: "p-a",
        to_peer_id: rB.result.peer_id,
        thread_id: "th-ab-private",
        text: "private pair thread",
      },
    });
    expect(init.ok).toBe(true);

    // Peer C tries to inject into th-ab-private while supplying to_peer_id = rB.
    const injected = await queryShellDaemon(sockPath, {
      id: 5,
      method: "send_peer_message",
      params: {
        tenant_ns: ns1,
        from_session_id: "p-c",
        to_peer_id: rB.result.peer_id,
        thread_id: "th-ab-private",
        text: "hijack",
      },
    });
    expect(injected.ok).toBe(false);
    if (!injected.ok) expect(injected.error.code).toBe("thread_not_found");
  });

  it("unregisters prior account peers and cancels active waits on desktop account switch (D1.1)", async () => {
    const dir = makeTempDir();
    const sockPath = path.join(dir, "shell.sock");
    const env = { ...process.env, MINDGRAPH_HOME: dir, MINDGRAPH_RUNTIME_DIR: dir };

    const acct1 = {
      connected: true as const,
      authMode: "device_grant" as const,
      baseUrl: "https://api.mindgraph.cloud",
      orgId: "org-1",
      accountId: "acct-1",
    };
    const key1 = desktopSignInKey({ ...acct1, signInId: "signin-1" });
    const acct2 = {
      connected: true as const,
      authMode: "device_grant" as const,
      baseUrl: "https://api.mindgraph.cloud",
      orgId: "org-1",
      accountId: "acct-2",
    };
    const key2 = desktopSignInKey({ ...acct2, signInId: "signin-2" });

    let current = { status: acct1, key: key1 };
    const daemon = createShellDaemon({
      env,
      socketPath: sockPath,
      readSignIn: () => current,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Prime connectionKey with acct1.
    await queryShellDaemon(sockPath, { id: 1, method: "ping" });

    const nsAcct1 = computeTenantNamespace({
      baseUrl: acct1.baseUrl,
      orgId: acct1.orgId,
      credKind: "device_grant",
      principalId: key1,
    });
    await queryShellDaemon(sockPath, {
      id: 2,
      method: "register_peer",
      params: { tenant_ns: nsAcct1, harness_session_id: "s-acct1", harness: "claude-code", repo: "r", branch: "main" },
    });

    const waitPromise = queryShellDaemon<{ cancelled?: boolean; reason?: string }>(
      sockPath,
      { id: 3, method: "subscribe_peer_inbox", params: { tenant_ns: nsAcct1, harness_session_id: "s-acct1", timeout_ms: 10_000 } },
      12_000,
    );
    await new Promise((r) => setTimeout(r, 40));

    // Switch desktop account -> next connection read drops acct1's peers & cancels its waits!
    current = { status: acct2, key: key2 };
    await queryShellDaemon(sockPath, { id: 4, method: "ping" });

    const waitRes = await waitPromise;
    expect(waitRes.ok).toBe(true);
    if (waitRes.ok) {
      expect(waitRes.result.cancelled).toBe(true);
      expect(waitRes.result.reason).toBe("namespace_unregistered");
    }
    const listAcct1 = await queryShellDaemon<{ peers: unknown[] }>(sockPath, {
      id: 5,
      method: "list_peers",
      params: { tenant_ns: nsAcct1, include_self: true },
    });
    expect(listAcct1.ok && listAcct1.result.peers).toHaveLength(0);
  });
});
