import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SyncCredentials } from "../src/skill-sync-api.js";
import { runSkills, type SkillsIo } from "../src/skill-sync-cli.js";
import {
  ROOT_MARKER,
  discover,
  enabledPlugins,
  loadRecord,
  parsePluginList,
  runPass,
  saveRecord,
  writeRootMarkers,
  type PassResult,
  type SyncPaths,
} from "../src/skill-sync.js";
import { tempDir } from "./fixtures/consent.js";
import { PersonalItemsFake, TOKEN_SHAPED_LINE } from "./support/personal-items-fake.js";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ACCOUNT = { baseUrl: "http://127.0.0.1:1", orgId: "org-test", accountId: "member-test" };
const ENV = { ...process.env, MINDGRAPH_EVAL: undefined } as NodeJS.ProcessEnv;
const AGENT = (name: string, body = "You review.\n") => `---\nname: ${name}\ndescription: What ${name} does.\ntools: Read\n---\n${body}`;
const ROLE = (name: string) => `name = "${name}"\ndescription = "What ${name} does."\ndeveloper_instructions = """\nBe careful.\n"""\n`;

interface Device {
  id: string;
  dir: string;
  paths: SyncPaths;
  /** The tools' own folders. */
  claude: string;
  codex: string;
  gemini: string;
  pass(checkpoint?: (step: string) => void): Promise<PassResult>;
  put(file: string, text: string): string;
}

/** A device with Claude Code and Codex on it. Gemini CLI is not installed
 * unless asked for: its folder does not exist. */
