import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { packagedHookCommand, versionSkewNote } from "../src/hook-installer.js";
import { tempDir } from "./fixtures/consent.js";

// A packaged install's hooks run the package itself, so a stale pinned runner
// matters only while some hook entry still uses it, and the remedy is
// reconcile, never npx (which would fetch a different build).

let home: string;
let cli: string;
let bin: string;

function writeRunnerVersion(version: string): void {
  const dir = path.join(home, ".mindgraph", "bin");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "mindgraph-hook.cjs"), "");
  fs.writeFileSync(path.join(dir, "mindgraph-hook.cjs.version"), version);
}

function writeClaudeHook(command: string): void {
  const dir = path.join(home, ".claude");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "settings.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "x", hooks: [{ type: "command", command }] }] } }),
  );
}

beforeEach(() => {
  home = tempDir("mg-skew-");
  cli = path.join(home, "pkg", "cli.js");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "");
  bin = path.join(home, "pkg", "mindgraph-mcp");
  fs.symlinkSync(cli, bin);
  writeRunnerVersion("0.37.0");
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const opts = () => ({ cliFile: cli, env: { HOME: home }, packagedBin: bin });

it("is silent for a packaged install whose hooks already use the packaged command", () => {
  writeClaudeHook(packagedHookCommand("claude-code"));
  expect(versionSkewNote("0.37.2", home, opts())).toBeUndefined();
});

it("is silent for a packaged install with no MindGraph hooks", () => {
  expect(versionSkewNote("0.37.2", home, opts())).toBeUndefined();
});

it("points a packaged install with runner-form hooks at reconcile, not npx", () => {
  writeClaudeHook(`node "$HOME/.mindgraph/bin/mindgraph-hook.cjs" hook --harness claude-code --owner mindgraph`);
  const note = versionSkewNote("0.37.2", home, opts());
  expect(note).toContain("mindgraph-mcp desktop reconcile");
  expect(note).not.toContain("npx");
});

it("keeps the npx remedy for an npm or development install", () => {
  const note = versionSkewNote("0.37.2", home, { cliFile: path.join(home, "elsewhere", "cli.js"), env: { HOME: home }, packagedBin: bin });
  expect(note).toContain("npx -y mindgraph-mcp@latest install-hooks");
});
