import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SyncCredentials } from "../src/skill-sync-api.js";
import { runSkills, statusLines, turnSyncOff, type SkillsIo } from "../src/skill-sync-cli.js";
import { startSkillSync } from "../src/skill-sync-start.js";
import { acquireLock, loadRecord, releaseLock, saveRecord, writeRootMarkers, type SyncPaths } from "../src/skill-sync.js";
import { parseArgs } from "../src/cli-args.js";
import { tempDir } from "./fixtures/consent.js";
import { childEnv } from "./support/child-env.js";
import { PersonalItemsFake, TOKEN_SHAPED_LINE } from "./support/personal-items-fake.js";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ACCOUNT = { baseUrl: "http://127.0.0.1:1", orgId: "org-test", accountId: "member-test" };
const SKILL = (name: string, body = "Steps.\n") => `---\nname: ${name}\ndescription: What ${name} does.\n---\n${body}`;

interface Bench {
  dir: string;
  paths: SyncPaths;
  onFile: string;
  out: string[];
  err: string[];
  opened: string[];
  asked: string[];
  /** For each read of the sign-in: whether it was allowed to refresh. */
  refreshes: boolean[];
  io: SkillsIo;
  write(root: "claude" | "agents", name: string, body?: string): string;
}

function bench(
  fake: PersonalItemsFake,
  id: string,
  opts: { env?: NodeJS.ProcessEnv; answers?: string[]; signedIn?: boolean; isTTY?: boolean; onSleep?: () => void } = {},
): Bench {
  const dir = tempDir(`mindgraph-skillscli-${id}-`);
  cleanup.push(dir);
  const paths: SyncPaths = {
    roots: [
      { id: "claude", dir: path.join(dir, "claude", "skills"), place: true },
      { id: "agents", dir: path.join(dir, "agents", "skills"), place: true },
      { id: "codex", dir: path.join(dir, "codex", "skills"), place: false },
    ],
    foreign: path.join(dir, "claude", "skills", "synced"),
    own: path.join(dir, "mg", "skills"),
    held: path.join(dir, "mg", "skills-held"),
    removed: path.join(dir, "mg", "skills-removed"),
    staging: path.join(dir, "mg", "skills-staging"),
    record: path.join(dir, "mg", "skill-sync.json"),
    lock: path.join(dir, "mg", "skill-sync.lock"),
    again: path.join(dir, "mg", "skill-sync.again"),
  };
  fs.mkdirSync(path.join(dir, "mg"), { recursive: true });
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const asked: string[] = [];
  const answers = [...(opts.answers ?? [])];
  const refreshes: boolean[] = [];
  let signedIn = opts.signedIn !== false;
  let clock = Date.parse("2026-12-05T12:00:00Z");
  const credentials: SyncCredentials = {
    token: "token-not-real",
    account: ACCOUNT,
    grantId: id,
    dashboardUrl: "http://127.0.0.1:2",
    source: "sync",
  };
  const io: SkillsIo = {
    env: { MINDGRAPH_SKILL_SYNC: "preview", ...(opts.env ?? {}) } as NodeJS.ProcessEnv,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ask: async (prompt) => {
      asked.push(prompt);
      return answers.shift() ?? "";
    },
    isTTY: opts.isTTY !== false,
    now: () => clock,
    paths,
    onFile: path.join(dir, "mg", "skill-sync.on"),
    credentials: async (refresh) => {
      refreshes.push(refresh);
      return signedIn ? credentials : undefined;
    },
    signIn: async () => {
      signedIn = true;
    },
    api: () => fake.device(id),
    openUrl: (url) => opened.push(url),
    sleep: async (ms) => {
      clock += ms;
      opts.onSleep?.();
    },
  };
  return {
    dir,
    paths,
    onFile: io.onFile as string,
    out,
    err,
    opened,
    asked,
    refreshes,
    io,
    write(root, name, body) {
      const folder = path.join(paths.roots.find((entry) => entry.id === root)!.dir, name);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "SKILL.md"), SKILL(name, body));
      return folder;
    },
  };
}

