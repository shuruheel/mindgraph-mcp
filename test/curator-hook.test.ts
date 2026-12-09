import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli-args.js";
import { cardBody } from "../src/consent-cli.js";
import { runClaudeHook, type HookClient } from "../src/claude-hooks.js";
import { loadHookEnv, resolvedHookFeatures, saveHookEnv } from "../src/hook-env.js";
import { installClaudeHooks } from "../src/hook-installer.js";
import {
  buildCuratorTurnRequests,
  clipCuratorText,
  CURATOR_CLIP_MARKER,
  CURATOR_MAX_TURN_CHARS,
  endsWithProposal,
  hasDurableIntentSignal,
  isAffirmativeCodingAck,
  isProposalAcceptance,
  isTrivialCodingAck,
  pairTranscriptTurns,
  shouldCurateTurn,
} from "../src/hook-memory.js";
import {
  appendCuratorReceipts,
  CURATOR_RECEIPT_MAX_BYTES,
  curatorReceiptPath,
  CURATOR_RECEIPT_ROTATED_FILE,
  type CuratorReceipt,
} from "../src/curator-receipts.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mg-curator-hook-"));
}

function writeTranscript(file: string, lines: Array<Record<string, unknown>>): void {
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
}

function mockClient(overrides: Partial<HookClient> = {}): HookClient {
  return {
    session: vi.fn(async () => ({ uid: "sess-1" })),
    plan: vi.fn(async () => ({})),
    curatorTurn: vi.fn(async () => ({
      turn_id: "turn-1",
      accepted_ops: [{ op: "remember", kind: "decision", text: "Use PostgreSQL" }],
      refused_ops: [],
    })),
    ...overrides,
  };
}

