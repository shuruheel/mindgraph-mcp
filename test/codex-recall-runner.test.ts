import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { loadHookEnv, mindgraphConfigDir } from "../src/hook-env.js";
import { cardBody } from "../src/consent-cli.js";
import { built, makeRepo, pinned, repoEntry, tempDir, writeStore } from "./fixtures/consent.js";
import { childEnv } from "./support/child-env.js";

const cli = path.join(__dirname, "..", "dist", "cli.js");
const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("installs an independent Codex opt-in, runs the pinned command and revokes even stale entries", async () => {
  if (!built(cli)) return;
  const root = tempDir("codex-submit-");
  cleanup.push(root);
  const cwd = makeRepo(path.join(root, "project"));
  const home = path.join(root, "codex");
  const space = "space:project:editor";
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url ?? "", body: JSON.parse(raw || "{}") });
    res.writeHead(200, {
      "content-type": "application/json",
      "x-mindgraph-contract": requests.length === 1 ? "memory.v1" : "unknown",
    });
    res.end(
      JSON.stringify({
        contract: "memory.v1",
        standing_checked: true,
        scope: { space_uid: space },
        include_org_space: false,
        graph: {
          nodes: [
            {
              uid: "trial-1",
              node_type: "Experiment",
              retrieval_origin: "direct",
              label: "Request queue serialization",
              props: { status: "ruled_out", description: "The single worker saturated the core." },
            },
          ],
        },
      }),
    );
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("missing loopback port");
    const baseUrl = "http://127.0.0.1:" + addr.port;
    const entry = { ...repoEntry(cwd), repositories: [pinned(cwd, space)] };
    writeStore(mindgraphConfigDir().dir, [entry], {
      apiKey: "mg_test_not_real",
      baseUrl,
      curatorMode: "live",
      capture: true,
      promptRecallOptIn: true,
    });
    const env = childEnv({
      ...process.env,
      CODEX_HOME: home,
      MINDGRAPH_BASE_URL: baseUrl,
      MINDGRAPH_RUNTIME_DIR: path.join(root, "runtime"),
      MINDGRAPH_API_KEY: "mg_test_not_real",
    });
    const install = async (...flags: string[]) => {
      const result = await promisify(execFile)(
        process.execPath,
        [cli, "install-hooks", "--harness", "codex", "--scope", "user", ...flags],
        { cwd, env },
      );
      const data = JSON.parse(fs.readFileSync(path.join(home, "hooks.json"), "utf8"));
      return { text: result.stdout, hook: data.hooks.UserPromptSubmit?.[0]?.hooks?.[0] };
    };
    // UserPromptSubmit is installed unconditionally for local peer delivery, while codexPromptRecall stays off.
    expect((await install()).hook).toBeDefined();
    const enabled = await install("--prompt-recall");
    expect(enabled.text).toContain("eight keywords");
    expect((await install()).hook).toEqual(enabled.hook);
    expect(loadHookEnv()).toMatchObject({
      codexPromptRecall: true,
      curatorMode: "live",
      capture: true,
      promptRecall: true,
    });
    expect(cardBody(loadHookEnv(), { what: "repository" }).join("\n")).toContain("Codex sessions");
    const submit = (id: string) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const windows = process.platform === "win32";
        const child = spawn(
          windows ? "cmd" : "/bin/sh",
          windows ? ["/d", "/s", "/c", enabled.hook.commandWindows] : ["-c", enabled.hook.command],
          { cwd, env },
        );
        let stdout = "",
          stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.once("error", reject);
        child.once("close", (code) => {
          if (code !== 0) return reject(new Error("runner exit " + code + " " + stderr));
          try {
            resolve(JSON.parse(stdout));
          } catch (err) {
            reject(err);
          }
        });
        child.stdin.end(
          JSON.stringify({
            hook_event_name: "UserPromptSubmit",
            cwd,
            session_id: id,
            turn_id: "t-1",
            prompt: "Please fix the request queue throughput issue",
          }),
        );
      });
    const first = await submit("thread-a");
    expect(first).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: expect.stringContaining("trial-1, ruled out"),
      },
    });
    expect(requests).toEqual([
      {
        path: "/memory/v1/context",
        body: expect.objectContaining({
          scope: { space_uid: space },
          include_org_space: false,
          query: "request queue throughput",
        }),
      },
    ]);
    // A plausible body without a verified contract must be ignored.
    expect(await submit("thread-with-incompatible-header")).toEqual({});
    expect(requests).toHaveLength(2);
    expect((await install("--no-prompt-recall")).hook).toBeDefined();
    expect(loadHookEnv()).toMatchObject({
      codexPromptRecall: false,
      curatorMode: "live",
      capture: true,
      promptRecall: true,
    });
    expect(await submit("thread-b")).toEqual({});
    expect(requests).toHaveLength(2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);