describe("skills on", () => {
  it("signs in, says what will be kept, waits for the dashboard, restores and prints the result", async () => {
    const fake = new PersonalItemsFake();
    // Another device already holds one skill.
    const other = bench(fake, "dev-other");
    fake.enrolled.add("dev-other");
    other.write("claude", "fmt");
    expect(await runSkills(["on", "--yes"], other.io)).toBe(0);

    let polls = 0;
    const here = bench(fake, "dev-here", {
      signedIn: false,
      answers: ["y"],
      onSleep: () => {
        polls += 1;
        // The member confirms the device in the dashboard after a moment.
        if (polls === 2) fake.enrolled.add("dev-here");
      },
    });
    here.write("claude", "land");
    here.write("agents", "ship");
    expect(await runSkills(["on"], here.io)).toBe(0);
    expect(here.err).toEqual([]);
    expect(here.asked).toEqual([
      "2 skill folders in 2 folders will be kept in your MindGraph account\nand synced to your other devices. Continue? [Y/n] ",
    ]);
    expect(here.opened).toEqual(["http://127.0.0.1:2/dashboard/skills?device=dev-here"]);
    expect(polls).toBe(2);
    expect(here.out).toEqual([
      "Signed in.",
      "Confirm this device in your browser to turn sync on. If it did not open, visit:",
      "http://127.0.0.1:2/dashboard/skills?device=dev-here",
      "Restored 1 skill.",
      "Claude Code now has 3 skills. Codex and other apps have 3.",
      "MindGraph keeps these in sync from now on. Turn off: mindgraph-mcp skills off",
    ]);
    expect(fs.existsSync(here.onFile)).toBe(true);
    expect([...fake.items.keys()].sort()).toEqual(["skill//fmt", "skill//land", "skill//ship"]);
    expect(loadRecord(here.paths.record).account).toEqual(ACCOUNT);
  });

  it("changes nothing when the answer is no", async () => {
    const fake = new PersonalItemsFake();
    fake.enrolled.add("dev-a");
    const a = bench(fake, "dev-a", { answers: ["n"] });
    a.write("claude", "land");
    expect(await runSkills(["on"], a.io)).toBe(0);
    expect(a.out).toEqual(["Signed in.", "Nothing was changed."]);
    expect(fs.existsSync(a.onFile)).toBe(false);
    expect(fs.existsSync(a.paths.record)).toBe(false);
    expect(fs.readdirSync(a.paths.roots[0].dir)).toEqual(["land"]);
    expect(fake.calls).toEqual([]);
  });

  it("is refused without the preview switch, in an evaluation, and without a terminal to ask in", async () => {
    const fake = new PersonalItemsFake();
    const off = bench(fake, "dev-a", { env: { MINDGRAPH_SKILL_SYNC: "" } });
    expect(await runSkills(["on"], off.io)).toBe(1);
    expect(off.err).toEqual(["Skill sync isn't available yet."]);
    const evaluation = bench(fake, "dev-b", { env: { MINDGRAPH_EVAL: "1" } });
    expect(await runSkills(["on"], evaluation.io)).toBe(1);
    expect(evaluation.err[0]).toContain("evaluation");
    const piped = bench(fake, "dev-c", { isTTY: false });
    piped.write("claude", "land");
    expect(await runSkills(["on"], piped.io)).toBe(1);
    expect(piped.err.join("\n")).toContain("pass --yes");
    expect(fake.calls).toEqual([]);
  });

  it("gives up politely when the device is never confirmed", async () => {
    const fake = new PersonalItemsFake();
    const a = bench(fake, "dev-a");
    expect(await runSkills(["on", "--yes"], a.io)).toBe(1);
    expect(a.err).toEqual([
      "Still waiting for you to confirm this device. Run mindgraph-mcp skills on again once you have.",
    ]);
    expect(fs.existsSync(a.onFile)).toBe(false);
    expect(fs.existsSync(path.join(a.paths.roots[0].dir, ".mindgraph-root"))).toBe(false);
  });

  it("refuses a second account on the device", async () => {
    const fake = new PersonalItemsFake();
    fake.enrolled.add("dev-a");
    const a = bench(fake, "dev-a");
    saveRecord(a.paths.record, {
      v: 1,
      account: { ...ACCOUNT, accountId: "someone-else" },
      items: {},
      pending: [],
      kept: [],
    });
    expect(await runSkills(["on", "--yes"], a.io)).toBe(1);
    expect(a.err[0]).toContain("another MindGraph account");
  });
});