describe("Step S5 per-turn session curator hook", () => {
  let dir: string;
  let origEnv: string | undefined;

  beforeEach(() => {
    dir = tmpDir();
    origEnv = process.env.MINDGRAPH_HOOK_CURATOR;
    delete process.env.MINDGRAPH_HOOK_CURATOR;
  });

  afterEach(() => {
    if (origEnv === undefined) delete process.env.MINDGRAPH_HOOK_CURATOR;
    else process.env.MINDGRAPH_HOOK_CURATOR = origEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("parses --curator (shadow-first), --curator-live, and --no-curator flags", () => {
    expect(parseArgs(["node", "cli", "install-hooks"]).curatorMode).toBeUndefined();
    expect(parseArgs(["node", "cli", "install-hooks", "--curator"]).curatorMode).toBe("shadow");
    expect(parseArgs(["node", "cli", "install-hooks", "--curator-shadow"]).curatorMode).toBe("shadow");
    expect(parseArgs(["node", "cli", "install-hooks", "--curator-live"]).curatorMode).toBe("live");
    expect(parseArgs(["node", "cli", "install-hooks", "--no-curator"]).curatorMode).toBe("off");
  });

  it("persists curatorMode in hooks.json and reflects shadow vs live honestly on consent card", () => {
    expect(resolvedHookFeatures(loadHookEnv(dir)).curatorMode).toBe("off");

    saveHookEnv({ curatorMode: "shadow" }, dir);
    const shadowEnv = loadHookEnv(dir);
    expect(resolvedHookFeatures(shadowEnv).curatorMode).toBe("shadow");
    const shadowCard = cardBody(shadowEnv, { what: "repository" }).join("\n");
    expect(shadowCard).toContain("shadow mode");
    expect(shadowCard).toContain("dry_run=true");

    saveHookEnv({ curatorMode: "live" }, dir);
    const liveEnv = loadHookEnv(dir);
    expect(resolvedHookFeatures(liveEnv).curatorMode).toBe("live");
    const liveCard = cardBody(liveEnv, { what: "repository" }).join("\n");
    expect(liveCard).toContain("Session curator is on");
    expect(liveCard).toContain("/curator/turn");
  });

  it("skips trivial coding acks, always admits durable signals, and throttles dense coding sessions <= 60/100", () => {
    expect(isTrivialCodingAck("ok")).toBe(true);
    expect(isTrivialCodingAck("Yes, proceed")).toBe(true);
    expect(isTrivialCodingAck("We decided to switch from SQLite to RocksDB.")).toBe(false);
    expect(
      hasDurableIntentSignal({
        user: "Please forget the old API endpoint and always use v2 instead.",
        assistant: "Understood.",
      }),
    ).toBe(true);

    // Simulate a dense 100-turn coding session where every non-throttled turn emits 1.2 ops.
    // 10 turns carry explicit durable user intent; 20 are short acks; 70 are routine debugging steps.
    let turnsEvaluated = 0;
    let acceptedOps = 0;
    let durableAdmitted = 0;
    for (let i = 0; i < 100; i++) {
      const pair =
        i % 10 === 0
          ? { user: `We decided to pin architecture rule #${i} and never use legacy mode.`, assistant: "Recorded." }
          : i % 5 === 1
            ? { user: "looks good", assistant: "Continuing." }
            : { user: `Check compiler output in file_${i}.rs line ${i + 10}`, assistant: `Ran check ${i}.` };
      const verdict = shouldCurateTurn(pair, { turnsEvaluated, acceptedOps });
      turnsEvaluated += 1;
      if (verdict.send) {
        if (i % 10 === 0) durableAdmitted += 1;
        // Simulate Haiku emitting ~1.2 ops/turn on sent coding turns
        acceptedOps += i % 5 === 0 ? 2 : 1;
      }
    }
    expect(durableAdmitted).toBe(10); // 100% of durable/decision/update/retraction turns admitted
    expect((100 * acceptedOps) / turnsEvaluated).toBeLessThanOrEqual(60);
  });

  it("redacts secrets and pairs user/assistant text while skipping tool blocks", () => {
    const transcript = path.join(dir, "t.jsonl");
    writeTranscript(transcript, [
      {
        type: "user",
        message: { content: "We decided to rotate sk-ant-1234567890abcdefghijklmnop and switch to KMS." },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "t1", name: "Bash", input: { command: "echo secret" } },
            { type: "text", text: "Switched KMS config; Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghij.klmnopqrst removed." },
          ],
        },
      },
    ]);
    const prep = buildCuratorTurnRequests(transcript, "s-redact", 0, {
      spaceUid: "space-repo-1",
      dryRun: true,
      nowIso: "2026-11-24T06:00:00Z",
    });
    expect(prep.requests).toHaveLength(1);
    const body = prep.requests[0].body as {
      space_uid: string;
      dry_run: boolean;
      prompt_version: string;
      idempotency_key: string;
      turn: { user: string; assistant: string };
    };
    expect(body.space_uid).toBe("space-repo-1");
    expect(body.dry_run).toBe(true);
    expect(body.prompt_version).toBe("v3");
    expect(body.idempotency_key).toBe("mcp-curator:s-redact:1");
    expect(body.turn.user).not.toContain("sk-ant-");
    expect(body.turn.user).toContain("[REDACTED]");
    expect(body.turn.assistant).not.toContain("eyJhbGci");
    expect(body.turn.assistant).not.toContain("echo secret");
  });

  it("runs shadow-first on Stop only when consented and opted in, respects MINDGRAPH_HOOK_CURATOR=off, and fails open on timeout", async () => {
    const transcript = path.join(dir, "sess.jsonl");
    const runtimeDir = path.join(dir, "runtime");
    writeTranscript(transcript, [
      { type: "user", message: { content: "We decided to freeze prompt_version v2 for confirmation." } },
      { type: "assistant", message: { content: "Frozen v2 as requested." } },
    ]);

    const onConsent = {
      state: "on" as const,
      root: dir,
      space_uid: "space-consented-1",
      inRepository: true,
      storeAcknowledged: true,
    };

    // 1. Default off: zero curator calls.
    const cOff = mockClient();
    await runClaudeHook(
      { session_id: "s1", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      cOff,
      { runtimeDir, consent: onConsent },
    );
    expect(cOff.curatorTurn).not.toHaveBeenCalled();

    // 2. Env kill-switch MINDGRAPH_HOOK_CURATOR=off overrides stored mode.
    process.env.MINDGRAPH_HOOK_CURATOR = "off";
    const cKill = mockClient();
    await runClaudeHook(
      { session_id: "s1", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      cKill,
      { runtimeDir, consent: onConsent, curatorMode: "shadow" },
    );
    expect(cKill.curatorTurn).not.toHaveBeenCalled();
    delete process.env.MINDGRAPH_HOOK_CURATOR;

    // 3. Shadow mode sends dry_run=true scoped to consented space_uid and records ledger telemetry.
    const cShadow = mockClient();
    await runClaudeHook(
      { session_id: "s2", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      cShadow,
      { runtimeDir, consent: onConsent, curatorMode: "shadow" },
    );
    expect(cShadow.curatorTurn).toHaveBeenCalledTimes(1);
    const callArg = (cShadow.curatorTurn as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(callArg.dry_run).toBe(true);
    expect(callArg.space_uid).toBe("space-consented-1");

    // Re-firing Stop with no new transcript bytes does NOT resend the same turn.
    await runClaudeHook(
      { session_id: "s2", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      cShadow,
      { runtimeDir, consent: onConsent, curatorMode: "shadow" },
    );
    expect(cShadow.curatorTurn).toHaveBeenCalledTimes(1);

    // 4. Timeout fails open without throwing and preserves offset for retry.
    const cSlow = mockClient({
      curatorTurn: vi.fn(
        () => new Promise((resolve) => setTimeout(() => resolve({ accepted_ops: [] }), 500)),
      ),
    });
    const out = await runClaudeHook(
      { session_id: "s3", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      cSlow,
      { runtimeDir, consent: onConsent, curatorMode: "live", curatorTimeoutMs: 20 },
    );
    expect(out).toEqual({});
    expect(pairTranscriptTurns([{ role: "user", text: "hi" }])).toHaveLength(1);
  });

  it("fails closed when consented space_uid is null/empty so curator never writes to unscoped default space", async () => {
    const transcript = path.join(dir, "unscoped.jsonl");
    const runtimeDir = path.join(dir, "runtime");
    writeTranscript(transcript, [
      { type: "user", message: { content: "We decided to move auth to OAuth2." } },
      { type: "assistant", message: { content: "Noted." } },
    ]);

    const nullSpaceConsent = {
      state: "on" as const,
      root: dir,
      space_uid: null,
      inRepository: true,
      storeAcknowledged: true,
    };

    const client = mockClient();
    await runClaudeHook(
      { session_id: "s-null-space", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      client,
      { runtimeDir, consent: nullSpaceConsent, curatorMode: "live" },
    );
    expect(client.curatorTurn).not.toHaveBeenCalled();

    // Direct request builder also refuses empty spaceUid.
    expect(() =>
      buildCuratorTurnRequests(transcript, "s-empty-space", 0, {
        spaceUid: "   ",
        dryRun: true,
      }),
    ).toThrow(/non-empty spaceUid/);
  });

  it("registers PreCompact in Claude settings when curatorMode is shadow/live even with capture=false, and strips it when off", () => {
    const resShadow = installClaudeHooks("project", dir, {
      capture: false,
      curatorMode: "shadow",
    });
    const settingsShadow = JSON.parse(fs.readFileSync(resShadow.path, "utf8")) as {
      hooks: Record<string, unknown>;
    };
    expect(settingsShadow.hooks.PreCompact).toBeDefined();

    const resOff = installClaudeHooks("project", dir, {
      capture: false,
      curatorMode: "off",
    });
    const settingsOff = JSON.parse(fs.readFileSync(resOff.path, "utf8")) as {
      hooks: Record<string, unknown>;
    };
    expect(settingsOff.hooks.PreCompact).toBeUndefined();
    expect(resOff.removedEvents).toContain("PreCompact");
  });

  it("advances curatorOffset past tool-only lines without calling /curator/turn, commits partial-batch progress, and enforces total dispatch deadline", async () => {
    const transcript = path.join(dir, "partial.jsonl");
    const runtimeDir = path.join(dir, "runtime");
    const onConsent = {
      state: "on" as const,
      root: dir,
      space_uid: "space-partial-1",
      inRepository: true,
      storeAcknowledged: true,
    };

    // 1. Tool-only JSONL lines advance curatorOffset with zero curator calls.
    writeTranscript(transcript, [
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { path: "a.ts" } }] },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      },
    ]);
    const cToolOnly = mockClient();
    await runClaudeHook(
      { session_id: "s-tool", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      cToolOnly,
      { runtimeDir, consent: onConsent, curatorMode: "shadow" },
    );
    expect(cToolOnly.curatorTurn).not.toHaveBeenCalled();

    // Appending a real turn after the tool-only block processes only the new turn cleanly.
    fs.appendFileSync(
      transcript,
      `${JSON.stringify({ type: "user", message: { content: "We decided to enforce strict CSP headers." } })}\n` +
        `${JSON.stringify({ type: "assistant", message: { content: "Recorded strict CSP rule." } })}\n`,
      "utf8",
    );
    await runClaudeHook(
      { session_id: "s-tool", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      cToolOnly,
      { runtimeDir, consent: onConsent, curatorMode: "shadow" },
    );
    expect(cToolOnly.curatorTurn).toHaveBeenCalledTimes(1);

    // 2. Partial-batch failure: turn 1 succeeds, turn 2 fails -> offset commits past turn 1 so retry sends ONLY turn 2.
    const batchFile = path.join(dir, "batch.jsonl");
    writeTranscript(batchFile, [
      { type: "user", message: { content: "We decided to require TLS 1.3 for all services." } },
      { type: "assistant", message: { content: "Noted TLS 1.3 requirement." } },
      { type: "user", message: { content: "We decided to sunset v1 webhooks next quarter." } },
      { type: "assistant", message: { content: "Noted v1 webhook sunset." } },
    ]);
    let attempt = 0;
    const seenKeys: string[] = [];
    const cPartial = mockClient({
      curatorTurn: vi.fn(async (body: Record<string, unknown>) => {
        attempt += 1;
        seenKeys.push(String(body.idempotency_key));
        if (attempt === 2) throw new Error("transient network reset");
        return { turn_id: `t-${attempt}`, accepted_ops: [], refused_ops: [] };
      }),
    });
    await runClaudeHook(
      { session_id: "s-batch", cwd: dir, hook_event_name: "Stop", transcript_path: batchFile },
      cPartial,
      { runtimeDir, consent: onConsent, curatorMode: "shadow" },
    );
    expect(seenKeys).toEqual(["mcp-curator:s-batch:1", "mcp-curator:s-batch:2"]);

    // Retry must NOT re-send turn 1 (no shadow re-billing / no duplicate dispatch); only turn 2 fires.
    await runClaudeHook(
      { session_id: "s-batch", cwd: dir, hook_event_name: "Stop", transcript_path: batchFile },
      cPartial,
      { runtimeDir, consent: onConsent, curatorMode: "shadow" },
    );
    expect(seenKeys).toEqual([
      "mcp-curator:s-batch:1",
      "mcp-curator:s-batch:2",
      "mcp-curator:s-batch:2",
    ]);

    // 3. Total dispatch deadline stops remaining turns once cumulative budget is exhausted.
    const burstFile = path.join(dir, "burst.jsonl");
    writeTranscript(burstFile, [
      { type: "user", message: { content: "We decided to adopt Biome for linting." } },
      { type: "assistant", message: { content: "Recorded Biome." } },
      { type: "user", message: { content: "We decided to adopt Vitest for unit tests." } },
      { type: "assistant", message: { content: "Recorded Vitest." } },
    ]);
    const cDeadline = mockClient({
      curatorTurn: vi.fn(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ turn_id: "t-slow", accepted_ops: [], refused_ops: [] }), 60),
          ),
      ),
    });
    await runClaudeHook(
      { session_id: "s-deadline", cwd: dir, hook_event_name: "Stop", transcript_path: burstFile },
      cDeadline,
      { runtimeDir, consent: onConsent, curatorMode: "shadow", curatorTimeoutMs: 70 },
    );
    // Turn 1 consumes ~60ms of the 70ms total budget; turn 2 must NOT run past the shared deadline.
    expect(cDeadline.curatorTurn).toHaveBeenCalledTimes(1);
  });
});

