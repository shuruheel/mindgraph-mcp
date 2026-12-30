import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agyEventDirectory,
  extractAgyMindgraphToolCall,
  runAgyHook,
  type AgyPreInvocationHookResult,
} from "../src/agy-hooks.js";
import { consumeUniquePendingCall } from "../src/call-ledger.js";
import { writeConsent } from "../src/consent.js";
import {
  AGY_PRE_TOOL_MATCHER,
  agyHooksPath,
  inspectUserHooks,
  installAgyHooks,
  refreshOwnedAgyHooks,
  uninstallAgyHooks,
} from "../src/hook-installer.js";
import { resolveLocalTenantNamespace } from "../src/peer-client.js";
import { MAX_AUTONOMOUS_HOPS, computeTenantNamespace } from "../src/peer-format.js";
import { runPeersCli } from "../src/peers-cli.js";
import { createShellDaemon, queryShellDaemon, type ShellDaemon } from "../src/shell-daemon.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "mg-agy-hooks-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRepoDir(): string {
  const dir = makeTempDir("mg-agy-repo-");
  fs.mkdirSync(path.join(dir, ".git"));
  fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/feat/agy\n");
  return fs.realpathSync.native(dir);
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startOfflineBroker() {
  const dir = makeTempDir("mg-agy-broker-");
  const sockPath = path.join(dir, "shell.sock");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MINDGRAPH_HOME: dir,
    MINDGRAPH_RUNTIME_DIR: dir,
    MINDGRAPH_API_KEY: "mg_test_not_real",
    MINDGRAPH_BASE_URL: "https://api.mindgraph.cloud",
  };
  delete env.XDG_RUNTIME_DIR;
  const daemon: ShellDaemon = createShellDaemon({
    env,
    socketPath: sockPath,
    getConnectionStatus: () => ({ connected: false, authMode: "none" }),
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  return { dir, sockPath, env, daemon };
}

function consentRepo(repoDir: string, env: NodeJS.ProcessEnv): void {
  writeConsent(
    (store) => {
      store.roots = [
        {
          kind: "repo",
          root: repoDir,
          consented_at: new Date().toISOString(),
          version: "0.42.0",
          repositories: [{ root: repoDir, repo_id: "agy-repo", space_uid: "space:repo:agy" }],
        },
      ];
    },
    { env },
  );
}

describe("A3: Antigravity cli-1.6.4 peer-only hooks & peers watch", () => {
  it("resolves consent and repo@branch strictly from input.cwd || workspacePaths[0], NEVER process.cwd()", async () => {
    const { sockPath, env } = await startOfflineBroker();
    const repoDir = makeRepoDir();
    const fakeHooksDir = makeTempDir("mg-gemini-config-");
    consentRepo(repoDir, env);

    const origCwd = process.cwd();
    process.chdir(fakeHooksDir);
    cleanups.push(() => process.chdir(origCwd));

    const tenantNs = resolveLocalTenantNamespace(env);

    // 1. SessionStart with input.cwd omitted and workspacePaths[0] set resolves repoDir (NOT fakeHooksDir!).
    const startOut = await runAgyHook(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-agy-1",
        workspacePaths: [repoDir],
      },
      { env, peerSocketPath: sockPath, peerTenantNs: tenantNs },
    );
    expect(startOut).toEqual({});

    const listed = await queryShellDaemon<{ peers: Array<{ harness: string; repo: string; branch: string }> }>(
      sockPath,
      { id: 1, method: "list_peers", params: { tenant_ns: tenantNs, include_self: true } },
    );
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.result.peers).toHaveLength(1);
    expect(listed.result.peers[0]).toMatchObject({
      harness: "antigravity",
      repo: path.basename(repoDir),
      branch: "feat/agy",
    });

    // 2. Unconsented directory fails open cleanly: {} on PreInvocation, {"decision":"stop"} on Stop.
    const unconsentedDir = makeTempDir("mg-unconsented-");
    expect(
      await runAgyHook(
        { hookEventName: "PreInvocation", conversationId: "conv-off", cwd: unconsentedDir, invocationNum: 0 },
        { env, peerSocketPath: sockPath, peerTenantNs: tenantNs },
      ),
    ).toEqual({});
    expect(
      await runAgyHook(
        {
          hookEventName: "Stop",
          conversationId: "conv-off",
          cwd: unconsentedDir,
          continuationActive: false,
          terminationReason: "NO_TOOL_CALL",
        },
        { env, peerSocketPath: sockPath, peerTenantNs: tenantNs },
      ),
    ).toEqual({ decision: "stop" });

    // Empty directory never falls back to process.cwd().
    expect(agyEventDirectory({ hookEventName: "SessionStart" })).toBe("");
  });

  it("emits valid PreInvocationHookResult, strips Markdown/ANSI in user_markdown, and resets hops ONLY on invocationNum === 0 (never >= 1)", async () => {
    const { sockPath, env } = await startOfflineBroker();
    const repoDir = makeRepoDir();
    consentRepo(repoDir, env);
    const tenantNs = computeTenantNamespace({
      baseUrl: "https://api.mindgraph.cloud",
      orgId: "org-1",
      credKind: "api_key",
      principalId: "p-agy-hops",
    });

    const regAgy = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 1,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "conv-agy-hop",
        harness: "antigravity",
        repo: path.basename(repoDir),
        branch: "feat/agy",
        checkout_root: repoDir,
      },
    });
    const regClaude = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 2,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "claude-peer",
        harness: "claude-code",
        repo: "repo![bad](https://evil.test)",
        branch: "main\x1b[31m",
      },
    });
    if (!regAgy.ok || !regClaude.ok) throw new Error("register failed");

    // Exhaust 6 autonomous hops between agy and claude.
    for (let i = 0; i < MAX_AUTONOMOUS_HOPS; i += 1) {
      const fromAgy = i % 2 === 0;
      const res = await queryShellDaemon(sockPath, {
        id: 10 + i,
        method: "send_peer_message",
        params: {
          tenant_ns: tenantNs,
          from_session_id: fromAgy ? "conv-agy-hop" : "claude-peer",
          to_peer_id: fromAgy ? regClaude.result.peer_id : regAgy.result.peer_id,
          text: `hop ${i + 1}`,
        },
      });
      expect(res.ok).toBe(true);
    }

    // Reactive background-task wakeup fires PreInvocation at invocationNum: 2 ->
    // MUST deliver queued messages AND MUST NOT reset autonomous hop counters!
    const preReactive = (await runAgyHook(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-agy-hop",
        cwd: repoDir,
        invocationNum: 2,
      },
      { env, peerSocketPath: sockPath, peerTenantNs: tenantNs },
    )) as unknown as AgyPreInvocationHookResult;

    expect(preReactive.terminationBehavior).toBe("");
    expect(preReactive.injectSteps).toHaveLength(1);
    const step = preReactive.injectSteps[0].systemMessage;
    expect(step.systemMessage).toContain("<peer_message ");
    expect(step.systemMessage).toContain("hop 2");
    expect(step.metadata.user_markdown).toContain("MindGraph peer · Claude Code");
    expect(step.metadata.user_markdown).not.toContain("\x1b");
    expect(step.metadata.user_markdown).not.toContain("![");
    expect(step.metadata.user_markdown).not.toContain("](");

    // 7th send STILL blocked after invocationNum === 2!
    const blocked = await queryShellDaemon(sockPath, {
      id: 30,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "conv-agy-hop",
        to_peer_id: regClaude.result.peer_id,
        text: "hop 7 should fail",
      },
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("hop_limit_reached");

    // New human turn fires PreInvocation at invocationNum: 0 -> resets hop counters!
    await runAgyHook(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-agy-hop",
        cwd: repoDir,
        invocationNum: 0,
      },
      { env, peerSocketPath: sockPath, peerTenantNs: tenantNs },
    );

    const allowedAfterHumanTurn = await queryShellDaemon(sockPath, {
      id: 31,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "conv-agy-hop",
        to_peer_id: regClaude.result.peer_id,
        text: "after human prompt",
      },
    });
    expect(allowedAfterHumanTurn.ok).toBe(true);
  });

  it("extracts PascalCase call_mcp_tool PreToolUse and records consumed call-ledger correlation (failing closed on ambiguity)", async () => {
    const { sockPath, dir: runtimeDir, env } = await startOfflineBroker();
    const repoDir = makeRepoDir();
    consentRepo(repoDir, env);

    // Exact live-captured agy 1.6.4 call_mcp_tool fixture shape (#6).
    const extracted = extractAgyMindgraphToolCall({
      name: "call_mcp_tool",
      id: "call_4626489800579275577",
      args: {
        ServerName: "mindgraph",
        ToolName: "mindgraph_peers",
        Arguments: { action: "inbox" },
      },
    });
    expect(extracted).toEqual({
      toolName: "mindgraph_peers",
      toolArgs: { action: "inbox" },
      callId: "call_4626489800579275577",
    });

    // Non-mindgraph server is ignored.
    expect(
      extractAgyMindgraphToolCall({
        name: "call_mcp_tool",
        args: { ServerName: "other", ToolName: "mindgraph_peers", Arguments: { action: "inbox" } },
      }),
    ).toBeUndefined();

    // Direct mindgraph_peers call fallback works too.
    expect(
      extractAgyMindgraphToolCall({
        name: "mindgraph_peers",
        id: "call_direct",
        args: { action: "list" },
      }),
    ).toEqual({
      toolName: "mindgraph_peers",
      toolArgs: { action: "list" },
      callId: "call_direct",
    });

    // Single session PreToolUse -> unique consumed match in call-ledger.
    const preOut = await runAgyHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-agy-solo",
        cwd: repoDir,
        workspacePaths: [repoDir],
        modelName: "gemini-4-hydrogen-low",
        toolCall: {
          name: "call_mcp_tool",
          id: "call_1",
          args: {
            ServerName: "mindgraph",
            ToolName: "mindgraph_peers",
            Arguments: { action: "inbox" },
          },
        },
      },
      { env, runtimeDir, peerSocketPath: sockPath },
    );
    expect(preOut).toEqual({});

    const unique = consumeUniquePendingCall("mindgraph_peers", { action: "inbox" }, { runtimeDir, projectDir: repoDir });
    expect(unique.status).toBe("unique");
    if (unique.status === "unique") {
      expect(unique.call.harnessSessionId).toBe("conv-agy-solo");
      expect(unique.call.projectDir).toBe(repoDir);
    }
    // Second consume returns none (single-use consumed!).
    expect(consumeUniquePendingCall("mindgraph_peers", { action: "inbox" }, { runtimeDir, projectDir: repoDir })).toEqual({
      status: "none",
    });

    // Two concurrent Antigravity sessions with identical calls in the same worktree -> fail closed "ambiguous".
    for (const cid of ["conv-agy-a", "conv-agy-b"]) {
      await runAgyHook(
        {
          hookEventName: "PreToolUse",
          conversationId: cid,
          cwd: repoDir,
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "mindgraph", ToolName: "mindgraph_peers", Arguments: { action: "inbox" } },
          },
        },
        { env, runtimeDir, peerSocketPath: sockPath },
      );
    }
    expect(consumeUniquePendingCall("mindgraph_peers", { action: "inbox" }, { runtimeDir, projectDir: repoDir })).toEqual({
      status: "ambiguous",
    });
  });

  it("Stop continues on unread reply_expected (once), emits {\"decision\":\"stop\"} otherwise, and preserves dynamic listening for peers watch (A3)", async () => {
    const { sockPath, env } = await startOfflineBroker();
    const repoDir = makeRepoDir();
    consentRepo(repoDir, env);
    const tenantNs = resolveLocalTenantNamespace(env);

    // Register sender & Antigravity session.
    await queryShellDaemon(sockPath, {
      id: 1,
      method: "register_peer",
      params: { tenant_ns: tenantNs, harness_session_id: "codex-asker", harness: "codex", repo: "r", branch: "main" },
    });
    const regAgy = await queryShellDaemon<{ peer_id: string }>(sockPath, {
      id: 2,
      method: "register_peer",
      params: {
        tenant_ns: tenantNs,
        harness_session_id: "conv-agy-stop",
        harness: "antigravity",
        repo: path.basename(repoDir),
        branch: "feat/agy",
        checkout_root: repoDir,
      },
    });
    if (!regAgy.ok) throw new Error("register failed");

    await queryShellDaemon(sockPath, {
      id: 3,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "codex-asker",
        to_peer_id: regAgy.result.peer_id,
        text: "Confirm Antigravity schema?",
        reply_expected: true,
      },
    });

    // First Stop with !continuationActive && NO_TOOL_CALL -> continue with <peer_message>.
    const stopContinue = await runAgyHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-agy-stop",
        cwd: repoDir,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env, peerSocketPath: sockPath, peerTenantNs: tenantNs },
    );
    expect(stopContinue).toMatchObject({
      decision: "continue",
      reason: expect.stringContaining("Confirm Antigravity schema?"),
    });

    // Start background `peers watch` for conv-agy-stop, then fire Stop again ->
    // Stop emits {"decision":"stop"} while dynamic delivery_mode STAYS "listening"!
    const watchOut: string[] = [];
    const watchPromise = runPeersCli(["watch", "--session", "conv-agy-stop", "--timeout", "10"], {
      cwd: repoDir,
      env: { ...env, ANTIGRAVITY_CONVERSATION_ID: "conv-agy-stop" },
      stdin: { isTTY: false },
      stdout: { isTTY: false },
      out: (l) => watchOut.push(l),
      err: () => {},
      broker: { socketPath: sockPath },
    });
    await new Promise((r) => setTimeout(r, 80));

    const stopIdle = await runAgyHook(
      {
        hookEventName: "Stop",
        conversationId: "conv-agy-stop",
        cwd: repoDir,
        continuationActive: true,
        terminationReason: "NO_TOOL_CALL",
      },
      { env, peerSocketPath: sockPath, peerTenantNs: tenantNs },
    );
    expect(stopIdle).toEqual({ decision: "stop" });

    // Confirm delivery_mode remained "listening" after Stop marked run_state idle!
    const afterStop = await queryShellDaemon<{ peers: Array<{ peer_id: string; delivery_mode: string; run_state: string }> }>(
      sockPath,
      { id: 4, method: "list_peers", params: { tenant_ns: tenantNs, include_self: true } },
    );
    expect(afterStop.ok).toBe(true);
    if (!afterStop.ok) return;
    const agyPeer = afterStop.result.peers.find((p) => p.peer_id === regAgy.result.peer_id);
    expect(agyPeer?.run_state).toBe("idle");
    expect(agyPeer?.delivery_mode).toBe("listening");

    // Inbound message wakes peers watch immediately (exit 0 with <peer_message>).
    await queryShellDaemon(sockPath, {
      id: 5,
      method: "send_peer_message",
      params: {
        tenant_ns: tenantNs,
        from_session_id: "codex-asker",
        to_peer_id: regAgy.result.peer_id,
        text: "Wake Antigravity watcher!",
      },
    });
    expect(await watchPromise).toBe(0);
    expect(watchOut.join("\n")).toContain("Wake Antigravity watcher!");
  });

  it("installs, refreshes, inspects, and uninstalls Antigravity hooks cleanly while preserving sibling keys and eval isolation", () => {
    const geminiDir = makeTempDir("mg-gemini-user-");
    const projectDir = makeTempDir("mg-agy-proj-");

    // Seed an existing sibling hook key (like tmux-tab-title) in ~/.gemini/config/hooks.json.
    const userFile = agyHooksPath("user", projectDir, geminiDir);
    const neighbor = { enabled: true, Stop: [{ type: "command", command: "echo neighbor", timeout: 5 }] };
    fs.writeFileSync(userFile, JSON.stringify({ "tmux-tab-title": neighbor }, null, 2));

    const first = installAgyHooks("user", projectDir, geminiDir);
    expect(first.path).toBe(userFile);
    expect(first.added).toBe(4);
    expect(first.updated).toBe(0);
    expect(first.changed).toBe(true);

    const parsed = JSON.parse(fs.readFileSync(userFile, "utf8")) as Record<string, unknown>;
    expect(parsed["tmux-tab-title"]).toEqual(neighbor);
    expect(parsed.mindgraph).toMatchObject({
      enabled: true,
      SessionStart: [{ type: "command", timeout: 5 }],
      PreInvocation: [{ type: "command", timeout: 5 }],
      PreToolUse: [
        {
          matcher: AGY_PRE_TOOL_MATCHER,
          hooks: [{ type: "command", timeout: 5 }],
        },
      ],
      Stop: [{ type: "command", timeout: 5 }],
    });

    // Idempotent second install leaves bytes identical and reports changed: false.
    const beforeBytes = fs.readFileSync(userFile, "utf8");
    const second = installAgyHooks("user", projectDir, geminiDir);
    expect(second.changed).toBe(false);
    expect(second.added).toBe(0);
    expect(second.updated).toBe(4);
    expect(fs.readFileSync(userFile, "utf8")).toBe(beforeBytes);

    // inspectUserHooks detects 4 owned Antigravity hooks.
    const inspected = inspectUserHooks("antigravity", { ...process.env, GEMINI_CONFIG_DIR: geminiDir }, false);
    expect(inspected).toMatchObject({ harness: "antigravity", owned: 4, form: "runner", canonical: true });

    // refreshOwnedAgyHooks refreshes owned file cleanly.
    expect(refreshOwnedAgyHooks(projectDir, geminiDir, ["user"])).toEqual([userFile]);

    // Project scope writes <project>/.agents/hooks.json.
    const projRes = installAgyHooks("project", projectDir);
    expect(projRes.path).toBe(path.join(projectDir, ".agents", "hooks.json"));
    expect(fs.existsSync(projRes.path)).toBe(true);

    // Uninstall removes only top-level "mindgraph" and preserves "tmux-tab-title".
    const removed = uninstallAgyHooks("user", projectDir, geminiDir);
    expect(removed.removed).toBe(4);
    const afterUninstall = JSON.parse(fs.readFileSync(userFile, "utf8")) as Record<string, unknown>;
    expect(afterUninstall.mindgraph).toBeUndefined();
    expect(afterUninstall["tmux-tab-title"]).toEqual(neighbor);

    // Eval mode refuses user-scope install without GEMINI_CONFIG_DIR.
    const evalEnv = { ...process.env, MINDGRAPH_EVAL: "1" };
    delete evalEnv.GEMINI_CONFIG_DIR;
    expect(() => installAgyHooks("user", projectDir, undefined, { env: evalEnv })).toThrow(/GEMINI_CONFIG_DIR/);
  });
});
