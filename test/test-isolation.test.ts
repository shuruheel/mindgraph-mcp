// The suite's own isolation: the sandbox check, the network guard and the
// passwd-home guard. These are what stop a test from reaching the real
// ~/.mindgraph or a real server, so they are tested like product code.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import checkIsolation, { isolationProblems } from "./global-isolation.js";
import { changes, listing } from "./global-passwd-home-guard.js";
import { childEnv, NETWORK_GUARD_OPTION } from "./support/child-env.js";
import { assertNoNetworkAttempts, takeNetworkAttempts } from "./support/network-attempts.js";
import { tempDir } from "./fixtures/consent.js";

const cleanup: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const onGitHubActions = process.env.GITHUB_ACTIONS === "true" && Boolean(process.env.RUNNER_TEMP);

describe("the sandbox check", () => {
  it.skipIf(onGitHubActions)("finds this run isolated", () => {
    expect(isolationProblems()).toEqual([]);
  });

  it("refuses a run with a network interface, whatever CI or MINDGRAPH_TEST_SANDBOX say", () => {
    vi.stubEnv("GITHUB_ACTIONS", "");
    vi.stubEnv("CI", "1");
    vi.stubEnv("MINDGRAPH_TEST_SANDBOX", "1");
    vi.spyOn(os, "networkInterfaces").mockReturnValue({
      lo: [],
      eth0: [
        {
          address: "192.0.2.10",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "192.0.2.10/24",
        },
      ],
    });
    expect(() => checkIsolation()).toThrow(/npm run test:sandbox[\s\S]*eth0/);
  });

  it("refuses a run whose account home is not a tmpfs, or that can see a session bus", () => {
    vi.stubEnv("GITHUB_ACTIONS", "");
    const runtime = tempDir("mindgraph-runtime-");
    cleanup.push(runtime);
    fs.writeFileSync(path.join(runtime, "bus"), "");
    vi.stubEnv("XDG_RUNTIME_DIR", runtime);
    // The process's own /proc is never a tmpfs.
    vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: "/proc/self" });
    const problems = isolationProblems();
    expect(problems.some((p) => p.includes("/proc/self/.mindgraph") && p.includes("not a throwaway tmpfs"))).toBe(true);
    expect(problems.some((p) => p.includes("session bus"))).toBe(true);
  });
});

describe("the network guard", () => {
  it("fails a test that fetches from a host other than 127.0.0.1 or ::1", async () => {
    // 192.0.2.0/24 is reserved for documentation; nothing answers there.
    await expect(fetch("http://192.0.2.1/", { signal: AbortSignal.timeout(5_000) })).rejects.toThrow();
    expect(() => assertNoNetworkAttempts()).toThrow(/192\.0\.2\.1:80/);
    // assertNoNetworkAttempts consumed the attempt: this test passes.
    expect(takeNetworkAttempts()).toEqual([]);
  });

  it("refuses names and https too, but lets 127.0.0.1 and ::1 through", async () => {
    await expect(fetch("https://example.invalid/", { signal: AbortSignal.timeout(5_000) })).rejects.toThrow();
    const server = http.createServer((_, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as { port: number };
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("ok");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(takeNetworkAttempts().map((a) => `${a.host}:${a.port}`)).toEqual(["example.invalid:443"]);
  });

  it("forces the default MindGraph Cloud to the loopback fake", () => {
    expect(new URL(process.env.MINDGRAPH_BASE_URL!).hostname).toBe("127.0.0.1");
  });

  it("is loaded in children, and their attempts fail the test that started them", async () => {
    const env = childEnv({ PATH: process.env.PATH ?? "", MINDGRAPH_HOME: tempDir("mindgraph-child-") });
    cleanup.push(env.MINDGRAPH_HOME);
    expect(env.NODE_OPTIONS.startsWith(NETWORK_GUARD_OPTION)).toBe(true);
    expect(env.MINDGRAPH_REQUIRE_HOME).toBe("1");
    const script = "fetch('http://192.0.2.2:8080/').then(() => process.exit(0), (e) => { console.error(String(e.cause && e.cause.message)); process.exit(3); })";
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", script], { env });
      let stderr = "";
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stderr }));
    });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("network guard");
    expect(() => assertNoNetworkAttempts()).toThrow(/192\.0\.2\.2:8080 \(pid \d+\)/);
  });
});

describe("the passwd-home guard", () => {
  it("notices an added, changed or removed entry from names, sizes and times alone", () => {
    const dir = path.join(tempDir("mindgraph-guard-"), ".mindgraph");
    cleanup.push(path.dirname(dir));
    expect(listing(dir)).toEqual({});
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "secret.json"), "{}");
    // Contents are never read: an unreadable file is listed all the same.
    fs.chmodSync(path.join(dir, "secret.json"), 0o000);
    const before = listing(dir);
    expect(Object.keys(before).sort()).toEqual([".", "secret.json"]);
    expect(changes(before, listing(dir))).toEqual([]);
    fs.chmodSync(path.join(dir, "secret.json"), 0o600);
    fs.writeFileSync(path.join(dir, "secret.json"), '{"changed":true}');
    fs.mkdirSync(path.join(dir, "runtime"));
    expect(changes(before, listing(dir))).toEqual(expect.arrayContaining(["added runtime", "changed secret.json"]));
    expect(changes(listing(dir), {})).toContain("removed secret.json");
  });
});
