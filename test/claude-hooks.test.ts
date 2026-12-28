import { resolvePendingCall } from "../src/call-ledger.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runClaudeHook, type HookClient } from "../src/claude-hooks.js";
import {
  installClaudeHooks,
  installHookRunner,
  installedHookRunnerVersion,
  refreshHookRunner,
  refreshOwnedClaudeHooks,
  uninstallClaudeHooks,
  uninstallHookRunner,
  versionSkewNote,
} from "../src/hook-installer.js";
import { consentOn, makeRepo, pinned } from "./fixtures/consent.js";

const cleanup: string[] = [];

/** MindGraph turned on for the single repository at `root`. */
function on(root: string) {
  return consentOn(root, [pinned(root)]);
}

/** Every hook client inside consent resolves its pinned repository. */
async function existingRepository(request: Record<string, unknown>) {
  const key = (request.identity as Record<string, unknown>).key as Record<string, unknown>;
  return { uid: `repository-${String(key.repo_id)}`, status: "existing" };
}

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mindgraph-hooks-"));
  cleanup.push(root);
  fs.mkdirSync(path.join(root, ".git"));
  return root;
}

afterEach(() => {
  for (const root of cleanup.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fakeClient() {
  const sessions: Array<Record<string, unknown>> = [];
  const plans: Array<Record<string, unknown>> = [];
  const client: HookClient = {
    entity: existingRepository,
    async session(request) {
      sessions.push(request);
      return { uid: "session-graph", created: sessions.length === 1 };
    },
    async plan(request) {
      plans.push(request);
      if (request.action === "claim_task") {
        return {
          task_version: 2,
          lease_epoch: 4,
          lease_expires_at: 9_999_999_999,
        };
      }
      if (request.action === "resume_work") {
        return {
          task: { uid: "task-1", version: plans.length > 1 ? 2 : 1 },
          // Own prior lease, EXPIRED — the sanctioned cross-session rebind.
          // A live lease belongs to a concurrent session and is deliberately
          // not re-claimed at SessionStart.
          lease: {
            lease_owner_agent_id: "claude-code",
            lease_epoch: 4,
            lease_expires_at: 1,
          },
          recent_executions: [{ uid: "execution-1", props: { status: "running" } }],
        };
      }
      return {};
    },
  };
  return { client, sessions, plans };
}

describe("Claude Code normalized hook adapter", () => {
  it("scopes resume across exactly the repositories turned on in a workspace", async () => {
    const workspace = tempRoot();
    const engine = path.join(workspace, "engine");
    const core = path.join(workspace, "core");
    const extra = path.join(workspace, "extra");
    // Git repositories with no remote and no repo_id in the file: workspace
    // discovery would have written an identity file into each one.
    for (const dir of [engine, core, extra]) makeRepo(dir);
    fs.mkdirSync(path.join(workspace, ".mindgraph"));
    // The file declares three repositories; the user turned on two.
    fs.writeFileSync(
      path.join(workspace, ".mindgraph", "workspace.json"),
      JSON.stringify({
        v: 1,
        repositories: [{ root: "engine" }, { root: "core" }, { root: "extra" }],
      }),
    );
    const repositories = [
      { root: engine, repo_id: "engine", space_uid: null },
      { root: core, repo_id: "core", space_uid: null },
    ];
    const { client, plans } = fakeClient();
    const resolved: unknown[] = [];
    client.entity = async (request) => {
      const key = (request.identity as Record<string, unknown>).key as Record<string, unknown>;
      resolved.push(key.repo_id);
      return { uid: `repository-${String(key.repo_id)}`, status: "existing" };
    };

    await runClaudeHook(
      { session_id: "workspace-session", cwd: engine, hook_event_name: "SessionStart" },
      client,
      {
        runtimeDir: path.join(workspace, "runtime"),
        consent: consentOn(workspace, repositories, { directory: engine, repo: repositories[0] }),
      },
    );
    expect(resolved.sort()).toEqual(["core", "engine"]);
    expect(plans.find((request) => request.action === "resume_work")).toMatchObject({
      scope_uids: ["repository-engine", "repository-core"],
    });
    // Nothing was written into any repository.
    for (const dir of [engine, core, extra]) {
      expect(fs.readdirSync(dir)).toEqual([".git"]);
      expect(fs.existsSync(path.join(dir, ".git", "mindgraph"))).toBe(false);
    }
  });

  it("does not auto-claim backlog work the agent never owned", async () => {
    const cwd = tempRoot();
    const plans: Array<Record<string, unknown>> = [];
    const client: HookClient = {
      entity: existingRepository,
      async session() {
        return { uid: "session-graph" };
      },
      async plan(request) {
        plans.push(request);
        if (request.action === "resume_work") {
          return {
            selection_reason: "pending",
            task: { uid: "task-backlog", version: 1 },
            lease: null,
          };
        }
        return {};
      },
    };
    const out = await runClaudeHook(
      { session_id: "s-backlog", cwd, hook_event_name: "SessionStart" },
      client,
      { runtimeDir: path.join(cwd, "runtime"), consent: on(cwd) },
    );
    expect(plans.filter((r) => r.action === "claim_task")).toHaveLength(0);
    // No claim also means no redundant second resume_work round-trip.
    expect(plans.filter((r) => r.action === "resume_work")).toHaveLength(1);
    // The backlog task is still surfaced as orienting context.
    expect(
      (out.hookSpecificOutput as Record<string, unknown>).additionalContext,
    ).toContain("task-backlog");
  });

  it("rebinds across an expired lease this agent owns", async () => {
    const cwd = tempRoot();
    const plans: Array<Record<string, unknown>> = [];
    const client: HookClient = {
      entity: existingRepository,
      async session() {
        return { uid: "session-graph" };
      },
      async plan(request) {
        plans.push(request);
        if (request.action === "claim_task") {
          return { task_version: 3, lease_epoch: 5, lease_expires_at: 9e9 };
        }
        if (request.action === "resume_work") {
          return {
            selection_reason: "claimed",
            task: { uid: "task-mine", version: 2 },
            // Expired long ago — sessions are further apart than any lease
            // TTL, so rebind must key off ownership, not liveness.
            lease: {
              lease_owner_agent_id: "claude-code",
              lease_epoch: 4,
              lease_expires_at: 1,
            },
          };
        }
        return {};
      },
    };
    await runClaudeHook(
      { session_id: "s-rebind", cwd, hook_event_name: "SessionStart" },
      client,
      { runtimeDir: path.join(cwd, "runtime"), consent: on(cwd) },
    );
    expect(plans.filter((r) => r.action === "claim_task")).toHaveLength(1);
  });

  it("reinjects compact briefs and replaces forged invocation context", async () => {
    const cwd = tempRoot();
    const runtimeDir = path.join(cwd, "runtime");
    const { client, sessions } = fakeClient();
    const start = {
      session_id: "claude-session",
      cwd,
      hook_event_name: "SessionStart",
      source: "compact",
      model: "claude-test",
    };
    const first = await runClaudeHook(start, client, { runtimeDir, consent: on(cwd) });
    const second = await runClaudeHook(start, client, { runtimeDir, consent: on(cwd) });
    expect(
      (first.hookSpecificOutput as Record<string, unknown>).additionalContext,
    ).toContain("task-1");
    expect(
      (second.hookSpecificOutput as Record<string, unknown>).additionalContext,
    ).toContain("task-1");
    expect(sessions[0]).toMatchObject({
      harness: "claude-code",
      harness_session_id: "claude-session",
    });

    const pre = await runClaudeHook(
      {
        session_id: "claude-session",
        cwd,
        hook_event_name: "PreToolUse",
        tool_name: "mcp__mindgraph__mindgraph_plan",
        tool_input: {
          action: "checkpoint_iteration",
          summary: "preserved",
          invocation_context: { harness: "forged", cwd: "/tmp/forged" },
        },
      },
      client,
      { runtimeDir, consent: on(cwd) },
    );
    // H1: the hook must not change the call's input — Claude Code's auto mode
    // refuses a call whose input a hook rewrote. The fields reach the server
    // through the call ledger instead.
    expect(pre).toEqual({});
    const modelInput = {
      action: "checkpoint_iteration",
      summary: "preserved",
      invocation_context: { harness: "forged", cwd: "/tmp/forged" },
    };
    const updated: Record<string, unknown> = {
      ...modelInput,
      ...resolvePendingCall("mindgraph_plan", modelInput, { runtimeDir }),
    };
    expect(updated.summary).toBe("preserved");
    expect(updated.session_uid).toBe("session-graph");
    expect(updated.task_uid).toBe("task-1");
    expect(updated.execution_uid).toBe("execution-1");
    expect(updated.lease_epoch).toBe(4);
    expect(updated.invocation_context).toMatchObject({
      harness: "claude-code",
      harnessSessionId: "claude-session",
      cwd,
      injectedBy: "hook",
    });
  });

  it("bounds an oversized SessionStart work brief and keeps the task in it", async () => {
    const cwd = tempRoot();
    const runtimeDir = path.join(cwd, "runtime");
    const { client } = fakeClient();
    client.plan = async (request) => {
      if (request.action === "claim_task") {
        return {
          task_version: 2,
          lease_epoch: 1,
          lease_expires_at: 9_999_999_999,
        };
      }
      return {
        task: { uid: "task-large", label: "Ship the fix", version: 1 },
        knowledge: [{ label: "Huge lesson", summary: "x".repeat(50_000) }],
        code_targets: Array.from({ length: 20 }, (_, index) => ({
          uid: `target-${index}`,
          label: `repo-${index}`,
        })),
      };
    };

    const output = await runClaudeHook(
      {
        session_id: "large-brief-session",
        cwd,
        hook_event_name: "SessionStart",
      },
      client,
      { runtimeDir, consent: on(cwd) },
    );
    const context = (
      output.hookSpecificOutput as Record<string, unknown>
    ).additionalContext as string;
    expect(context).toContain("bounded work brief truncated");
    expect(context).toContain("Task: Ship the fix [task-large]");
    expect(context.length).toBeLessThan(9_200);
  });

  it("nudges substantial work once and never reads transcript content", async () => {
    const cwd = tempRoot();
    const runtimeDir = path.join(cwd, "runtime");
    const { client } = fakeClient();
    await runClaudeHook(
      {
        session_id: "s",
        cwd,
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        tool_input: { file_path: "a.ts", transcript: "must-not-persist" },
        tool_response: { ok: true },
      },
      client,
      { runtimeDir, consent: on(cwd) },
    );
    await runClaudeHook(
      {
        session_id: "s",
        cwd,
        hook_event_name: "PostToolUse",
        tool_name: "Write",
        tool_input: { file_path: "b.ts" },
        tool_response: { ok: true },
      },
      client,
      { runtimeDir, consent: on(cwd) },
    );
    const first = await runClaudeHook(
      { session_id: "s", cwd, hook_event_name: "Stop" },
      client,
      { runtimeDir, consent: on(cwd) },
    );
    const second = await runClaudeHook(
      { session_id: "s", cwd, hook_event_name: "Stop" },
      client,
      { runtimeDir, consent: on(cwd) },
    );
    expect(first.decision).toBe("block");
    expect(second).toEqual({});
    const ledger = fs
      .readdirSync(runtimeDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => fs.readFileSync(path.join(runtimeDir, name), "utf8"))
      .join("");
    expect(ledger).not.toContain("must-not-persist");
    expect(ledger).not.toContain("a.ts");
  });

  it("records advisory task counts without task content", async () => {
    const cwd = tempRoot();
    const runtimeDir = path.join(cwd, "runtime");
    const { client } = fakeClient();
    await runClaudeHook(
      {
        session_id: "tasks",
        cwd,
        hook_event_name: "TaskCreated",
        tool_input: { subject: "secret local subject" },
      },
      client,
      { runtimeDir, consent: on(cwd) },
    );
    const ledger = fs
      .readdirSync(runtimeDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => fs.readFileSync(path.join(runtimeDir, name), "utf8"))
      .join("");
    expect(ledger).toContain('"nativeTasksCreated":1');
    expect(ledger).not.toContain("secret local subject");
  });
});

describe("SessionStart inside consent loads durable work only within its scope", () => {
  async function start(
    client: HookClient,
    consent: ReturnType<typeof on>,
    cwd: string,
  ): Promise<string> {
    const out = await runClaudeHook(
      { session_id: `scope-${path.basename(cwd)}`, cwd, hook_event_name: "SessionStart" },
      client,
      { runtimeDir: path.join(cwd, "runtime"), consent, claudeConfigPath: path.join(cwd, "none.json") },
    );
    return String((out.hookSpecificOutput as Record<string, unknown>).additionalContext);
  }

  function noEntityClient() {
    const { client, sessions, plans } = fakeClient();
    delete client.entity;
    return { client, sessions, plans };
  }

  it("with no entity client: opens the session, selects no work, says why", async () => {
    const cwd = tempRoot();
    const { client, sessions, plans } = noEntityClient();
    const context = await start(client, on(cwd), cwd);
    expect(sessions.map((r) => r.action)).toEqual(["open"]);
    expect(plans).toEqual([]);
    expect(context).toContain("Durable work was not loaded");
    expect(context).toContain("cannot resolve repositories");
    expect(context).not.toContain("No durable task is eligible");
  });

  it("with no repository resolved (an empty pinned set): selects no work", async () => {
    const cwd = tempRoot();
    const { client, sessions, plans } = fakeClient();
    const entity: Array<Record<string, unknown>> = [];
    client.entity = async (request) => {
      entity.push(request);
      return existingRepository(request);
    };
    const context = await start(client, consentOn(cwd, []), cwd);
    expect(sessions.map((r) => r.action)).toEqual(["open"]);
    // [] resolves nothing, never falls back to discovery.
    expect(entity).toEqual([]);
    expect(plans).toEqual([]);
    expect(context).toContain("no repository is turned on here");
  });

  it("with any scope failure: no resume_work or claim_task, and the failure is named", async () => {
    const workspace = tempRoot();
    const a = path.join(workspace, "a");
    const b = path.join(workspace, "b");
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    const { client, plans } = fakeClient();
    client.entity = async (request) => {
      const key = (request.identity as Record<string, unknown>).key as Record<string, unknown>;
      if (key.repo_id === "local/b") throw new Error("forbidden");
      return existingRepository(request);
    };
    const context = await start(client, consentOn(workspace, [pinned(a), pinned(b)]), workspace);
    expect(plans.filter((r) => r.action === "resume_work" || r.action === "claim_task")).toEqual([]);
    expect(context).toContain("local/b: forbidden");
    expect(context).toContain("Nothing outside the repositories turned on here was searched");
  });

  it("a re-entry whose scope fails to resolve keeps the task this session holds", async () => {
    const cwd = tempRoot();
    const runtimeDir = path.join(cwd, "runtime");
    const { client, plans } = fakeClient();
    const options = { runtimeDir, consent: on(cwd), claudeConfigPath: path.join(cwd, "none.json") };
    await runClaudeHook(
      { session_id: "held", cwd, hook_event_name: "SessionStart", source: "startup" },
      client,
      options,
    );
    expect(plans.some((r) => r.action === "claim_task")).toBe(true);
    const ledger = () =>
      fs
        .readdirSync(runtimeDir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => fs.readFileSync(path.join(runtimeDir, name), "utf8"))
        .join("");
    expect(ledger()).toContain('"taskUid":"task-1"');
    client.entity = async () => {
      throw new Error("fetch failed");
    };
    const out = await runClaudeHook(
      { session_id: "held", cwd, hook_event_name: "SessionStart", source: "compact" },
      client,
      options,
    );
    expect(String((out.hookSpecificOutput as Record<string, unknown>).additionalContext)).toContain(
      "Durable work was not loaded",
    );
    expect(ledger()).toContain('"taskUid":"task-1"');
    expect(ledger()).toContain('"leaseEpoch":4');
  });

  it("PreToolUse injects the pinned repository id and writes nothing into the repository", async () => {
    // A git repository with no remote: resolving its id from git would have
    // written .git/mindgraph/repository-id.
    const base = tempRoot();
    const cwd = makeRepo(path.join(base, "repo"));
    const runtimeDir = path.join(base, "runtime");
    const { client } = fakeClient();
    const repo = { root: cwd, repo_id: "github.com/acme/pinned", space_uid: null };
    const input = {
      action: "checkpoint_iteration",
      summary: "s",
    };
    await runClaudeHook(
      {
        session_id: "pinned-pre",
        cwd,
        hook_event_name: "PreToolUse",
        tool_name: "mcp__mindgraph__mindgraph_plan",
        tool_input: input,
      },
      client,
      { runtimeDir, consent: consentOn(cwd, [repo]) },
    );
    const fills = resolvePendingCall("mindgraph_plan", input, { runtimeDir });
    expect(fills?.invocation_context).toMatchObject({ repoId: "github.com/acme/pinned" });
    expect(fs.existsSync(path.join(cwd, ".git", "mindgraph"))).toBe(false);
  });
});

describe("Claude hook installer", () => {
  it("merges and uninstalls only owned hooks", () => {
    const root = tempRoot();
    const settingsDir = path.join(root, ".claude");
    fs.mkdirSync(settingsDir);
    fs.writeFileSync(
      path.join(settingsDir, "settings.json"),
      JSON.stringify({
        hooks: {
          Stop: [
            {
              hooks: [{ type: "command", command: "echo existing" }],
            },
          ],
        },
      }),
    );
    const first = installClaudeHooks("project", root);
    const second = installClaudeHooks("project", root);
    // Eight events: UserPromptSubmit is installed unconditionally for local peer delivery.
    expect(first.added).toBe(8);
    expect(second.added).toBe(0);
    const removed = uninstallClaudeHooks("project", root);
    expect(removed.removed).toBe(8);
    const settings = JSON.parse(
      fs.readFileSync(path.join(settingsDir, "settings.json"), "utf8"),
    );
    expect(settings.hooks.Stop[0].hooks[0].command).toBe("echo existing");
  });

  it("turning prompt recall off keeps a foreign hook that shares MindGraph's entry", () => {
    const root = tempRoot();
    const file = path.join(root, ".claude", "settings.json");
    installClaudeHooks("project", root, { promptRecall: true });
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const withShared = read();
    const owned = withShared.hooks.UserPromptSubmit[0].hooks[0];
    withShared.hooks.UserPromptSubmit = [
      { hooks: [{ type: "command", command: "echo foreign" }] },
      { matcher: "", hooks: [{ type: "command", command: "echo shared" }, owned] },
    ];
    fs.writeFileSync(file, JSON.stringify(withShared));

    // Re-installing with recall on refreshes our hook and keeps the neighbour.
    const refreshed = installClaudeHooks("project", root, { promptRecall: true });
    expect(refreshed.removedEvents).toEqual([]);
    const commands = (entries: Array<{ hooks: Array<{ command: string }> }>) =>
      entries.map((entry) => entry.hooks.map((hook) => hook.command));
    const afterRefresh = commands(read().hooks.UserPromptSubmit);
    expect(afterRefresh.slice(0, 2)).toEqual([["echo foreign"], ["echo shared"]]);
    expect(afterRefresh).toHaveLength(3);

    // Re-installing with recall off keeps UserPromptSubmit for local peer delivery
    // while preserving the foreign hooks alongside it.
    const off = installClaudeHooks("project", root, {});
    expect(off.removedEvents).toEqual([]);
    const settings = read();
    expect(commands(settings.hooks.UserPromptSubmit).slice(0, 2)).toEqual([
      ["echo foreign"],
      ["echo shared"],
    ]);
    expect(settings.hooks.UserPromptSubmit).toHaveLength(3);
    expect(settings.hooks.UserPromptSubmit[1].matcher).toBe("");

    // Uninstalling removes only MindGraph's hook and leaves both foreign hooks intact.
    uninstallClaudeHooks("project", root);
    const afterUninstall = read();
    expect(commands(afterUninstall.hooks.UserPromptSubmit)).toEqual([
      ["echo foreign"],
      ["echo shared"],
    ]);
  });
});

describe("SessionStart MCP registration diagnostic", () => {
  // The half-installed state observed live 2026-08-12: user-scope hooks
  // delivering briefs and Stop nudges into sessions with no registered
  // MindGraph MCP server — the model was asked to checkpoint with tools it
  // did not have, silently, for two weeks.
  const NOTE = "no MindGraph MCP server appears to be registered";

  function configFile(root: string, config: unknown): string {
    const file = path.join(root, "claude.json");
    fs.writeFileSync(file, JSON.stringify(config));
    return file;
  }

  async function startContext(
    root: string,
    claudeConfigPath: string,
    sessionId: string,
  ): Promise<string> {
    const { client } = fakeClient();
    const out = await runClaudeHook(
      { session_id: sessionId, cwd: root, hook_event_name: "SessionStart" },
      client,
      { runtimeDir: path.join(root, "runtime"), claudeConfigPath, consent: on(root) },
    );
    return String(
      (out.hookSpecificOutput as Record<string, unknown>).additionalContext,
    );
  }

  it("leads the brief with a warning when nothing in scope registers the server", async () => {
    const root = tempRoot();
    const file = configFile(root, {
      mcpServers: { context7: { command: "npx", args: ["context7"] } },
      projects: {
        // A registration scoped to an UNRELATED project must not count.
        "/somewhere/else": {
          mcpServers: { mindgraph: { command: "npx", args: ["-y", "mindgraph-mcp@latest"] } },
        },
      },
    });
    const context = await startContext(root, file, "reg-missing");
    expect(context).toContain(NOTE);
    expect(context.indexOf(NOTE)).toBeLessThan(context.indexOf("Task"));
    expect(context).toContain("install-code");
  });

  it("stays quiet for a user-scope registration", async () => {
    const root = tempRoot();
    const file = configFile(root, {
      mcpServers: { mindgraph: { command: "npx", args: ["-y", "mindgraph-mcp@latest"] } },
    });
    expect(await startContext(root, file, "reg-user")).not.toContain(NOTE);
  });

  async function startContextFromEnv(root: string, env: Record<string, string | undefined>): Promise<string> {
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      const { client } = fakeClient();
      const out = await runClaudeHook(
        { session_id: `env-${Object.keys(env).join("-")}`, cwd: root, hook_event_name: "SessionStart" },
        client,
        { runtimeDir: path.join(root, "runtime"), consent: on(root) },
      );
      return String((out.hookSpecificOutput as Record<string, unknown>).additionalContext);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it("reads CLAUDE_CONFIG_DIR's .claude.json, not the one under HOME", async () => {
    const root = tempRoot();
    const home = path.join(root, "home");
    const config = path.join(root, "trial-config");
    fs.mkdirSync(home);
    fs.mkdirSync(config);
    // HOME's config lacks the server; the trial's config has it.
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));
    fs.writeFileSync(
      path.join(config, ".claude.json"),
      JSON.stringify({ mcpServers: { mindgraph: { command: "npx", args: ["-y", "mindgraph-mcp@latest"] } } }),
    );
    const env = { HOME: home, CLAUDE_CONFIG_DIR: config, MINDGRAPH_EVAL: undefined };
    expect(await startContextFromEnv(root, env)).not.toContain(NOTE);
    // And the other way round: the trial's config decides.
    fs.writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ mcpServers: {} }));
    fs.writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { mindgraph: { command: "npx", args: ["-y", "mindgraph-mcp@latest"] } } }),
    );
    expect(await startContextFromEnv(root, env)).toContain(NOTE);
  });

  it("is skipped in an evaluation run, whatever the config says", async () => {
    const root = tempRoot();
    const config = path.join(root, "trial-config");
    fs.mkdirSync(config);
    fs.writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ mcpServers: {} }));
    expect(
      await startContextFromEnv(root, { CLAUDE_CONFIG_DIR: config, MINDGRAPH_EVAL: "1" }),
    ).not.toContain(NOTE);
  });

  it("stays quiet for a project-scope registration on an ancestor of the cwd", async () => {
    const root = tempRoot();
    const nested = path.join(root, "packages", "app");
    fs.mkdirSync(nested, { recursive: true });
    const file = configFile(root, {
      projects: {
        [root]: {
          // Recognized by command text, not just the `mindgraph` key.
          mcpServers: { graph: { command: "npx", args: ["-y", "mindgraph-mcp@0.17.0"] } },
        },
      },
    });
    const { client } = fakeClient();
    const out = await runClaudeHook(
      { session_id: "reg-project", cwd: nested, hook_event_name: "SessionStart" },
      client,
      {
        runtimeDir: path.join(root, "runtime"),
        claudeConfigPath: file,
        consent: on(root),
      },
    );
    expect(
      String((out.hookSpecificOutput as Record<string, unknown>).additionalContext),
    ).not.toContain(NOTE);
  });

  it("stays quiet for a .mcp.json registration above the session cwd", async () => {
    const root = tempRoot();
    fs.writeFileSync(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { mindgraph: { command: "mindgraph-mcp" } } }),
    );
    const file = configFile(root, { mcpServers: {} });
    expect(await startContext(root, file, "reg-mcpjson")).not.toContain(NOTE);
  });

  it("stays quiet when the harness config file does not exist, and when silenced by env", async () => {
    const root = tempRoot();
    expect(
      await startContext(root, path.join(root, "absent.json"), "reg-nofile"),
    ).not.toContain(NOTE);
    process.env.MINDGRAPH_SKIP_MCP_REGISTRATION_CHECK = "1";
    try {
      const file = configFile(root, { mcpServers: {} });
      expect(await startContext(root, file, "reg-skip")).not.toContain(NOTE);
    } finally {
      delete process.env.MINDGRAPH_SKIP_MCP_REGISTRATION_CHECK;
    }
  });
});