describe("skills, skills off, skills sync", () => {
  async function on(fake: PersonalItemsFake, id: string): Promise<Bench> {
    fake.enrolled.add(id);
    const device = bench(fake, id);
    device.write("claude", "land");
    expect(await runSkills(["on", "--yes"], device.io)).toBe(0);
    device.out.length = 0;
    return device;
  }

  it("says so when nothing is syncing", async () => {
    const fake = new PersonalItemsFake();
    const a = bench(fake, "dev-a");
    expect(await runSkills([], a.io)).toBe(0);
    expect(a.out).toEqual(["Skills aren't syncing on this device. Turn on: mindgraph-mcp skills on"]);
  });

  it("prints the count, what cannot sync and what is waiting, without calling the server", async () => {
    const fake = new PersonalItemsFake();
    const a = await on(fake, "dev-a");
    const folder = a.write("claude", "deploy-helper");
    fs.mkdirSync(path.join(folder, "scripts"));
    fs.writeFileSync(path.join(folder, "scripts", "deploy.sh"), TOKEN_SHAPED_LINE);
    expect(await runSkills(["sync"], a.io)).toBe(0);
    a.out.length = 0;
    fake.calls.length = 0;
    expect(await runSkills(["status"], a.io)).toBe(0);
    expect(a.out).toEqual([
      "1 of 2 skills synced · checked just now",
      "Can't sync deploy-helper: scripts/deploy.sh looks like it contains a secret.",
    ]);
    expect(fake.calls).toEqual([]);
  });

  it("stops and resumes syncing on this device, leaving every folder in place", async () => {
    const fake = new PersonalItemsFake();
    const a = await on(fake, "dev-a");
    expect(await runSkills(["off"], a.io)).toBe(0);
    expect(fs.existsSync(a.onFile)).toBe(false);
    expect(fs.existsSync(path.join(a.paths.roots[0].dir, "land", "SKILL.md"))).toBe(true);
    fake.calls.length = 0;
    expect(await runSkills(["sync"], a.io)).toBe(1);
    expect(await runSkills(["sync", "--background"], a.io)).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(await runSkills(["on", "--yes"], a.io)).toBe(0);
    expect(fs.existsSync(a.onFile)).toBe(true);
    expect(loadRecord(a.paths.record).off).toBeUndefined();
  });

  it("keeps one skill off this device and brings it back", async () => {
    const fake = new PersonalItemsFake();
    const a = await on(fake, "dev-a");
    const home = path.join(a.paths.roots[0].dir, "land");
    expect(await runSkills(["off", "land"], a.io)).toBe(0);
    expect(a.out).toEqual(["land is off on this device."]);
    expect(fs.existsSync(home)).toBe(false);
    expect(fake.item("land").state).toBe("on");
    expect(await runSkills(["on", "land"], a.io)).toBe(0);
    expect(fs.existsSync(path.join(home, "SKILL.md"))).toBe(true);
    expect(await runSkills(["off", "nope"], a.io)).toBe(1);
    expect(a.err).toEqual(["No skill named nope in your MindGraph account."]);
  });

  it("in the background: one pass at a time, a note for the running one, and a wait after a failure", async () => {
    const fake = new PersonalItemsFake();
    const a = await on(fake, "dev-a");
    fake.calls.length = 0;
    // Another pass holds the lock: leave a note and go.
    expect(acquireLock(a.paths.lock)).toBe(true);
    expect(await runSkills(["sync", "--background"], a.io)).toBe(0);
    expect(fs.existsSync(a.paths.again)).toBe(true);
    expect(fake.calls).toEqual([]);
    releaseLock(a.paths.lock);
    // The next pass looks twice because of the note, then clears it.
    expect(await runSkills(["sync", "--background"], a.io)).toBe(0);
    expect(fs.existsSync(a.paths.again)).toBe(false);
    expect(fake.calls.filter((call) => call.action === "list")).toHaveLength(2);
    expect(a.out).toEqual([]);
    // After a failure the background waits; an explicit sync does not.
    fake.fault = () => {
      throw new Error("unreachable");
    };
    await runSkills(["sync", "--background"], a.io);
    fake.fault = undefined;
    fake.calls.length = 0;
    await runSkills(["sync", "--background"], a.io);
    expect(fake.calls).toEqual([]);
    expect(await runSkills(["sync"], a.io)).toBe(0);
    expect(fake.calls.length).toBeGreaterThan(0);
  });

  it("refreshes the sign-in only while it holds the pass lock", async () => {
    const fake = new PersonalItemsFake();
    const a = await on(fake, "dev-a");
    a.refreshes.length = 0;
    expect(await runSkills(["off", "land"], a.io)).toBe(0);
    expect(a.refreshes).toEqual([true]);
    expect(fs.existsSync(a.paths.lock)).toBe(false);
    // While another pass holds the lock, the sign-in is read as it is.
    a.refreshes.length = 0;
    expect(acquireLock(a.paths.lock)).toBe(true);
    expect(await runSkills(["on", "land"], a.io)).toBe(0);
    expect(a.refreshes).toEqual([false]);
    releaseLock(a.paths.lock);
    // A pass itself refreshes under the lock it already holds.
    a.refreshes.length = 0;
    expect(await runSkills(["sync"], a.io)).toBe(0);
    expect(a.refreshes).toEqual([true]);
  });

  it("turning everything off turns sync off too", async () => {
    const fake = new PersonalItemsFake();
    const a = await on(fake, "dev-a");
    expect(turnSyncOff({}, a.paths, a.onFile)).toBe(true);
    expect(turnSyncOff({}, a.paths, a.onFile)).toBe(false);
    expect(loadRecord(a.paths.record).off).toBe(true);
  });
});