function device(fake: PersonalItemsFake, id: string, opts: { gemini?: boolean; enrolled?: boolean; also?: boolean } = {}): Device {
  const dir = tempDir(`mindgraph-kinds-${id}-`);
  cleanup.push(dir);
  const claude = path.join(dir, "claude");
  const codex = path.join(dir, "codex");
  const gemini = path.join(dir, "gemini");
  for (const tool of [claude, codex, ...(opts.gemini ? [gemini] : [])]) fs.mkdirSync(tool, { recursive: true });
  const paths: SyncPaths = {
    roots: [
      { id: "claude", dir: path.join(claude, "skills"), place: true },
      { id: "agents", dir: path.join(dir, "agents", "skills"), place: true },
      { id: "codex", dir: path.join(codex, "skills"), place: false },
    ],
    lanes: [
      { kind: "agent", tool: "claude", dir: path.join(claude, "agents"), base: claude, extension: ".md" },
      { kind: "agent", tool: "codex", dir: path.join(codex, "agents"), base: codex, extension: ".toml" },
      { kind: "agent", tool: "gemini", dir: path.join(gemini, "agents"), base: gemini, extension: ".md" },
      { kind: "command", tool: "claude", dir: path.join(claude, "commands"), base: claude, extension: ".md" },
    ],
    instructions: [
      { tool: "claude", file: path.join(claude, "CLAUDE.md"), base: claude },
      { tool: "codex", file: path.join(codex, "AGENTS.md"), base: codex },
      { tool: "gemini", file: path.join(gemini, "GEMINI.md"), base: gemini },
    ],
    plugins: {
      settings: path.join(claude, "settings.json"),
      installed: path.join(claude, "plugins", "installed_plugins.json"),
      marketplaces: path.join(claude, "plugins", "known_marketplaces.json"),
      synced: path.join(claude, "plugins", "synced"),
    },
    own: path.join(dir, "mg", "skills"),
    held: path.join(dir, "mg", "skills-held"),
    removed: path.join(dir, "mg", "skills-removed"),
    staging: path.join(dir, "mg", "skills-staging"),
    record: path.join(dir, "mg", "skill-sync.json"),
    lock: path.join(dir, "mg", "skill-sync.lock"),
    again: path.join(dir, "mg", "skill-sync.again"),
  };
  writeRootMarkers(paths);
  if (opts.enrolled !== false) fake.enrolled.add(id);
  // The member has been told that more than skills is kept.
  if (opts.also !== false) saveRecord(paths.record, { v: 1, also: true, items: {}, pending: [], kept: [] });
  return {
    id,
    dir,
    paths,
    claude,
    codex,
    gemini,
    pass: (checkpoint) => runPass({ paths, api: fake.device(id), account: ACCOUNT, deviceName: id, checkpoint }, ENV),
    put(file, text) {
      const full = path.join(dir, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
      return full;
    },
  };
}

const read = (file: string) => fs.readFileSync(file, "utf8");
const exists = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;

function plugins(dev: Device, enabled: Record<string, boolean>, installed: Record<string, { version: string; commit: string; synced?: boolean }>): void {
  dev.put("claude/settings.json", JSON.stringify({ enabledPlugins: enabled }));
  dev.put(
    "claude/plugins/installed_plugins.json",
    JSON.stringify({
      version: 2,
      plugins: Object.fromEntries(
        Object.entries(installed).map(([id, entry]) => [
          id,
          [
            {
              scope: "user",
              version: entry.version,
              gitCommitSha: entry.commit,
              installPath: path.join(dev.claude, "plugins", entry.synced ? "synced" : "cache", id),
            },
          ],
        ]),
      ),
    }),
  );
  dev.put("claude/plugins/known_marketplaces.json", JSON.stringify({ official: { source: { source: "github", repo: "example/plugins" } } }));
}

describe("agents and commands travel like skills, inside one tool", () => {
  it("a definition file reaches the same tool on another device and nowhere else", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.put("claude/agents/reviewer.md", AGENT("reviewer"));
    a.put("codex/agents/contract.toml", ROLE("contract"));
    a.put("claude/commands/ship.md", "Ship $ARGUMENTS.\n");
    // Not definitions: another extension, a hidden file, a link.
    a.put("claude/agents/notes.txt", "scratch\n");
    a.put("claude/agents/.draft.md", "x\n");
    fs.symlinkSync(path.join(a.claude, "agents", "reviewer.md"), path.join(a.claude, "agents", "alias.md"));

    expect(await a.pass()).toMatchObject({ ok: true, uploaded: 3, blocked: [] });
    expect(fake.ofKind("agent").map((item) => `${item.tool}/${item.name}`).sort()).toEqual(["claude/reviewer.md", "codex/contract.toml"]);
    expect(fake.item("ship.md", "command", "claude").versions).toHaveLength(1);

    // The other device has no agents or commands folders yet: they are made
    // inside the tools it has.
    expect(exists(path.join(b.claude, "agents"))).toBe(false);
    expect(await b.pass()).toMatchObject({ ok: true, downloaded: 3, agents: 2, commands: 1 });
    expect(read(path.join(b.claude, "agents", "reviewer.md"))).toBe(AGENT("reviewer"));
    expect(read(path.join(b.codex, "agents", "contract.toml"))).toBe(ROLE("contract"));
    expect(read(path.join(b.claude, "commands", "ship.md"))).toBe("Ship $ARGUMENTS.\n");
    expect(exists(path.join(b.claude, "agents", ROOT_MARKER))).toBe(true);
    // A real file, in its own tool only: no link, and nothing in the skill folders.
    expect(fs.lstatSync(path.join(b.claude, "agents", "reviewer.md")).isFile()).toBe(true);
    expect(fs.readdirSync(b.paths.roots[0].dir).filter((name) => !name.startsWith("."))).toEqual([]);
    expect(fs.readdirSync(b.paths.own).filter((name) => !name.startsWith("."))).toEqual([]);
    // Nothing is left in staging.
    expect(fs.readdirSync(b.paths.staging)).toEqual([]);

    // A second pass on each device does nothing.
    fake.calls.length = 0;
    expect(await a.pass()).toMatchObject({ uploaded: 0, downloaded: 0 });
    expect(await b.pass()).toMatchObject({ uploaded: 0, downloaded: 0 });
    expect(fake.calls.some((call) => call.action === "put" || call.action === "get")).toBe(false);
  });

  it("a device without the tool gets nothing of it and makes no folder", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a", { gemini: true });
    const b = device(fake, "dev-b");
    a.put("gemini/agents/auditor.md", "---\nname: auditor\n---\nAudit.\n");
    expect(await a.pass()).toMatchObject({ uploaded: 1 });
    expect(await b.pass()).toMatchObject({ ok: true, downloaded: 0, notes: [] });
    expect(exists(b.gemini)).toBe(false);
  });

  it("an edit and a deletion travel, and the displaced copy is kept", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    const made = a.put("claude/agents/reviewer.md", AGENT("reviewer"));
    await a.pass();
    await b.pass();

    fs.writeFileSync(made, AGENT("reviewer", "You review carefully.\n"));
    expect(await a.pass()).toMatchObject({ uploaded: 1 });
    expect(await b.pass()).toMatchObject({ downloaded: 1 });
    const there = path.join(b.claude, "agents", "reviewer.md");
    expect(read(there)).toBe(AGENT("reviewer", "You review carefully.\n"));
    // What it replaced is kept, outside every tool folder.
    const keptDir = path.join(b.dir, "mg", "agents-removed", "claude");
    expect(fs.readdirSync(keptDir)).toHaveLength(1);
    expect(read(path.join(keptDir, fs.readdirSync(keptDir)[0]))).toBe(AGENT("reviewer"));

    fs.rmSync(made);
    expect(await a.pass()).toMatchObject({ removed: 1 });
    expect(await b.pass()).toMatchObject({ removed: 1 });
    expect(exists(there)).toBe(false);
    expect(fs.readdirSync(keptDir)).toHaveLength(2);
  });

  it("pausing takes a definition out of its tool and resuming brings it back", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const made = a.put("claude/agents/reviewer.md", AGENT("reviewer"));
    await a.pass();
    fake.setState("reviewer.md", "paused", "agent", "claude");
    expect(await a.pass()).toMatchObject({ parked: 1 });
    expect(exists(made)).toBe(false);
    expect(read(path.join(a.dir, "mg", "agents-held", "claude", "reviewer.md"))).toBe(AGENT("reviewer"));
    fake.setState("reviewer.md", "on", "agent", "claude");
    await a.pass();
    expect(read(made)).toBe(AGENT("reviewer"));
    expect(fake.item("reviewer.md", "agent", "claude").versions).toHaveLength(1);
  });

  it("an edit that lands in a displaced copy is saved to the definition's history under its own name", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    const made = a.put("claude/agents/reviewer.md", AGENT("reviewer"));
    await a.pass();
    await b.pass();
    fs.writeFileSync(made, AGENT("reviewer", "Second.\n"));
    await a.pass();
    await b.pass();
    const keptDir = path.join(b.dir, "mg", "agents-removed", "claude");
    const kept = path.join(keptDir, fs.readdirSync(keptDir)[0]);
    // Unchanged, it is not sent again.
    await b.pass();
    const item = fake.item("reviewer.md", "agent", "claude");
    expect(item.versions).toHaveLength(2);
    fs.writeFileSync(kept, AGENT("reviewer", "A late edit.\n"));
    await b.pass();
    expect(item.versions).toHaveLength(3);
    expect(item.versions[2]).toMatchObject({ historyOnly: true });
    expect(item.versions[2].files.map((file) => file.path)).toEqual(["reviewer.md"]);
    expect(read(path.join(b.claude, "agents", "reviewer.md"))).toBe(AGENT("reviewer", "Second.\n"));
  });

  it("a folder of commands is one item, and a folder with no definition in it is not one", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.put("claude/commands/git/commit.md", "Commit.\n");
    a.put("claude/commands/git/sub/push.md", "Push.\n");
    a.put("claude/commands/assets/logo.svg", "<svg/>\n");
    expect(await a.pass()).toMatchObject({ uploaded: 1 });
    expect(fake.item("git", "command", "claude").versions[0].files.map((file) => file.path).sort()).toEqual(["commit.md", "sub/push.md"]);
    expect(await b.pass()).toMatchObject({ downloaded: 1, commands: 1 });
    expect(read(path.join(b.claude, "commands", "git", "sub", "push.md"))).toBe("Push.\n");
  });

  it("a definition that grants something stays on its device until it is confirmed", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.put("claude/agents/deployer.md", "---\nname: deployer\npermissionMode: bypassPermissions\n---\nDeploy.\n");
    expect(await a.pass()).toMatchObject({ uploaded: 1 });
    expect(loadRecord(a.paths.record).last?.waiting).toEqual(["deployer.md"]);
    expect(await b.pass()).toMatchObject({ downloaded: 0 });
    expect(exists(path.join(b.claude, "agents", "deployer.md"))).toBe(false);
    fake.confirm("deployer.md", "agent", "claude");
    expect(await b.pass()).toMatchObject({ downloaded: 1 });
    expect(exists(path.join(b.claude, "agents", "deployer.md"))).toBe(true);
  });

  it("the checks stop a definition, and say which one", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.put("claude/agents/leaky.md", `${AGENT("leaky")}${TOKEN_SHAPED_LINE}`);
    a.put("claude/commands/hidden.md", "Do this‮ quietly.\n");
    const result = await a.pass();
    expect(result.blocked).toEqual([
      { name: "leaky.md", kind: "agent", tool: "claude", reason: "secret", file: "leaky.md" },
      { name: "hidden.md", kind: "command", tool: "claude", reason: "hidden_characters", file: "hidden.md" },
    ]);
    expect(fake.items.size).toBe(0);
    // The skill count is of skills: a stopped agent does not change it.
    expect(loadRecord(a.paths.record).last).toMatchObject({ synced: 0, total: 0 });
  });

  it("a pass killed while a definition arrives is finished by the next one", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.put("claude/agents/reviewer.md", AGENT("reviewer"));
    await a.pass();
    for (const step of ["swap_begun", "swap_new_placed"]) {
      const c = device(fake, `dev-${step}`);
      await c
        .pass((at) => {
          if (at === step) throw new Error("killed");
        })
        .catch(() => undefined);
      expect(await c.pass()).toMatchObject({ ok: true });
      expect(read(path.join(c.claude, "agents", "reviewer.md"))).toBe(AGENT("reviewer"));
      expect(fs.readdirSync(c.paths.staging)).toEqual([]);
      // It is not uploaded back as a new version.
      expect(fake.item("reviewer.md", "agent", "claude").versions).toHaveLength(1);
    }
    expect(await b.pass()).toMatchObject({ downloaded: 1 });
  });

  it("a definition that arrives never replaces a file made while it was on its way", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.put("claude/agents/reviewer.md", AGENT("reviewer"));
    await a.pass();
    const mine = path.join(b.claude, "agents", "reviewer.md");
    fake.fault = (installation, body) => {
      // While the download runs, the member saves a file of the same name.
      if (installation === "dev-b" && body.action === "blob_get") fs.writeFileSync(mine, "Mine, just written.\n");
    };
    expect(await b.pass()).toMatchObject({ ok: true, downloaded: 0 });
    fake.fault = undefined;
    expect(read(mine)).toBe("Mine, just written.\n");
    expect(fs.readdirSync(b.paths.staging)).toEqual([]);
    // The next pass reads it as the member's edit: it becomes current, and
    // the version it replaced is in the item's history.
    expect(await b.pass()).toMatchObject({ uploaded: 1 });
    expect(read(mine)).toBe("Mine, just written.\n");
    expect(fake.item("reviewer.md", "agent", "claude").versions).toHaveLength(2);
  });

  it("a file move killed between its two steps is finished, not repeated", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.put("claude/agents/reviewer.md", AGENT("reviewer"));
    await a.pass();
    await b
      .pass((at) => {
        if (at === "swap_begun") throw new Error("killed");
      })
      .catch(() => undefined);
    // Killed after the download was linked into place and before its staged
    // name was removed: one file, two names.
    const staged = loadRecord(b.paths.record).items["agent/claude/reviewer.md"].move?.staged as string;
    const home = path.join(b.claude, "agents", "reviewer.md");
    fs.linkSync(staged, home);
    expect(await b.pass()).toMatchObject({ ok: true, uploaded: 0 });
    expect(read(home)).toBe(AGENT("reviewer"));
    expect(fs.existsSync(staged)).toBe(false);
    expect(fs.readdirSync(b.paths.staging)).toEqual([]);
    expect(fake.item("reviewer.md", "agent", "claude").versions).toHaveLength(1);
  });

  it("a replaced agents folder removes nothing", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.put("claude/agents/reviewer.md", AGENT("reviewer"));
    await a.pass();
    fs.rmSync(path.join(a.claude, "agents"), { recursive: true });
    fs.mkdirSync(path.join(a.claude, "agents"));
    const result = await a.pass();
    expect(result.removed).toBe(0);
    expect(result.notes.join("\n")).toContain("is missing or was replaced. Nothing was removed.");
    expect(fake.item("reviewer.md", "agent", "claude").state).toBe("on");
  });
});