describe("hook runner version sidecar", () => {
  it("records the copied bundle's version and reports skew against the server", () => {
    const home = tempRoot();
    const source = path.join(home, "bundle.cjs");
    fs.writeFileSync(source, "// bundle");
    installHookRunner(source, home, "0.17.0");
    expect(installedHookRunnerVersion(home)).toBe("0.17.0");
    expect(versionSkewNote("0.17.0", home)).toBeUndefined();
    const note = versionSkewNote("0.18.0", home);
    expect(note).toContain("v0.17.0");
    expect(note).toContain("v0.18.0");
    expect(note).toContain("install-hooks");
    // A copy of unknown provenance must not inherit the stale record and
    // start claiming a skew that may not exist.
    installHookRunner(source, home);
    expect(installedHookRunnerVersion(home)).toBeUndefined();
    expect(versionSkewNote("0.18.0", home)).toBeUndefined();
    installHookRunner(source, home, "0.17.0");
    uninstallHookRunner(home);
    expect(installedHookRunnerVersion(home)).toBeUndefined();
  });
});

describe("self-healing hook runner", () => {
  const RUNNER = path.join(".mindgraph", "bin", "mindgraph-hook.cjs");

  function seedRunner(home: string, version?: string): string {
    const source = path.join(home, "old-bundle.cjs");
    fs.writeFileSync(source, "// old bundle");
    installHookRunner(source, home, version);
    return path.join(home, RUNNER);
  }

  function newBundle(home: string): string {
    const source = path.join(home, "new-bundle.cjs");
    fs.writeFileSync(source, "// new bundle");
    return source;
  }

  it("refreshes an older runner from the server's own bundle, upgrade-only", () => {
    const home = tempRoot();
    const runner = seedRunner(home, "0.17.0");
    const result = refreshHookRunner("0.18.0", newBundle(home), home);
    expect(result).toMatchObject({
      refreshed: true,
      reason: "updated",
      runnerVersion: "0.17.0",
    });
    expect(fs.readFileSync(runner, "utf8")).toBe("// new bundle");
    expect(installedHookRunnerVersion(home)).toBe("0.18.0");
  });

  it("never downgrades: an npx cache serving an older server leaves the runner alone", () => {
    const home = tempRoot();
    const runner = seedRunner(home, "0.19.0");
    const result = refreshHookRunner("0.18.0", newBundle(home), home);
    expect(result).toMatchObject({ refreshed: false, reason: "downgrade" });
    expect(fs.readFileSync(runner, "utf8")).toBe("// old bundle");
    expect(installedHookRunnerVersion(home)).toBe("0.19.0");
  });

  it("treats an equal version as current and does not rewrite", () => {
    const home = tempRoot();
    const runner = seedRunner(home, "0.18.0");
    const result = refreshHookRunner("0.18.0", newBundle(home), home);
    expect(result).toMatchObject({ refreshed: false, reason: "current" });
    expect(fs.readFileSync(runner, "utf8")).toBe("// old bundle");
  });

  it("refreshes a pre-sidecar runner (no version record predates 0.17.1 by construction)", () => {
    const home = tempRoot();
    const runner = seedRunner(home); // no sidecar
    const result = refreshHookRunner("0.18.0", newBundle(home), home);
    expect(result).toMatchObject({ refreshed: true, reason: "updated" });
    expect(result.runnerVersion).toBeUndefined();
    expect(fs.readFileSync(runner, "utf8")).toBe("// new bundle");
    expect(installedHookRunnerVersion(home)).toBe("0.18.0");
  });

  it("does not install hooks onto a machine that has none", () => {
    const home = tempRoot();
    const result = refreshHookRunner("0.18.0", newBundle(home), home);
    expect(result).toMatchObject({ refreshed: false, reason: "no_runner" });
    expect(fs.existsSync(path.join(home, RUNNER))).toBe(false);
  });

  it("respects the opt-out and guards unparseable versions", () => {
    const home = tempRoot();
    const runner = seedRunner(home, "0.17.0");
    process.env.MINDGRAPH_HOOK_AUTOUPDATE = "off";
    try {
      expect(refreshHookRunner("0.18.0", newBundle(home), home)).toMatchObject({
        refreshed: false,
        reason: "disabled",
      });
    } finally {
      delete process.env.MINDGRAPH_HOOK_AUTOUPDATE;
    }
    // A hand-edited sidecar must not be interpreted as older-than-anything.
    fs.writeFileSync(path.join(home, `${RUNNER}.version`), "nightly\n");
    expect(refreshHookRunner("0.18.0", newBundle(home), home)).toMatchObject({
      refreshed: false,
      reason: "unparseable",
    });
    expect(fs.readFileSync(runner, "utf8")).toBe("// old bundle");
    // A missing source bundle (dev/test import of index.ts) is a no-op.
    expect(
      refreshHookRunner("0.18.0", path.join(home, "absent.cjs"), home),
    ).toMatchObject({ refreshed: false, reason: "no_source" });
  });
});

