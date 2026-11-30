// The installed package, as the `package` CI job leaves it after `pacman -U`:
// `initialize` and `tools/list` through /usr/bin/mindgraph-mcp against the
// cloud-rules fake, and the stable packaged hook command. Skipped unless
// MINDGRAPH_PACKAGED_SMOKE=1 (only that job installs the package).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { PACKAGED_HOOK_BIN, packagedHookCommand } from "../src/hook-installer.js";
import { tempDir } from "./fixtures/consent.js";
import { childEnv } from "./support/child-env.js";
import { CloudRulesFake } from "./support/cloud-rules-fake.js";

const enabled = process.env.MINDGRAPH_PACKAGED_SMOKE === "1";
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function scratchHome(): { home: string; store: string } {
  const dir = tempDir("mindgraph-packaged-");
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const store = path.join(dir, "store");
  fs.mkdirSync(home);
  fs.mkdirSync(store, { mode: 0o700 });
  return { home, store };
}

describe.runIf(enabled)("the installed package", () => {
  it("answers initialize and tools/list through /usr/bin/mindgraph-mcp", async () => {
    const fake = await CloudRulesFake.start({ mode: "apikey" });
    cleanup.push(() => fake.close());
    const { home, store } = scratchHome();
    const transport = new StdioClientTransport({
      command: PACKAGED_HOOK_BIN,
      args: ["serve"],
      env: childEnv({
        PATH: process.env.PATH ?? "",
        HOME: home,
        MINDGRAPH_HOME: store,
        MINDGRAPH_API_KEY: fake.apiKey,
        MINDGRAPH_BASE_URL: fake.baseUrl,
        MINDGRAPH_GOVERNANCE: "off",
      }),
      stderr: "ignore",
    });
    const mcp = new Client({ name: "packaged-smoke", version: "0" });
    cleanup.push(() => mcp.close());
    await mcp.connect(transport);
    const { tools } = await mcp.listTools();
    expect(tools.length).toBeGreaterThan(0);
  }, 60_000);

  it("runs the stable hook command, which fails open with no network call", () => {
    const { home, store } = scratchHome();
    const result = spawnSync("sh", ["-c", packagedHookCommand("claude-code")], {
      input: JSON.stringify({ hook_event_name: "Stop", session_id: "packaged-smoke", cwd: home }),
      env: childEnv({ PATH: process.env.PATH ?? "", HOME: home, MINDGRAPH_HOME: store }),
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(() => JSON.parse(result.stdout.trim() || "{}")).not.toThrow();
  });
});
