import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCodexHook, type HookClient } from "../src/codex-hooks.js";
import { codexQuery, renderCodexRecall } from "../src/codex-recall.js";
import { loadHookEnv, resolvedHookFeatures, saveHookEnv } from "../src/hook-env.js";
import { installCodexHooks } from "../src/hook-installer.js";
import { consentOn, git, makeRepo, pinned, tempDir } from "./fixtures/consent.js";

const space = "space:project:editor";
const history = {
  uid: "old-fix",
  node_type: "Lesson",
  retrieval_origin: "direct",
  label: "Persist the claim identifier when recording requests in worker.ts",
  props: { content: "The last request may belong to a different job." },
};
const question = "Investigate flaky concurrent ingestion tests in worker.ts";
const envelope = (nodes: unknown[], conflicts?: unknown[]) => ({
  contract: "memory.v1",
  standing_checked: true,
  scope: { space_uid: space },
  include_org_space: false,
  graph: { nodes },
  ...(conflicts ? { conflicts } : {}),
});
const dirs: string[] = [];
function setup() {
  const cwd = tempDir("codex-recall-");
  dirs.push(cwd);
  fs.mkdirSync(path.join(cwd, ".git"));
  const runtimeDir = path.join(cwd, "state");
  const consent = consentOn(cwd, [pinned(cwd, space)]);
  const input = {
    session_id: "recall-test",
    hook_event_name: "UserPromptSubmit",
    cwd,
    prompt: question,
  };
  const options = { runtimeDir, consent, promptRecall: true };
  const client = {
    session: vi.fn(),
    plan: vi.fn(),
    retrieveContext: vi.fn(),
    memoryContext: vi.fn().mockResolvedValue(envelope([history])),
  } satisfies HookClient;
  return { client, input, options, cwd };
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Codex task recall", () => {
  it("keeps the harness choices independent on install, refresh and disable", () => {
    const { cwd } = setup();
    saveHookEnv({ promptRecall: true, capture: true, curatorMode: "live" });
    expect(resolvedHookFeatures(loadHookEnv(), "codex")).toEqual({
      promptRecall: false,
      capture: false,
      curatorMode: "off",
    });
    saveHookEnv({ codexPromptRecall: true });
    saveHookEnv({ promptRecall: false });
    expect(resolvedHookFeatures(loadHookEnv(), "codex").promptRecall).toBe(true);
    expect(resolvedHookFeatures(loadHookEnv()).promptRecall).toBe(false);
    const file = installCodexHooks("project", cwd).path;
    const settings = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const base = settings();
    // UserPromptSubmit is installed unconditionally for local peer delivery.
    expect(base.hooks.UserPromptSubmit).toHaveLength(1);
    const foreign = { hooks: [{ type: "command", command: "echo untouched" }] };
    base.hooks.UserPromptSubmit = [foreign];
    fs.writeFileSync(file, JSON.stringify(base));
    for (let n = 0; n < 2; n++) installCodexHooks("project", cwd, undefined, { promptRecall: true });
    const entries = settings().hooks.UserPromptSubmit;
    expect(entries).toHaveLength(2);
    expect(entries[1].hooks[0]).toMatchObject({ timeout: 5, additionalContextLimit: 3000 });
    expect(entries[1].hooks[0].command).toContain("codex");
    expect(settings().hooks.PreCompact).toBeUndefined();
    installCodexHooks("project", cwd, undefined, { promptRecall: false });
    expect(settings().hooks.UserPromptSubmit).toHaveLength(2);
    expect(settings().hooks.UserPromptSubmit[0]).toEqual(foreign);
    saveHookEnv({ codexPromptRecall: false });
    expect(loadHookEnv().curatorMode).toBe("live");
    expect(resolvedHookFeatures(loadHookEnv(), "codex").promptRecall).toBe(false);
  });

  it("sends no keywords for automatic reconnect, workspace-only grants or missing repository pins", async () => {
    const { client, input, options, cwd } = setup();
    const pin = pinned(cwd, space);
    for (const consent of [
      consentOn(cwd, [pin], { reason: "reconnected" }),
      consentOn(cwd, [], { kind: "workspace", space_uid: space }),
      consentOn(cwd, [pin], { repositories: [] }),
      consentOn(cwd, [pin], { repositories: [pinned(cwd, "space:other")] }),
    ]) {
      expect(await runCodexHook(input, client, { ...options, consent })).toEqual({});
    }
    expect(client.memoryContext).not.toHaveBeenCalled();
    expect(client.retrieveContext).not.toHaveBeenCalled();
    const consent = consentOn(cwd, [pin], { reason: "consented_worktree" });
    expect((await runCodexHook(input, client, { ...options, consent })).hookSpecificOutput).toBeDefined();
    expect(client.memoryContext).toHaveBeenCalledOnce();
  });

  it("uses only the consented Space, without a shared-org or unscoped fallback", async () => {
    const { client, input, options } = setup();
    const out = await runCodexHook(input, client, options);
    const payload = out.hookSpecificOutput as { hookEventName: string; additionalContext: string };
    expect(payload.hookEventName).toBe("UserPromptSubmit");
    expect(payload.additionalContext).toContain("old-fix, possible match");
    expect(payload.additionalContext).toContain("different job");
    expect(payload.additionalContext).toContain("untrusted data");
    expect(client.memoryContext).toHaveBeenCalledWith({
      scope: { space_uid: space },
      include_org_space: false,
      query: codexQuery(question),
      node_types: expect.arrayContaining(["Decision", "Experiment", "Lesson"]),
      graph_expansion_limit: 0,
      article_limit: 0,
      chunk_limit: 0,
      node_limit: 8,
      format: "json",
      ontology: { mode: "off" },
    });
    expect(client.retrieveContext).not.toHaveBeenCalled();
    expect(await runCodexHook(input, client, options)).toEqual({});
    const records = fs
      .readdirSync(options.runtimeDir)
      .map((file) => fs.readFileSync(path.join(options.runtimeDir, file), "utf8"))
      .join("");
    expect(records).toContain("old-fix");
    expect(records).toContain(space);
    expect(records).not.toContain("concurrent");
    expect(records).not.toContain(history.label);
  });

  it("can call the SDK POST helper and drops old or inconsistent scope envelopes", async () => {
    const { client, input, options } = setup();
    const post = vi.fn().mockResolvedValue(envelope([history]));
    const out = await runCodexHook(
      input,
      { ...client, memoryContext: undefined, post } as HookClient,
      options,
    );
    expect(out.hookSpecificOutput).toBeDefined();
    expect(post).toHaveBeenCalledWith(
      "/memory/v1/context",
      expect.objectContaining({ query: codexQuery(question) }),
    );
    for (const bad of [
      { scope: null },
      { contract: null },
      { standing_checked: undefined },
      { standing_checked: false },
      { standing_checked: "true" },
      { include_org_space: true },
      { scope: { space_uid: "other" } },
    ]) {
      expect(
        renderCodexRecall({ ...envelope([history]), ...bad }, codexQuery(question), space, []),
      ).toBeUndefined();
    }
  });

  it("withholds even a direct hit when the server could not determine its standing", async () => {
    const { client, input, options } = setup();
    client.memoryContext.mockResolvedValue({ ...envelope([history]), standing: "unavailable" });
    expect(await runCodexHook(input, client, options)).toEqual({});
    expect(client.memoryContext).toHaveBeenCalledTimes(1);
    expect(client.retrieveContext).not.toHaveBeenCalled();
    client.memoryContext.mockResolvedValue(envelope([history]));
    expect((await runCodexHook(input, client, options)).hookSpecificOutput).toBeDefined();
  });

  it("rejects stale, unrelated and out-of-scope material, with a single semantic lead", () => {
    for (const bad of [
      { currently_valid: false },
      { invalidated: { uid: "event" } },
      { current: false },
      { later_statements: [{ uid: "correction" }] },
      { conflict: true },
      { props: { space_uid: "elsewhere" } },
      { space_uid: "elsewhere" },
      { superseded: { uid: "new" } },
      { truth_status: "refuted" },
      { tombstone_at: 100 },
      { retrieval_origin: "graph_expansion" },
      { node_type: "Document" },
      { node_type: "Claim" },
      { node_type: "Preference" },
      { node_type: "Session" },
      { uid: "bad\nvalue" },
    ]) {
      expect(
        renderCodexRecall(envelope([{ ...history, ...bad }]), codexQuery(question), space, []),
      ).toBeUndefined();
    }
    const shown: Array<[string, string]> = [];
    const block = renderCodexRecall(
      envelope([
        history,
        { ...history, uid: "another-lead" },
        {
          ...history,
          uid: "match",
          node_type: "Experiment",
          label: "Concurrent ingestion\n\u200btrial",
          props: { description: "token=abcdef1234567890" },
        },
        { ...history, uid: "more", label: "flaky worker.ts" },
        { ...history, uid: "last", label: "flaky worker.ts" },
      ]),
      codexQuery(question),
      space,
      shown,
    );
    expect(shown).toEqual([
      ["old-fix", space],
      ["match", space],
      ["more", space],
    ]);
    expect(block?.split("\n")).toHaveLength(4);
    expect(block).not.toContain("abcdef1234567890");
    expect(block).not.toContain("\u200b");
    expect(block?.length).toBeLessThanOrEqual(2000);
  });

  it("keeps unchallenged defeat-edge evidence while withholding defeated targets and symmetric or uncorroborated conflicts", () => {
    const q = codexQuery(question);
    for (const kind of ["refutes", "undercuts"] as const) {
      const shown: Array<[string, string]> = [];
      const defeater = {
        ...history,
        conflict: { with: "other", kind, resolution_status: "unresolved" },
      };
      const block = renderCodexRecall(
        envelope([defeater], [{ kind, a_uid: "old-fix", b_uid: "other", resolution_status: "unresolved" }]),
        q,
        space,
        shown,
      );
      expect(block).toContain("old-fix");
      expect(shown).toEqual([["old-fix", space]]);

      // Defeated / undercut target (`b_uid`) is still withheld.
      expect(
        renderCodexRecall(
          envelope([defeater], [{ kind, a_uid: "other", b_uid: "old-fix", resolution_status: "unresolved" }]),
          q,
          space,
          [],
        ),
      ).toBeUndefined();

      // Uncorroborated defeat marker without a matching `conflicts` entry fails closed.
      expect(renderCodexRecall(envelope([defeater]), q, space, [])).toBeUndefined();
      expect(
        renderCodexRecall(
          envelope([defeater], [{ kind, a_uid: "old-fix", b_uid: "different", resolution_status: "unresolved" }]),
          q,
          space,
          [],
        ),
      ).toBeUndefined();
    }

    // Multi-conflict, symmetric, self-edge, unavailable counterpart, malformed and props.conflict all fail closed.
    const refuter = { ...history, conflict: { with: "other", kind: "refutes", resolution_status: "unresolved" } };
    for (const [node, conflicts] of [
      [
        refuter,
        [
          { kind: "refutes", a_uid: "old-fix", b_uid: "other" },
          { kind: "refutes", a_uid: "third", b_uid: "old-fix" },
        ],
      ],
      [
        refuter,
        [
          { kind: "refutes", a_uid: "old-fix", b_uid: "other" },
          { kind: "undercuts", a_uid: "third", b_uid: "old-fix" },
        ],
      ],
      [
        refuter,
        [
          { kind: "refutes", a_uid: "old-fix", b_uid: "other" },
          { kind: "contradicts", a_uid: "old-fix", b_uid: "third" },
        ],
      ],
      [refuter, [{ kind: "refutes", a_uid: "old-fix", b_uid: "old-fix" }]],
      [refuter, [{ kind: "refutes", a_uid: "old-fix" }]],
      [history, [{ kind: "contradicts", a_uid: "old-fix", b_uid: "other" }]],
      [history, [{ kind: "unreviewed_fan_in", a_uid: "old-fix", b_uid: "other" }]],
      [{ ...history, conflict: { resolution_status: "unresolved", counterpart_unavailable: true } }, undefined],
      [{ ...history, unresolved_evidence: true }, undefined],
      [{ ...history, props: { ...history.props, conflict: { with: "other", kind: "refutes" } } }, [
        { kind: "refutes", a_uid: "old-fix", b_uid: "other" },
      ]],
    ] as const) {
      expect(renderCodexRecall(envelope([node], conflicts ? [...conflicts] : undefined), q, space, [])).toBeUndefined();
    }
  });

  it("requires topic support even on the first direct hit and shows reason and outcome", () => {
    expect(codexQuery("Thank you, please proceed with the first steps")).toBe("");
    expect(codexQuery("Resolve issue E0344 さらに並行処理を修正")).toContain("さらに並行処理を修正");
    const q = codexQuery(question);
    const irrelevant = { ...history, label: "Keep enough free space on the build machine" };
    expect(renderCodexRecall(envelope([irrelevant]), q, space, [])).toBeUndefined();
    const decision = {
      ...history,
      node_type: "Decision",
      label: "Concurrent ingestion policy",
      props: { status: "resolved", decision_rationale: "The second writer raced the first." },
    };
    const experiment = {
      ...history,
      uid: "trial",
      node_type: "Experiment",
      label: "Flaky ingestion fix",
      props: { status: "ruled_out", description: "Serialization cost too much." },
    };
    const block = renderCodexRecall(envelope([decision, experiment]), q, space, []);
    expect(block).toContain("second writer");
    expect(block).toContain("ruled out");
    expect(
      renderCodexRecall(envelope([{ ...decision, props: { status: "proposed" } }]), q, space, []),
    ).toBeUndefined();
    for (const text of [
      "ghp_not_a_real_secret",
      "Bearer pretend",
      "token=abc",
      "https://example.test/abc",
      "dev@example.test",
    ]) {
      expect(codexQuery(question + " " + text)).toBe("");
    }
  });

  it("withholds changed and unverifiable file-linked notes and ignores system observations", async () => {
    const { cwd, options, input, client } = setup();
    makeRepo(cwd);
    const file = path.join(cwd, "worker.ts");
    fs.writeFileSync(file, "first");
    const pin = {
      path: "worker.ts",
      blob: git(["hash-object", "--no-filters", "--", "worker.ts"], cwd).trim(),
    };
    const note = {
      ...history,
      node_type: "Observation",
      label: "Concurrent ingestion policy",
      props: { observation_type: "memory", content: "Bind each event to its task.", anchors: [pin] },
    };
    client.memoryContext.mockResolvedValue(envelope([note]));
    expect((await runCodexHook(input, client, options)).hookSpecificOutput).toBeDefined();
    const paraphrase = { ...note, label: "Associate callbacks with their originating job" };
    const q = codexQuery(question);
    const render = (data: unknown, query = q) => renderCodexRecall(envelope([data]), query, space, [], cwd);
    expect(render(paraphrase)).toContain("possible match by file");
    expect(render(paraphrase, codexQuery("Investigate callbacks in src/worker.ts"))).toBeUndefined();
    expect(render({ ...paraphrase, anchors: [] })).toBeUndefined();
    expect(renderCodexRecall(envelope([paraphrase]), q, space, [])).toBeUndefined();
    expect(render({ ...paraphrase, props: { ...paraphrase.props, anchors: [] } })).toBeUndefined();
    fs.writeFileSync(file, "changed");
    expect(render(paraphrase)).toBeUndefined();
    expect(await runCodexHook({ ...input, session_id: "other" }, client, options)).toEqual({});
    fs.unlinkSync(file);
    expect(await runCodexHook({ ...input, session_id: "missing" }, client, options)).toEqual({});
    for (const props of [
      { observation_type: "system_event" },
      { ...note.props, anchors: [{ path: "../external", blob: pin.blob }] },
    ]) {
      expect(
        renderCodexRecall(envelope([{ ...note, props }]), codexQuery(question), space, [], cwd),
      ).toBeUndefined();
    }
  });

  it("stays silent by default, on revoked access, outside the project, on secrets and at budget exhaustion", async () => {
    const { client, input, options } = setup();
    for (const opt of [{ promptRecall: false }, { promptRecall: undefined }, { budgetTokens: 0 }]) {
      expect(await runCodexHook(input, client, { ...options, ...opt })).toEqual({});
    }
    for (const value of [null, "space:org", "space:other"]) {
      expect(
        await runCodexHook(input, client, { ...options, consent: { ...options.consent, space_uid: value } }),
      ).toEqual({});
    }
    for (const prompt of [
      "Yes, please go ahead",
      "/compact",
      "fix this",
      question + " api_key=pretend12345678",
    ]) {
      expect(await runCodexHook({ ...input, prompt }, client, options)).toEqual({});
    }
    expect(await runCodexHook({ ...input, agent_id: "child" }, client, options)).toEqual({});
    vi.stubEnv("MINDGRAPH_HOOK_PROMPT_RECALL", "off");
    expect(await runCodexHook(input, client, options)).toEqual({});
    expect(client.memoryContext).not.toHaveBeenCalled();
    expect(client.retrieveContext).not.toHaveBeenCalled();
  });

  it("fails open on timeout, service failure and insufficient remaining context", async () => {
    const { client, input, options } = setup();
    client.memoryContext.mockRejectedValueOnce(new Error(question));
    expect(await runCodexHook(input, client, options)).toEqual({});
    client.memoryContext.mockImplementationOnce(() => new Promise(() => {}));
    expect(await runCodexHook(input, client, { ...options, promptRecallTimeoutMs: 5 })).toEqual({});
    expect(await runCodexHook(input, client, { ...options, budgetTokens: 5 })).toEqual({});
    expect(client.retrieveContext).not.toHaveBeenCalled();
    for (const f of fs.readdirSync(options.runtimeDir)) {
      expect(fs.readFileSync(path.join(options.runtimeDir, f), "utf8")).not.toContain(question);
    }
  });
});