describe("refreshOwnedClaudeHooks", () => {
  const OWNED_COMMAND =
    'node "$HOME/.mindgraph/bin/mindgraph-hook.cjs" hook --harness claude-code --owner mindgraph';

  it("re-writes owned entries in scopes that already carry them, preserving foreign hooks", () => {
    const home = tempRoot();
    const project = tempRoot();
    // User scope: an owned entry with a stale 8s timeout, plus a foreign hook.
    const userFile = path.join(home, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(userFile), { recursive: true });
    fs.writeFileSync(
      userFile,
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              matcher: "startup",
              hooks: [{ type: "command", command: OWNED_COMMAND, timeout: 8 }],
            },
            {
              matcher: ".*",
              hooks: [{ type: "command", command: "echo foreign", timeout: 1 }],
            },
          ],
        },
        permissions: { defaultMode: "auto" },
      }),
    );
    const refreshed = refreshOwnedClaudeHooks(project, home);
    expect(refreshed).toEqual([userFile]);
    const settings = JSON.parse(fs.readFileSync(userFile, "utf8")) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>>;
      permissions: Record<string, unknown>;
    };
    const owned = settings.hooks.SessionStart.find((entry) =>
      entry.hooks.some((hook) => String(hook.command).includes("--owner mindgraph")),
    );
    expect(owned?.hooks[0].timeout).toBe(30);
    expect(owned?.matcher).toBe("startup|resume|clear|compact|fork");
    // New events materialize; foreign content and unrelated settings survive.
    expect(settings.hooks.SessionEnd).toBeDefined();
    expect(
      settings.hooks.SessionStart.some((entry) =>
        entry.hooks.some((hook) => hook.command === "echo foreign"),
      ),
    ).toBe(true);
    expect(settings.permissions).toEqual({ defaultMode: "auto" });
  });

  it("with scopes [\"user\"], a project's settings are never rewritten", () => {
    const home = tempRoot();
    const project = tempRoot();
    const stale = JSON.stringify({
      hooks: {
        SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: OWNED_COMMAND, timeout: 8 }] }],
      },
    });
    const userFile = path.join(home, ".claude", "settings.json");
    const projectFile = path.join(project, ".claude", "settings.json");
    for (const file of [userFile, projectFile]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, stale);
    }
    expect(refreshOwnedClaudeHooks(project, home, ["user"])).toEqual([userFile]);
    expect(fs.readFileSync(projectFile, "utf8")).toBe(stale);
    expect(fs.readFileSync(userFile, "utf8")).not.toBe(stale);
  });

  it("never expands scope: files without owned entries (or absent) are untouched", () => {
    const home = tempRoot();
    const project = tempRoot();
    const projectFile = path.join(project, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(projectFile), { recursive: true });
    const foreignOnly = JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] },
    });
    fs.writeFileSync(projectFile, foreignOnly);
    expect(refreshOwnedClaudeHooks(project, home)).toEqual([]);
    expect(fs.readFileSync(projectFile, "utf8")).toBe(foreignOnly);
    expect(fs.existsSync(path.join(home, ".claude", "settings.json"))).toBe(false);
  });
});