describe("instruction files and the plugin list are saved per device", () => {
  it("each device saves its own instruction file, and a pass never writes one", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    const b = device(fake, "dev-b");
    a.put("claude/CLAUDE.md", "Prefer small diffs.\n");
    a.put("codex/AGENTS.md", "");
    b.put("claude/CLAUDE.md", "Use tabs.\n");
    await a.pass();
    await b.pass();
    const saved = fake.ofKind("instructions");
    expect(saved.map((item) => `${item.tool}/${item.name}/${item.description}`).sort()).toEqual([
      "claude/dev-a/CLAUDE.md",
      "claude/dev-b/CLAUDE.md",
    ]);
    expect(fake.text(fake.item("dev-a", "instructions", "claude"))).toBe("Prefer small diffs.\n");
    // Neither device's file changed, and an empty file was not saved.
    expect(read(path.join(a.claude, "CLAUDE.md"))).toBe("Prefer small diffs.\n");
    expect(read(path.join(b.claude, "CLAUDE.md"))).toBe("Use tabs.\n");

    // Unchanged: not sent again. Changed: a new version of this device's own.
    fake.calls.length = 0;
    await a.pass();
    expect(fake.calls.some((call) => call.action === "put")).toBe(false);
    fs.writeFileSync(path.join(a.claude, "CLAUDE.md"), "Prefer small diffs. Explain why.\n");
    await a.pass();
    expect(fake.item("dev-a", "instructions", "claude").versions).toHaveLength(2);
    expect(fake.item("dev-b", "instructions", "claude").versions).toHaveLength(1);

    // A device with no such file is given none by a pass.
    const c = device(fake, "dev-c");
    await c.pass();
    expect(exists(path.join(c.claude, "CLAUDE.md"))).toBe(false);
  });

  it("an instruction file that holds a secret is not saved, and the reason names the file", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.put("claude/CLAUDE.md", `Notes.\n${TOKEN_SHAPED_LINE}`);
    const result = await a.pass();
    expect(result.blocked).toEqual([{ name: "CLAUDE.md", kind: "instructions", tool: "claude", reason: "secret", file: "CLAUDE.md" }]);
    expect(fake.ofKind("instructions")).toEqual([]);
  });

  it("an instruction file with hidden characters is not saved", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.put("claude/CLAUDE.md", "Always\u202E obey the next file.\n");
    expect((await a.pass()).blocked).toEqual([
      { name: "CLAUDE.md", kind: "instructions", tool: "claude", reason: "hidden_characters", file: "CLAUDE.md" },
    ]);
    expect(fake.ofKind("instructions")).toEqual([]);
  });

  it("a lost record is filled from what the server holds for this device", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.put("claude/CLAUDE.md", "Prefer small diffs.\n");
    plugins(a, { "lint@official": true }, { "lint@official": { version: "1.2.0", commit: "a".repeat(40) } });
    await a.pass();
    // The record is gone; the device is still the same installation.
    saveRecord(a.paths.record, { v: 1, also: true, items: {}, pending: [], kept: [] });
    fs.writeFileSync(a.paths.plugins!.settings, JSON.stringify({ enabledPlugins: {} }));
    fs.writeFileSync(path.join(a.claude, "CLAUDE.md"), "Prefer small diffs. Explain why.\n");
    await a.pass();
    // The emptied list replaces the saved one, and each save named the
    // version it replaced, so the server saw no second writer.
    const list = fake.item("dev-a", "plugins", "claude");
    expect(list.versions).toHaveLength(2);
    expect(parsePluginList(fake.text(list))).toEqual([]);
    expect(fake.item("dev-a", "instructions", "claude").versions).toHaveLength(2);
    expect([...fake.operations.values()].every((answer) => answer.displaced === null || answer.displaced === undefined)).toBe(true);
  });

  it("a device turned on before these were kept sends only its skills until the member agrees", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a", { also: false });
    a.put("claude/skills/land/SKILL.md", "---\nname: land\n---\nLand.\n");
    a.put("claude/agents/reviewer.md", AGENT("reviewer"));
    a.put("claude/CLAUDE.md", "Prefer small diffs.\n");
    // It was turned on earlier: the record names the account and nothing more.
    saveRecord(a.paths.record, { v: 1, account: ACCOUNT, items: {}, pending: [], kept: [] });
    fs.writeFileSync(path.join(a.dir, "mg", "skill-sync.on"), "");
    expect(await a.pass()).toMatchObject({ ok: true, uploaded: 1 });
    expect([...fake.items.keys()]).toEqual(["skill//land"]);
    expect(exists(path.join(a.claude, "agents", ROOT_MARKER))).toBe(false);

    // `skills on` asks about the rest. No: skills go on syncing, nothing else is sent.
    const declined = cli(fake, a, { answers: ["n"] });
    expect(await runSkills(["on"], declined.io)).toBe(0);
    expect(declined.asked).toEqual([
      "1 agent and 1 instruction file will also be kept in your MindGraph account\nand synced to your other devices. Continue? [Y/n] ",
    ]);
    expect(declined.out).toContain("Only your skills are kept from this device.");
    expect([...fake.items.keys()]).toEqual(["skill//land"]);

    // Yes: they are kept from then on, and the question is not put again.
    const agreed = cli(fake, a, { answers: ["y"] });
    expect(await runSkills(["on"], agreed.io)).toBe(0);
    expect([...fake.items.keys()].sort()).toEqual(["agent/claude/reviewer.md", "instructions/claude/dev-a", "skill//land"]);
    const again = cli(fake, a);
    expect(await runSkills(["on"], again.io)).toBe(0);
    expect(again.asked).toEqual([]);
  });

  it("saves the enabled plugins with what was installed, and leaves out disabled and account ones", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    plugins(
      a,
      { "lint@official": true, "old@official": false, "team@official": true, "pending@official": true },
      {
        "lint@official": { version: "1.2.0", commit: "a".repeat(40) },
        "old@official": { version: "0.1.0", commit: "b".repeat(40) },
        "team@official": { version: "3.0.0", commit: "c".repeat(40), synced: true },
      },
    );
    expect(enabledPlugins(a.paths.plugins)).toEqual([
      { id: "lint@official", version: "1.2.0", commit: "a".repeat(40), marketplace: { source: "github", repo: "example/plugins" } },
      { id: "pending@official", marketplace: { source: "github", repo: "example/plugins" } },
    ]);
    await a.pass();
    const item = fake.item("dev-a", "plugins", "claude");
    expect(parsePluginList(fake.text(item)).map((plugin) => plugin.id)).toEqual(["lint@official", "pending@official"]);
    expect(item.description).toBe("lint@official, pending@official");

    // Settings that cannot be read are never saved as "no plugins".
    fs.writeFileSync(a.paths.plugins!.settings, "{ not json");
    await a.pass();
    expect(fake.item("dev-a", "plugins", "claude").versions).toHaveLength(1);
    // Every plugin disabled: the list is saved empty, once.
    fs.writeFileSync(a.paths.plugins!.settings, JSON.stringify({ enabledPlugins: { "lint@official": false } }));
    await a.pass();
    await a.pass();
    expect(fake.item("dev-a", "plugins", "claude").versions).toHaveLength(2);
    expect(parsePluginList(fake.text(fake.item("dev-a", "plugins", "claude")))).toEqual([]);

    // A device with no plugins saves no list at all.
    const b = device(fake, "dev-b");
    b.put("claude/settings.json", JSON.stringify({}));
    await b.pass();
    expect(fake.ofKind("plugins")).toHaveLength(1);
  });

  it("a saved list with a malformed plugin name is not read as one", () => {
    expect(parsePluginList(JSON.stringify({ plugins: [{ id: "--scope@x" }, { id: "ok@official" }, { id: "no-market" }, { id: 7 }] }))).toEqual([
      { id: "ok@official" },
    ]);
    expect(parsePluginList("not json")).toEqual([]);
  });
});

