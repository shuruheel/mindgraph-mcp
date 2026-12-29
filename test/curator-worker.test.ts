import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli-args.js";
import { runClaudeHook, type HookClient } from "../src/claude-hooks.js";
import { curatorReceiptPath, type CuratorReceipt } from "../src/curator-receipts.js";
import {
  acquireCuratorLock,
  CURATOR_WATCHDOG_SOURCE,
  CURATOR_WORKER_COMMAND,
  CURATOR_WORKER_DEADLINE_MS,
  CURATOR_WORKER_LOCK_STALE_MS,
  CURATOR_WORKER_MAX_TURNS,
  CURATOR_WORKER_REQUEST_TIMEOUT_MS,
  curatorLockHeld,
  parseCuratorWorkerArgv,
  releaseCuratorLock,
  spawnCuratorWorker,
  type CuratorWorkerArgs,
} from "../src/curator-worker.js";
import { runCuratorWorker } from "../src/hook-core.js";
import { tempDir } from "./fixtures/consent.js";

const onConsent = (root: string) => ({
  state: "on" as const,
  root,
  space_uid: "space-worker-1",
  inRepository: true,
  storeAcknowledged: true,
});

function routineLines(turns: number, marker = "routine", from = 0): string {
  const lines: string[] = [];
  for (let i = from; i < from + turns; i++) {
    lines.push(JSON.stringify({ type: "user", message: { content: `Check ${marker} output in file_${i}.rs line ${i + 10}` } }));
    lines.push(JSON.stringify({ type: "assistant", message: { content: `Ran ${marker} check ${i}.` } }));
  }
  return `${lines.join("\n")}\n`;
}

function okClient(impl?: (body: Record<string, unknown>) => Promise<unknown>): HookClient {
  return {
    session: vi.fn(async () => ({ uid: "sess-1" })),
    plan: vi.fn(async () => ({})),
    curatorTurn: vi.fn(
      impl ?? (async () => ({ accepted_ops: [], refused_ops: [], shadow_route: true })),
    ),
  };
}

