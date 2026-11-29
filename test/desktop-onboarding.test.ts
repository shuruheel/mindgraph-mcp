import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadDesktopExclusions, recognizeCheckout } from "../src/checkout-recognition.js";
import { loadConsentStore } from "../src/consent.js";
import type { ConsentIo } from "../src/consent-cli.js";
import { runDesktop } from "../src/desktop.js";
import { git, makeRepo, tempDir } from "./fixtures/consent.js";

let tmp: string;
let io: ConsentIo;
let answers: string[];
let shown: string[];

beforeEach(() => {
  tmp = tempDir("mg-onboarding-");
  const store = path.join(tmp, "store");
  fs.mkdirSync(store, { mode: 0o700 });
  fs.writeFileSync(path.join(store, "hooks.json"), '{"baseUrl":"http://127.0.0.1:18900"}', { mode: 0o600 });
  answers = [];
  shown = [];
  io = {
    cwd: tmp, env: { MINDGRAPH_HOME: store, MINDGRAPH_EVAL: "1" },
    stdin: { isTTY: true }, stdout: { isTTY: true },
    out: line => shown.push(line), err: line => shown.push(line),
    ask: async () => answers.shift() ?? "",
  };
  vi.stubGlobal("fetch", async () => { throw new Error("Unexpected request"); });
});
afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const recognizing = () => loadConsentStore(io.env).store?.autoRecognize === true;

it("welcome connects, selects applications and turns recognition on without choosing a project", async () => {
  // 2 = Claude Code, then y to automatic recognition.
  answers = ["2", "y"];
  await runDesktop(["welcome"], io);
  const text = shown.join("\n");
  expect(text).toContain("Connected to 127.0.0.1:18900.");
  expect(text).toContain("its origin (host/owner/name, without credentials or local paths) is sent");
  expect(recognizing()).toBe(true);
  expect(loadConsentStore(io.env).store?.roots).toEqual([]);
  expect(text).not.toMatch(/Use which Space|Link a local checkout|Choose a project/);
  // An evaluation run may not write the person's real agent settings, and
  // welcome reports that per application instead of stopping.
  expect(text).toContain("claude setup needs attention:");
  expect(answers).toEqual([]);
});

it("welcome in dashboard-only mode changes no application and leaves recognition off", async () => {
  answers = ["5"];
  await runDesktop(["welcome"], io);
  expect(shown.join("\n")).toContain("Dashboard-only mode selected");
  expect(recognizing()).toBe(false);
});

it("declining recognition during welcome leaves it off", async () => {
  answers = ["2", "n"];
  await runDesktop(["welcome"], io);
  expect(recognizing()).toBe(false);
  expect(shown.join("\n")).toContain("link each repository with mindgraph-mcp on");
});

it("recognition turns on only for a person at a terminal, and off from anywhere", async () => {
  const agent = { ...io, env: { ...io.env, CLAUDECODE: "1" } };
  answers = ["y"];
  await expect(runDesktop(["recognition", "on"], agent)).rejects.toThrow("Open MindGraph from the Omarchy menu");
  const piped = { ...io, stdin: { isTTY: false }, stdout: { isTTY: false } };
  await expect(runDesktop(["recognition", "on"], piped)).rejects.toThrow();
  expect(recognizing()).toBe(false);

  await runDesktop(["recognition", "on"], io);
  expect(recognizing()).toBe(true);
  await runDesktop(["recognition"], piped);
  expect(shown.at(-1)).toBe("Automatic recognition is on. 0 repositories linked automatically.");
  await runDesktop(["recognition", "off"], agent);
  expect(recognizing()).toBe(false);
});

it("exclude and include manage folders and origins that recognition never looks up", async () => {
  const client = path.join(tmp, "client");
  const repo = makeRepo(path.join(client, "secret"));
  git(["-C", repo, "remote", "add", "origin", "git@github.com:acme/secret.git"]);
  const lookups: unknown[] = [];
  const seen = () => recognizeCheckout(repo, { env: io.env, resolveRemote: (input) => { lookups.push(input); return { status: "ambiguous", candidateCount: 2 }; } });

  await runDesktop(["exclude", "client"], io);
  expect(loadDesktopExclusions(io.env).excludedDirectories).toEqual([client]);
  expect(await seen()).toEqual({ kind: "excluded", reason: "directory_excluded" });

  await runDesktop(["include", "client"], io);
  await runDesktop(["exclude", "--remote", "https://github.com/acme/secret.git"], io);
  expect(loadDesktopExclusions(io.env)).toMatchObject({ excludedDirectories: [], excludedRemotes: ["github.com/acme/secret"] });
  expect(await seen()).toEqual({ kind: "excluded", reason: "remote_excluded" });
  expect(lookups).toEqual([]);

  await runDesktop(["include", "--remote", "github.com/acme/secret"], io);
  expect(loadDesktopExclusions(io.env).excludedRemotes).toEqual([]);
  expect((await seen()).kind).toBe("ambiguous_personal");
  await expect(runDesktop(["exclude", "missing"], io)).rejects.toThrow("No such directory");
});