describe("status sentences", () => {
  const base = { v: 1 as const, account: ACCOUNT, items: {}, pending: [], kept: [] };
  const at = "2026-12-05T12:00:00.000Z";
  const now = Date.parse(at) + 2 * 60_000;
  const last = { at, ok: true, synced: 37, total: 38, waiting: [], suggestions: [], blocked: [], notes: [] };

  it("covers each state", () => {
    expect(statusLines({ ...base, last }, true, now)).toEqual(["37 of 38 skills synced · checked 2 minutes ago"]);
    expect(statusLines({ ...base, last }, false, now)).toEqual([
      "Skills aren't syncing on this device. Turn on: mindgraph-mcp skills on",
    ]);
    expect(statusLines({ ...base }, true, now)).toEqual(["Skills are on for this device. Nothing has synced yet."]);
    expect(
      statusLines({ ...base, last: { ...last, ok: false, reason: "not_enrolled" } }, true, now, "https://x.test/dashboard/skills"),
    ).toEqual([
      "This device is signed in, but skill sync isn't turned on for it yet. Turn it on: https://x.test/dashboard/skills",
    ]);
    expect(
      statusLines(
        {
          ...base,
          last: {
            ...last,
            ok: false,
            reason: "MindGraph could not be reached (timeout)",
            retryAfter: new Date(now + 10 * 60_000).toISOString(),
            waiting: ["deploy-helper"],
            suggestions: ["release-checklist"],
            notes: ["Another copy of land differs: ~/.agents/skills/land"],
          },
        },
        true,
        now,
      ),
    ).toEqual([
      "37 of 38 skills synced · checked 2 minutes ago",
      "The last sync didn't finish: MindGraph could not be reached (timeout). Next try in 10 minutes.",
      "deploy-helper is waiting for you. Review: https://mindgraph.cloud/dashboard/skills",
      "Another copy of land differs: ~/.agents/skills/land",
      "1 suggested skill: release-checklist. Review: mindgraph.cloud/dashboard/skills",
    ]);
  });
});