describe("curator per-turn clip keeps head and tail", () => {
  const MARKER = "\n...[truncated]...\n";

  it("uses the agreed marker and 3,000-unit budget", () => {
    expect(CURATOR_CLIP_MARKER).toBe(MARKER);
    expect(CURATOR_MAX_TURN_CHARS).toBe(3_000);
  });

  it("leaves short text unchanged apart from trimming", () => {
    expect(clipCuratorText("  hello world \n")).toBe("hello world");
    const [pair] = pairTranscriptTurns([
      { role: "user", text: "short question" },
      { role: "assistant", text: "short answer" },
    ]);
    expect(pair).toEqual({ user: "short question", assistant: "short answer" });
  });

  it("leaves text of exactly 3,000 units unchanged", () => {
    const text = "a".repeat(3_000);
    expect(clipCuratorText(text)).toBe(text);
  });

  it("keeps the first and last 1,500 units joined by the marker above 3,000", () => {
    for (const len of [3_001, 3_002, 10_000]) {
      const text = Array.from({ length: len }, (_, i) => String.fromCharCode(97 + (i % 26))).join(
        "",
      );
      const clipped = clipCuratorText(text);
      expect(clipped).toBe(`${text.slice(0, 1_500)}${MARKER}${text.slice(len - 1_500)}`);
      expect(clipped.length).toBe(3_000 + MARKER.length);
    }
    const head = "H".repeat(2_000);
    const tail = "T".repeat(2_000);
    const [pair] = pairTranscriptTurns([
      { role: "user", text: "u" },
      { role: "assistant", text: `${head}${tail}` },
    ]);
    expect(pair?.assistant).toBe(`${"H".repeat(1_500)}${MARKER}${"T".repeat(1_500)}`);
  });

  it("never splits a surrogate pair at either cut", () => {
    const emoji = "\u{1F600}"; // two UTF-16 units
    // Head: the pair occupies units 1,499-1,500, so unit 1,499 is a high surrogate.
    const headText = `${"a".repeat(1_499)}${emoji}${"b".repeat(3_000)}`;
    const headClip = clipCuratorText(headText);
    expect(headClip.startsWith(`${"a".repeat(1_499)}${MARKER}`)).toBe(true);
    expect(headClip.endsWith("b".repeat(1_500))).toBe(true);
    expect(headClip.length).toBe(1_499 + MARKER.length + 1_500);

    // Tail: the pair occupies units len-1,501 and len-1,500, so the tail would
    // start on its low surrogate.
    const tailText = `${"a".repeat(3_000)}${emoji}${"b".repeat(1_499)}`;
    const tailClip = clipCuratorText(tailText);
    expect(tailClip).toBe(`${"a".repeat(1_500)}${MARKER}${"b".repeat(1_499)}`);

    // Both cuts land on pairs in one text.
    const bothText = `${"a".repeat(1_499)}${emoji}${"c".repeat(2_000)}${emoji}${"b".repeat(1_499)}`;
    const bothClip = clipCuratorText(bothText);
    expect(bothClip).toBe(`${"a".repeat(1_499)}${MARKER}${"b".repeat(1_499)}`);
    expect(bothClip).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("keeps both tags of a notification block longer than 3,000 units", () => {
    const block = `<task-notification>\n<task-id>abc</task-id>\n${"x".repeat(5_000)}\n<summary>Deferred: re-run the sweep</summary>\n</task-notification>`;
    const [pair] = pairTranscriptTurns([{ role: "user", text: block }]);
    expect(pair?.user.startsWith("<task-notification>")).toBe(true);
    expect(pair?.user.endsWith("</task-notification>")).toBe(true);
    expect(pair?.user).toContain("Deferred: re-run the sweep");
    expect(pair?.user).toContain(MARKER);
  });
});

describe("curator shadow mode: request shape, throttle and receipts", () => {
  let dir: string;
  let origEnv: string | undefined;
  const onConsent = (dirPath: string) => ({
    state: "on" as const,
    root: dirPath,
    space_uid: "space-shadow-1",
    inRepository: true,
    storeAcknowledged: true,
  });

  beforeEach(() => {
    dir = tmpDir();
    origEnv = process.env.MINDGRAPH_HOOK_CURATOR;
    delete process.env.MINDGRAPH_HOOK_CURATOR;
  });

  afterEach(() => {
    if (origEnv === undefined) delete process.env.MINDGRAPH_HOOK_CURATOR;
    else process.env.MINDGRAPH_HOOK_CURATOR = origEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function routineTranscript(file: string, turns: number, marker = "routine"): void {
    const lines: Array<Record<string, unknown>> = [];
    for (let i = 0; i < turns; i++) {
      lines.push({ type: "user", message: { content: `Check ${marker} output in file_${i}.rs line ${i + 10}` } });
      lines.push({ type: "assistant", message: { content: `Ran ${marker} check ${i}.` } });
    }
    writeTranscript(file, lines);
  }

  function readReceipts(runtimeDir: string): CuratorReceipt[] {
    return fs
      .readFileSync(curatorReceiptPath(runtimeDir), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CuratorReceipt);
  }

  it("shadow bodies carry shadow_only and dry_run and no prompt_version; live bodies are unchanged", () => {
    const transcript = path.join(dir, "t.jsonl");
    routineTranscript(transcript, 1);

    const shadow = buildCuratorTurnRequests(transcript, "s-shape", 0, {
      spaceUid: "space-1",
      dryRun: false,
      shadow: true,
      nowIso: "2026-12-07T06:00:00Z",
    });
    const shadowBody = shadow.requests[0].body;
    expect(shadowBody.shadow_only).toBe(true);
    expect(shadowBody.dry_run).toBe(true);
    expect("prompt_version" in shadowBody).toBe(false);

    const live = buildCuratorTurnRequests(transcript, "s-shape", 0, {
      spaceUid: "space-1",
      dryRun: false,
      nowIso: "2026-12-07T06:00:00Z",
    });
    const liveBody = live.requests[0].body;
    expect(liveBody.prompt_version).toBe("v3");
    expect(liveBody.dry_run).toBe(false);
    expect("shadow_only" in liveBody).toBe(false);
    expect(Object.keys(liveBody).sort()).toEqual(
      ["dry_run", "idempotency_key", "occurred_at", "prompt_version", "session_uid", "space_uid", "turn"].sort(),
    );
  });

  it("turns the write-rate throttle off in shadow and keeps it in live", () => {
    const routine = { user: "Check compiler output in file_3.rs line 13", assistant: "Ran check." };
    const dense = { turnsEvaluated: 20, acceptedOps: 20 };
    expect(shouldCurateTurn(routine, dense).reason).toBe("write_rate_throttle");
    expect(shouldCurateTurn(routine, dense, { throttle: false })).toEqual({ send: true, reason: "eligible" });
    // The acknowledgement skip stays in both modes for now.
    expect(shouldCurateTurn({ user: "ok", assistant: "" }, dense, { throttle: false }).reason).toBe("trivial_ack");

    const transcript = path.join(dir, "dense.jsonl");
    routineTranscript(transcript, 3);
    const opts = { spaceUid: "space-1", throttleState: dense, maxTurnsPerDispatch: 10 };
    const live = buildCuratorTurnRequests(transcript, "s-dense", 0, { ...opts, dryRun: false });
    expect(live.requests).toHaveLength(0);
    expect(live.decisions.map((d) => d.skipReason)).toEqual([
      "write_rate_throttle",
      "write_rate_throttle",
      "write_rate_throttle",
    ]);
    const shadow = buildCuratorTurnRequests(transcript, "s-dense", 0, { ...opts, dryRun: true, shadow: true });
    expect(shadow.requests).toHaveLength(3);
    expect(shadow.decisions.map((d) => d.skipReason)).toEqual([null, null, null]);
  });

  it("writes one 0600 receipt per evaluated shadow turn with no transcript text", async () => {
    const MARKER = "zq7MARKERxv9";
    const transcript = path.join(dir, "sess.jsonl");
    const runtimeDir = path.join(dir, "runtime");
    writeTranscript(transcript, [
      { type: "user", message: { content: `Look at ${MARKER} in the parser` } },
      { type: "assistant", message: { content: `Found ${MARKER} in parse.ts.` } },
      { type: "user", message: { content: "ok" } },
      { type: "assistant", message: { content: `Continuing with ${MARKER}.` } },
      { type: "user", message: { content: `We decided to rename ${MARKER} everywhere.` } },
      { type: "assistant", message: { content: `Renamed ${MARKER}.` } },
    ]);
    const client = mockClient({
      curatorTurn: vi.fn(async () => ({
        turn_id: "turn-1",
        dry_run: true,
        shadow_route: true,
        accepted_ops: [{ op: "remember", kind: "decision", text: `Rename ${MARKER}` }],
        refused_ops: [{ index: 1, reason: "duplicate", detail: `${MARKER} already stored` }],
      })),
    });
    await runClaudeHook(
      { session_id: "s-receipt", cwd: dir, hook_event_name: "PreCompact", transcript_path: transcript },
      client,
      { runtimeDir, consent: onConsent(dir), curatorMode: "shadow" },
    );
    expect(client.curatorTurn).toHaveBeenCalledTimes(2);
    for (const call of (client.curatorTurn as ReturnType<typeof vi.fn>).mock.calls) {
      expect(call[0].shadow_only).toBe(true);
      expect(call[0].dry_run).toBe(true);
      expect("prompt_version" in call[0]).toBe(false);
    }

    const file = curatorReceiptPath(runtimeDir);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain(MARKER);
    expect(raw).not.toContain("parser");
    expect(raw).not.toContain("Rename");
    expect(raw).not.toContain("already stored");
    const receipts = readReceipts(runtimeDir);
    expect(receipts).toHaveLength(3);
    expect(receipts.map((r) => r.skip_reason)).toEqual([null, "trivial_ack", null]);
    for (const r of receipts) {
      expect(r.turn_id).toMatch(/^[0-9a-f]{32}$/);
      expect(r.event).toBe("PreCompact");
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
    expect(new Set(receipts.map((r) => r.turn_id)).size).toBe(3);
    const sent = receipts[0];
    expect(sent).toMatchObject({
      http_status: 200,
      parsed_ok: true,
      accepted_ops: 1,
      refused_ops: 1,
      shadow_route: true,
      failure: null,
      error_code: null,
    });
    expect(typeof sent.latency_ms).toBe("number");
    expect(receipts[1]).toMatchObject({
      latency_ms: null,
      http_status: null,
      parsed_ok: null,
      accepted_ops: null,
      shadow_route: null,
      failure: null,
    });
  });

  it("supports opt-in live receipts and custom targetWriteRate for v4 100/100 curator", async () => {
    const transcript = path.join(dir, "live-v4.jsonl");
    const runtimeDir = path.join(dir, "runtime-v4");
    routineTranscript(transcript, 1);
    const client = mockClient();
    await runClaudeHook(
      { session_id: "s-live-v4", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      client,
      { runtimeDir, consent: onConsent(dir), curatorMode: "live", curatorReceipts: true, curatorTargetWriteRate: 1.1 },
    );
    expect(client.curatorTurn).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(curatorReceiptPath(runtimeDir))).toBe(true);
    const verdict = shouldCurateTurn(
      { user: "Explain how the indexing works in cozo.", assistant: "It uses HNSW." },
      { turnsEvaluated: 10, acceptedOps: 9 },
      { throttle: true, targetWriteRate: 1.1 },
    );
    expect(verdict.send).toBe(true);
  });

  it("writes no receipts in live mode", async () => {
    const transcript = path.join(dir, "live.jsonl");
    const runtimeDir = path.join(dir, "runtime");
    routineTranscript(transcript, 1);
    const client = mockClient();
    await runClaudeHook(
      { session_id: "s-live", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      client,
      { runtimeDir, consent: onConsent(dir), curatorMode: "live" },
    );
    expect(client.curatorTurn).toHaveBeenCalledTimes(1);
    expect((client.curatorTurn as ReturnType<typeof vi.fn>).mock.calls[0][0].prompt_version).toBe("v3");
    expect(fs.existsSync(curatorReceiptPath(runtimeDir))).toBe(false);
  });

  it("records a 403 shadow refusal as a normal outcome and does not resend the turn", async () => {
    const transcript = path.join(dir, "refused.jsonl");
    const runtimeDir = path.join(dir, "runtime");
    routineTranscript(transcript, 2);
    const refusal = Object.assign(new Error("shadow route not enabled for this organization"), {
      status: 403,
      code: "curator_shadow_not_allowed",
    });
    const client = mockClient({ curatorTurn: vi.fn(async () => Promise.reject(refusal)) });
    const run = () =>
      runClaudeHook(
        { session_id: "s-refused", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
        client,
        { runtimeDir, consent: onConsent(dir), curatorMode: "shadow" },
      );
    await run();
    expect(client.curatorTurn).toHaveBeenCalledTimes(2);
    await run();
    expect(client.curatorTurn).toHaveBeenCalledTimes(2);
    const receipts = readReceipts(runtimeDir);
    expect(receipts).toHaveLength(2);
    for (const r of receipts) {
      expect(r).toMatchObject({
        skip_reason: null,
        http_status: 403,
        parsed_ok: false,
        failure: "rejected",
        error_code: "curator_shadow_not_allowed",
        shadow_route: false,
      });
    }
    expect(fs.readFileSync(curatorReceiptPath(runtimeDir), "utf8")).not.toContain("organization");
  });

  it("records a timeout as a failure and keeps the turn for retry", async () => {
    const transcript = path.join(dir, "slow.jsonl");
    const runtimeDir = path.join(dir, "runtime");
    routineTranscript(transcript, 1);
    const client = mockClient({
      curatorTurn: vi.fn(
        () => new Promise((resolve) => setTimeout(() => resolve({ accepted_ops: [], refused_ops: [] }), 300)),
      ),
    });
    await runClaudeHook(
      { session_id: "s-slow", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      client,
      { runtimeDir, consent: onConsent(dir), curatorMode: "shadow", curatorTimeoutMs: 80 },
    );
    const receipts = readReceipts(runtimeDir);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ failure: "timeout", http_status: null, parsed_ok: false });
  });

  it("records dispatch-capped turns as skipped", async () => {
    const transcript = path.join(dir, "burst.jsonl");
    const runtimeDir = path.join(dir, "runtime");
    routineTranscript(transcript, 3);
    const client = mockClient({
      curatorTurn: vi.fn(async () => ({ accepted_ops: [], refused_ops: [], shadow_route: true })),
    });
    await runClaudeHook(
      { session_id: "s-cap", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      client,
      { runtimeDir, consent: onConsent(dir), curatorMode: "shadow" },
    );
    // Stop sends at most two turns; the oldest is recorded as dispatch_cap.
    expect(client.curatorTurn).toHaveBeenCalledTimes(2);
    expect(readReceipts(runtimeDir).map((r) => r.skip_reason)).toEqual(["dispatch_cap", null, null]);
  });

  it("rotates the receipt file before it passes the cap and keeps one previous generation", () => {
    expect(CURATOR_RECEIPT_MAX_BYTES).toBe(2 * 1024 * 1024);
    const runtimeDir = path.join(dir, "runtime");
    const receipt: CuratorReceipt = {
      v: 1,
      ts: "2026-12-07T06:00:00.000Z",
      event: "Stop",
      turn_id: "0".repeat(32),
      skip_reason: null,
      latency_ms: 12,
      http_status: 200,
      parsed_ok: true,
      accepted_ops: 1,
      refused_ops: 0,
      shadow_route: true,
      failure: null,
      error_code: null,
    };
    const lineBytes = Buffer.byteLength(`${JSON.stringify(receipt)}\n`);
    const maxBytes = lineBytes * 10 + 5;
    for (let i = 0; i < 35; i++) appendCuratorReceipts(runtimeDir, [receipt], { maxBytes });
    const current = curatorReceiptPath(runtimeDir);
    const rotated = path.join(runtimeDir, CURATOR_RECEIPT_ROTATED_FILE);
    expect(fs.statSync(current).size).toBeLessThanOrEqual(maxBytes);
    expect(fs.statSync(rotated).size).toBeLessThanOrEqual(maxBytes);
    expect(fs.statSync(current).mode & 0o777).toBe(0o600);
    expect(fs.statSync(rotated).mode & 0o777).toBe(0o600);
    // 35 lines at 10 per file: two rotations kept only the newest generation.
    expect(fs.readFileSync(current, "utf8").split("\n").filter(Boolean)).toHaveLength(5);
    expect(fs.readFileSync(rotated, "utf8").split("\n").filter(Boolean)).toHaveLength(10);
    expect(fs.readdirSync(runtimeDir).sort()).toEqual(
      [CURATOR_RECEIPT_ROTATED_FILE, path.basename(current)].sort(),
    );
  });

  it("admits affirmative 'yes' turns only after a same-transcript proposal and rejects flow words or opening 'yes' (S3c)", async () => {
    expect(isAffirmativeCodingAck("yes")).toBe(true);
    expect(isAffirmativeCodingAck("Yes, please!")).toBe(true);
    expect(isAffirmativeCodingAck("sounds good, thanks")).toBe(true);
    expect(isAffirmativeCodingAck("lgtm")).toBe(true);
    expect(isAffirmativeCodingAck("continue")).toBe(false);
    expect(isAffirmativeCodingAck("ok, continue")).toBe(false);
    expect(isAffirmativeCodingAck("next")).toBe(false);
    expect(isAffirmativeCodingAck("done")).toBe(false);
    expect(isAffirmativeCodingAck("thanks")).toBe(false);
    expect(isAffirmativeCodingAck("no, thanks")).toBe(false);

    expect(endsWithProposal("Should I leave the migration for tomorrow's session?")).toBe(true);
    expect(endsWithProposal("I recommend switching the worker queue to SQS.")).toBe(true);
    expect(endsWithProposal("Build succeeded and all 142 tests passed.")).toBe(false);
    expect(isProposalAcceptance("yes", undefined)).toBe(false);

    // 1. A transcript opening with "yes" has no previous turn and is skipped.
    const openingTranscript = path.join(dir, "opening-yes.jsonl");
    writeTranscript(openingTranscript, [
      { type: "user", message: { content: "yes" } },
      { type: "assistant", message: { content: "Starting." } },
    ]);
    const openingPrep = buildCuratorTurnRequests(openingTranscript, "s-open-yes", 0, {
      spaceUid: "space-1",
      dryRun: true,
      shadow: true,
    });
    expect(openingPrep.requests).toHaveLength(0);
    expect(openingPrep.decisions.map((d) => d.skipReason)).toEqual(["trivial_ack"]);

    // 2. Inside one transcript: proposal -> "yes" is admitted (with prev_turn attached);
    //    proposal -> "continue" is skipped; status -> "ok" is skipped;
    //    across incremental Stop dispatches, ledger.curatorLastTurn carries the proposal!
    const transcript = path.join(dir, "proposal-flow.jsonl");
    const runtimeDir = path.join(dir, "runtime-s3c");
    writeTranscript(transcript, [
      { type: "user", message: { content: "Check the Redis migration options." } },
      { type: "assistant", message: { content: "Option A is in-place; shall we defer the Redis cutover to Friday?" } },
    ]);
    const client = mockClient({
      curatorTurn: vi.fn(async () => ({ accepted_ops: [], refused_ops: [], shadow_route: true })),
    });
    await runClaudeHook(
      { session_id: "s-accept", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      client,
      { runtimeDir, consent: onConsent(dir), curatorMode: "shadow", curatorDispatch: "sync" },
    );
    expect(client.curatorTurn).toHaveBeenCalledTimes(1);

    // Append "yes" acceptance, then another proposal + "continue" flow word, then status + "ok".
    fs.appendFileSync(
      transcript,
      `${[
        { type: "user", message: { content: "Yes, please." } },
        { type: "assistant", message: { content: "Deferred to Friday. Should I also update the runbook?" } },
        { type: "user", message: { content: "continue" } },
        { type: "assistant", message: { content: "Updated the runbook and ran lint." } },
        { type: "user", message: { content: "ok" } },
        { type: "assistant", message: { content: "All set." } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n")}\n`,
      "utf8",
    );
    await runClaudeHook(
      { session_id: "s-accept", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
      client,
      { runtimeDir, consent: onConsent(dir), curatorMode: "shadow", curatorDispatch: "sync" },
    );
    // Only "Yes, please." was sent on the second dispatch; "continue" and "ok" were skipped.
    expect(client.curatorTurn).toHaveBeenCalledTimes(2);
    const secondCall = (client.curatorTurn as ReturnType<typeof vi.fn>).mock.calls[1][0];
    expect(secondCall.turn.user).toBe("Yes, please.");
    expect(secondCall.prev_turn.assistant).toContain("shall we defer the Redis cutover to Friday?");
    expect(readReceipts(runtimeDir).map((r) => r.skip_reason)).toEqual([null, null, "trivial_ack", "trivial_ack"]);
  });

  it("completes a two-turn Stop batch over real HTTP within 2.5s including shadow timeout and rejects on mid-session allowlist removal (S3f)", async () => {
    const http = await import("node:http");
    let allowlisted = true;
    let hostedCalls = 0;
    const seenBodies: Array<Record<string, unknown>> = [];

    const server = http.createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/curator/turn") {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      seenBodies.push(body);

      if (!allowlisted) {
        // S3b / S3f: allowlist removal mid-session rejects shadow_only before any provider call.
        if (body.shadow_only === true) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: "shadow_only requires a dry run from an organization enabled for the curator shadow seat",
              code: "curator_shadow_not_allowed",
            }),
          );
          return;
        }
        hostedCalls += 1;
      }

      // First turn hits a 600ms server-side shadow seat timeout (returns 200 content-free failure);
      // second turn returns an S2-shaped parsed reply. Both together must finish well inside 2.5s.
      if (seenBodies.length === 1) {
        await new Promise((r) => setTimeout(r, 600));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            turn_id: "dry_run",
            space_uid: body.space_uid,
            idempotent_replay: false,
            dry_run: true,
            shown_count: 0,
            accepted_ops: [],
            refused_ops: [],
            shadow_route: true,
            shadow_failure: "timeout",
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          turn_id: "dry_run",
          space_uid: body.space_uid,
          idempotent_replay: false,
          dry_run: true,
          shown_count: 2,
          accepted_ops: [{ op: "remember", kind: "decision", text: "Use L40S BF16 with MTP:1." }],
          refused_ops: [],
          shadow_route: true,
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    const endpoint = `http://127.0.0.1:${addr.port}/curator/turn`;

    const httpClient = mockClient({
      curatorTurn: async (body) => {
        const resp = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const parsed = (await resp.json()) as Record<string, unknown>;
        if (!resp.ok) {
          throw Object.assign(new Error(String(parsed.error || `HTTP ${resp.status}`)), {
            status: resp.status,
            code: parsed.code,
            body: parsed,
          });
        }
        return parsed;
      },
    });

    try {
      const transcript = path.join(dir, "route-s3f.jsonl");
      const runtimeDir = path.join(dir, "runtime-s3f");
      writeTranscript(transcript, [
        { type: "user", message: { content: "Benchmark vLLM on L40S BF16 with MTP:1." } },
        { type: "assistant", message: { content: "Single-stream p95 is 2.0s at 94 tok/s. Adopt L40S BF16 MTP:1?" } },
        { type: "user", message: { content: "Yes, approved." } },
        { type: "assistant", message: { content: "Adopted L40S BF16 with MTP:1." } },
      ]);

      const t0 = Date.now();
      await runClaudeHook(
        { session_id: "s-route", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
        httpClient,
        { runtimeDir, consent: onConsent(dir), curatorMode: "shadow", curatorDispatch: "sync" },
      );
      const elapsedMs = Date.now() - t0;
      expect(elapsedMs).toBeLessThan(2_500);
      expect(seenBodies).toHaveLength(2);
      expect(seenBodies[0]).toMatchObject({ dry_run: true, shadow_only: true });
      expect(seenBodies[0]).not.toHaveProperty("prompt_version");
      expect(seenBodies[1]).toMatchObject({ dry_run: true, shadow_only: true });
      expect(hostedCalls).toBe(0);

      // Remove org from allowlist mid-session: next turn is rejected (403) with zero hosted calls
      // and is not retried on subsequent Stop events.
      allowlisted = false;
      fs.appendFileSync(
        transcript,
        `${[
          { type: "user", message: { content: "Pin max_tokens to 512 on the shadow seat." } },
          { type: "assistant", message: { content: "Pinned max_tokens to 512." } },
        ]
          .map((l) => JSON.stringify(l))
          .join("\n")}\n`,
        "utf8",
      );
      await runClaudeHook(
        { session_id: "s-route", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
        httpClient,
        { runtimeDir, consent: onConsent(dir), curatorMode: "shadow", curatorDispatch: "sync" },
      );
      await runClaudeHook(
        { session_id: "s-route", cwd: dir, hook_event_name: "Stop", transcript_path: transcript },
        httpClient,
        { runtimeDir, consent: onConsent(dir), curatorMode: "shadow", curatorDispatch: "sync" },
      );
      expect(seenBodies).toHaveLength(3);
      expect(hostedCalls).toBe(0);
      const receipts = readReceipts(runtimeDir);
      expect(receipts).toHaveLength(3);
      expect(receipts[0]).toMatchObject({
        http_status: 200,
        shadow_route: true,
        parsed_ok: false,
        accepted_ops: 0,
        failure: "timeout",
        error_code: "timeout",
      });
      expect(receipts[1]).toMatchObject({ http_status: 200, shadow_route: true, parsed_ok: true, accepted_ops: 1, failure: null });
      expect(receipts[2]).toMatchObject({
        http_status: 403,
        failure: "rejected",
        error_code: "curator_shadow_not_allowed",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