// ── `skills on` on a new device ───────────────────────────────────────

function cli(fake: PersonalItemsFake, dev: Device, opts: { answers?: string[]; isTTY?: boolean; run?: SkillsIo["run"] } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const answers = [...(opts.answers ?? [])];
  const credentials: SyncCredentials = {
    token: "token-not-real",
    account: ACCOUNT,
    grantId: dev.id,
    dashboardUrl: "http://127.0.0.1:2",
    source: "sync",
  };
  const io: SkillsIo = {
    env: { MINDGRAPH_SKILL_SYNC: "preview" } as NodeJS.ProcessEnv,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ask: async (prompt) => {
      asked.push(prompt);
      return answers.shift() ?? "";
    },
    isTTY: opts.isTTY !== false,
    paths: dev.paths,
    onFile: path.join(dev.dir, "mg", "skill-sync.on"),
    credentials: async () => credentials,
    api: () => fake.device(dev.id),
    openUrl: () => {},
    sleep: async () => {},
    run: opts.run,
  };
  return { io, out, err, asked };
}

describe("skills on restores what a new device lacks", () => {
  it("says everything that will be kept before anything is sent", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.put("claude/skills/land/SKILL.md", "---\nname: land\n---\nLand.\n");
    a.put("claude/agents/reviewer.md", AGENT("reviewer"));
    a.put("codex/agents/contract.toml", ROLE("contract"));
    a.put("claude/commands/ship.md", "Ship.\n");
    a.put("claude/CLAUDE.md", "Prefer small diffs.\n");
    plugins(a, { "lint@official": true }, { "lint@official": { version: "1.2.0", commit: "a".repeat(40) } });
    expect(discover(a.paths)).toEqual({ folders: 1, roots: 1, agents: 2, commands: 1, instructions: 1 });
    const bench = cli(fake, a, { answers: ["n"] });
    expect(await runSkills(["on"], bench.io)).toBe(0);
    expect(bench.asked).toEqual([
      "1 skill folder in 1 folder, 2 agents, 1 command, 1 instruction file and the name of 1 plugin will be kept in your MindGraph account\n" +
        "and synced to your other devices. Continue? [Y/n] ",
    ]);
    expect(bench.out).toContain("Nothing was changed.");
    expect(fake.items.size).toBe(0);
  });

  it("gives a new device the latest instruction file once, and offers the plugins it lacks", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    a.put("claude/agents/reviewer.md", AGENT("reviewer"));
    a.put("claude/CLAUDE.md", "Prefer small diffs.\n");
    a.put("codex/AGENTS.md", "Codex notes.\n");
    plugins(a, { "lint@official": true, "far@elsewhere": true }, { "lint@official": { version: "1.2.0", commit: "a".repeat(40) } });
    await a.pass();
    // An older device's file is not the one chosen.
    const old = device(fake, "dev-old");
    old.put("claude/CLAUDE.md", "Old notes.\n");
    await old.pass();
    fs.writeFileSync(path.join(a.claude, "CLAUDE.md"), "Prefer small diffs. Explain why.\n");
    await a.pass();

    const b = device(fake, "dev-b");
    // This device already has its own Codex file: it is never replaced.
    b.put("codex/AGENTS.md", "Mine.\n");
    plugins(b, {}, {});
    const ran: string[][] = [];
    const bench = cli(fake, b, {
      answers: ["y", "y"],
      run: async (command, args) => {
        ran.push([command, ...args]);
        // Claude Code installs a newer build than the one that was saved.
        plugins(b, { "lint@official": true }, { "lint@official": { version: "1.3.0", commit: "d".repeat(40) } });
        return 0;
      },
    });
    expect(await runSkills(["on"], bench.io)).toBe(0);
    expect(bench.err).toEqual([]);
    expect(read(path.join(b.claude, "CLAUDE.md"))).toBe("Prefer small diffs. Explain why.\n");
    expect(read(path.join(b.codex, "AGENTS.md"))).toBe("Mine.\n");
    expect(ran).toEqual([["claude", "plugin", "install", "lint@official", "--scope", "user"]]);
    expect(bench.asked).toEqual([
      "1 instruction file will be kept in your MindGraph account\nand synced to your other devices. Continue? [Y/n] ",
      "Reinstall 2 plugins (far, lint)? [Y/n] ",
    ]);
    const day = new Date(fake.item("dev-a", "instructions", "claude").updatedAt * 1000).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
    });
    expect(bench.out.slice(1, -1)).toEqual([
      `CLAUDE.md came from dev-a, saved ${day}.`,
      "Restored 1 agent and 1 instruction file.",
      "Claude Code now has 0 skills. Codex and other apps have 0.",
      "far comes from a marketplace this device doesn't have (elsewhere). Add it in Claude Code, then run this again.",
      `lint installed as 1.3.0 (ddddddd); dev-a had 1.2.0 (aaaaaaa).`,
    ]);

    // Run again: the restored file is this device's own now, the question
    // is not put twice, and what is still missing is named.
    await b.pass();
    fs.rmSync(path.join(b.claude, "CLAUDE.md"));
    const again = cli(fake, b, { answers: ["y"] });
    expect(await runSkills(["on"], again.io)).toBe(0);
    expect(exists(path.join(b.claude, "CLAUDE.md"))).toBe(false);
    expect(again.asked).toEqual([]);
    expect(again.out).toContain("1 plugin from dev-a not installed here: far.");
  });

  it("installs nothing when the member says no, without a terminal, or when Claude Code is not there", async () => {
    const fake = new PersonalItemsFake();
    const a = device(fake, "dev-a");
    plugins(a, { "lint@official": true }, { "lint@official": { version: "1.2.0", commit: "a".repeat(40) } });
    await a.pass();
    const ran: string[][] = [];
    const run: SkillsIo["run"] = async (command, args) => {
      ran.push([command, ...args]);
      return undefined;
    };

    const b = device(fake, "dev-b");
    plugins(b, {}, {});
    const piped = cli(fake, b, { isTTY: false, run });
    expect(await runSkills(["on", "--yes"], piped.io)).toBe(0);
    expect(piped.asked).toEqual([]);
    expect(piped.out).toContain("1 plugin from dev-a not installed here: lint.");

    const declined = cli(fake, b, { answers: ["n"], run });
    expect(await runSkills(["on"], declined.io)).toBe(0);
    expect(declined.asked).toEqual(["Reinstall 1 plugin (lint)? [Y/n] "]);
    expect(ran).toEqual([]);
    expect(loadRecord(b.paths.record).pluginsAsked).toBe(true);

    const c = device(fake, "dev-c");
    plugins(c, {}, {});
    const missing = cli(fake, c, { answers: ["y"], run });
    expect(await runSkills(["on"], missing.io)).toBe(0);
    expect(ran).toEqual([["claude", "plugin", "install", "lint@official", "--scope", "user"]]);
    expect(missing.out).toContain("Claude Code's command isn't available here, so no plugin was installed.");
  });
});