describe("the starter", () => {
  function spy() {
    const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
    const spawn = ((command: string, args: string[], options: Record<string, unknown>) => {
      calls.push({ command, args, options });
      return { on: () => undefined, unref: () => undefined };
    }) as never;
    return { calls, spawn };
  }

  it("starts nothing unless sync is on, and nothing in an evaluation or when switched off", () => {
    const dir = tempDir("mindgraph-skillstart-");
    cleanup.push(dir);
    const runner = path.join(dir, "cli.js");
    fs.writeFileSync(runner, "");
    const { calls, spawn } = spy();
    const env = { ...process.env } as NodeJS.ProcessEnv;
    delete env.MINDGRAPH_EVAL;
    delete env.MINDGRAPH_SKILL_SYNC;
    // Not turned on: one look, no process.
    expect(startSkillSync({ env, runner, spawn })).toBe(false);
    const onFile = path.join(env.MINDGRAPH_HOME as string, "skill-sync.on");
    fs.writeFileSync(onFile, "");
    try {
      expect(startSkillSync({ env: { ...env, MINDGRAPH_EVAL: "1" }, runner, spawn })).toBe(false);
      expect(startSkillSync({ env: { ...env, MINDGRAPH_SKILL_SYNC: "off" }, runner, spawn })).toBe(false);
      expect(startSkillSync({ env, runner: path.join(dir, "missing.js"), spawn })).toBe(false);
      expect(calls).toEqual([]);
      expect(startSkillSync({ env, runner, spawn })).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0].command).toBe(process.execPath);
      expect(calls[0].args).toEqual([runner, "skills", "sync", "--background"]);
      expect(calls[0].options).toMatchObject({ detached: true, stdio: "ignore" });
    } finally {
      fs.rmSync(onFile, { force: true });
    }
  });

  it("never throws", () => {
    const boom = (() => {
      throw new Error("no processes left");
    }) as never;
    const dir = tempDir("mindgraph-skillstart-");
    cleanup.push(dir);
    const runner = path.join(dir, "cli.js");
    fs.writeFileSync(runner, "");
    const onFile = path.join(process.env.MINDGRAPH_HOME as string, "skill-sync.on");
    fs.writeFileSync(onFile, "");
    try {
      expect(startSkillSync({ runner, spawn: boom })).toBe(false);
    } finally {
      fs.rmSync(onFile, { force: true });
    }
  });
});

describe("through the real command line", () => {
  const CLI = path.join(__dirname, "..", "dist", "cli.js");

  function cli(args: string[], env: Record<string, string> = {}) {
    const home = tempDir("mindgraph-skillscli-home-");
    cleanup.push(home);
    return spawnSync(process.execPath, [CLI, ...args], {
      encoding: "utf8",
      env: childEnv({
        PATH: process.env.PATH ?? "",
        HOME: home,
        MINDGRAPH_HOME: process.env.MINDGRAPH_HOME as string,
        ...env,
      }),
    });
  }

  it("accepts the flags the starter and the docs use", () => {
    // The parser is shared by every command and refuses flags it does not
    // know, so each flag sync uses has to be on its list.
    expect(parseArgs(["node", "cli", "skills", "sync", "--background"]).positionals).toEqual(["sync"]);
    expect(parseArgs(["node", "cli", "skills", "on", "--yes"]).positionals).toEqual(["on"]);
    expect(() => parseArgs(["node", "cli", "skills", "sync", "--backgruond"])).toThrow(/Unknown option/);
  });

  it.runIf(fs.existsSync(CLI))("runs the background pass the starter starts: silent, exit 0, when sync is not on", () => {
    const result = cli(["skills", "sync", "--background"]);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("");
    expect(result.status).toBe(0);
  });

  it.runIf(fs.existsSync(CLI))("prints the status line and refuses to turn on outside the preview", () => {
    const status = cli(["skills"]);
    expect(status.stdout.trim()).toBe("Skills aren't syncing on this device. Turn on: mindgraph-mcp skills on");
    expect(status.status).toBe(0);
    const on = cli(["skills", "on", "--yes"]);
    expect(on.stderr.trim()).toBe("Skill sync isn't available yet.");
    expect(on.status).toBe(1);
  });
});

describe("root markers", () => {
  it("are written when sync is turned on, in the folders a skill is placed in", () => {
    const fake = new PersonalItemsFake();
    const a = bench(fake, "dev-a");
    writeRootMarkers(a.paths);
    for (const root of a.paths.roots) {
      expect(fs.existsSync(path.join(root.dir, ".mindgraph-root"))).toBe(root.place);
    }
    expect(fs.existsSync(path.join(a.paths.own, ".mindgraph-root"))).toBe(true);
  });
});