function calls(client: HookClient): Array<Record<string, unknown>> {
  return (client.curatorTurn as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
}

function readReceipts(runtimeDir: string): CuratorReceipt[] {
  try {
    return fs
      .readFileSync(curatorReceiptPath(runtimeDir), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CuratorReceipt);
  } catch {
    return [];
  }
}

function lockFilesIn(runtimeDir: string): string[] {
  try {
    return fs.readdirSync(runtimeDir).filter((name) => name.endsWith(".curator.lock"));
  } catch {
    return [];
  }
}

describe("curator worker deadline", () => {
  const child = (ms: number, main: string) =>
    spawnSync(
      process.execPath,
      [
        "-e",
        `new (require("node:worker_threads").Worker)(${JSON.stringify(CURATOR_WATCHDOG_SOURCE)}, { eval: true, workerData: ${ms} }).unref(); ${main}`,
      ],
      { timeout: 20_000, killSignal: "SIGTERM" },
    );

  it("ends a worker whose main thread is blocked", () => {
    // SIGTERM here would mean the test's own timeout ended it.
    expect(child(300, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);").signal).toBe("SIGKILL");
  });

  it("ends a worker that waits forever without blocking", () => {
    expect(child(300, "setInterval(() => {}, 1000);").signal).toBe("SIGKILL");
  });

  it("does not keep a finished worker alive", () => {
    const done = child(60_000, "");
    expect(done.signal).toBeNull();
    expect(done.status).toBe(0);
  });

  it("leaves time for the most turns at the full request deadline", () => {
    expect(CURATOR_WORKER_DEADLINE_MS).toBeGreaterThan(CURATOR_WORKER_MAX_TURNS * CURATOR_WORKER_REQUEST_TIMEOUT_MS);
  });
});

describe("background curator dispatch", () => {
  let dir: string;
  let runtimeDir: string;
  let transcript: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = tempDir("mg-curator-worker-");
    runtimeDir = path.join(dir, "runtime");
    transcript = path.join(dir, "sess.jsonl");
    for (const name of ["MINDGRAPH_HOOK_CURATOR", "MINDGRAPH_HOOK_CURATOR_DISPATCH"]) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sessionLockPath = (sessionId: string) =>
    path.join(
      runtimeDir,
      `${crypto.createHash("sha256").update(`claude-code\0${sessionId}`).digest("hex")}.curator.lock`,
    );

  const stop = (client: HookClient, extra: Record<string, unknown> = {}, sessionId = "s-bg") =>
    runClaudeHook(
      { session_id: sessionId, cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      client,
      { runtimeDir, consent: onConsent(dir), curatorMode: "shadow", ...extra },
    );

  const work = (client: HookClient, extra: Record<string, unknown> = {}, sessionId = "s-bg") =>
    runCuratorWorker(
      { session_id: sessionId, cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      client,
      {
        harness: "claude-code",
        reinjectUnchangedCompact: false,
        runtimeDir,
        consent: onConsent(dir),
        curatorMode: "shadow",
        ...extra,
      },
    );

  it("sync keeps today's in-hook behaviour: no worker, two turns at Stop, the oldest dispatch-capped", async () => {
    fs.writeFileSync(transcript, routineLines(3));
    const spawner = vi.fn(() => true);
    const client = okClient();
    await stop(client, { curatorDispatch: "sync", spawnCuratorWorker: spawner });
    expect(spawner).not.toHaveBeenCalled();
    expect(client.curatorTurn).toHaveBeenCalledTimes(2);
    expect(readReceipts(runtimeDir).map((r) => r.skip_reason)).toEqual(["dispatch_cap", null, null]);

    // The environment selects sync as well.
    process.env.MINDGRAPH_HOOK_CURATOR_DISPATCH = "sync";
    fs.appendFileSync(transcript, routineLines(1, "more", 3));
    await stop(client, { spawnCuratorWorker: spawner });
    expect(spawner).not.toHaveBeenCalled();
    expect(client.curatorTurn).toHaveBeenCalledTimes(3);
  });

  it("background starts one worker with only non-secret arguments and sends nothing in the hook", async () => {
    fs.writeFileSync(transcript, routineLines(3));
    const spawner = vi.fn((_args: CuratorWorkerArgs) => true);
    const client = okClient();
    const out = await stop(client, { spawnCuratorWorker: spawner });
    expect(out).toEqual({});
    expect(client.curatorTurn).not.toHaveBeenCalled();
    expect(spawner).toHaveBeenCalledTimes(1);
    expect(spawner.mock.calls[0][0]).toEqual({
      event: "Stop",
      harness: "claude-code",
      sessionId: "s-bg",
      transcriptPath: transcript,
      cwd: dir,
    });
    expect(readReceipts(runtimeDir)).toEqual([]);

    // After the worker has caught up, a Stop with no new bytes starts nothing.
    await work(client);
    await stop(client, { spawnCuratorWorker: spawner });
    expect(spawner).toHaveBeenCalledTimes(1);

    // While a live worker holds the lock, the hook starts no second one.
    fs.appendFileSync(transcript, routineLines(1, "more", 3));
    const held = acquireCuratorLock(sessionLockPath("s-bg"));
    expect(held).toBeDefined();
    await stop(client, { spawnCuratorWorker: spawner });
    expect(spawner).toHaveBeenCalledTimes(1);
    releaseCuratorLock(held!);
    await stop(client, { spawnCuratorWorker: spawner });
    expect(spawner).toHaveBeenCalledTimes(2);
  });

  it("falls back to sending in the hook when the worker cannot be started", async () => {
    fs.writeFileSync(transcript, routineLines(1));
    const client = okClient();
    await stop(client, { spawnCuratorWorker: () => false });
    expect(client.curatorTurn).toHaveBeenCalledTimes(1);
  });

  it("spawns node detached with stdio ignored, the inherited environment and no secret in argv", () => {
    const savedKey = process.env.MINDGRAPH_API_KEY;
    process.env.MINDGRAPH_API_KEY = "mg_test_not_real";
    try {
      const child = Object.assign(new EventEmitter(), { pid: 4242, unref: vi.fn() });
      const spawnImpl = vi.fn(() => child);
      const args: CuratorWorkerArgs = {
        event: "SessionEnd",
        harness: "claude-code",
        sessionId: "s-argv",
        transcriptPath: "/home/someone/.claude/projects/x/s-argv.jsonl",
        cwd: "/home/someone/repo",
      };
      expect(spawnCuratorWorker("/runner/cli.js", args, spawnImpl as never)).toBe(true);
      expect(spawnImpl).toHaveBeenCalledTimes(1);
      const [command, argv, opts] = spawnImpl.mock.calls[0] as unknown as [
        string,
        string[],
        Record<string, unknown>,
      ];
      expect(command).toBe(process.execPath);
      expect(argv).toEqual([
        "/runner/cli.js",
        CURATOR_WORKER_COMMAND,
        "SessionEnd",
        "claude-code",
        "s-argv",
        args.transcriptPath,
        args.cwd,
      ]);
      expect(argv.join(" ")).not.toContain("mg_test_not_real");
      expect(opts).toMatchObject({ detached: true, stdio: "ignore", windowsHide: true });
      expect(opts.env).toBe(process.env);
      expect(child.unref).toHaveBeenCalledTimes(1);
      // The worker reads its arguments back as positionals.
      const parsed = parseArgs(["node", ...argv]);
      expect(parsed.command).toBe(CURATOR_WORKER_COMMAND);
      expect(parseCuratorWorkerArgv(parsed.positionals)).toEqual(args);

      // No pid (the executable could not be started) or a throwing spawn: false.
      const noPid = Object.assign(new EventEmitter(), { pid: undefined, unref: vi.fn() });
      expect(spawnCuratorWorker("/runner/cli.js", args, (() => noPid) as never)).toBe(false);
      expect(
        spawnCuratorWorker("/runner/cli.js", args, (() => {
          throw new Error("EINVAL");
        }) as never),
      ).toBe(false);
    } finally {
      if (savedKey === undefined) delete process.env.MINDGRAPH_API_KEY;
      else process.env.MINDGRAPH_API_KEY = savedKey;
    }
  });

  it("the worker sends every eligible turn past the old per-dispatch cap, in order, and commits offsets", async () => {
    fs.writeFileSync(transcript, routineLines(7));
    const client = okClient();
    const result = await work(client);
    expect(result).toEqual({ status: "ran", processed: 7 });
    expect(calls(client).map((b) => b.idempotency_key)).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((n) => `mcp-curator:s-bg:${n}`),
    );
    for (const body of calls(client)) {
      expect(body.shadow_only).toBe(true);
      expect(body.dry_run).toBe(true);
    }
    const receipts = readReceipts(runtimeDir);
    expect(receipts).toHaveLength(7);
    for (const r of receipts) {
      expect(r.skip_reason).toBeNull();
      expect(r).toMatchObject({ http_status: 200, parsed_ok: true, shadow_route: true, failure: null });
      expect(Object.keys(r).sort()).toEqual(
        [
          "accepted_ops",
          "error_code",
          "event",
          "failure",
          "http_status",
          "latency_ms",
          "parsed_ok",
          "refused_ops",
          "shadow_route",
          "skip_reason",
          "ts",
          "turn_id",
          "v",
        ].sort(),
      );
    }
    // Committed: a second run has nothing to send, and the lock is gone.
    expect(await work(client)).toEqual({ status: "ran", processed: 0 });
    expect(client.curatorTurn).toHaveBeenCalledTimes(7);
    expect(lockFilesIn(runtimeDir)).toEqual([]);
  });

  it("the worker stops after its turn limit and the next run continues where it stopped", async () => {
    fs.writeFileSync(transcript, routineLines(CURATOR_WORKER_MAX_TURNS + 5));
    const client = okClient();
    expect(await work(client)).toEqual({ status: "ran", processed: CURATOR_WORKER_MAX_TURNS });
    expect(await work(client)).toEqual({ status: "ran", processed: 5 });
    const keys = calls(client).map((b) => b.idempotency_key);
    expect(new Set(keys).size).toBe(CURATOR_WORKER_MAX_TURNS + 5);
    expect(readReceipts(runtimeDir)).toHaveLength(CURATOR_WORKER_MAX_TURNS + 5);
  });

  it("the worker picks up turns that arrive while it runs", async () => {
    fs.writeFileSync(transcript, routineLines(2));
    let appended = false;
    const client = okClient(async () => {
      if (!appended) {
        appended = true;
        fs.appendFileSync(transcript, routineLines(2, "late", 2));
      }
      return { accepted_ops: [], refused_ops: [] };
    });
    expect(await work(client)).toEqual({ status: "ran", processed: 4 });
  });

  it("holds back an in-flight user turn without an assistant reply (and merges late assistant completions) so proposal acceptance works", async () => {
    fs.writeFileSync(transcript, routineLines(1));
    let appendedOpenUser = false;
    const client = okClient(async () => {
      if (!appendedOpenUser) {
        appendedOpenUser = true;
        // User submits Turn 2 while worker is sending Turn 1 (assistant hasn't replied yet).
        fs.appendFileSync(
          transcript,
          `${JSON.stringify({ type: "user", message: { content: "Check the Redis cutover options." } })}\n`,
        );
      }
      return { accepted_ops: [], refused_ops: [], shadow_route: true };
    });
    // Worker sends Turn 1 and holds back the half-written Turn 2 instead of flushing assistant: "".
    expect(await work(client)).toEqual({ status: "ran", processed: 1 });
    expect(calls(client)).toHaveLength(1);

    // Assistant now finishes Turn 2 with a proposal question, and worker runs at Stop.
    fs.appendFileSync(
      transcript,
      `${JSON.stringify({ type: "assistant", message: { content: "Shall we defer the Redis cutover to Friday?" } })}\n`,
    );
    expect(await work(client)).toEqual({ status: "ran", processed: 1 });
    expect(calls(client)).toHaveLength(2);
    expect((calls(client)[1].turn as { assistant: string }).assistant).toContain("defer the Redis cutover to Friday?");

    // User replies "Yes, please." on Turn 3 -> admitted as proposal_acceptance with Turn 2 in prev_turn.
    fs.appendFileSync(
      transcript,
      `${[
        { type: "user", message: { content: "Yes, please." } },
        { type: "assistant", message: { content: "Deferred to Friday." } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n")}\n`,
    );
    expect(await work(client)).toEqual({ status: "ran", processed: 1 });
    expect(calls(client)).toHaveLength(3);
    expect((calls(client)[2].turn as { user: string }).user).toBe("Yes, please.");
    expect((calls(client)[2].prev_turn as { assistant: string }).assistant).toContain("defer the Redis cutover to Friday?");

    // Even if a mid-turn PreCompact flushed pre-tool assistant text before the final proposal line arrived,
    // the subsequent Stop merges the trailing assistant proposal into curatorLastTurn so "Yes" still curates.
    fs.appendFileSync(
      transcript,
      `${[
        { type: "user", message: { content: "What about the backup window?" } },
        { type: "assistant", message: { content: "Checking the schedule..." } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n")}\n`,
    );
    expect(await work(client)).toEqual({ status: "ran", processed: 1 });
    // Late assistant completion after tool execution:
    fs.appendFileSync(
      transcript,
      `${JSON.stringify({ type: "assistant", message: { content: "Should we move backups to 03:00 UTC?" } })}\n`,
    );
    expect(await work(client)).toEqual({ status: "ran", processed: 0 });
    fs.appendFileSync(
      transcript,
      `${[
        { type: "user", message: { content: "yes" } },
        { type: "assistant", message: { content: "Moved backups to 03:00 UTC." } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n")}\n`,
    );
    expect(await work(client)).toEqual({ status: "ran", processed: 1 });
    expect(calls(client)).toHaveLength(5);
    expect((calls(client)[4].prev_turn as { assistant: string }).assistant).toContain("move backups to 03:00 UTC?");
  });

  it("a 403 refusal advances; a network error stops the worker and keeps the offset", async () => {
    fs.writeFileSync(transcript, routineLines(3));
    const refusal = Object.assign(new Error("refused"), { status: 403, code: "curator_shadow_not_allowed" });
    let n = 0;
    const failing = okClient(async () => {
      n += 1;
      if (n === 1) throw refusal;
      throw new Error("socket hang up");
    });
    expect(await work(failing)).toEqual({ status: "ran", processed: 1 });
    expect(failing.curatorTurn).toHaveBeenCalledTimes(2);
    expect(lockFilesIn(runtimeDir)).toEqual([]);

    const healthy = okClient();
    expect(await work(healthy)).toEqual({ status: "ran", processed: 2 });
    expect(calls(healthy).map((b) => b.idempotency_key)).toEqual(["mcp-curator:s-bg:2", "mcp-curator:s-bg:3"]);

    const receipts = readReceipts(runtimeDir);
    expect(receipts.map((r) => r.failure)).toEqual(["rejected", "network", null, null]);
    expect(receipts[0]).toMatchObject({ http_status: 403, error_code: "curator_shadow_not_allowed" });
    // The failed turn and its retry carry the same turn id.
    expect(receipts[1].turn_id).toBe(receipts[2].turn_id);
  });

  it("a live worker's lock keeps a second worker out, so turns are sent once", async () => {
    fs.writeFileSync(transcript, routineLines(3));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = okClient(async () => {
      await gate;
      return { accepted_ops: [], refused_ops: [] };
    });
    const first = work(client);
    await vi.waitFor(() => expect(client.curatorTurn).toHaveBeenCalledTimes(1));
    expect(await work(client)).toEqual({ status: "busy", processed: 0 });
    release();
    expect(await first).toEqual({ status: "ran", processed: 3 });
    expect(client.curatorTurn).toHaveBeenCalledTimes(3);
  });

  it("recovers a stale lock: a dead process, or one not refreshed for the stale period", async () => {
    fs.mkdirSync(runtimeDir, { recursive: true });
    const lockPath = path.join(runtimeDir, "probe.curator.lock");

    // A dead process's lock is taken over.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: dead, token: "old", startedAt: 1 }), { mode: 0o600 });
    expect(curatorLockHeld(lockPath)).toBe(false);
    const taken = acquireCuratorLock(lockPath);
    expect(taken).toBeDefined();
    expect(fs.statSync(lockPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid).toBe(process.pid);
    // A live, fresh lock is not.
    expect(curatorLockHeld(lockPath)).toBe(true);
    expect(acquireCuratorLock(lockPath)).toBeUndefined();
    // A live process that stopped refreshing its lock is taken over.
    const old = new Date(Date.now() - CURATOR_WORKER_LOCK_STALE_MS - 60_000);
    fs.utimesSync(lockPath, old, old);
    expect(curatorLockHeld(lockPath)).toBe(false);
    const again = acquireCuratorLock(lockPath);
    expect(again).toBeDefined();
    // The previous holder's release leaves the new lock in place.
    releaseCuratorLock(taken!);
    expect(fs.existsSync(lockPath)).toBe(true);
    releaseCuratorLock(again!);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.readdirSync(runtimeDir).filter((n) => n.includes(".stale"))).toEqual([]);

    // End to end: a worker whose session lock belongs to a dead process runs.
    fs.writeFileSync(transcript, routineLines(1));
    const client = okClient();
    await stop(client, { curatorDispatch: "sync" }, "s-seed"); // creates the session ledger
    fs.appendFileSync(transcript, routineLines(1, "next", 1));
    const sessionLock = sessionLockPath("s-seed");
    fs.writeFileSync(sessionLock, JSON.stringify({ pid: dead, token: "old", startedAt: 1 }), { mode: 0o600 });
    expect(await work(client, {}, "s-seed")).toEqual({ status: "ran", processed: 1 });
    expect(fs.existsSync(sessionLock)).toBe(false);
  });

  it("runs nothing when a gate is closed", async () => {
    fs.writeFileSync(transcript, routineLines(1));
    const client = okClient();
    expect(await work(client, { curatorMode: "off" })).toEqual({ status: "off", processed: 0 });
    expect(
      await work(client, { consent: { ...onConsent(dir), space_uid: null } }),
    ).toEqual({ status: "off", processed: 0 });
    process.env.MINDGRAPH_HOOK_CURATOR = "off";
    expect(await work(client)).toEqual({ status: "off", processed: 0 });
    expect(client.curatorTurn).not.toHaveBeenCalled();
  });
});
